// Background service worker
// Handles: LM Studio API calls, tab page reading, message routing, tool execution

const DEFAULT_SETTINGS = {
  apiUrl: 'http://localhost:1234/v1',
  systemPrompt: `You are a precise, efficient research assistant embedded in the browser.
You help with open source investigations, document analysis, and web research.
When given page content, analyze it carefully. Be concise and factual.
Today's date: ${new Date().toISOString().split('T')[0]}`,
  temperature: 0.7,
  maxTokens: 4096,
  contextMode: 'conversation', // 'conversation' | 'single'
};

// Open side panel when action button clicked
chrome.action.onClicked.addListener((tab) => {
  chrome.sidePanel.open({ tabId: tab.id });
});

// Set side panel behavior globally
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ── Context menus ──────────────────────────────────────────────────

function setupContextMenus() {
  // removeAll first so re-registering on SW startup doesn't cause "already exists" errors
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'lm-send-selection',
      title: 'Send selection to LM Studio',
      contexts: ['selection'],
    });
    chrome.contextMenus.create({
      id: 'lm-inspect-element',
      title: 'Inspect element with LM Studio',
      contexts: ['all'],
    });
  });
}

// Run on install/update AND on every service worker startup
// (onInstalled alone won't fire when the extension is reloaded during development)
chrome.runtime.onInstalled.addListener(setupContextMenus);
setupContextMenus();

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab) return;

  // sidePanel.open() MUST be called before any await — Chrome only allows it
  // synchronously within a user gesture handler
  chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});

  let payload = null;

  if (info.menuItemId === 'lm-send-selection' && info.selectionText) {
    payload = {
      type: 'selection',
      text: info.selectionText,
      url: tab.url,
      title: tab.title,
    };
  } else if (info.menuItemId === 'lm-inspect-element') {
    // Ask content script for the element that was right-clicked
    const res = await new Promise((resolve) => {
      chrome.tabs.sendMessage(tab.id, { type: 'GET_INSPECTED_ELEMENT' }, (r) => {
        resolve(chrome.runtime.lastError ? {} : (r || {}));
      });
    });
    payload = {
      type: 'element',
      element: res.element || null,
      selection: info.selectionText || null,
      url: tab.url,
      title: tab.title,
    };
  }

  if (!payload) return;

  // Store for panel to retrieve (handles both: panel-already-open and panel-just-opened)
  await chrome.storage.local.set({ pendingContext: payload });

  // Notify panel if it's already running — it will fetch the stored context
  chrome.runtime.sendMessage({ type: 'CONTEXT_AVAILABLE' }).catch(() => {});
});

// Message router
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case 'CHAT':
      handleChat(message.payload).then(sendResponse).catch(err =>
        sendResponse({ error: err.message })
      );
      return true; // async

    case 'GET_PAGE_CONTENT':
      getPageContent(message.tabId, message.maxChars).then(sendResponse).catch(err =>
        sendResponse({ error: err.message })
      );
      return true;

    case 'GET_MODELS':
      getModels(message.apiUrl).then(sendResponse).catch(err =>
        sendResponse({ error: err.message, models: [] })
      );
      return true;

    case 'GET_SETTINGS':
      chrome.storage.sync.get('settings', (result) => {
        sendResponse({ settings: { ...DEFAULT_SETTINGS, ...(result.settings || {}) } });
      });
      return true;

    case 'SAVE_SETTINGS':
      chrome.storage.sync.set({ settings: message.settings }, () => {
        sendResponse({ ok: true });
      });
      return true;

    case 'STREAM_CHAT':
      // Streaming is handled directly in sidepanel via fetch; this is a no-op
      sendResponse({ ok: true });
      return false;

    case 'TOOL_EXEC':
      handleToolExec(message).then(sendResponse).catch(err =>
        sendResponse({ error: err.message })
      );
      return true;

    case 'GET_PENDING_CONTEXT':
      chrome.storage.local.get('pendingContext', (result) => {
        const ctx = result.pendingContext || null;
        if (ctx) chrome.storage.local.remove('pendingContext');
        sendResponse({ context: ctx });
      });
      return true;
  }
});

// ── Page content extraction ────────────────────────────────────────

async function getPageContent(tabId, maxChars) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractPageContent,
      args: [maxChars || 40000],
    });
    return { content: result.result };
  } catch (e) {
    return { content: null, error: e.message };
  }
}

// Injected into page to extract readable content
function extractPageContent(maxChars) {
  const selectors = ['article', 'main', '[role="main"]', '.content', '#content', 'body'];
  let el = null;
  for (const sel of selectors) {
    el = document.querySelector(sel);
    if (el) break;
  }

  const clone = el ? el.cloneNode(true) : document.body.cloneNode(true);

  ['script', 'style', 'nav', 'footer', 'header', 'aside', 'iframe',
   '[role="navigation"]', '[role="banner"]', '[role="complementary"]',
   '.advertisement', '.ads', '.sidebar'].forEach(sel => {
    clone.querySelectorAll(sel).forEach(n => n.remove());
  });

  const text = clone.innerText || clone.textContent || '';
  const cleaned = text.replace(/\n{3,}/g, '\n\n').trim();

  return {
    title: document.title,
    url: window.location.href,
    text: cleaned.slice(0, maxChars || 40000),
    selection: window.getSelection()?.toString()?.trim() || null,
  };
}

// ── Tool execution ─────────────────────────────────────────────────

async function handleToolExec({ tool, args, tabId, maxPageChars }) {
  const maxChars = maxPageChars || 40000;
  switch (tool) {
    case 'read_current_page': {
      const res = await getPageContent(tabId, maxChars);
      if (res.error) return { error: res.error };
      const c = res.content;
      return `Title: ${c.title}\nURL: ${c.url}\n\n${c.text}`;
    }

    case 'fetch_url':
      return await toolFetchUrl(args.url, maxChars);

    case 'web_search':
      return await toolWebSearch(args.query);

    case 'navigate_to':
      return await toolNavigateTo(args.url, tabId);

    case 'run_javascript':
      return await toolRunJs(args.code, tabId);

    case 'get_links':
      return await toolGetLinks(tabId, args.filter);

    // ── Page Interaction ──────────────────────────────────────────────
    case 'click_element':
      return await toolClickElement(args.selector, tabId);

    case 'fill_form':
      return await toolFillForm(args.selector, args.value, tabId);

    case 'scroll_page':
      return await toolScrollPage(args.direction || 'down', args.amount || 300, tabId);

    case 'take_screenshot':
      return await toolTakeScreenshot(tabId);

    case 'get_page_html':
      return await toolGetPageHtml(args.selector || null, tabId, maxChars);

    case 'dom_outline':
      return await toolDomOutline(args.selector || null, Number(args.depth) || 5, tabId);

    case 'query_dom':
      return await toolQueryDom(args.selector, Number(args.limit) || 30, tabId);

    case 'get_clean_page_html':
      return await toolGetCleanPageHtml(args.selector || null, tabId, maxChars);

    // ── Tab Management ────────────────────────────────────────────────
    case 'open_new_tab':
      return await toolOpenNewTab(args.url);

    case 'list_open_tabs':
      return await toolListOpenTabs();

    case 'switch_to_tab':
      return await toolSwitchToTab(Number(args.tabId));

    case 'close_tab':
      return await toolCloseTab(Number(args.tabId));

    // ── Storage / Notes ───────────────────────────────────────────────
    case 'save_note':
      return await toolSaveNote(args.key, args.value);

    case 'get_note':
      return await toolGetNote(args.key);

    case 'list_notes':
      return await toolListNotes();

    // ── Fetch / Parse ─────────────────────────────────────────────────
    case 'fetch_json':
      return await toolFetchJson(args.url);

    case 'get_page_metadata':
      return await toolGetPageMetadata(tabId);

    case 'download_file':
      return await toolDownloadFile(args.url, args.filename || null);

    case 'save_file':
      return await toolSaveFile(args.content, args.filename || 'download.txt', args.mimetype || 'text/plain');

    // ── Notifications / Output ────────────────────────────────────────
    case 'show_notification':
      return await toolShowNotification(args.title, args.message);

    case 'create_bookmark':
      return await toolCreateBookmark(args.url, args.title);

    // ── Page Intelligence ──────────────────────────────────────────────
    case 'scan_page':
      return await toolScanPage(args.query || null, tabId);

    case 'read_section':
      return await toolReadSection(Number(args.index), tabId);

    case 'read_table':
      return await toolReadTable(Number(args.index), args.filter || null, tabId);

    case 'search_page':
      return await toolSearchPage(args.query, Number(args.context_lines) || 2, tabId);

    default:
      return { error: `Unknown tool: ${tool}` };
  }
}

async function toolFetchUrl(url, maxChars) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,*/*',
      },
    });
    if (!res.ok) return { error: `HTTP ${res.status} from ${url}` };
    const html = await res.text();
    const text = stripHtml(html);
    const limit = maxChars || 40000;
    return { url, text: text.slice(0, limit), totalLength: text.length };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolWebSearch(query) {
  try {
    const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetch(searchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html',
      },
    });
    if (!res.ok) return { error: `Search request failed: HTTP ${res.status}` };
    const html = await res.text();

    // Extract result blocks from DDG HTML
    const results = [];
    // Match title link + snippet pairs
    const titleRe = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    const snippetRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;

    const titles = [];
    let m;
    while ((m = titleRe.exec(html)) !== null && titles.length < 10) {
      const rawUrl = m[1];
      // Skip DDG internal redirect, try to decode
      const url = rawUrl.startsWith('/') ? null : rawUrl;
      const title = m[2].replace(/<[^>]+>/g, '').replace(/&\w+;/g, c => htmlEntities(c)).trim();
      if (url && title) titles.push({ url, title });
    }

    const snippets = [];
    while ((m = snippetRe.exec(html)) !== null && snippets.length < 10) {
      snippets.push(m[1].replace(/<[^>]+>/g, '').replace(/&\w+;/g, c => htmlEntities(c)).trim());
    }

    for (let i = 0; i < titles.length; i++) {
      results.push({ title: titles[i].title, url: titles[i].url, snippet: snippets[i] || '' });
    }

    if (results.length === 0) {
      // Fallback: return stripped text of the search page
      return { query, results: [], rawText: stripHtml(html).slice(0, 4000) };
    }

    return { query, results };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolNavigateTo(url, tabId) {
  try {
    await chrome.tabs.update(tabId, { url });

    // Wait for the tab to finish loading
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(); // timeout but continue anyway
      }, 15000);

      function listener(updatedTabId, changeInfo) {
        if (updatedTabId === tabId && changeInfo.status === 'complete') {
          clearTimeout(timeout);
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      }
      chrome.tabs.onUpdated.addListener(listener);
    });

    // Brief pause for dynamic content
    await new Promise(r => setTimeout(r, 800));

    // Read the page
    const res = await getPageContent(tabId);
    if (res.error) return { navigated: url, error: res.error };
    const c = res.content;
    return { navigated: url, title: c.title, text: c.text };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolRunJs(code, tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (jsCode) => {
        try {
          // eslint-disable-next-line no-eval
          const val = eval(jsCode);
          if (val === undefined) return { result: 'undefined' };
          if (typeof val === 'object') return { result: JSON.stringify(val, null, 2) };
          return { result: String(val) };
        } catch (e) {
          return { error: e.message };
        }
      },
      args: [code],
    });
    return result.result;
  } catch (e) {
    return { error: e.message };
  }
}

async function toolGetLinks(tabId, filter) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (filterStr) => {
        const links = [];
        const seen = new Set();
        document.querySelectorAll('a[href]').forEach(a => {
          const href = a.href;
          const text = a.textContent.trim().slice(0, 100);
          if (!href || href.startsWith('javascript:') || href === '#' || href === window.location.href) return;
          if (seen.has(href)) return;
          if (filterStr) {
            const fl = filterStr.toLowerCase();
            if (!text.toLowerCase().includes(fl) && !href.toLowerCase().includes(fl)) return;
          }
          seen.add(href);
          links.push({ text: text || '(no text)', url: href });
        });
        return links.slice(0, 60);
      },
      args: [filter || null],
    });
    return { links: result.result, count: result.result.length };
  } catch (e) {
    return { error: e.message };
  }
}

// ── Page Interaction Tools ────────────────────────────────────────

async function toolClickElement(selector, tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (sel) => {
        const el = document.querySelector(sel);
        if (!el) return { error: `No element found for selector: ${sel}` };
        el.click();
        return { ok: true, tag: el.tagName.toLowerCase(), text: el.textContent?.trim().slice(0, 100) };
      },
      args: [selector],
    });
    return result.result;
  } catch (e) {
    return { error: e.message };
  }
}

async function toolFillForm(selector, value, tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (sel, val) => {
        const el = document.querySelector(sel);
        if (!el) return { error: `No element found for selector: ${sel}` };
        el.focus();
        el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, selector: sel, value: val };
      },
      args: [selector, value],
    });
    return result.result;
  } catch (e) {
    return { error: e.message };
  }
}

async function toolScrollPage(direction, amount, tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (dir, amt) => {
        const x = dir === 'left' ? -amt : dir === 'right' ? amt : 0;
        const y = dir === 'up' ? -amt : dir === 'down' ? amt : 0;
        window.scrollBy({ top: y, left: x, behavior: 'smooth' });
        return { ok: true, scrollX: window.scrollX, scrollY: window.scrollY };
      },
      args: [direction, amount],
    });
    return result.result;
  } catch (e) {
    return { error: e.message };
  }
}

async function toolTakeScreenshot(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 });
    return { ok: true, dataUrl };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolGetPageHtml(selector, tabId, maxChars) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (sel, max) => {
        const el = sel ? document.querySelector(sel) : document.documentElement;
        if (!el) return { error: `No element found for selector: ${sel}` };
        const html = el.outerHTML;
        return { html: html.slice(0, max), totalLength: html.length, truncated: html.length > max };
      },
      args: [selector, maxChars || 40000],
    });
    return result.result;
  } catch (e) {
    return { error: e.message };
  }
}

async function toolGetCleanPageHtml(selector, tabId, maxChars) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (sel, max) => {
        const root = sel ? document.querySelector(sel) : document.documentElement;
        if (!root) return { error: `No element found for selector: ${sel}` };
        // Clone so we don't mutate the live page
        const clone = root.cloneNode(true);
        // Strip elements that contribute size but not semantic content
        clone.querySelectorAll('script,style,svg,noscript,template,link,meta,head').forEach(e => e.remove());
        // Strip noisy attributes: data-*, style="", on* handlers
        clone.querySelectorAll('*').forEach(el => {
          for (const attr of [...el.attributes]) {
            if (attr.name.startsWith('data-') || attr.name === 'style' || attr.name.startsWith('on')) {
              el.removeAttribute(attr.name);
            }
          }
        });
        const html = clone.outerHTML;
        return { html: html.slice(0, max), totalLength: html.length, truncated: html.length > max };
      },
      args: [selector, maxChars || 1000000],
    });
    return result.result;
  } catch (e) {
    return { error: e.message };
  }
}

async function toolDomOutline(selector, maxDepth, tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (sel, maxDep) => {
        const SKIP = new Set(['script','style','svg','noscript','template','head','link','meta','path','g']);
        const MAX_CHARS = 12000;
        const MAX_CHILDREN = 20; // max children shown per node to avoid explosion
        let out = '';
        function walk(el, depth) {
          if (out.length > MAX_CHARS) return;
          if (depth > maxDep) return;
          const tag = el.tagName && el.tagName.toLowerCase();
          if (!tag || SKIP.has(tag)) return;
          // Skip invisible elements
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return;
          const id = el.id ? `#${el.id}` : '';
          const cls = typeof el.className === 'string' && el.className.trim()
            ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.') : '';
          const role = el.getAttribute('aria-label') || el.getAttribute('role') || '';
          const href = tag === 'a' && el.href ? ` href="${el.href.slice(0, 60)}"` : '';
          // Only show text for leaf nodes
          const text = el.children.length === 0
            ? (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80) : '';
          const indent = '  '.repeat(depth);
          out += `${indent}<${tag}${id}${cls}${role ? ` [${role}]` : ''}${href}>${text ? ` "${text}"` : ''}\n`;
          const kids = [...el.children].slice(0, MAX_CHILDREN);
          kids.forEach(c => walk(c, depth + 1));
          if (el.children.length > MAX_CHILDREN) {
            out += `${indent}  … (${el.children.length - MAX_CHILDREN} more children)\n`;
          }
        }
        const root = sel ? document.querySelector(sel) : document.body;
        if (!root) return { error: `No element found for selector: ${sel}` };
        walk(root, 0);
        return { outline: out, truncated: out.length >= MAX_CHARS };
      },
      args: [selector, maxDepth],
    });
    return result.result;
  } catch (e) {
    return { error: e.message };
  }
}

async function toolQueryDom(selector, limit, tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (sel, lim) => {
        let els;
        try { els = [...document.querySelectorAll(sel)]; }
        catch (e) { return { error: `Invalid selector: ${e.message}` }; }
        const total = els.length;
        const items = els.slice(0, lim).map(el => {
          const tag = el.tagName.toLowerCase();
          const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 150);
          return {
            tag,
            id: el.id || null,
            classes: typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 5).join(' ') || null : null,
            role: el.getAttribute('role') || null,
            ariaLabel: el.getAttribute('aria-label') || null,
            href: tag === 'a' ? el.href || null : null,
            src: (tag === 'img' || tag === 'iframe') ? el.src || null : null,
            childCount: el.children.length,
            text: text || null,
          };
        });
        return { total, showing: items.length, items };
      },
      args: [selector, limit],
    });
    return result.result;
  } catch (e) {
    return { error: e.message };
  }
}

// ── Page Intelligence Tools ───────────────────────────────────────

async function toolScanPage(query, tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (queryStr) => {
        const SKIP = new Set(['SCRIPT','STYLE','SVG','NOSCRIPT','IFRAME','HEAD']);
        // Collect headings with O(1) WeakMap lookup
        const headingEls = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')];
        const headingMap = new WeakMap();
        headingEls.forEach((h, i) => headingMap.set(h, i));

        // Single DOM walk: accumulate chars per section; only collect search lines when needed
        const sectionChars = new Array(headingEls.length).fill(0);
        let currentSection = -1, totalChars = 0;
        const searchLines = queryStr ? [] : null;
        function walk(node) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            if (SKIP.has(node.tagName)) return;
            if (headingMap.has(node)) currentSection = headingMap.get(node);
          } else if (node.nodeType === Node.TEXT_NODE) {
            const t = (node.textContent || '').trim();
            if (t) {
              totalChars += t.length;
              if (searchLines) searchLines.push(t);
              if (currentSection >= 0) sectionChars[currentSection] += t.length;
            }
          }
          for (const child of node.childNodes) walk(child);
        }
        walk(document.body);

        // Build tables first so we can derive tableCount without a second query
        const tables = [...document.querySelectorAll('table')].map((t, i) => {
          const thEls = [...t.querySelectorAll('thead th,thead td')];
          const fstEls = thEls.length === 0 ? [...t.querySelectorAll('tr:first-child th')] : [];
          const headers = (thEls.length > 0 ? thEls : fstEls).map(th => (th.textContent || '').trim().slice(0, 35));
          const rows = t.querySelectorAll('tbody tr').length || t.querySelectorAll('tr').length;
          return { index: i, caption: t.querySelector('caption')?.textContent?.trim().slice(0, 60) || null, headers: headers.slice(0, 6), rows };
        });

        const formCount  = document.querySelectorAll('form').length;
        const inputCount = document.querySelectorAll('input,textarea,select').length;
        const linkCount  = document.querySelectorAll('a[href]').length;
        let pageType = 'generic';
        if (tables.length >= 3)                               pageType = 'tabular';
        else if (formCount >= 1 && inputCount >= 4)           pageType = 'form';
        else if (document.querySelector('article'))           pageType = 'article';
        else if (document.querySelector('main,[role="main"]')) pageType = 'document';

        const headings = headingEls.map((h, i) => ({
          index: i, level: parseInt(h.tagName[1]),
          text: (h.textContent || '').trim().slice(0, 100),
          chars: sectionChars[i],
        }));

        const forms = [...document.querySelectorAll('form')].map((f, i) => {
          const inputs = f.querySelectorAll('input:not([type="hidden"]),textarea,select').length;
          const legend = (f.querySelector('legend')?.textContent || f.querySelector('h1,h2,h3,h4')?.textContent || '').trim().slice(0, 60);
          return { index: i, legend: legend || null, inputs };
        });

        // Optional text search (searchLines already collected during walk)
        let matches = null;
        if (queryStr && queryStr.trim() && searchLines) {
          const ql = queryStr.toLowerCase();
          const lines = searchLines.filter(l => l.length > 15);
          matches = [];
          const CTX = 2;
          for (let i = 0; i < lines.length && matches.length < 5; i++) {
            if (!lines[i].toLowerCase().includes(ql)) continue;
            const excerpt = lines.slice(Math.max(0, i - CTX), Math.min(lines.length - 1, i + CTX) + 1)
              .join(' ').replace(/\s+/g, ' ').slice(0, 280);
            matches.push(excerpt);
          }
        }

        return {
          title: document.title, url: window.location.href,
          pageType, totalChars, tableCount: tables.length,
          formCount, linkCount, headings, tables, forms, matches, query: queryStr,
        };
      },
      args: [query || null],
    });

    const r = result.result;
    if (!r || r.error) return r || { error: 'scan_page failed' };

    let out = 'PAGE SCAN: "' + r.title + '"\n';
    out += 'URL: ' + r.url + '\n';
    out += 'Type: ' + r.pageType + ' | ~' + r.totalChars.toLocaleString() + ' chars | '
         + r.tableCount + ' table' + (r.tableCount !== 1 ? 's' : '') + ' | '
         + r.formCount  + ' form'  + (r.formCount  !== 1 ? 's' : '') + ' | '
         + r.linkCount  + ' links\n';

    if (r.headings.length > 0) {
      out += '\nSECTIONS (' + r.headings.length + ' -- use read_section(index) to fetch):\n';
      for (const h of r.headings) {
        const indent  = '  '.repeat(Math.max(0, h.level - 1));
        const size    = h.chars > 0 ? ' (~' + h.chars.toLocaleString() + ' chars)' : '';
        out += '  [' + h.index + '] ' + indent + '#'.repeat(h.level) + ' ' + h.text + size + '\n';
      }
    }
    if (r.tables.length > 0) {
      out += '\nTABLES (use read_table(index) to fetch):\n';
      for (const t of r.tables) {
        const caption = t.caption ? ' "' + t.caption + '"' : '';
        const cols    = t.headers.length > 0 ? ' | Columns: ' + t.headers.join(', ') : '';
        out += '  [' + t.index + ']' + caption + ' -- ' + t.rows + ' rows' + cols + '\n';
      }
    }
    if (r.forms.length > 0) {
      out += '\nFORMS:\n';
      for (const f of r.forms) {
        const legend = f.legend ? ' "' + f.legend + '"' : '';
        out += '  [' + f.index + ']' + legend + ' -- ' + f.inputs + ' input fields\n';
      }
    }
    if (r.matches !== null) {
      if (r.matches.length > 0) {
        out += '\nSEARCH for "' + r.query + '":\n';
        r.matches.forEach((m, i) => { out += '  [' + (i + 1) + '] ...' + m + '...\n'; });
      } else {
        out += '\nSEARCH for "' + r.query + '": no matches found\n';
      }
    }
    return out.trim();
  } catch (e) {
    return { error: e.message };
  }
}

async function toolReadSection(index, tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (idx, maxChars) => {
        const headingEls = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')];
        if (isNaN(idx) || idx < 0 || idx >= headingEls.length) {
          return { error: 'Section index ' + idx + ' out of range (0-' + (headingEls.length - 1) + ')' };
        }
        const targetH     = headingEls[idx];
        const targetLevel = parseInt(targetH.tagName[1]);
        const title       = (targetH.textContent || '').trim();
        const SKIP = new Set(['SCRIPT','STYLE','SVG','NOSCRIPT','IFRAME','HEAD','NAV','FOOTER','HEADER']);
        let recording = false, stop = false;
        const parts = [];

        function walk(node) {
          if (stop) return;
          if (node.nodeType === Node.ELEMENT_NODE) {
            if (SKIP.has(node.tagName)) return;
            if (node === targetH) { recording = true; return; }
            if (recording && /^H[1-6]$/.test(node.tagName) && parseInt(node.tagName[1]) <= targetLevel) { stop = true; return; }
          } else if (node.nodeType === Node.TEXT_NODE && recording) {
            const t = (node.textContent || '').trim();
            if (t) parts.push(t);
          }
          for (const child of node.childNodes) { if (stop) break; walk(child); }
        }
        walk(document.body);

        const raw = parts.join('\n').replace(/\n{3,}/g, '\n\n');
        return { index: idx, title, level: targetLevel, content: raw.slice(0, maxChars), chars: raw.length, truncated: raw.length > maxChars };
      },
      args: [index, 12000],
    });

    const r = result.result;
    if (!r || r.error) return r || { error: 'read_section failed' };
    let out = 'Section [' + r.index + ']: ' + '#'.repeat(r.level) + ' ' + r.title + '\n\n' + r.content;
    if (r.truncated) out += '\n\n[Truncated -- ' + r.chars.toLocaleString() + ' chars total. Use search_page() to find specific content within this section.]';
    return out;
  } catch (e) {
    return { error: e.message };
  }
}

async function toolReadTable(index, filter, tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (idx, filterStr) => {
        const tables = [...document.querySelectorAll('table')];
        if (isNaN(idx) || idx < 0 || idx >= tables.length) {
          return { error: 'Table index ' + idx + ' out of range (0-' + (tables.length - 1) + ')' };
        }
        const table   = tables[idx];
        const caption = table.querySelector('caption')?.textContent?.trim() || null;
        // Headers: prefer thead, fall back to first-row <th> elements
        let headers = [...table.querySelectorAll('thead th,thead td')].map(c => (c.textContent || '').trim());
        if (headers.length === 0) headers = [...table.querySelectorAll('tr:first-child th')].map(c => (c.textContent || '').trim());
        // Body rows
        let rowEls = [...table.querySelectorAll('tbody tr')];
        if (rowEls.length === 0) { rowEls = [...table.querySelectorAll('tr')]; if (headers.length > 0) rowEls = rowEls.slice(1); }
        const rows = rowEls
          .map(row => [...row.querySelectorAll('td,th')].map(cell => (cell.textContent || '').trim()))
          .filter(row => row.some(c => c.length > 0));
        // Optional row filter
        const filtered = filterStr && filterStr.trim()
          ? rows.filter(row => row.some(c => c.toLowerCase().includes(filterStr.toLowerCase())))
          : rows;
        return { caption, headers, rows: filtered, totalRows: rows.length, filteredRows: filtered.length };
      },
      args: [index, filter || null],
    });

    const r = result.result;
    if (!r || r.error) return r || { error: 'read_table failed' };
    if (r.rows.length === 0) return 'Table [' + index + ']: empty' + (filter ? ' (no rows match "' + filter + '")' : '');

    const allRows  = r.headers.length > 0 ? [r.headers, ...r.rows] : r.rows;
    // Use reduce to avoid Math.max(...spread) stack overflow on large tables
    const colCount = allRows.reduce((max, row) => Math.max(max, row.length), 0);
    const colWidths = Array.from({ length: colCount }, (_, ci) => {
      let w = 3;
      for (const row of allRows) w = Math.max(w, (row[ci] || '').length);
      return Math.min(40, w);
    });
    const fmtRow = (row) =>
      '| ' + Array.from({ length: colCount }, (_, i) => (row[i] || '').slice(0, 40).padEnd(colWidths[i])).join(' | ') + ' |';
    const separator = '|-' + colWidths.map(w => '-'.repeat(w)).join('-|-') + '-|';

    let out = r.caption ? 'Table [' + index + ']: "' + r.caption + '"\n' : 'Table [' + index + ']\n';
    out += filter ? 'Filter: "' + filter + '" -- ' + r.filteredRows + ' of ' + r.totalRows + ' rows match\n\n' : r.totalRows + ' rows\n\n';
    if (r.headers.length > 0) out += fmtRow(r.headers) + '\n' + separator + '\n';
    r.rows.forEach(row => { out += fmtRow(row) + '\n'; });
    return out.trim();
  } catch (e) {
    return { error: e.message };
  }
}

async function toolSearchPage(query, contextLines, tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (q, ctx) => {
        if (!q || !q.trim()) return { error: 'query is required' };
        const SKIP = new Set(['SCRIPT','STYLE','SVG','NOSCRIPT','IFRAME','HEAD','NAV','FOOTER','HEADER']);
        const root = document.querySelector('main,article,[role="main"]') || document.body;
        const parts = [];
        function walk(node) {
          if (node.nodeType === Node.ELEMENT_NODE && SKIP.has(node.tagName)) return;
          if (node.nodeType === Node.TEXT_NODE) { const t = (node.textContent || '').trim(); if (t) parts.push(t); }
          for (const child of node.childNodes) walk(child);
        }
        walk(root);
        // flatMap avoids the join→split round-trip on large page text
        const lines = parts.flatMap(p => p.split('\n')).map(l => l.trim()).filter(l => l.length > 10);
        const ql = q.toLowerCase();
        const matches = [], seen = new Set();
        for (let i = 0; i < lines.length && matches.length < 8; i++) {
          if (!lines[i].toLowerCase().includes(ql) || seen.has(lines[i])) continue;
          seen.add(lines[i]);
          const excerpt = lines.slice(Math.max(0, i - ctx), Math.min(lines.length - 1, i + ctx) + 1).join('\n').slice(0, 400);
          matches.push({ matchLine: lines[i].slice(0, 200), excerpt });
        }
        return { query: q, totalLines: lines.length, matchCount: matches.length, matches };
      },
      args: [query, contextLines || 2],
    });

    const r = result.result;
    if (!r || r.error) return r || { error: 'search_page failed' };
    if (r.matchCount === 0) return 'No matches found for "' + r.query + '" (' + r.totalLines + ' lines searched).';
    let out = 'Found ' + r.matchCount + ' match' + (r.matchCount !== 1 ? 'es' : '') + ' for "' + r.query + '":\n\n';
    r.matches.forEach((m, i) => { out += '--- Match ' + (i + 1) + ' ---\n' + m.excerpt + '\n\n'; });
    return out.trim();
  } catch (e) {
    return { error: e.message };
  }
}

// ── Tab Management Tools ───────────────────────────────────────────

async function toolOpenNewTab(url) {
  try {
    const tab = await chrome.tabs.create({ url });
    return { ok: true, tabId: tab.id, url: tab.pendingUrl || url };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolListOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    return {
      count: tabs.length,
      tabs: tabs.map(t => ({ id: t.id, title: t.title, url: t.url, active: t.active, windowId: t.windowId })),
    };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolSwitchToTab(targetTabId) {
  try {
    const tab = await chrome.tabs.update(targetTabId, { active: true });
    return { ok: true, tabId: targetTabId, title: tab.title };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolCloseTab(targetTabId) {
  try {
    const tab = await chrome.tabs.get(targetTabId);
    const title = tab.title;
    await chrome.tabs.remove(targetTabId);
    return { ok: true, closed: title };
  } catch (e) {
    return { error: e.message };
  }
}

// ── Notes / Storage Tools ──────────────────────────────────────────

async function toolSaveNote(key, value) {
  try {
    const result = await chrome.storage.local.get('llm_notes');
    const notes = result.llm_notes || {};
    notes[key] = value;
    await chrome.storage.local.set({ llm_notes: notes });
    return { ok: true, key, saved: true };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolGetNote(key) {
  try {
    const result = await chrome.storage.local.get('llm_notes');
    const notes = result.llm_notes || {};
    if (!(key in notes)) return { error: `No note found with key: "${key}"` };
    return { key, value: notes[key] };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolListNotes() {
  try {
    const result = await chrome.storage.local.get('llm_notes');
    const notes = result.llm_notes || {};
    const entries = Object.entries(notes).map(([k, v]) => ({ key: k, preview: String(v).slice(0, 200) }));
    return { count: entries.length, notes: entries };
  } catch (e) {
    return { error: e.message };
  }
}

// ── Fetch / Parse Tools ────────────────────────────────────────────

async function toolFetchJson(url) {
  try {
    const res = await fetch(url, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) return { error: `HTTP ${res.status} from ${url}` };
    const data = await res.json();
    const str = JSON.stringify(data, null, 2);
    const truncated = str.length > 30000;
    return {
      url,
      json: truncated ? str.slice(0, 30000) + '\n… (truncated)' : data,
      totalLength: str.length,
      truncated,
    };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolGetPageMetadata(tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const meta = {};
        document.querySelectorAll('meta').forEach(m => {
          const name = m.name || m.property || m.getAttribute('http-equiv');
          const content = m.content;
          if (name && content) meta[name] = content.slice(0, 300);
        });
        const canonical = document.querySelector('link[rel="canonical"]')?.href || null;
        const favicon = document.querySelector('link[rel~="icon"]')?.href || null;
        return { title: document.title, url: window.location.href, canonical, favicon, meta };
      },
      args: [],
    });
    return result.result;
  } catch (e) {
    return { error: e.message };
  }
}

async function toolSaveFile(content, filename, mimetype) {
  try {
    const dataUrl = `data:${mimetype};charset=utf-8,${encodeURIComponent(content)}`;
    const downloadId = await chrome.downloads.download({ url: dataUrl, filename });
    return { ok: true, downloadId, filename };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolDownloadFile(url, filename) {
  try {
    const options = { url };
    if (filename) options.filename = filename;
    const downloadId = await chrome.downloads.download(options);
    return { ok: true, downloadId, url };
  } catch (e) {
    return { error: e.message };
  }
}

// ── Notification / Output Tools ────────────────────────────────────

async function toolShowNotification(title, message) {
  try {
    const id = `lm-notif-${Date.now()}`;
    await chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon48.png'),
      title,
      message,
    });
    return { ok: true, notificationId: id };
  } catch (e) {
    return { error: e.message };
  }
}

async function toolCreateBookmark(url, title) {
  try {
    const bookmark = await chrome.bookmarks.create({ url, title });
    return { ok: true, id: bookmark.id, title: bookmark.title, url: bookmark.url };
  } catch (e) {
    return { error: e.message };
  }
}

// ── Helpers ────────────────────────────────────────────────────────

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s{3,}/g, '\n\n')
    .trim();
}

function htmlEntities(entity) {
  const map = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
  return map[entity] || entity;
}

// ── LM Studio API ──────────────────────────────────────────────────

async function getModels(apiUrl) {
  const url = apiUrl || DEFAULT_SETTINGS.apiUrl;
  const res = await fetch(`${url}/models`, {
    headers: { 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new Error(`LM Studio returned ${res.status}`);
  const data = await res.json();
  return { models: data.data || [] };
}

async function handleChat({ messages, model, settings, apiUrl }) {
  const mergedSettings = { ...DEFAULT_SETTINGS, ...settings };
  const url = apiUrl || mergedSettings.apiUrl;

  const res = await fetch(`${url}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: model || 'local-model',
      messages,
      temperature: mergedSettings.temperature,
      max_tokens: mergedSettings.maxTokens,
      stream: false,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`LM Studio error ${res.status}: ${errText}`);
  }

  const data = await res.json();
  return {
    content: data.choices?.[0]?.message?.content || '',
    usage: data.usage,
    model: data.model,
  };
}

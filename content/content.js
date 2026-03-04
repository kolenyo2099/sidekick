// Content script — listens for selection changes, tracks right-click targets
// Communicates with side panel and background via chrome.runtime

let lastSelection = '';
let lastRightClickTarget = null;

// Track which element the user right-clicked
document.addEventListener('contextmenu', (e) => {
  lastRightClickTarget = e.target;
});

document.addEventListener('mouseup', () => {
  const selection = window.getSelection()?.toString()?.trim();
  if (selection && selection !== lastSelection && selection.length > 10) {
    lastSelection = selection;
    chrome.runtime.sendMessage({
      type: 'SELECTION_CHANGED',
      payload: { selection, url: window.location.href, title: document.title },
    }).catch(() => { }); // Panel might not be open
  }
});

// Listen for requests from background/panel
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'GET_SELECTION') {
    sendResponse({ selection: window.getSelection()?.toString()?.trim() || null });
    return;
  }

  if (message.type === 'PING') {
    sendResponse({ ok: true });
    return;
  }

  if (message.type === 'GET_INSPECTED_ELEMENT') {
    if (!lastRightClickTarget) {
      sendResponse({ error: 'No element captured yet' });
      return;
    }
    sendResponse({ element: describeElement(lastRightClickTarget) });
  }
});

// ── Element description ────────────────────────────────────────────

function describeElement(el) {
  const tag = el.tagName.toLowerCase();

  // Collect non-trivial attributes
  const skipAttrs = new Set(['class', 'id', 'style', 'jsname', 'jscontroller', 'jsaction']);
  const attrs = {};
  for (const attr of el.attributes) {
    if (!skipAttrs.has(attr.name) && !attr.name.startsWith('data-sveltekit')) {
      attrs[attr.name] = attr.value.slice(0, 120);
    }
  }

  // Outer HTML — truncate long blobs but preserve structure
  const rawHtml = el.outerHTML || '';
  const html = rawHtml.length > 50000
    ? rawHtml.slice(0, 50000) + '\n… (truncated)'
    : rawHtml;

  // Readable text content, collapsing whitespace
  const text = (el.textContent || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 10000);

  return {
    tag,
    id: el.id || null,
    classes: el.className && typeof el.className === 'string'
      ? el.className.trim().replace(/\s+/g, ' ')
      : null,
    attrs,
    text,
    html,
    path: cssPath(el),
  };
}

function cssPath(el) {
  const parts = [];
  let node = el;
  while (node && node.nodeType === 1 && node !== document.documentElement) {
    let seg = node.tagName.toLowerCase();
    if (node.id) {
      seg += `#${node.id}`;
      parts.unshift(seg);
      break; // ID is unique, stop climbing
    }
    const cls = node.className && typeof node.className === 'string'
      ? node.className.trim().split(/\s+/).slice(0, 2).join('.')
      : '';
    if (cls) seg += `.${cls}`;
    parts.unshift(seg);
    node = node.parentElement;
  }
  // Return last 4 segments to keep it readable
  return parts.slice(-4).join(' > ');
}

// ── LMStudio Sidebar — sidepanel.js ────────────────────────────────
// Chat logic: settings, streaming, page reading, agent loop, tool use

const DEFAULT_SETTINGS = {
  apiUrl: 'http://localhost:1234/v1',
  systemPrompt: `You are a precise, efficient research assistant embedded in the browser. You help with open source investigations, document analysis, and web research. When given page content, analyze it carefully. Be concise and factual. Today's date: ${new Date().toISOString().split('T')[0]}`,
  temperature: 0.7,
  maxTokens: 4096,
  maxPageChars: 40000,
  toolResultLimit: 8000,  // chars per tool result stored in conversation (was hardcoded 3000)
  maxAgentIter: 12,       // max agent loop iterations (was hardcoded 10)
  model: '',
};

// ── Utilities (defined early — used by marked init below) ──────────
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function looksLikeJson(str) {
  const t = str.trim();
  return (t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'));
}

// ── marked + highlight.js setup ────────────────────────────────────
(function initRenderer() {
  const renderer = new marked.Renderer();

  renderer.code = function (rawCode, language) {
    let code = rawCode;
    let lang = (language || '').toLowerCase();

    // Pretty-print JSON code blocks (and bare JSON responses)
    if (lang === 'json' || (!lang && looksLikeJson(code))) {
      try { code = JSON.stringify(JSON.parse(code), null, 2); lang = 'json'; } catch { }
    }

    // Syntax highlight
    let highlighted;
    try {
      highlighted = (lang && hljs.getLanguage(lang))
        ? hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
        : hljs.highlightAuto(code).value;
    } catch {
      highlighted = escapeHtml(code);
    }

    const header = lang
      ? `<span class="code-lang">${escapeHtml(lang)}</span>`
      : '';
    return `<div class="code-block"><div class="code-header">${header}<button class="copy-code-btn">Copy</button></div><pre><code class="hljs">${highlighted}</code></pre></div>`;
  };

  marked.setOptions({ renderer, gfm: true, breaks: true, headerIds: false, mangle: false });
})();

// ── Tool definitions (OpenAI function-calling format) ───────────────
const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'read_current_page',
      description: 'Read the text content of the current browser tab. Use this to get information from the page the user is viewing.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },

  // ── Page Intelligence ─────────────────────────────────────────────
  {
    type: 'function',
    function: {
      name: 'scan_page',
      description: 'Page intelligence report: returns page type, all headings/sections with indices and sizes, tables with column headers, forms with field counts, and total link count. Optionally pass a query to also get matching text passages. Call this FIRST for any page-based task — one call maps the entire page at low token cost.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional search query — if provided, matching text passages are included in the report.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_section',
      description: 'Fetch the full text of a specific page section by its index from scan_page output. Much more token-efficient than reading the whole page when only one section is needed.',
      parameters: {
        type: 'object',
        properties: {
          index: { type: 'number', description: 'Section index from scan_page output (0-based)' },
        },
        required: ['index'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_table',
      description: 'Fetch a specific table by its index from scan_page output, formatted as a readable markdown table. Optionally filter rows by a keyword.',
      parameters: {
        type: 'object',
        properties: {
          index: { type: 'number', description: 'Table index from scan_page output (0-based)' },
          filter: { type: 'string', description: 'Optional keyword — only rows where any cell contains this string (case-insensitive) are returned.' },
        },
        required: ['index'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_page',
      description: 'Search the page text for a query and return matching passages with surrounding context lines. Use when you know what to look for and want targeted results instead of reading a full section.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to search for (case-insensitive)' },
          context_lines: { type: 'number', description: 'Lines of surrounding context per match (default: 2)' },
        },
        required: ['query'],
      },
    },
  },

  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description: 'Fetch and read the text content of any URL. Use this to read articles, documentation, or any webpage without navigating away.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Full URL to fetch (must start with http:// or https://)' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web using DuckDuckGo. Returns titles, URLs, and snippets for top results.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The search query' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'navigate_to',
      description: 'Navigate the current browser tab to a URL and return its content. Use when you need to interact with or fully load a specific page.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The URL to navigate to' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_javascript',
      description: 'Execute JavaScript on the current page and return the result. Useful for extracting specific data or interacting with page elements.',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'JavaScript expression or statement to execute. Should produce a returnable value.' },
        },
        required: ['code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'install_python_package',
      description: 'Install a Python package into the Pyodide session using micropip. Only pure-Python packages or packages with pre-compiled Pyodide wheels work (e.g. beautifulsoup4, lxml, pandas, numpy, httpx). Installed packages persist for the session — call this once, then use the package freely in run_python.',
      parameters: {
        type: 'object',
        properties: {
          package: { type: 'string', description: 'Package name to install, exactly as on PyPI (e.g. "beautifulsoup4").' },
        },
        required: ['package'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_python',
      description: 'Execute Python code via Pyodide (Python in WebAssembly). Use for complex HTML parsing, data processing, regex, JSON, and computation. The "data" argument is available as the `data` variable in Python. Use print() for output. micropip is pre-loaded; install additional packages first with install_python_package. Pass save_as to automatically save printed output as a file (no extra save_file call needed).',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Python code to execute. Use print() for output. The `data` variable holds any passed string input.' },
          data: { type: 'string', description: 'Optional string data (e.g. raw HTML, JSON text) to pass in as the `data` variable.' },
          save_as: { type: 'string', description: 'Optional filename (e.g. "results.csv"). If provided, the Python printed output is automatically saved as a download — no separate save_file call needed.' },
          mimetype: { type: 'string', description: 'MIME type for the saved file (e.g. "text/csv", "application/json"). Only used with save_as. Defaults to text/plain.' },
        },
        required: ['code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_python_on_html',
      description: 'Fetch the current page live rendered DOM, automatically cleaned (scripts, styles, SVG, data-* attrs and inline styles removed to reduce size), and run Python with the HTML available as the "data" variable. Supports up to 1MB of cleaned HTML. Use a CSS selector to target a subtree on very large pages. Python globals persist across calls.',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Python code to execute. The full page HTML string is available as the "data" variable.' },
          selector: { type: 'string', description: 'Optional CSS selector — if provided, only the HTML of that element is passed to Python instead of the full page.' },
        },
        required: ['code'],
      },
    },
  },
  // ── Page Interaction ──────────────────────────────────────────────
  {
    type: 'function',
    function: {
      name: 'click_element',
      description: 'Click a DOM element on the current page using a CSS selector.',
      parameters: {
        type: 'object',
        properties: { selector: { type: 'string', description: 'CSS selector of the element to click' } },
        required: ['selector'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fill_form',
      description: 'Type a value into a form input on the current page. Fires input and change events.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector of the input element' },
          value: { type: 'string', description: 'Text to type into the input' },
        },
        required: ['selector', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'scroll_page',
      description: 'Scroll the current page smoothly by a pixel amount.',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction' },
          amount: { type: 'number', description: 'Pixels to scroll (default: 300)' },
        },
        required: ['direction'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'take_screenshot',
      description: 'Capture a screenshot of the current browser tab and send it to the model for visual analysis. Use this to understand page layout, read visual content, analyze images, or verify what is rendered. Only works with vision-capable models.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'dom_outline',
      description: 'Get a compact structural skeleton of the page or a DOM subtree — tags, IDs, classes, aria labels, truncated text (leaf nodes only), depth-limited. Use this FIRST on any HTML exploration task to map the page structure before querying specific elements. Much smaller than raw HTML.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector for the root element. Omit for the full page body.' },
          depth: { type: 'number', description: 'How many levels deep to traverse (default: 5). Use 3 for a high-level map, 7+ to inspect a deep subtree.' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_dom',
      description: 'Run querySelectorAll and return structured summaries for up to 30 elements. Use only for exploration/counting — NOT for processing large datasets. For any extraction or filtering task on more than ~20 elements, use pipe_dom_to_python instead.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector to query' },
          limit: { type: 'number', description: 'Max elements to return (default: 30)' },
        },
        required: ['selector'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pipe_dom_to_python',
      description: 'Unix-pipe style tool: runs querySelectorAll and feeds all matched elements as a JSON list directly into Python as the "data" variable — the raw data never enters the conversation. Use for any extraction, filtering, or transformation on DOM elements. In Python, start with: import json; items = json.loads(data). Each item has: tag, id, classes, href, src, text, role, ariaLabel, childCount. Python globals persist for follow-up run_python calls. Pass save_as to automatically save printed output as a file (no extra save_file call needed).',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector passed to querySelectorAll' },
          code: { type: 'string', description: 'Python code to execute. Access elements via: import json; items = json.loads(data). Use print() for output.' },
          limit: { type: 'number', description: 'Max elements to collect (default: 1000, use 0 for all)' },
          save_as: { type: 'string', description: 'Optional filename (e.g. "links.csv"). If provided, the Python printed output is automatically saved as a download — no separate save_file call needed.' },
          mimetype: { type: 'string', description: 'MIME type for the saved file (e.g. "text/csv", "application/json"). Only used with save_as. Defaults to text/plain.' },
        },
        required: ['selector', 'code'],
      },
    },
  },

  // ── Tab Management ────────────────────────────────────────────────
  {
    type: 'function',
    function: {
      name: 'open_new_tab',
      description: 'Open a URL in a new browser tab without leaving the current page.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'URL to open in a new tab' } },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_open_tabs',
      description: 'List all currently open browser tabs with their IDs, titles, and URLs.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'switch_to_tab',
      description: 'Switch browser focus to a specific tab by its tab ID (from list_open_tabs).',
      parameters: {
        type: 'object',
        properties: { tabId: { type: 'number', description: 'The tab ID to switch to' } },
        required: ['tabId'],
      },
    },
  },
  // ── Notes / Persistence ───────────────────────────────────────────
  {
    type: 'function',
    function: {
      name: 'save_note',
      description: 'Save a persistent note by key. Survives browser restarts.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Unique name for the note' },
          value: { type: 'string', description: 'Content to store' },
        },
        required: ['key', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_note',
      description: 'Retrieve a previously saved note by key.',
      parameters: {
        type: 'object',
        properties: { key: { type: 'string', description: 'The note key to retrieve' } },
        required: ['key'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_notes',
      description: 'List all saved note keys and their content previews.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },

  // ── Fetch / Parse ─────────────────────────────────────────────────
  {
    type: 'function',
    function: {
      name: 'save_file',
      description: 'Save text content directly as a file in the downloads folder. Use this to save CSV, JSON, markdown, or any generated text — no base64 or data URLs needed. Pass the content as a plain string.',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'The text content to save' },
          filename: { type: 'string', description: 'Filename including extension, e.g. "results.csv"' },
          mimetype: { type: 'string', description: 'MIME type, e.g. "text/csv", "application/json". Defaults to text/plain.' },
        },
        required: ['content', 'filename'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'download_file',
      description: "Download a file from a URL to the user's downloads folder.",
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL of the file to download' },
          filename: { type: 'string', description: 'Optional filename override' },
        },
        required: ['url'],
      },
    },
  },

  // ── Output ────────────────────────────────────────────────────────
  {
    type: 'function',
    function: {
      name: 'export_to_clipboard',
      description: 'Copy text to the system clipboard.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'Text to copy to the clipboard' } },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_in_sidebar',
      description: 'Render custom HTML content in a block inside this sidebar. Great for tables, formatted results, or rich output.',
      parameters: {
        type: 'object',
        properties: {
          html: { type: 'string', description: 'HTML content to render in the sidebar' },
          title: { type: 'string', description: 'Optional title for the rendered block' },
        },
        required: ['html'],
      },
    },
  },
];

// ── Pyodide (Python via sandboxed iframe + postMessage) ───────────
// Pyodide is loaded on demand when the user clicks "Download Python Runtime"
// in Settings. Communication with the sandbox iframe is via postMessage.
//
// _pythonState: 'idle' | 'loading' | 'ready' | 'error'
let _pythonState = 'idle';
let _pythonError = '';
const _pythonLoadQueue = []; // resolvers waiting for load to finish
const _pythonCallbacks = {};
let _pythonCallId = 0;

window.addEventListener('message', (e) => {
  if (!e.data) return;
  if (e.data.type === 'PYODIDE_READY') {
    _pythonState = e.data.error ? 'error' : 'ready';
    _pythonError = e.data.error || '';
    _pythonLoadQueue.forEach(r => r());
    _pythonLoadQueue.length = 0;
    updatePythonUI();
  } else if (e.data.type === 'PYTHON_RESULT' || e.data.type === 'INSTALL_RESULT') {
    const cb = _pythonCallbacks[e.data.id];
    if (cb) { delete _pythonCallbacks[e.data.id]; cb(e.data.result); }
  } else if (e.data.type === 'LLM_QUERY') {
    // Python code called llm_query() — make a minimal sub-call to LM Studio
    // and return the result. This runs outside the main conversation history.
    const { id, text, question } = e.data;
    const sandbox = document.getElementById('pythonSandbox');
    llmQueryForPython(text, question)
      .then(result => sandbox.contentWindow.postMessage(
        { type: 'LLM_QUERY_RESULT', id, result }, '*'
      ))
      .catch(err => sandbox.contentWindow.postMessage(
        { type: 'LLM_QUERY_RESULT', id, error: err.message }, '*'
      ));
  }
});

function loadPythonRuntime() {
  if (_pythonState === 'loading' || _pythonState === 'ready') return;
  _pythonState = 'loading';
  updatePythonUI();
  document.getElementById('pythonSandbox').contentWindow.postMessage(
    { type: 'LOAD_PYODIDE' }, '*'
  );
}

async function testPythonRuntime() {
  const testBtn = document.getElementById('pythonTestBtn');
  const statusEl = document.getElementById('pythonStatus');
  testBtn.textContent = 'Testing…';
  testBtn.disabled = true;
  const result = await executePython(
    'import sys; print(f"Python {sys.version.split()[0]} — OK")'
  );
  testBtn.textContent = 'Test';
  testBtn.disabled = false;
  if (result.error) {
    statusEl.textContent = 'Test failed: ' + result.error;
    statusEl.style.color = '#e06c75';
  } else {
    statusEl.textContent = '\u2713 ' + (result.stdout || result.result || 'OK');
    statusEl.style.color = 'var(--accent)';
  }
}

function updatePythonUI() {
  const statusEl = document.getElementById('pythonStatus');
  const loadBtn = document.getElementById('pythonLoadBtn');
  const testBtn = document.getElementById('pythonTestBtn');
  if (!statusEl) return;
  switch (_pythonState) {
    case 'idle':
      statusEl.textContent = 'Not downloaded';
      statusEl.style.color = '';
      loadBtn.textContent = 'Download';
      loadBtn.disabled = false;
      loadBtn.style.display = '';
      testBtn.style.display = 'none';
      break;
    case 'loading':
      statusEl.textContent = 'Downloading… (~10 MB, one time)';
      statusEl.style.color = '';
      loadBtn.textContent = 'Downloading…';
      loadBtn.disabled = true;
      loadBtn.style.display = '';
      testBtn.style.display = 'none';
      break;
    case 'ready':
      statusEl.textContent = '\u2713 Ready';
      statusEl.style.color = 'var(--accent)';
      loadBtn.style.display = 'none';
      testBtn.style.display = '';
      testBtn.disabled = false;
      testBtn.textContent = 'Test';
      break;
    case 'error':
      statusEl.textContent = _pythonError ? `Error: ${_pythonError}` : 'Download failed — check connection';
      statusEl.style.color = '#e06c75';
      loadBtn.textContent = 'Retry';
      loadBtn.disabled = false;
      loadBtn.style.display = '';
      testBtn.style.display = 'none';
      break;
  }
}

async function installPythonPackage(pkg) {
  if (_pythonState === 'idle') {
    return { error: 'Python runtime not loaded. Open Settings and click "Download Python Runtime".' };
  }
  if (_pythonState === 'loading') {
    await new Promise(r => _pythonLoadQueue.push(r));
  }
  if (_pythonState !== 'ready') {
    return { error: 'Python runtime failed to load. Open Settings and try again.' };
  }
  const id = ++_pythonCallId;
  return new Promise(resolve => {
    _pythonCallbacks[id] = resolve;
    document.getElementById('pythonSandbox').contentWindow.postMessage(
      { type: 'INSTALL_PACKAGE', id, package: pkg }, '*'
    );
  });
}

async function executePython(code, data) {
  if (_pythonState === 'idle') {
    return { error: 'Python runtime not loaded. Open Settings and click "Download Python Runtime".' };
  }
  if (_pythonState === 'loading') {
    await new Promise(r => _pythonLoadQueue.push(r));
  }
  if (_pythonState !== 'ready') {
    return { error: 'Python runtime failed to load. Open Settings and try again.' };
  }
  const id = ++_pythonCallId;
  return new Promise(resolve => {
    _pythonCallbacks[id] = resolve;
    document.getElementById('pythonSandbox').contentWindow.postMessage(
      { type: 'RUN_PYTHON', id, code, data: data !== undefined ? data : null }, '*'
    );
  });
}

// ── llm_query sub-call ─────────────────────────────────────────────
// Called when Python code inside the sandbox invokes llm_query(text, question).
// Makes a minimal, stateless API call — no conversation history, no tools.
// Returns the model's answer as a plain string.
async function llmQueryForPython(text, question) {
  const prompt = `${question}\n\n---\n\n${text}`;
  const response = await fetch(`${settings.apiUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: settings.model,
      messages: [{ role: 'user', content: prompt }],
      temperature: settings.temperature,
      max_tokens: 1024,
      stream: false,
    }),
  });
  if (!response.ok) throw new Error(`API error ${response.status}`);
  const json = await response.json();
  return json.choices?.[0]?.message?.content || '(no response)';
}

// ── State ──────────────────────────────────────────────────────────
let settings = { ...DEFAULT_SETTINGS };
let conversation = []; // { role, content, tool_calls?, tool_call_id? }[]
let pageContext = null; // { title, url, text, selection }
let isStreaming = false;
let currentModel = '';
let agentMode = false;
let currentChatId = null;

// ── DOM refs ───────────────────────────────────────────────────────
const statusDot = document.getElementById('statusDot');
const modelLabel = document.getElementById('modelLabel');
const messages = document.getElementById('messages');
const emptyState = document.getElementById('emptyState');
const chatInput = document.getElementById('chatInput');
const sendBtn = document.getElementById('sendBtn');
const readPageBtn = document.getElementById('readPageBtn');
const clearBtn = document.getElementById('clearBtn');
const settingsBtn = document.getElementById('settingsBtn');
const agentBtn = document.getElementById('agentBtn');
const settingsPanel = document.getElementById('settingsPanel');
const contextBanner = document.getElementById('contextBanner');
const contextTitle = document.getElementById('contextTitle');
const contextDismiss = document.getElementById('contextDismiss');

// Settings fields
const apiUrlInput = document.getElementById('apiUrlInput');
const modelSelect = document.getElementById('modelSelect');
const tempInput = document.getElementById('tempInput');
const tempValue = document.getElementById('tempValue');
const maxTokensInput = document.getElementById('maxTokensInput');
const maxPageCharsInput = document.getElementById('maxPageCharsInput');
const toolResultLimitInput = document.getElementById('toolResultLimitInput');
const maxAgentIterInput = document.getElementById('maxAgentIterInput');
const contextPresetSelect = document.getElementById('contextPresetSelect');
const agentPresetSelect = document.getElementById('agentPresetSelect');
const systemPromptInput = document.getElementById('systemPromptInput');
const saveSettingsBtn = document.getElementById('saveSettingsBtn');
const closeSettingsBtn = document.getElementById('closeSettingsBtn');
const refreshModelsBtn = document.getElementById('refreshModelsBtn');
const pythonLoadBtn = document.getElementById('pythonLoadBtn');
const pythonTestBtn = document.getElementById('pythonTestBtn');
const historyBtn = document.getElementById('historyBtn');
const historyPanel = document.getElementById('historyPanel');
const historyList = document.getElementById('historyList');

// ── Init ───────────────────────────────────────────────────────────
async function init() {
  await loadSettings();
  await checkConnection();
  bindEvents();
  autoResizeInput();
  await checkPendingContext();
}

async function checkPendingContext() {
  const res = await sendMessage({ type: 'GET_PENDING_CONTEXT' });
  if (res.context) injectContext(res.context);
}

// Also check whenever the panel gains focus — covers the race where
// CONTEXT_AVAILABLE fires before the message listener is registered
window.addEventListener('focus', checkPendingContext);

async function loadSettings() {
  const res = await sendMessage({ type: 'GET_SETTINGS' });
  settings = { ...DEFAULT_SETTINGS, ...(res.settings || {}) };
  applySettingsToUI();
}

// ── Preset detection helpers ───────────────────────────────────────
const CONTEXT_PRESETS = {
  compact:  { maxPageChars: 20000,  toolResultLimit: 4000  },
  standard: { maxPageChars: 40000,  toolResultLimit: 8000  },
  extended: { maxPageChars: 100000, toolResultLimit: 20000 },
};
const AGENT_PRESETS = { focused: 5, balanced: 12, thorough: 25 };

function detectContextPreset(maxPageChars, toolResultLimit) {
  for (const [name, vals] of Object.entries(CONTEXT_PRESETS)) {
    if (vals.maxPageChars === maxPageChars && vals.toolResultLimit === toolResultLimit) return name;
  }
  return 'custom';
}

function detectAgentPreset(maxAgentIter) {
  for (const [name, val] of Object.entries(AGENT_PRESETS)) {
    if (val === maxAgentIter) return name;
  }
  return 'custom';
}

function applySettingsToUI() {
  apiUrlInput.value = settings.apiUrl;
  tempInput.value = settings.temperature;
  tempValue.textContent = settings.temperature;
  maxTokensInput.value = settings.maxTokens;
  maxPageCharsInput.value = settings.maxPageChars;
  toolResultLimitInput.value = settings.toolResultLimit;
  maxAgentIterInput.value = settings.maxAgentIter;
  systemPromptInput.value = settings.systemPrompt;
  contextPresetSelect.value = detectContextPreset(settings.maxPageChars, settings.toolResultLimit);
  agentPresetSelect.value = detectAgentPreset(settings.maxAgentIter);
}

// ── Connection & model check ───────────────────────────────────────
async function checkConnection() {
  setStatus('thinking');
  try {
    const res = await sendMessage({ type: 'GET_MODELS', apiUrl: settings.apiUrl });
    if (res.error) throw new Error(res.error);

    const models = res.models || [];
    populateModelSelect(models);

    currentModel = settings.model || models[0]?.id || '';
    modelSelect.value = currentModel;
    modelLabel.textContent = currentModel || 'no model loaded';
    setStatus(currentModel ? 'connected' : 'error');
  } catch (e) {
    setStatus('error');
    modelLabel.textContent = 'LM Studio offline';
    showError(`Cannot reach LM Studio at ${settings.apiUrl} — is it running?`);
  }
}

function populateModelSelect(models) {
  modelSelect.innerHTML = '';
  if (!models.length) {
    modelSelect.innerHTML = '<option value="">No models loaded</option>';
    return;
  }
  models.forEach(m => {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.id;
    modelSelect.appendChild(opt);
  });
}

function setStatus(state) {
  statusDot.className = `status-dot ${state}`;
}

// ── Events ─────────────────────────────────────────────────────────
function bindEvents() {
  chatInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!sendBtn.disabled) handleSend();
    }
  });

  chatInput.addEventListener('input', () => {
    updateSendBtn();
    autoResizeInput();
  });

  sendBtn.addEventListener('click', handleSend);
  readPageBtn.addEventListener('click', handleReadPage);

  clearBtn.addEventListener('click', async () => {
    await saveCurrentChat();
    currentChatId = null;
    conversation = [];
    pageContext = null;
    messages.innerHTML = '';
    messages.appendChild(emptyState);
    hideContextBanner();
    readPageBtn.classList.remove('active');
  });

  historyBtn.addEventListener('click', () => {
    if (historyPanel.classList.contains('open')) {
      closeHistoryPanel();
    } else {
      closeSettings();
      openHistoryPanel();
    }
  });

  historyList.addEventListener('click', (e) => {
    const deleteBtn = e.target.closest('.history-item-delete');
    if (deleteBtn) {
      e.stopPropagation();
      deleteChat(deleteBtn.dataset.id);
      return;
    }
    const item = e.target.closest('.history-item');
    if (item) loadChat(item.dataset.id);
  });

  settingsBtn.addEventListener('click', () => {
    settingsPanel.classList.contains('open') ? closeSettings() : openSettings();
  });

  agentBtn.addEventListener('click', () => {
    agentMode = !agentMode;
    agentBtn.classList.toggle('active', agentMode);
    agentBtn.title = agentMode ? 'Agent mode ON — click to disable' : 'Enable agent mode (tool use)';
    addSystemMessage(agentMode
      ? 'Agent mode enabled. The model can now use browser tools.'
      : 'Agent mode disabled.'
    );
  });

  closeSettingsBtn.addEventListener('click', closeSettings);

  pythonLoadBtn.addEventListener('click', loadPythonRuntime);
  pythonTestBtn.addEventListener('click', testPythonRuntime);

  saveSettingsBtn.addEventListener('click', async () => {
    settings.apiUrl = apiUrlInput.value.trim() || DEFAULT_SETTINGS.apiUrl;
    settings.temperature = parseFloat(tempInput.value);
    settings.maxTokens = parseInt(maxTokensInput.value) || 4096;
    settings.maxPageChars = parseInt(maxPageCharsInput.value) || DEFAULT_SETTINGS.maxPageChars;
    settings.toolResultLimit = parseInt(toolResultLimitInput.value) || DEFAULT_SETTINGS.toolResultLimit;
    settings.maxAgentIter = parseInt(maxAgentIterInput.value) || DEFAULT_SETTINGS.maxAgentIter;
    settings.systemPrompt = systemPromptInput.value.trim() || DEFAULT_SETTINGS.systemPrompt;
    settings.model = modelSelect.value;
    currentModel = settings.model;
    modelLabel.textContent = currentModel || 'no model';

    await sendMessage({ type: 'SAVE_SETTINGS', settings });
    closeSettings();
    addSystemMessage('Settings saved.');
    await checkConnection();
  });

  refreshModelsBtn.addEventListener('click', async () => {
    refreshModelsBtn.style.transform = 'rotate(360deg)';
    refreshModelsBtn.style.transition = 'transform 0.5s';
    setTimeout(() => { refreshModelsBtn.style.transform = ''; refreshModelsBtn.style.transition = ''; }, 500);
    const res = await sendMessage({ type: 'GET_MODELS', apiUrl: apiUrlInput.value || settings.apiUrl });
    if (!res.error) populateModelSelect(res.models || []);
  });

  tempInput.addEventListener('input', () => {
    tempValue.textContent = parseFloat(tempInput.value).toFixed(2);
  });

  // Context preset → update advanced fields (programmatic set, won't re-trigger 'input' listeners)
  contextPresetSelect.addEventListener('change', () => {
    const vals = CONTEXT_PRESETS[contextPresetSelect.value];
    if (vals) {
      maxPageCharsInput.value = vals.maxPageChars;
      toolResultLimitInput.value = vals.toolResultLimit;
    }
  });

  // Agent preset → update advanced field
  agentPresetSelect.addEventListener('change', () => {
    const val = AGENT_PRESETS[agentPresetSelect.value];
    if (val) maxAgentIterInput.value = val;
  });

  // Advanced inputs changed by user → switch preset to Custom
  [maxPageCharsInput, toolResultLimitInput].forEach(input => {
    input.addEventListener('input', () => { contextPresetSelect.value = 'custom'; });
  });
  maxAgentIterInput.addEventListener('input', () => { agentPresetSelect.value = 'custom'; });

  contextDismiss.addEventListener('click', () => {
    pageContext = null;
    hideContextBanner();
    readPageBtn.classList.remove('active');
    addSystemMessage('Page context cleared.');
  });

  // Copy-code button delegation (buttons are inside dynamically rendered markdown)
  messages.addEventListener('click', (e) => {
    const btn = e.target.closest('.copy-code-btn');
    if (!btn) return;
    const code = btn.closest('.code-block')?.querySelector('pre code');
    if (!code) return;
    navigator.clipboard.writeText(code.textContent || '').then(() => {
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = 'Copy'; }, 2000);
    }).catch(() => { });
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'SELECTION_CHANGED' && message.payload?.selection) {
      const { selection } = message.payload;
      if (selection.length < 800 && !chatInput.value.trim()) {
        chatInput.value = `"${selection}"\n\n`;
        updateSendBtn();
        autoResizeInput();
        chatInput.focus();
        chatInput.selectionStart = chatInput.selectionEnd = chatInput.value.length;
      }
    }

    if (message.type === 'CONTEXT_AVAILABLE') {
      sendMessage({ type: 'GET_PENDING_CONTEXT' }).then(res => {
        if (res.context) injectContext(res.context);
      });
    }
  });
}

function openSettings() {
  closeHistoryPanel();
  settingsPanel.classList.add('open');
  settingsBtn.classList.add('active');
  sendMessage({ type: 'GET_MODELS', apiUrl: settings.apiUrl }).then(res => {
    if (!res.error) { populateModelSelect(res.models || []); modelSelect.value = currentModel; }
  });
  updatePythonUI();
}

function closeSettings() {
  settingsPanel.classList.remove('open');
  settingsBtn.classList.remove('active');
}

// ── Read page ──────────────────────────────────────────────────────
async function handleReadPage() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return;

    const res = await sendMessage({ type: 'GET_PAGE_CONTENT', tabId: tab.id, maxChars: settings.maxPageChars });
    if (res.error || !res.content) {
      showError('Could not read page content. Try refreshing the tab.');
      return;
    }

    pageContext = res.content;
    const label = pageContext.selection
      ? `Selection: ${pageContext.selection.slice(0, 50)}…`
      : pageContext.title?.slice(0, 60) || pageContext.url;

    showContextBanner(label);
    readPageBtn.classList.add('active');
    addSystemMessage(`Page context loaded: "${pageContext.title || pageContext.url}"`);
  } catch (e) {
    showError(`Error reading page: ${e.message}`);
  }
}

function showContextBanner(label) {
  contextTitle.textContent = label;
  contextBanner.style.display = 'flex';
}

function hideContextBanner() {
  contextBanner.style.display = 'none';
}

// ── Chat entry point ───────────────────────────────────────────────
async function handleSend() {
  const input = chatInput.value.trim();
  if (!input || isStreaming) return;

  let userContent = input;
  if (pageContext) {
    const ctx = pageContext.selection
      ? `[SELECTED TEXT from ${pageContext.url}]:\n${pageContext.selection}`
      : `[PAGE CONTENT: "${pageContext.title}" — ${pageContext.url}]:\n${pageContext.text}`;
    userContent = `${ctx}\n\n---\n\n${input}`;
    pageContext = null;
    hideContextBanner();
    readPageBtn.classList.remove('active');
  }

  conversation.push({ role: 'user', content: userContent });
  addMessageToUI('user', input);

  chatInput.value = '';
  autoResizeInput();
  updateSendBtn();
  hideEmptyState();

  if (agentMode) {
    await runAgentLoop();
  } else {
    await streamResponse();
  }
}

// ── Context injection from right-click menu ────────────────────────
function injectContext(ctx) {
  hideEmptyState();

  if (ctx.type === 'selection') {
    if (ctx.text.length > 600) {
      // Long selection — store as page context so the full text is sent with the next message
      pageContext = {
        title: `Selection from ${ctx.title || ctx.url}`,
        url: ctx.url,
        text: ctx.text,
        selection: ctx.text,
      };
      const preview = ctx.text.slice(0, 60).replace(/\n/g, ' ');
      showContextBanner(`Selection: "${preview}…"`);
      readPageBtn.classList.add('active');
      addSystemMessage(`Selection loaded (${ctx.text.length.toLocaleString()} chars) — type your question below.`);
      chatInput.focus();
    } else {
      // Short selection — prefill input so user sees the quoted text
      chatInput.value = `"${ctx.text}"\n\n`;
      updateSendBtn();
      autoResizeInput();
      chatInput.focus();
      chatInput.selectionStart = chatInput.selectionEnd = chatInput.value.length;
      addSystemMessage(`Selection ready — type your question below.`);
    }

  } else if (ctx.type === 'element') {
    if (ctx.element) {
      const el = ctx.element;
      const label = `<${el.tag}${el.id ? '#' + el.id : ''}${el.classes ? '.' + el.classes.split(' ')[0] : ''}>`;

      // Store as page context so it gets prepended to the next message
      pageContext = {
        title: `Element ${label}`,
        url: ctx.url,
        text: formatElementContext(el),
        selection: ctx.selection || null,
      };
      showContextBanner(`Element: ${label}`);
      readPageBtn.classList.add('active');
      addSystemMessage(`Element captured: ${label} — type your question below.`);

    } else if (ctx.selection) {
      // Fallback to selection if element capture failed
      chatInput.value = `"${ctx.selection}"\n\n`;
      updateSendBtn();
      autoResizeInput();
      chatInput.focus();
      chatInput.selectionStart = chatInput.selectionEnd = chatInput.value.length;
    }
  }
}

function formatElementContext(el) {
  const lines = [];
  lines.push(`Tag: ${el.tag}`);
  if (el.id) lines.push(`ID: ${el.id}`);
  if (el.classes) lines.push(`Classes: ${el.classes}`);
  if (el.path) lines.push(`Path: ${el.path}`);

  const attrEntries = Object.entries(el.attrs || {});
  if (attrEntries.length) {
    lines.push('Attributes:');
    for (const [k, v] of attrEntries) lines.push(`  ${k}="${v}"`);
  }

  if (el.text) {
    lines.push('');
    lines.push('Text content:');
    lines.push(el.text);
  }

  lines.push('');
  lines.push('HTML:');
  lines.push(el.html);

  return lines.join('\n');
}

// ── Sidebar HTML renderer ─────────────────────────────────────────────

function renderHtmlInSidebar(html, title) {
  // Remove any previous sidebar HTML output block
  document.getElementById('sidebarHtmlOutput')?.remove();

  const container = document.createElement('div');
  container.id = 'sidebarHtmlOutput';
  container.style.cssText = [
    'margin: 8px 0',
    'border: 1px solid var(--border)',
    'border-radius: 8px',
    'overflow: hidden',
    'background: var(--bg-secondary)',
  ].join(';');

  const header = document.createElement('div');
  header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:6px 10px;background:var(--bg-tertiary);font-size:11px;color:var(--text-xs)';
  header.innerHTML = `
    <span>🖳 ${escapeHtml(title || 'Rendered Output')}</span>
    <button onclick="document.getElementById('sidebarHtmlOutput').remove()" style="background:none;border:none;cursor:pointer;color:var(--text-xs);font-size:13px">✕</button>
  `;

  const content = document.createElement('div');
  content.style.cssText = 'padding:10px;overflow:auto;max-height:400px;font-size:13px';
  content.innerHTML = html;

  container.appendChild(header);
  container.appendChild(content);
  messages.appendChild(container);
  scrollToBottom();
  return { ok: true, message: 'HTML rendered in sidebar.' };
}

// ── Simple streaming (no tools) ────────────────────────────────────
async function streamResponse() {
  isStreaming = true;
  setStatus('thinking');
  updateSendBtn();

  const apiMessages = [
    { role: 'system', content: settings.systemPrompt },
    ...conversation,
  ];

  const result = await doStreamChat(apiMessages, null);

  if (result.type === 'error') {
    conversation.pop();
    showError(`Streaming error: ${result.message}`);
    setStatus('error');
    modelLabel.textContent = 'request failed';
  } else {
    conversation.push({ role: 'assistant', content: result.content || '' });
    addActionButtons(result.container, result.content || '');
    await saveCurrentChat();
  }

  isStreaming = false;
  setStatus(currentModel ? 'connected' : 'error');
  updateSendBtn();
  scrollToBottom();
}

// ── Conversation pruning ───────────────────────────────────────────
// After several iterations, old large tool results bloat the context window
// without adding value (the model has already acted on them). This compresses
// tool_result entries older than `keepRounds` complete tool-call cycles down
// to a short stub, keeping only recent context intact.
// Data already piped to Python is safe to prune — it lives in Python globals.
function pruneOldToolResults(conv, keepRounds = 2, threshold = 3000) {
  // Walk backwards to find the start of the Nth-most-recent tool-call round
  let roundsFound = 0;
  let boundaryIdx = 0;
  for (let i = conv.length - 1; i >= 0; i--) {
    if (conv[i].role === 'assistant' && conv[i].tool_calls) {
      roundsFound++;
      if (roundsFound >= keepRounds) {
        boundaryIdx = i;
        break;
      }
    }
  }
  // Compress large tool results before the boundary in-place
  for (let i = 0; i < boundaryIdx; i++) {
    const msg = conv[i];
    if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > threshold) {
      const preview = msg.content.slice(0, 200);
      msg.content = `${preview}\n[...pruned ${msg.content.length - 200} chars — already processed]`;
    }
  }
}

// ── Agentic loop (with tools) ──────────────────────────────────────
async function runAgentLoop() {
  isStreaming = true;
  setStatus('thinking');
  updateSendBtn();

  let activeTabId = null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab?.id ?? null;
  } catch (_) { }

  const MAX_ITER = settings.maxAgentIter || DEFAULT_SETTINGS.maxAgentIter;
  const callSignatures = new Map(); // tool+args → call count, for loop detection
  let loopDetected = false;
  let gotFinalMessage = false;

  for (let i = 0; i < MAX_ITER; i++) {
    pruneOldToolResults(conversation);
    const apiMessages = [
      { role: 'system', content: buildAgentSystemPrompt() },
      ...conversation,
    ];

    const result = await doStreamChat(apiMessages, TOOL_DEFINITIONS);

    if (result.type === 'error') {
      showError(`Agent error: ${result.message}`);
      gotFinalMessage = true;
      break;
    }

    if (result.type === 'message') {
      conversation.push({ role: 'assistant', content: result.content });
      addActionButtons(result.container, result.content || '');
      await saveCurrentChat();
      gotFinalMessage = true;
      break;
    }

    if (result.type === 'tool_calls') {
      let pendingScreenshotDataUrl = null; // set when take_screenshot runs; injected as vision message after tool results

      // Ensure every tool call has a stable ID (some models omit them)
      const toolCalls = result.toolCalls.map((tc, idx) => ({
        ...tc,
        id: tc.id || `call_${Date.now()}_${idx}`,
      }));

      // Loop detection: same tool + same args called 3+ times = stuck
      for (const tc of toolCalls) {
        const sig = `${tc.function.name}::${tc.function.arguments}`;
        const count = (callSignatures.get(sig) || 0) + 1;
        callSignatures.set(sig, count);
        if (count >= 3) { loopDetected = true; break; }
      }
      if (loopDetected) break;

      conversation.push({
        role: 'assistant',
        // Normalize whitespace-only strings to null — some model templates
        // (e.g. Qwen3) reject a non-null content alongside tool_calls
        content: (result.textContent && result.textContent.trim()) ? result.textContent.trim() : null,
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls) {
        const { resultEl } = addToolCallUI(tc);

        let toolResult;
        try {
          // These tools run in the sidebar's browser context, not via the service worker
          if (tc.function.name === 'export_to_clipboard') {
            const clipArgs = parseArgs(tc.function.arguments);
            await navigator.clipboard.writeText(clipArgs.text || '');
            toolResult = { ok: true, message: 'Text copied to clipboard.' };
          } else if (tc.function.name === 'open_in_sidebar') {
            const sideArgs = parseArgs(tc.function.arguments);
            toolResult = renderHtmlInSidebar(sideArgs.html || '', sideArgs.title || '');
          } else if (tc.function.name === 'install_python_package') {
            const pkgArgs = parseArgs(tc.function.arguments);
            toolResult = await installPythonPackage(pkgArgs.package || '');
          } else if (tc.function.name === 'run_python') {
            const pyArgs = parseArgs(tc.function.arguments);
            toolResult = await executePython(pyArgs.code || '', pyArgs.data);
            // Help the model self-recover from missing packages
            if (toolResult && toolResult.error && toolResult.error.includes('ModuleNotFoundError')) {
              toolResult.error += '\n\nACTION REQUIRED: Call install_python_package with the missing package name, then call run_python again with the same code.';
            }
            // Auto-save printed output if save_as was specified
            if (pyArgs.save_as && toolResult && !toolResult.error) {
              const saveContent = (toolResult.stdout || toolResult.result || '').trim();
              if (saveContent) {
                const ext = pyArgs.save_as.split('.').pop().toLowerCase();
                const defaultMime = ext === 'csv' ? 'text/csv' : ext === 'json' ? 'application/json' : 'text/plain';
                const saveResult = await sendMessage({
                  type: 'TOOL_EXEC', tool: 'save_file',
                  args: { content: saveContent, filename: pyArgs.save_as, mimetype: pyArgs.mimetype || defaultMime },
                  tabId: activeTabId,
                });
                toolResult.download = saveResult;
              }
            }
          } else if (tc.function.name === 'pipe_dom_to_python') {
            const pdpArgs = parseArgs(tc.function.arguments);
            const limitVal = pdpArgs.limit === 0 ? 10000 : (pdpArgs.limit || 1000);
            // Fetch elements directly — data bypasses conversation entirely
            const domResult = await sendMessage({
              type: 'TOOL_EXEC',
              tool: 'query_dom',
              args: { selector: pdpArgs.selector, limit: limitVal },
              tabId: activeTabId,
              maxPageChars: settings.maxPageChars,
            });
            if (domResult && domResult.error) {
              toolResult = { error: domResult.error };
            } else {
              // Pipe element JSON directly into Python — never stored in conversation
              const jsonData = JSON.stringify(domResult.items || []);
              toolResult = await executePython(pdpArgs.code || 'import json; items=json.loads(data); print(len(items))', jsonData);
              if (toolResult && !toolResult.error) {
                toolResult.elements_total = domResult.total;
              }
              if (toolResult && toolResult.error && toolResult.error.includes('ModuleNotFoundError')) {
                toolResult.error += '\n\nACTION REQUIRED: Call install_python_package with the missing package name, then call pipe_dom_to_python again.';
              }
              // Auto-save printed output if save_as was specified
              if (pdpArgs.save_as && toolResult && !toolResult.error) {
                const saveContent = (toolResult.stdout || toolResult.result || '').trim();
                if (saveContent) {
                  const ext = pdpArgs.save_as.split('.').pop().toLowerCase();
                  const defaultMime = ext === 'csv' ? 'text/csv' : ext === 'json' ? 'application/json' : 'text/plain';
                  const saveResult = await sendMessage({
                    type: 'TOOL_EXEC', tool: 'save_file',
                    args: { content: saveContent, filename: pdpArgs.save_as, mimetype: pdpArgs.mimetype || defaultMime },
                    tabId: activeTabId,
                  });
                  toolResult.download = saveResult;
                }
              }
            }
          } else if (tc.function.name === 'run_python_on_html') {
            const pyhArgs = parseArgs(tc.function.arguments);
            // Fetch cleaned live DOM (scripts/styles/data-attrs stripped) — up to 1MB
            const htmlResult = await sendMessage({
              type: 'TOOL_EXEC',
              tool: 'get_clean_page_html',
              args: { selector: pyhArgs.selector || null },
              tabId: activeTabId,
              maxPageChars: 1000000,
            });
            if (htmlResult && htmlResult.error) {
              toolResult = { error: htmlResult.error };
            } else {
              toolResult = await executePython(pyhArgs.code || '', htmlResult.html || '');
              if (toolResult && toolResult.error && toolResult.error.includes('ModuleNotFoundError')) {
                toolResult.error += '\n\nACTION REQUIRED: Call install_python_package with the missing package name, then call run_python_on_html again with the same code.';
              }
              // Warn the agent when the HTML was truncated so it knows to use a selector
              if (htmlResult.truncated) {
                const kb = n => Math.round(n / 1000);
                const warning = `[HTML TRUNCATED: received ${kb(htmlResult.html.length)}k of ${kb(htmlResult.totalLength)}k chars. The page is larger than the 1MB limit. Call run_python_on_html again with a CSS selector (e.g. "main", "article", "#content") to target just the relevant section.]`;
                if (toolResult && !toolResult.error) {
                  toolResult.truncation_warning = warning;
                }
              }
            }
          } else if (tc.function.name === 'take_screenshot') {
            const shotResult = await sendMessage({
              type: 'TOOL_EXEC',
              tool: 'take_screenshot',
              args: {},
              tabId: activeTabId,
            });
            if (shotResult && shotResult.error) {
              toolResult = { error: shotResult.error };
            } else {
              pendingScreenshotDataUrl = shotResult.dataUrl;
              toolResult = { ok: true, message: 'Screenshot captured and sent for visual analysis.' };
            }
          } else {
            toolResult = await sendMessage({
              type: 'TOOL_EXEC',
              tool: tc.function.name,
              args: parseArgs(tc.function.arguments),
              tabId: activeTabId,
              maxPageChars: settings.maxPageChars,
            });
          }
        } catch (e) {
          toolResult = { error: e.message };
        }

        updateToolResultUI(resultEl, toolResult);

        // Show screenshot thumbnail inline in the tool call UI
        if (tc.function.name === 'take_screenshot' && pendingScreenshotDataUrl) {
          const img = document.createElement('img');
          img.src = pendingScreenshotDataUrl;
          img.style.cssText = 'max-width:100%;border-radius:4px;display:block;margin-top:6px';
          resultEl.appendChild(img);
          scrollToBottom();
        }

        const TOOL_RESULT_LIMIT = settings.toolResultLimit || DEFAULT_SETTINGS.toolResultLimit;
        const rawContent = (toolResult && toolResult.error)
          ? `Error: ${toolResult.error}`
          : typeof toolResult === 'string'
            ? toolResult
            : JSON.stringify(toolResult);
        const resultContent = rawContent.length > TOOL_RESULT_LIMIT
          ? rawContent.slice(0, TOOL_RESULT_LIMIT) + `\n… [truncated — ${rawContent.length} chars total]`
          : rawContent;

        conversation.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: resultContent,
        });
      }
      // If a screenshot was taken, inject it as a vision message so the model can see it
      if (pendingScreenshotDataUrl) {
        conversation.push({
          role: 'user',
          content: [
            { type: 'text', text: '[Screenshot of the current browser tab — analyze the visual content to answer the question]' },
            { type: 'image_url', image_url: { url: pendingScreenshotDataUrl } },
          ],
        });
        pendingScreenshotDataUrl = null;
      }

      // Continue loop for next model turn
    }
  }

  // Option C+D: if the loop ended without a final message, force one
  if (!gotFinalMessage) {
    const forceReason = loopDetected
      ? 'You appear to be repeating the same tool calls. Stop using tools and'
      : 'You have reached the step limit. Stop using tools and';
    const forcePrompt = `${forceReason} provide your complete final answer based on everything gathered so far.`;
    const forceMessages = [
      { role: 'system', content: buildAgentSystemPrompt() },
      ...conversation,
      { role: 'user', content: forcePrompt },
    ];

    const finalResult = await doStreamChat(forceMessages, []); // no tools = forced text response
    if (finalResult.type === 'message' && finalResult.content) {
      conversation.push({ role: 'user', content: forcePrompt });
      conversation.push({ role: 'assistant', content: finalResult.content });
      addActionButtons(finalResult.container, finalResult.content || '');
      await saveCurrentChat();
    } else {
      showError(loopDetected
        ? 'Agent stopped: repeated identical tool calls detected. Could not generate a final response.'
        : `Agent stopped: reached ${MAX_ITER}-step limit. Could not generate a final response.`);
    }
  }

  isStreaming = false;
  setStatus(currentModel ? 'connected' : 'error');
  updateSendBtn();
  scrollToBottom();
}

function buildAgentSystemPrompt() {
  return `${settings.systemPrompt}

You have access to browser tools. Use them proactively to complete tasks.

**Data pipeline rule — read this first:**
Never load raw data into the conversation to process it. Use tools as a pipeline: data flows from the page directly into Python, and only the final result (counts, summaries, file output) enters the conversation. Think like a Unix shell: querySelectorAll | python filter.py > output.csv

**Page Intelligence — start every page task here:**
- scan_page(query?) — Reconnaissance tool: returns page type, all sections/headings with indices and sizes, tables with column names, forms, and link count. Pass a query to get matching passages too. Always call this FIRST before reading any page — one call maps the whole page at low token cost.
- read_section(index) — Fetch a specific section by index from scan_page.
- read_table(index, filter?) — Fetch a specific table by index from scan_page. Optionally filter rows by keyword.
- search_page(query, context_lines?) — Text search across the page; returns matching passages with surrounding context.

**HTML Exploration & Extraction (primary pipeline for any substantial data):**
1. dom_outline(selector?, depth?) — Structural skeleton of the page or a subtree. Use for DOM analysis when scan_page is not granular enough.
2. query_dom(selector, limit=30) — Explore/count elements only. Max 30 results. Do NOT use for datasets.
3. pipe_dom_to_python(selector, code, limit?) — PIPELINE: feeds querySelectorAll results directly into Python as JSON (data never enters conversation). Use for any extraction, filtering, or transformation on DOM elements. In Python: import json; items = json.loads(data). Each item has: tag, href, text, id, classes, ariaLabel.
4. run_python_on_html(code, selector?) — PIPELINE: fetch the live rendered DOM, cleaned and passed into Python as the "data" variable. The primary tool for full-page extraction. Uses the real browser session — works on login-gated and JS-rendered pages. Supports up to 1MB; use selector to target a subtree on large pages.

**Page Interaction:**
- take_screenshot() — Capture a screenshot of the current tab for visual analysis (vision models only)
- click_element(selector) — Click a DOM element by CSS selector
- fill_form(selector, value) — Type into an input field
- scroll_page(direction, amount?) — Scroll the page
- read_current_page — Read the active tab's plain text (small pages only; prefer scan_page + run_python_on_html for extraction tasks)

**Navigation:**
- navigate_to(url) — Navigate the current tab to a URL and return its content. For multi-page extraction, use navigate_to then run_python_on_html — this uses the real browser session, preserving cookies and JS rendering. Do NOT use fetch_url for pages that require login or dynamic rendering.
- open_new_tab(url) — Open a URL in a new tab without leaving the current page
- list_open_tabs() — List all open tabs with IDs, titles, URLs
- switch_to_tab(tabId) — Switch to a specific tab

**Search & Fetch:**
- web_search(query) — Search DuckDuckGo, returns titles/URLs/snippets
- fetch_url(url) — Raw HTTP fetch of a URL (no browser session, no JS rendering). Use only for public APIs, plain-text files, or pages that do not require login or JavaScript.
- download_file(url, filename?) — Download a file from a URL to the user's downloads folder

**Scripting:**
- run_javascript(code) — Execute JS on the current page and return the result
- install_python_package(package) — Install a PyPI package into the Python session (e.g. "beautifulsoup4", "pandas"). Persists for the session.
- run_python(code, data?, save_as?, mimetype?) — Execute Python. Python globals persist across calls. Pass save_as="file.csv" to auto-save printed output as a download.
- pipe_dom_to_python(selector, code, limit?, save_as?, mimetype?) — Pipeline: DOM elements into Python.
- run_python_on_html(code, selector?) — Pipeline: live page HTML into Python.

**llm_query — recursive LLM calls from inside Python:**
Use these async functions inside any run_python call to process data too large for a single context window.
- await llm_query(text, question) — Send a chunk of text to the LLM with a question. Runs a fresh sub-call with no conversation history. Returns the answer as a string.
- await async_llm_query(chunks, question) — Same as llm_query but takes a list of text chunks and queries them all in parallel. Returns a list of answer strings.
Example pattern for large documents:
  pages = [page1_text, page2_text, page3_text]
  answers = await async_llm_query(pages, "Extract all product names and prices as CSV")
  combined = "\\n".join(answers)
  print(combined)

**Saving Python output — three patterns (pick one):**
1. BEST: Pass save_as="output.csv" directly to pipe_dom_to_python or run_python. Python prints the content and the file is saved automatically.
2. MANUAL: In a run_python call, print() the final content. Then call save_file(content=<stdout from tool result>, filename="output.csv"). Only use stdout — Python globals are not accessible outside Python.
3. CLIPBOARD: Call export_to_clipboard(text) if the user only needs to paste the result.

IMPORTANT Python recovery rule: If run_python or run_python_on_html returns a ModuleNotFoundError, immediately call install_python_package with the correct PyPI name, then retry.

**Notes (persistent across sessions):**
- save_note(key, value) — Save a note
- get_note(key) — Retrieve a note by key
- list_notes() — List all saved notes

**Output:**
- export_to_clipboard(text) — Copy text to the clipboard
- save_file(content, filename, mimetype?) — Save generated text (CSV, JSON, markdown, etc.) directly as a file download.
- open_in_sidebar(html, title?) — Render HTML content inside this sidebar

Think step by step. For any task involving page content, start with scan_page. For extraction, use run_python_on_html or pipe_dom_to_python so data flows into Python rather than the conversation. For large multi-page tasks, navigate_to each page then run_python_on_html — and use llm_query inside Python to process chunks that exceed context. After enough information, provide a complete response.`;
}

function parseArgs(argsStr) {
  try { return JSON.parse(argsStr || '{}'); } catch { return {}; }
}

// ── Core streaming primitive ───────────────────────────────────────
// Returns: { type: 'message', content } | { type: 'tool_calls', toolCalls, textContent } | { type: 'error', message }
async function doStreamChat(apiMessages, toolDefs) {
  const { container, contentEl } = addMessageToUI('assistant', '');
  const thinkingEl = document.createElement('div');
  thinkingEl.className = 'thinking-indicator';
  thinkingEl.innerHTML = '<span></span><span></span><span></span>';
  contentEl.appendChild(thinkingEl);

  let fullText = '';
  const toolCallsMap = {}; // index → { id, type, function: { name, arguments } }
  let firstToken = true;
  let finishReason = null;

  // Thinking / reasoning block state
  let thinkText = '';
  let inThinkTag = false;     // inside <think>...</think> in content stream
  let thinkDetails = null;    // <details> element
  let thinkContentEl = null;  // element where thinking text streams into

  function ensureThinkBlock() {
    if (thinkDetails) return;
    thinkDetails = document.createElement('details');
    thinkDetails.className = 'think-block';
    thinkDetails.setAttribute('open', '');
    thinkDetails.innerHTML =
      '<summary><span class="think-chevron"></span><span class="think-label">thinking…</span></summary>' +
      '<div class="think-content"></div>';
    thinkContentEl = thinkDetails.querySelector('.think-content');
    container.insertBefore(thinkDetails, contentEl);
    if (firstToken) { thinkingEl.remove(); firstToken = false; }
  }

  function closeThinkBlock() {
    if (!thinkDetails) return;
    thinkDetails.removeAttribute('open');
    thinkDetails.querySelector('.think-label').textContent = 'thought for a moment';
  }

  const body = {
    model: currentModel || 'local-model',
    messages: apiMessages,
    temperature: settings.temperature,
    max_tokens: settings.maxTokens,
    stream: true,
  };
  if (toolDefs && toolDefs.length > 0) {
    // Strip empty `required: []` arrays — some LM Studio backends reject them
    body.tools = toolDefs.map(t => {
      const params = t.function?.parameters;
      if (params && Array.isArray(params.required) && params.required.length === 0) {
        const { required, ...rest } = params;
        return { ...t, function: { ...t.function, parameters: rest } };
      }
      return t;
    });
    body.tool_choice = 'auto';
  }

  try {
    const response = await fetch(`${settings.apiUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errText = await response.text();
      const isHtmlError = errText.trimStart().startsWith('<');
      const detail = isHtmlError
        ? ' — LM Studio returned a server error (check its console for details)'
        : errText ? ` — ${errText.slice(0, 300)}` : '';
      throw new Error(`${response.status}${detail}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === 'data: [DONE]') continue;
        if (!trimmed.startsWith('data: ')) continue;

        try {
          const json = JSON.parse(trimmed.slice(6));
          const choice = json.choices?.[0];
          const delta = choice?.delta;

          if (choice?.finish_reason) finishReason = choice.finish_reason;

          // reasoning_content field (DeepSeek, QwQ, etc.)
          if (delta?.reasoning_content) {
            ensureThinkBlock();
            thinkText += delta.reasoning_content;
            thinkContentEl.textContent = thinkText;
            scrollToBottom();
          }

          if (delta?.content) {
            let chunk = delta.content;

            // <think> tag handling (Qwen-style models that embed thinking in content)
            if (!inThinkTag && chunk.includes('<think>')) {
              inThinkTag = true;
              const parts = chunk.split('<think>');
              if (parts[0]) {
                if (firstToken) { thinkingEl.remove(); firstToken = false; }
                fullText += parts[0];
                contentEl.innerHTML = renderMarkdown(fullText);
              }
              chunk = parts[1] || '';
              ensureThinkBlock();
            }

            if (inThinkTag) {
              if (chunk.includes('</think>')) {
                inThinkTag = false;
                const parts = chunk.split('</think>');
                thinkText += parts[0];
                thinkContentEl.textContent = thinkText;
                closeThinkBlock();
                chunk = parts[1] || '';
              } else {
                thinkText += chunk;
                thinkContentEl.textContent = thinkText;
                scrollToBottom();
                chunk = '';
              }
            }

            if (chunk) {
              if (firstToken) { thinkingEl.remove(); firstToken = false; }
              fullText += chunk;
              contentEl.innerHTML = renderMarkdown(fullText);
              scrollToBottom();
            }
          }

          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              if (!toolCallsMap[idx]) {
                toolCallsMap[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } };
              }
              if (tc.id) toolCallsMap[idx].id = tc.id;
              if (tc.function?.name) toolCallsMap[idx].function.name += tc.function.name;
              if (tc.function?.arguments) toolCallsMap[idx].function.arguments += tc.function.arguments;
            }
            if (firstToken) { thinkingEl.remove(); firstToken = false; }
          }
        } catch { /* ignore parse errors */ }
      }
    }

    if (firstToken) thinkingEl.remove();
    closeThinkBlock();

    const hasTools = Object.keys(toolCallsMap).length > 0;
    if (finishReason === 'tool_calls' || hasTools) {
      // Tool call response — hide empty bubble if no text
      if (!fullText) {
        container.style.display = 'none';
      } else {
        contentEl.innerHTML = renderMarkdown(fullText);
      }
      return { type: 'tool_calls', toolCalls: Object.values(toolCallsMap), textContent: fullText || null, container };
    }

    if (!fullText) {
      contentEl.innerHTML = '<em style="color:var(--text-xs)">No response.</em>';
    } else {
      contentEl.innerHTML = renderMarkdown(fullText);
    }
    return { type: 'message', content: fullText, container };

  } catch (e) {
    if (firstToken) thinkingEl.remove();
    contentEl.innerHTML = '';
    container.remove();
    return { type: 'error', message: e.message };
  }
}

// ── Tool call UI ───────────────────────────────────────────────────
function addToolCallUI(toolCall) {
  const name = toolCall.function.name;
  const args = parseArgs(toolCall.function.arguments);
  const argsPreview = Object.entries(args)
    .map(([k, v]) => `${k}=${JSON.stringify(v).slice(0, 50)}`)
    .join(', ');

  const div = document.createElement('div');
  div.className = 'tool-call';
  div.dataset.state = 'running';
  div.innerHTML = `
    <div class="tool-call-header">
      <span class="tool-icon">⚙</span>
      <span class="tool-name">${escapeHtml(name)}</span>
      <span class="tool-args">${escapeHtml(argsPreview)}</span>
      <span class="tool-chevron">▸</span>
    </div>
    <div class="tool-result-wrap" style="display:none">
      <div class="tool-result">
        <div class="thinking-indicator"><span></span><span></span><span></span></div>
      </div>
    </div>
  `;

  // Toggle collapse on header click
  const header = div.querySelector('.tool-call-header');
  const wrap = div.querySelector('.tool-result-wrap');
  const chevron = div.querySelector('.tool-chevron');
  header.addEventListener('click', () => {
    const collapsed = wrap.style.display === 'none';
    wrap.style.display = collapsed ? '' : 'none';
    chevron.textContent = collapsed ? '▾' : '▸';
  });

  messages.appendChild(div);
  scrollToBottom();

  return { div, resultEl: div.querySelector('.tool-result') };
}

function updateToolResultUI(resultEl, result) {
  const toolCallDiv = resultEl.closest('.tool-call');
  if (toolCallDiv) delete toolCallDiv.dataset.state;

  if (result && result.error) {
    resultEl.innerHTML = `<span class="tool-result-error">✕ ${escapeHtml(String(result.error))}</span>`;
  } else {
    const raw = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    const preview = raw.slice(0, 300) + (raw.length > 300 ? '\n…' : '');
    resultEl.innerHTML = `<span class="tool-result-text">${escapeHtml(preview)}</span>`;
  }
  scrollToBottom();
}

// ── Action buttons (Copy / Retry) ─────────────────────────────────
function addActionButtons(container, rawText) {
  if (!container) return;

  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  // Copy
  const copyBtn = document.createElement('button');
  copyBtn.className = 'action-btn';
  copyBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span>Copy</span>`;
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(rawText);
      copyBtn.querySelector('span').textContent = 'Copied!';
      setTimeout(() => { copyBtn.querySelector('span').textContent = 'Copy'; }, 2000);
    } catch { }
  });

  // Retry
  const retryBtn = document.createElement('button');
  retryBtn.className = 'action-btn';
  retryBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 .49-4.91"/></svg><span>Retry</span>`;
  retryBtn.addEventListener('click', () => { if (!isStreaming) retryLastTurn(); });

  actions.appendChild(copyBtn);
  actions.appendChild(retryBtn);
  container.appendChild(actions);
}

function retryLastTurn() {
  // Find the last user message in conversation
  let lastUserIdx = -1;
  for (let i = conversation.length - 1; i >= 0; i--) {
    if (conversation[i].role === 'user') { lastUserIdx = i; break; }
  }
  if (lastUserIdx === -1) return;

  // Trim conversation: keep up to and including that user message
  conversation.splice(lastUserIdx + 1);

  // Trim DOM: remove everything rendered after the last .message.user element
  // (covers assistant bubbles, tool-call cards, action buttons, errors)
  const userMsgs = messages.querySelectorAll('.message.user');
  const lastUserEl = userMsgs[userMsgs.length - 1];
  if (lastUserEl) {
    while (lastUserEl.nextSibling) lastUserEl.nextSibling.remove();
  }

  if (agentMode) runAgentLoop();
  else streamResponse();
}

// ── Markdown renderer ──────────────────────────────────────────────
function renderMarkdown(text) {
  // If the entire response is a bare JSON value, wrap it so our renderer prettifies it
  const trimmed = text.trim();
  if (looksLikeJson(trimmed)) {
    try {
      JSON.parse(trimmed); // validate
      text = '```json\n' + trimmed + '\n```';
    } catch { }
  }

  try {
    return `<div class="msg-content">${marked.parse(text)}</div>`;
  } catch {
    return `<div class="msg-content"><p>${escapeHtml(text)}</p></div>`;
  }
}

// ── UI helpers ─────────────────────────────────────────────────────
function addMessageToUI(role, content) {
  hideEmptyState();

  const container = document.createElement('div');
  container.className = `message ${role}`;

  const meta = document.createElement('div');
  meta.className = 'msg-meta';

  const roleLabel = document.createElement('span');
  roleLabel.className = 'msg-role';
  roleLabel.textContent = role === 'user' ? 'You' : role === 'system' ? 'System' : 'Assistant';

  const time = document.createElement('span');
  time.className = 'msg-time';
  time.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  meta.appendChild(roleLabel);
  meta.appendChild(time);

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';

  const contentEl = document.createElement('div');
  if (role === 'assistant') {
    contentEl.className = 'msg-content';
    if (content) contentEl.innerHTML = renderMarkdown(content);
  } else {
    contentEl.textContent = content;
  }

  bubble.appendChild(contentEl);
  container.appendChild(meta);
  container.appendChild(bubble);
  messages.appendChild(container);

  scrollToBottom();
  return { container, contentEl };
}

function addSystemMessage(text) {
  const div = document.createElement('div');
  div.className = 'message system';
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.textContent = text;
  div.appendChild(bubble);
  messages.appendChild(div);
  scrollToBottom();
}

function showError(text) {
  const div = document.createElement('div');
  div.className = 'msg-error';
  div.textContent = text;
  messages.appendChild(div);
  scrollToBottom();
}

function hideEmptyState() {
  if (emptyState.parentNode) emptyState.remove();
}

function scrollToBottom() {
  messages.scrollTop = messages.scrollHeight;
}

function updateSendBtn() {
  sendBtn.disabled = !chatInput.value.trim() || isStreaming;
}

function autoResizeInput() {
  chatInput.style.height = 'auto';
  chatInput.style.height = Math.min(chatInput.scrollHeight, 120) + 'px';
}

// ── Chat history helpers ────────────────────────────────────────────
function newChatId() {
  return 'chat_' + Date.now();
}

function getChatTitle(conv) {
  const first = conv.find(m => m.role === 'user');
  if (!first) return 'Untitled conversation';
  let text = typeof first.content === 'string' ? first.content : '';
  // Strip prepended page context (separated by \n\n---\n\n)
  const sepIdx = text.indexOf('\n\n---\n\n');
  if (sepIdx >= 0) text = text.slice(sepIdx + 7).trim();
  return text.slice(0, 60) || 'Untitled conversation';
}

function relativeDate(iso) {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

async function saveCurrentChat() {
  if (!conversation.some(m => m.role === 'user')) return;
  if (!currentChatId) currentChatId = newChatId();

  const result = await chrome.storage.local.get('chatHistory');
  let chatHistory = result.chatHistory || [];

  const idx = chatHistory.findIndex(c => c.id === currentChatId);
  const chatEntry = {
    id: currentChatId,
    title: getChatTitle(conversation),
    createdAt: idx >= 0 ? chatHistory[idx].createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messages: conversation,
    model: currentModel,
  };

  if (idx >= 0) {
    chatHistory[idx] = chatEntry;
  } else {
    chatHistory.unshift(chatEntry);
    if (chatHistory.length > 50) chatHistory = chatHistory.slice(0, 50);
  }

  await chrome.storage.local.set({ chatHistory });
}

function renderConversation() {
  messages.innerHTML = '';
  messages.appendChild(emptyState);

  for (const msg of conversation) {
    if (msg.role === 'system') continue;
    if (msg.role === 'tool') continue;
    if (msg.role === 'assistant' && !msg.content && msg.tool_calls?.length) continue;

    if (msg.role === 'user') {
      addMessageToUI('user', msg.content);
    } else if (msg.role === 'assistant' && msg.content) {
      const { container, contentEl } = addMessageToUI('assistant', '');
      contentEl.innerHTML = renderMarkdown(msg.content);
      addActionButtons(container, msg.content);
    }
  }
}

async function renderHistoryPanel() {
  const result = await chrome.storage.local.get('chatHistory');
  const chatHistory = result.chatHistory || [];

  if (!chatHistory.length) {
    historyList.innerHTML = '<div class="history-empty">No saved conversations</div>';
    return;
  }

  historyList.innerHTML = '';
  for (const chat of chatHistory) {
    const item = document.createElement('div');
    item.className = 'history-item';
    item.dataset.id = chat.id;
    item.innerHTML = `
      <div class="history-item-main">
        <div class="history-item-title">${escapeHtml(chat.title)}</div>
        <div class="history-item-date">${relativeDate(chat.updatedAt)}</div>
      </div>
      <button class="history-item-delete" data-id="${escapeHtml(chat.id)}" title="Delete">×</button>
    `;
    historyList.appendChild(item);
  }
}

function openHistoryPanel() {
  historyPanel.classList.add('open');
  historyBtn.classList.add('active');
  renderHistoryPanel();
}

function closeHistoryPanel() {
  historyPanel.classList.remove('open');
  historyBtn.classList.remove('active');
}

async function deleteChat(id) {
  const result = await chrome.storage.local.get('chatHistory');
  let chatHistory = (result.chatHistory || []).filter(c => c.id !== id);
  await chrome.storage.local.set({ chatHistory });
  if (currentChatId === id) currentChatId = null;
  renderHistoryPanel();
}

async function loadChat(id) {
  await saveCurrentChat();

  const result = await chrome.storage.local.get('chatHistory');
  const chatHistory = result.chatHistory || [];
  const chat = chatHistory.find(c => c.id === id);
  if (!chat) return;

  conversation = chat.messages;
  currentChatId = chat.id;
  if (chat.model) currentModel = chat.model;

  renderConversation();
  closeHistoryPanel();
}

// ── Message helper ─────────────────────────────────────────────────
function sendMessage(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ error: chrome.runtime.lastError.message });
      } else {
        resolve(response || {});
      }
    });
  });
}

// ── Boot ───────────────────────────────────────────────────────────
init();

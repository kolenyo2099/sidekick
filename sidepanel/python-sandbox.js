// python-sandbox.js — runs inside a sandboxed extension iframe.
// pyodide.js is loaded via <script> tag (allowed by the sandbox CSP in manifest.json).
// Python is only loaded when the parent sends LOAD_PYODIDE — not on startup.

const PYODIDE_BASE = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';

let pyodide = null;
let micropip = null;
let loading = false;
const installedPackages = new Set();

// ── llm_query bridge ────────────────────────────────────────────────
// Allows Python code to call back into the LLM from within a run_python
// execution. Each call opens a Promise that resolves when the parent
// sidepanel responds with LLM_QUERY_RESULT.
let _llmQueryId = 0;
const _llmQueryCallbacks = {};

async function loadPyodideRuntime() {
  if (loading || pyodide) return;
  loading = true;
  try {
    pyodide = await loadPyodide({ indexURL: PYODIDE_BASE });
    // Pre-load micropip so the agent can install packages without an extra step.
    await pyodide.loadPackage('micropip');
    micropip = pyodide.pyimport('micropip');
    installedPackages.add('micropip');
    injectLlmQuery();
    window.parent.postMessage({ type: 'PYODIDE_READY' }, '*');
  } catch (err) {
    loading = false;
    window.parent.postMessage({ type: 'PYODIDE_READY', error: err.message }, '*');
  }
}

function injectLlmQuery() {
  // Expose a JS async function that Python can await.
  // _js_llm_query(text, question) → Promise<string>
  const jsLlmQuery = (text, question) => {
    const id = ++_llmQueryId;
    return new Promise((resolve, reject) => {
      _llmQueryCallbacks[id] = { resolve, reject };
      window.parent.postMessage(
        { type: 'LLM_QUERY', id, text: String(text), question: String(question) },
        '*'
      );
    });
  };
  pyodide.globals.set('_js_llm_query', jsLlmQuery);

  // Define llm_query and async_llm_query in Python globals.
  // Python has no backticks so this template literal is safe.
  pyodide.runPython(`
async def llm_query(text, question="Summarize the key information"):
    """Query the LLM about a chunk of text. Runs a fresh sub-call
    (no conversation history). Returns the answer as a string.
    Always await this function: result = await llm_query(chunk, question)"""
    result = await _js_llm_query(str(text), str(question))
    return str(result)

async def async_llm_query(chunks, question="Summarize the key information"):
    """Query the LLM on multiple text chunks in parallel.
    chunks: list of strings. Returns a list of answer strings.
    Always await: answers = await async_llm_query(chunks, question)"""
    import asyncio
    tasks = [llm_query(str(c), str(question)) for c in chunks]
    return list(await asyncio.gather(*tasks))
`);
}

window.addEventListener('message', async (e) => {
  if (!e.data) return;

  // ── LLM sub-query result (response from parent to a llm_query() call) ──
  if (e.data.type === 'LLM_QUERY_RESULT') {
    const cb = _llmQueryCallbacks[e.data.id];
    if (cb) {
      delete _llmQueryCallbacks[e.data.id];
      if (e.data.error) cb.reject(new Error(e.data.error));
      else cb.resolve(e.data.result);
    }
    return;
  }

  // ── Load runtime ────────────────────────────────────────────────
  if (e.data.type === 'LOAD_PYODIDE') {
    loadPyodideRuntime();
    return;
  }

  // ── Install package ─────────────────────────────────────────────
  if (e.data.type === 'INSTALL_PACKAGE') {
    const { id, package: pkg } = e.data;
    if (!pyodide || !micropip) {
      window.parent.postMessage({
        type: 'INSTALL_RESULT', id,
        result: { error: 'Python runtime not ready.' },
      }, '*');
      return;
    }
    // Skip if already installed this session.
    if (installedPackages.has(pkg)) {
      window.parent.postMessage({
        type: 'INSTALL_RESULT', id,
        result: { ok: true, message: `${pkg} already installed.` },
      }, '*');
      return;
    }
    try {
      await micropip.install(pkg);
      installedPackages.add(pkg);
      window.parent.postMessage({
        type: 'INSTALL_RESULT', id,
        result: { ok: true, message: `Installed ${pkg}.` },
      }, '*');
    } catch (err) {
      window.parent.postMessage({
        type: 'INSTALL_RESULT', id,
        result: { error: err.message },
      }, '*');
    }
    return;
  }

  // ── Run Python ──────────────────────────────────────────────────
  if (e.data.type === 'RUN_PYTHON') {
    const { id, code, data } = e.data;
    if (!pyodide) {
      window.parent.postMessage({
        type: 'PYTHON_RESULT', id,
        result: { error: 'Python runtime not ready. Open Settings and click "Download Python Runtime".' },
      }, '*');
      return;
    }

    let stdout = '';
    let stderr = '';
    pyodide.setStdout({ batched: t => { stdout += t + '\n'; } });
    pyodide.setStderr({ batched: t => { stderr += t + '\n'; } });
    pyodide.globals.set('data', data !== undefined ? data : null);

    try {
      const raw = await pyodide.runPythonAsync(code);
      const out = {};
      if (stdout.trim()) out.stdout = stdout.trim();
      if (stderr.trim()) out.stderr = stderr.trim();
      if (raw !== undefined && raw !== null) {
        out.result = typeof raw.toJs === 'function' ? String(raw.toJs()) : String(raw);
      }
      if (!out.stdout && !out.result) out.result = '(no output)';
      window.parent.postMessage({ type: 'PYTHON_RESULT', id, result: out }, '*');
    } catch (err) {
      const out = { error: err.message };
      if (stdout.trim()) out.stdout = stdout.trim();
      if (stderr.trim()) out.stderr = stderr.trim();
      window.parent.postMessage({ type: 'PYTHON_RESULT', id, result: out }, '*');
    }
  }
});

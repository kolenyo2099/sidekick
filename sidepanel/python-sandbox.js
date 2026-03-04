// python-sandbox.js — runs inside a sandboxed extension iframe.
// pyodide.js is loaded via <script> tag (allowed by the sandbox CSP in manifest.json).
// Python is only loaded when the parent sends LOAD_PYODIDE — not on startup.

const PYODIDE_BASE = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';

let pyodide = null;
let micropip = null;
let loading = false;
const installedPackages = new Set();

async function loadPyodideRuntime() {
  if (loading || pyodide) return;
  loading = true;
  try {
    pyodide = await loadPyodide({ indexURL: PYODIDE_BASE });
    // Pre-load micropip so the agent can install packages without an extra step.
    await pyodide.loadPackage('micropip');
    micropip = pyodide.pyimport('micropip');
    installedPackages.add('micropip');
    window.parent.postMessage({ type: 'PYODIDE_READY' }, '*');
  } catch (err) {
    loading = false;
    window.parent.postMessage({ type: 'PYODIDE_READY', error: err.message }, '*');
  }
}

window.addEventListener('message', async (e) => {
  if (!e.data) return;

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

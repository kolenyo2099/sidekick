# LMStudio Sidebar — Chrome Extension

A Claude-for-Chrome style browser sidebar that connects to your local [LM Studio](https://lmstudio.ai) instance. Fully private — no data leaves your machine.

---

## Features

### Chat
- **Streaming responses** via LM Studio's OpenAI-compatible API (SSE)
- **Multi-turn conversation** with full history
- **Markdown rendering** — GFM tables, nested lists, blockquotes, strikethrough, and more via [marked.js](https://marked.js.org)
- **Syntax-highlighted code blocks** — 35+ languages via [highlight.js](https://highlightjs.org), with a per-block Copy button
- **JSON auto-prettification** — bare JSON responses and ` ```json ``` ` blocks are formatted and highlighted automatically
- **Copy / Retry buttons** on every response — appear on hover

### Context
- **Read current page** — extracts readable text and injects it as context for your next message
- **Right-click → Send selection** — highlight any text, right-click, send it straight to the sidebar
- **Right-click → Inspect element** — captures the element's tag, attributes, CSS path, text content, and HTML (like DevTools inspect, but for the LLM)
- **Selection auto-quote** — highlighting text on any page pre-fills the input with it quoted

### Agent mode
- Toggle the **robot icon** (⚙) in the header to enable agent mode
- The model can autonomously call browser tools to complete multi-step tasks:

| Tool | What it does |
|------|-------------|
| `read_current_page` | Reads the active tab's content |
| `fetch_url(url)` | Fetches and reads any URL without navigating away |
| `web_search(query)` | Searches DuckDuckGo, returns titles + URLs + snippets |
| `navigate_to(url)` | Navigates the browser to a URL and returns the page content |
| `run_javascript(code)` | Executes JS on the current page and returns the result |
| `get_links(filter?)` | Gets all hyperlinks from the current page |

- Each tool call is shown inline as a collapsible card with its result
- The loop runs up to 10 iterations; the model stops when it has enough information to answer

### Configuration
- **API URL**, **model**, **temperature**, **max tokens**, **system prompt** — all saved to `chrome.storage.sync`
- **Max page characters** — controls how much of a page is sent as context (default: 40,000 chars ≈ 10k tokens). Raise this for models with large context windows

---

## Installation

### 1. Start LM Studio

1. Open LM Studio
2. Load a model
3. Go to the **Local Server** tab → click **Start Server**
4. Default URL: `http://localhost:1234/v1`

**For agent mode**, load a model with function-calling / tool-use support. Good options:
- Qwen 2.5 (any size)
- Llama 3.1 / 3.2
- Mistral Nemo
- Hermes 2 / 3

### 2. Load the extension

1. Open Chrome → `chrome://extensions`
2. Enable **Developer mode** (top right toggle)
3. Click **Load unpacked**
4. Select the `lmstudio-chrome/` folder

> **Note:** After loading for the first time, the right-click context menu items are registered automatically. If they don't appear, remove the extension and reload it once.

### 3. Open the sidebar

Click the extension icon in the toolbar. The sidebar opens and auto-detects your running model.

---

## Usage

| Action | How |
|--------|-----|
| Send message | Type + **Enter** |
| New line in input | **Shift + Enter** |
| Read current page | Click the 📄 icon in the header |
| Send selection to LM | Highlight text → right-click → **Send selection to LM Studio** |
| Inspect an element | Right-click any element → **Inspect element with LM Studio** |
| Enable agent mode | Click the robot icon in the header (turns gold when active) |
| Copy a response | Hover the message → **Copy** |
| Retry a response | Hover the message → **Retry** |
| Copy a code block | Click **Copy** in the top-right corner of the block |
| Clear conversation | Click the 🗑 icon |
| Change model / settings | Click the ⚙ icon |

---

## Settings

| Setting | Description | Default |
|---------|-------------|---------|
| API URL | LM Studio server address | `http://localhost:1234/v1` |
| Model | Selected from live list of loaded models | — |
| Temperature | 0.0 (deterministic) → 2.0 (creative) | 0.7 |
| Max tokens | Maximum response length | 4096 |
| Max page characters | How much page text to send as context | 40,000 |
| System prompt | Fully customizable instruction for the model | Research assistant |

---

## Tips for OSINT / investigative work

Customize the system prompt for your workflow. Examples:

```
# Entity extraction
You are an OSINT analyst. When given text, extract and list:
- People (name, role, affiliation)
- Organizations
- Locations (with coordinates if determinable)
- Dates and events
- URLs and digital identifiers
Format as structured lists. Flag anything requiring verification.
```

```
# Geolocation
You are a geolocation specialist. Analyze images and text for:
- Visible landmarks, signs, architecture
- Sun angle / shadows for time estimation
- Vegetation, terrain type
- Language, script on signs
Reason step by step. State confidence levels.
```

In agent mode, you can ask things like:
- *"Search for recent news about [topic] and summarize the top 3 results"*
- *"Read this page and find all external links pointing to government domains"*
- *"What JavaScript frameworks are loaded on this page?"*

---

## Caveats

- Content scripts cannot run on `chrome://` pages, PDFs, or the Chrome Web Store
- Agent mode requires a model with tool-use / function-calling support
- Streaming requires LM Studio 0.2.x+ with SSE support
- Very long pages + long conversations may approach your model's context limit — raise **Max page characters** only as high as your model's context window comfortably allows

## Privacy

All requests go to `localhost`. No telemetry, no external API calls. Settings are stored locally via `chrome.storage.sync`. The only outbound request is the `web_search` tool, which queries `html.duckduckgo.com` — only when explicitly invoked by the model in agent mode.

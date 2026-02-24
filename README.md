# GitHub Copilot Chat Reader

![logo](assets/github-copilot-chats-reader-logo.jpg)

Welcome to the little app that makes your past GitHub Copilot conversations feel like a curated museum of code brilliance. Fast, focused, and fun — browse, search, and relive assistant-assisted moments!

## Why this rules / main features
- ✨ See your chats instantly: LOAD and view parsed Copilot chat sessions with titles, timestamps, and nicely formatted messages — code blocks and all!
- 🔎 Powerful search: search across all chats or inside a single chat — plain-text and regex supported. Find that one snippet or that perfect prompt in seconds!
- 👀 Clean viewer: syntax-like formatting in messages, inline code, and pre blocks make code easy to read.
- ⚡ Incremental updates: when the watcher is running, only changed files are fetched and merged — no annoying full refreshes, less flicker, and smooth scrolling!
- 🧹 Smart dedupe: appends new assistant/user messages and skips accidental duplicates.

## Screenshots — see it in action!
- See the full list of chats — quick and clear. Love at first sight!

![See chats](assets/see-chats.png)
- Search across chats — find titles, messages, or projects instantly. Boom — results!

![Search chats](assets/search-chats.png)
- Search inside a chat — highlight matches, jump between results, and keep your place while new messages stream in!

![Search in chat](assets/search-in-chat.png)
## Quick Start — get running in seconds

1. Install watcher deps (optional):
```bash
npm install
```
2. Start the UI + watcher (recommended):

- Quiet (default):
```bash
npm start
```
- Status/info logs (shows high-level watcher status messages):

```bash
npm run start:status
```
- Verbose logs (debug-level watcher output — very noisy):

```bash
npm run start:logs
```
If `npm` is not available, run the pieces directly:

```bash
# watcher with status/info logs
WATCHER_SHOW_STATUS=1 node tools/watch-server.js
# serve UI from this folder
python3 -m http.server 8000
```
## How the watcher helps

- Tool: `tools/watch-server.js` — small Node Express + WebSocket server using `chokidar` to watch changes.
- It exposes:
  - `GET /workspace-files` — returns JSON objects for files; accepts `?paths=` for incremental fetches.
  - `POST /set-watch-path` — set the folder to watch.
  - `POST /auto-set-watch-path` — server attempts to auto-detect `workspaceStorage` (used by the client on start).
  - `GET /watcher-config` — returns `{ verbose, showStatus }` so the client mirrors server logging preferences.
- WebSocket: `ws://localhost:3001` broadcasts compact messages `{type:'changed'|'ready', paths: [...]}` for low-latency updates.
- Env flags:
  - `WATCHER_VERBOSE=1` — enable debug-style verbose logs
  - `WATCHER_SHOW_STATUS=1` — enable succinct status/info logs (recommended)

## UI behavior notes
- On page load the client will attempt to auto-detect `workspaceStorage` by calling `POST /auto-set-watch-path` with backoff — this prevents accidental scans of the repo root.
- When a change arrives, the client fetches only the changed files and merges the content into the UI, preserving selection and scroll. Magic!
- If you upload the `workspaceStorage` folder manually via the UI, the app will offer to set the watcher to that folder for future live updates.
## Troubleshooting (quick fixes)

- If the watcher is scanning the wrong folder: run with `start:status` to see status messages or explicitly set the watch path:

```bash
curl -X POST -H "Content-Type: application/json" \
  -d '{"path":"/absolute/path/to/workspaceStorage"}' \
  http://localhost:3001/set-watch-path
```
- No `npm`? Use the manual `node` and `python3` commands in the Quick Start section.

## Development notes & contributions
- The UI is pure client-side (demo mode ships with mock data).
- The watcher provides parsed JSON files and live events for a real runtime experience.

Want to help make it sparkle?
- Add an export-as-Markdown or export-as-PDF per chat (sweet!).

## License
MIT
# GitHub Copilot Chat Reader

![logo](assets/github-copilot-chats-reader-logo.jpg)

A lightweight web app to browse and read GitHub Copilot chat sessions stored by VS Code.

## Key Features

- Browse and read parsed Copilot chat sessions (titles, timestamps, messages)
- Incremental hot-reload via a local watcher (no full refresh required)
- Auto-detects `workspaceStorage` and can auto-set the watch path
- Incremental updates: only changed files are fetched and merged (reduces flicker)
- Deduplication of appended messages and scroll-preserve behavior
- Search (plain-text and regex) across chats and in-chat
- Configurable logging levels: status/info vs verbose debug


## Watcher Details

- Tool: `tools/watch-server.js` — Express + WebSocket + chokidar.
- Endpoints:
  - `GET /workspace-files` — returns matching file objects (supports `?paths=`)
  - `POST /set-watch-path` — set the watch folder
  - `POST /auto-set-watch-path` — server attempts to auto-detect workspaceStorage
  - `GET /watcher-config` — returns `{ verbose, showStatus }`
- WebSocket: `ws://localhost:3001` — server broadcasts compact messages: `{type:'changed'|'ready', paths: [...]}`
- Env flags:
  - `WATCHER_VERBOSE=1` — enable verbose debug logs
  - `WATCHER_SHOW_STATUS=1` — enable status/info logs (recommended when you want concise output)

## New: Optional robust watcher server

If the bundled watcher previously returned very large payloads you may hit Node's
"RangeError: Invalid string length" when the server JSON.stringifies a huge array. To avoid
that, an optional bounded watcher implementation is provided at:

- File: server/watcher-server.js

This server enforces per-file and total-size limits and a `limit` parameter so
the `/workspace-files` response is always bounded and cannot blow past V8 string
limits.

Run it with:

```bash
# from the project root
node server/watcher-server.js
```

Environment variables:

- `WORKSPACE_ROOT` — path to the folder to scan (defaults to CWD)
- `PORT` — server port (defaults to 3001)

Query parameters supported by `/workspace-files`:

- `limit` — max number of files to return (defaults to 200)
- `maxFileSize` — per-file size cap in bytes (defaults to 5*1024*1024)
- `maxTotalBytes` — total bytes cap for the response (defaults to 100*1024*1024)
- `filter` — a JS-style regex string to filter relative file paths (defaults to '/chatSessions/.+\\.json$')

Example:

```bash
# return up to 200 chat JSONs only
curl 'http://localhost:3001/workspace-files?limit=200'
```

If you prefer streaming, consider adding an NDJSON endpoint that writes one JSON-per-line
to avoid building a single large in-memory string.


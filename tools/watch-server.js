#!/usr/bin/env node
const express = require('express');
const chokidar = require('chokidar');
const path = require('path');
const fs = require('fs').promises;
const os = require('os');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const cors = require('cors');

const PORT = process.env.PORT || 3001;
// Runtime watcher config (can be changed via POST /watcher-config)
const DEFAULT_VERBOSE = !!(process.env.WATCHER_VERBOSE && process.env.WATCHER_VERBOSE !== '0');
const DEFAULT_SHOW_STATUS = !!(process.env.WATCHER_SHOW_STATUS && process.env.WATCHER_SHOW_STATUS !== '0');

let watcherConfig = {
  verbose: DEFAULT_VERBOSE,
  showStatus: DEFAULT_SHOW_STATUS
};

// In-memory log buffer and broadcasting of logs to websocket clients
const LOG_BUFFER_SIZE = 500;
const logBuffer = [];

function pushLog(level, text) {
  const entry = { ts: new Date().toISOString(), level, text };
  logBuffer.push(entry);
  if (logBuffer.length > LOG_BUFFER_SIZE) logBuffer.shift();
  // Broadcast to websocket clients
  try {
    broadcast({ type: 'log', entry });
  } catch (e) {
    // ignore
  }
}

// Wrap console methods so runtime errors and console logs are captured
const _console_log = console.log.bind(console);
const _console_info = console.info.bind(console);
const _console_error = console.error.bind(console);
const _console_debug = console.debug ? console.debug.bind(console) : _console_log;

console.log = (...args) => { _console_log(...args); pushLog('info', args.map(String).join(' ')); };
console.info = (...args) => { _console_info(...args); pushLog('info', args.map(String).join(' ')); };
console.error = (...args) => { _console_error(...args); pushLog('error', args.map(String).join(' ')); };
console.debug = (...args) => { _console_debug(...args); pushLog('debug', args.map(String).join(' ')); };

function log(...args) {
  if (watcherConfig.verbose) console.log(...args);
}

function info(...args) {
  if (watcherConfig.showStatus) console.info(...args);
}

function debug(...args) {
  if (watcherConfig.verbose) console.debug(...args);
}
// Allow the watched folder to be provided via env var, CLI arg, or fallback to cwd
let rootDir = process.env.WATCH_PATH || process.argv[2] || process.cwd();

const app = express();
app.use(express.json());
app.use(cors());

// Keep a map of JSON files (relative path -> file obj) to allow incremental updates
let filesMap = new Map();
// Map of relative path -> last seen content hash to avoid rebroadcasting unchanged files
let lastHashes = new Map();

async function scanDir(dir) {
  // Only collect .json files to limit memory use
  const results = [];

  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        if (!entry.name.toLowerCase().endsWith('.json')) continue;
        try {
          const content = await fs.readFile(full, 'utf8');
          const rel = path.relative(rootDir, full).split(path.sep).join('/');
          results.push({ webkitRelativePath: rel, name: entry.name, content });
        } catch (e) {
          // ignore unreadable files
        }
      }
    }
  }

  await walk(dir);
  return results;
}

async function refreshFiles() {
  try {
    const list = await scanDir(rootDir);
    filesMap = new Map(list.map(f => [f.webkitRelativePath, f]));
    info(`Scanned ${list.length} JSON files under ${rootDir}`);
    try {
      // initialize lastHashes from current content
      for (const f of list) {
        try {
          const h = crypto.createHash('sha1').update(String(f.content || '')).digest('hex');
          lastHashes.set(f.webkitRelativePath, h);
        } catch (e) {
          // ignore hashing errors
        }
      }
    } catch (e) {}
  } catch (e) {
    console.error('Error scanning files:', e);
  }
}

function relFromFull(full) {
  const rel = path.relative(rootDir, full).split(path.sep).join('/');
  return rel;
}

async function addOrUpdateFile(full) {
  try {
    if (!full.toLowerCase().endsWith('.json')) return;
    const stat = await fs.stat(full).catch(() => null);
    if (!stat || !stat.isFile()) return;
    const content = await fs.readFile(full, 'utf8').catch(() => null);
    if (content === null) return;
    const rel = relFromFull(full);
    if (rel.startsWith('..')) return; // outside root
    // Compute hash and skip update if content unchanged since last seen
    try {
      const h = crypto.createHash('sha1').update(String(content)).digest('hex');
      const prev = lastHashes.get(rel);
      if (prev && prev === h) {
        // content unchanged - no update
        try { console.info('Unchanged file, skipping update:', rel); } catch (e) {}
        return false;
      }
      lastHashes.set(rel, h);
    } catch (e) {
      // if hashing fails, fall back to updating
    }

    const fileObj = { webkitRelativePath: rel, name: path.basename(full), content };
    filesMap.set(rel, fileObj);
    return true;
  } catch (e) {
    // ignore
  }
}

function removeFile(full) {
  try {
    const rel = relFromFull(full);
    if (rel.startsWith('..')) return;
    filesMap.delete(rel);
  } catch (e) {
    // ignore
  }
}

// Watcher and websocket state (module scope so route handlers can call setWatchPath)
let watcher = null;
let server = null;
let wss = null;
// Coalesce FS events to avoid flooding clients
let pendingChanges = new Set();
let pendingTimer = null;
const BROADCAST_DEBOUNCE_MS = 100;

function broadcast(msg) {
  const data = JSON.stringify(msg);
  if (!wss) return;
  wss.clients.forEach(client => {
    if (client.readyState === 1) client.send(data);
  });
}

async function startWatcher(dir) {
  if (watcher) {
    try { await watcher.close(); } catch (e) { /* ignore */ }
  }
  watcher = chokidar.watch(dir, { ignoreInitial: true, persistent: true, depth: 10 });
  const notify = async (event, p) => {
    log(`FS event: ${event} -> ${p}`);
    try {
      const rel = relFromFull(p);
      if (event === 'add' || event === 'change') {
        const changed = await addOrUpdateFile(p);
        if (!rel.startsWith('..') && changed) {
          pendingChanges.add(rel);
        }
      } else if (event === 'unlink') {
        removeFile(p);
        if (!rel.startsWith('..')) pendingChanges.add(rel);
      }

      // Schedule a debounced broadcast for any pending changes so clients receive all new/updated files.
      // This intentionally removes the previous restriction to specific subpaths so no new chats are missed.
      try {
        if (pendingTimer) clearTimeout(pendingTimer);
        pendingTimer = setTimeout(() => {
          try {
            const paths = Array.from(pendingChanges);
            pendingChanges.clear();
            pendingTimer = null;
            try { console.info('Broadcasting changed paths:', paths.length, paths.slice(0, 20)); } catch (e) {}
            broadcast({ type: 'changed', paths });
          } catch (e) {
            console.error('Error during broadcast timer handler', e);
          }
        }, BROADCAST_DEBOUNCE_MS);
      } catch (e) {
        console.error('Failed to schedule broadcast', e);
      }
    } catch (e) {
      console.error('Error handling FS event', e);
    }
  };
  watcher
    .on('add', p => notify('add', p))
    .on('change', p => notify('change', p))
    .on('unlink', p => notify('unlink', p))
    .on('addDir', p => notify('addDir', p))
    .on('unlinkDir', p => notify('unlinkDir', p));
  info('Watcher started for', dir);
}

async function setWatchPath(newPath) {
  rootDir = newPath;
  await refreshFiles();
  await startWatcher(rootDir);
  console.log('Set new watch path to', rootDir);
}

app.get('/workspace-files', async (req, res) => {
  try {
    // Support optional `paths` query to return only changed files
    // `paths` can be a JSON-encoded array or a comma-separated list
    const raw = req.query.paths;
    try { console.debug('/workspace-files called with paths=', raw ? String(raw).slice(0,200) : raw); } catch (e) {}
    if (raw) {
      let paths = [];
      try {
        // Try JSON first
        paths = JSON.parse(raw);
      } catch (e) {
        // Fallback to comma-separated
        paths = String(raw).split(',').map(s => s.trim()).filter(Boolean);
      }

      // Normalize paths (they are relative paths as used in filesMap keys)
      const normalized = paths.map(p => p.split(path.sep).join('/'));
      const list = normalized.map(p => filesMap.get(p)).filter(Boolean);
      try { console.debug('/workspace-files returning', list.length, 'items for paths'); } catch (e) {}
      return res.json(list);
    }

    // No explicit `paths` requested — return a bounded list.
    // Raise the defaults so full fetches aren’t truncated for very large workspaces.
    // You can still override via query params: ?limit=...&maxFileSize=...&maxTotalBytes=...
    const limit = (typeof req.query.limit !== 'undefined') ? Math.max(1, Number(req.query.limit)) : 1000000;
    const maxFileSize = (typeof req.query.maxFileSize !== 'undefined' && isFinite(Number(req.query.maxFileSize))) ? Number(req.query.maxFileSize) : 200 * 1024 * 1024; // 200 MB per file
    const maxTotalBytes = (typeof req.query.maxTotalBytes !== 'undefined' && isFinite(Number(req.query.maxTotalBytes))) ? Number(req.query.maxTotalBytes) : Infinity; // no total-byte cap by default
    // Default to returning JSON files (keep prior behavior of returning all .json)
    const filterRegex = req.query.filter || '\\.json$';
    // Build a RegExp from a string like '/pattern/flags' or a plain pattern
    let re;
    try {
      if (/^\/.+\/[gimsuy]*$/.test(filterRegex)) {
        const parts = filterRegex.split('/');
        const flags = parts.pop();
        const body = parts.slice(1).join('/');
        re = new RegExp(body, flags);
      } else {
        re = new RegExp(filterRegex, 'i');
      }
    } catch (e) {
      // Fallback to returning all .json files by default (safe fallback)
      re = new RegExp('\\.json$', 'i');
    }

    const all = Array.from(filesMap.values());
    try { console.debug('/workspace-files: candidate files count=', all.length); } catch (e) {}

    const out = [];
    let total = 0;
    for (const f of all) {
      try {
        if (!f || !f.webkitRelativePath) continue;
        if (!re.test(f.webkitRelativePath)) continue;
        // guard per-file size (based on content length)
        const size = Buffer.byteLength(String(f.content || ''), 'utf8');
        if (size > maxFileSize) continue;
        if (maxTotalBytes !== Infinity && total + size > maxTotalBytes) break;
        // skip obvious binary-looking files
        if (String(f.content || '').indexOf('\u0000') !== -1) continue;

        out.push(f);
        total += size;
        if (out.length >= limit) break;
      } catch (e) {
        // skip problematic file
        continue;
      }
    }

    try { console.debug('/workspace-files returning bounded list count=', out.length, 'totalBytes=', total); } catch (e) {}
    return res.json(out);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// Allow runtime change of the watched path
app.post('/set-watch-path', async (req, res) => {
  const newPath = req.body && req.body.path;
  if (!newPath) return res.status(400).json({ error: 'Missing path in body' });

  try {
    // Expand leading ~ to home dir, then resolve
    let full = newPath.trim();
    if (full.startsWith('~')) {
      full = path.join(os.homedir(), full.slice(1));
    }
    full = path.resolve(full);

    // Verify it exists and is a directory
    const stat = await fs.stat(full);
    if (!stat.isDirectory()) return res.status(400).json({ error: 'Path is not a directory' });

    // Update rootDir and restart watcher
    await setWatchPath(full);
    return res.json({ ok: true, path: full });
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
});

// Given an array of top-level segments (e.g. workspace hashes seen in webkitRelativePath),
// try to locate a matching workspaceStorage parent under common locations and set it.
app.post('/find-watch-path', async (req, res) => {
  const segments = req.body && req.body.segments;
  if (!Array.isArray(segments) || segments.length === 0) return res.status(400).json({ error: 'Missing segments array' });

  const candidates = [];
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (home) {
    // macOS
    candidates.push(path.join(home, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage'));
    // Linux
    candidates.push(path.join(home, '.config', 'Code', 'User', 'workspaceStorage'));
    // Windows
    candidates.push(path.join(process.env.APPDATA || '', 'Code', 'User', 'workspaceStorage'));
  }

  try {
    for (const base of candidates) {
      if (!base) continue;
      try {
        const baseStat = await fs.stat(base).catch(() => null);
        if (!baseStat || !baseStat.isDirectory()) continue;

        for (const seg of segments) {
          const p = path.join(base, seg);
          try {
            const s = await fs.stat(p).catch(() => null);
            if (s && s.isDirectory()) {
              // found matching segment under this base; set watcher to base
              await setWatchPath(base);
              return res.json({ ok: true, path: base, matched: seg });
            }
          } catch (e) {}
        }
      } catch (e) {}
    }
    return res.status(404).json({ error: 'Could not find matching workspaceStorage under common locations' });
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
});

// Try to auto-locate workspaceStorage under common locations and set it as the watch path
app.post('/auto-set-watch-path', async (req, res) => {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const candidates = [];
  if (home) {
    candidates.push(path.join(home, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage'));
    candidates.push(path.join(home, '.config', 'Code', 'User', 'workspaceStorage'));
    candidates.push(path.join(process.env.APPDATA || '', 'Code', 'User', 'workspaceStorage'));
  }

  try {
    for (const base of candidates) {
      if (!base) continue;
      try {
        const s = await fs.stat(base).catch(() => null);
        if (s && s.isDirectory()) {
          await setWatchPath(base);
          return res.json({ ok: true, path: base });
        }
      } catch (e) {
        // ignore
      }
    }
    return res.status(404).json({ error: 'workspaceStorage not found in common locations' });
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
});

// Expose a small config endpoint so the web client can mirror server verbosity
app.get('/watcher-config', (req, res) => {
  try {
    return res.json({ verbose: watcherConfig.verbose, showStatus: watcherConfig.showStatus });
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
});

// Allow runtime updates to watcher verbosity/status flags
app.post('/watcher-config', (req, res) => {
  try {
    const body = req.body || {};
    if (typeof body.verbose === 'boolean') watcherConfig.verbose = body.verbose;
    if (typeof body.showStatus === 'boolean') watcherConfig.showStatus = body.showStatus;

    info('Updated watcher-config', watcherConfig);
    // Return current config
    return res.json({ ok: true, config: watcherConfig });
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
});

// Expose current watch path
app.get('/watch-path', (req, res) => {
  try {
    return res.json({ path: rootDir });
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
});

// Return recent watcher logs
app.get('/watcher-logs', (req, res) => {
  try {
    res.json({ logs: logBuffer.slice(-LOG_BUFFER_SIZE) });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

(async () => {
  const explicitRoot = !!(process.env.WATCH_PATH || process.argv[2]);

  server = app.listen(PORT, () => {
    info(`Watch server running on http://localhost:${PORT} serving folder: ${rootDir}`);
  });

  wss = new WebSocketServer({ server });

  wss.on('connection', (ws) => {
    info('Client connected to watcher');
    ws.send(JSON.stringify({ type: 'ready' }));
  });

  // If the user explicitly provided a watch path (env or CLI arg), start immediately.
  // Otherwise, defer the initial scan/watcher briefly to give a client a chance
  // to call /auto-set-watch-path or /set-watch-path and avoid scanning the repo root.
  if (explicitRoot) {
    await refreshFiles();
    await startWatcher(rootDir);
  } else {
    info('No explicit watch path provided; deferring initial scan for 1500ms to allow auto-detect');
    // Wait briefly for the client to call auto-detect/set-watch-path
    await new Promise(resolve => setTimeout(resolve, 1500));
    // If rootDir was updated by a set-watch-path call in the meantime, use it; otherwise proceed
    try {
      await refreshFiles();
      await startWatcher(rootDir);
    } catch (e) {
      console.error('Error during deferred initialization', e);
    }
  }
})();

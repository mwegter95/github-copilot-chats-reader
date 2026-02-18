#!/usr/bin/env node
const express = require('express');
const chokidar = require('chokidar');
const path = require('path');
const fs = require('fs').promises;
const os = require('os');
const { WebSocketServer } = require('ws');
const cors = require('cors');

const PORT = process.env.PORT || 3001;
// Logging verbosity: set WATCHER_VERBOSE=1 to enable verbose logs
const VERBOSE = !!(process.env.WATCHER_VERBOSE && process.env.WATCHER_VERBOSE !== '0');

function log(...args) {
  if (VERBOSE) console.log(...args);
}

function info(...args) {
  console.info(...args);
}

function debug(...args) {
  if (VERBOSE) console.debug(...args);
}
// Allow the watched folder to be provided via env var, CLI arg, or fallback to cwd
let rootDir = process.env.WATCH_PATH || process.argv[2] || process.cwd();

const app = express();
app.use(express.json());
app.use(cors());

// Keep a map of JSON files (relative path -> file obj) to allow incremental updates
let filesMap = new Map();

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
    const fileObj = { webkitRelativePath: rel, name: path.basename(full), content };
    filesMap.set(rel, fileObj);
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
      if (event === 'add' || event === 'change') {
        await addOrUpdateFile(p);
      } else if (event === 'unlink') {
        removeFile(p);
      }

      // Only consider changes under chatSessions or chatEditingSessions as relevant
      const rel = relFromFull(p);
      if (rel.includes('/chatSessions/') || rel.includes('/chatEditingSessions/')) {
        pendingChanges.add(rel);

        if (pendingTimer) clearTimeout(pendingTimer);
        pendingTimer = setTimeout(() => {
          const paths = Array.from(pendingChanges);
          pendingChanges.clear();
          pendingTimer = null;
          broadcast({ type: 'changed', paths });
        }, BROADCAST_DEBOUNCE_MS);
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
      return res.json(list);
    }

    const list = Array.from(filesMap.values());
    res.json(list);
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
    const showStatus = !!(process.env.WATCHER_SHOW_STATUS && process.env.WATCHER_SHOW_STATUS !== '0');
    return res.json({ verbose: VERBOSE, showStatus });
  } catch (e) {
    return res.status(500).json({ error: String(e) });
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

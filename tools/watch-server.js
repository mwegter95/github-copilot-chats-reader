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

// Keep a map of JSON files (relative path -> file metadata) to allow incremental updates
// We intentionally do NOT store full file contents here to avoid high memory usage.
let filesMap = new Map();
// Map of relative path -> metadata fingerprint (mtime:size) to detect changes without reading full content
let lastMeta = new Map();

// Small cache to temporarily quarantine files that repeatedly fail validation/read
const failureTimestamps = new Map();

async function scanDir(dir) {
  // Only collect .json file metadata to limit memory use
  const results = [];

  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const name = entry.name.toLowerCase();
        if (!name.endsWith('.json') && !name.endsWith('.jsonl')) continue;
        try {
          const stat = await fs.stat(full).catch(() => null);
          if (!stat) continue;
          const rel = path.relative(rootDir, full).split(path.sep).join('/');
          results.push({ webkitRelativePath: rel, name: entry.name, fullPath: full, size: stat.size || 0, mtimeMs: stat.mtimeMs || 0 });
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
    // Store only metadata in filesMap
    filesMap = new Map(list.map(f => [f.webkitRelativePath, f]));
    info(`Scanned ${list.length} JSON files under ${rootDir}`);
    try {
      // initialize lastMeta from current stat info (mtime:size)
      for (const f of list) {
        try {
          const key = `${f.mtimeMs || 0}:${f.size || 0}`;
          lastMeta.set(f.webkitRelativePath, key);
        } catch (e) {
          // ignore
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

// --- Helper: Validate chatSession JSON file ---
async function isValidChatSession(fullPath) {
  try {
    const txt = await fs.readFile(fullPath, 'utf8');
    if (!txt) return false;
    const data = JSON.parse(txt);
    // Accept several plausible chat shapes to avoid false negatives across versions
    if (Array.isArray(data.requests) && data.requests.length > 0) return true;
    if (Array.isArray(data.messages) && data.messages.length > 0) return true;
    if (Array.isArray(data.conversation) && data.conversation.length > 0) return true;
    // Some files may have 'entries' or 'items' arrays
    if (Array.isArray(data.entries) && data.entries.length > 0) return true;
    if (Array.isArray(data.items) && data.items.length > 0) return true;
    // Fallback: consider non-empty objects with some text fields as valid
    if (typeof data === 'object' && data !== null) {
      const keys = Object.keys(data);
      for (const k of keys) {
        try {
          const v = data[k];
          if (typeof v === 'string' && v.trim()) return true;
          if (Array.isArray(v) && v.length > 0) return true;
        } catch (e) {}
      }
    }
    return false;
  } catch (e) {
    return false;
  }
}

async function addOrUpdateFile(full) {
  try {
    const lower = full.toLowerCase();
    if (!lower.endsWith('.json') && !lower.endsWith('.jsonl')) return;
    const stat = await fs.stat(full).catch(() => null);
    if (!stat || !stat.isFile()) return;
    const rel = relFromFull(full);
    if (rel.startsWith('..')) return;

    const metaKey = `${stat.mtimeMs || 0}:${stat.size || 0}`;
    const prev = lastMeta.get(rel);
    if (prev && prev === metaKey) {
      try { console.info('Unchanged file (by stat), skipping update:', rel); } catch (e) {}
      return false;
    }

    

    lastMeta.set(rel, metaKey);
    const fileObj = { webkitRelativePath: rel, name: path.basename(full), fullPath: full, size: stat.size || 0, mtimeMs: stat.mtimeMs || 0 };
    filesMap.set(rel, fileObj);
    return true;
  } catch (e) {
    return false;
  }
}

function removeFile(full) {
  try {
    const rel = relFromFull(full);
    if (rel.startsWith('..')) return;
    filesMap.delete(rel);
    try { lastMeta.delete(rel); } catch (e) {}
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
      // Ignore directory-level events entirely; they often produce empty/noisy broadcasts
      if (event === 'addDir' || event === 'unlinkDir') return;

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
      try {
        if (pendingTimer) clearTimeout(pendingTimer);
        pendingTimer = setTimeout(() => {
          try {
            const paths = Array.from(pendingChanges);
            pendingChanges.clear();
            pendingTimer = null;

            // Only broadcast when there are actual changed paths
            if (!paths.length) return;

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
    ;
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

      // Allow callers to control caps for this selective fetch
      const limitRaw = (typeof req.query.limit !== 'undefined') ? Math.max(1, Number(req.query.limit)) : 1000;
      const maxFileSizeRaw = (typeof req.query.maxFileSize !== 'undefined' && isFinite(Number(req.query.maxFileSize))) ? Number(req.query.maxFileSize) : 5 * 1024 * 1024;
      const maxTotalBytesRaw = (typeof req.query.maxTotalBytes !== 'undefined' && isFinite(Number(req.query.maxTotalBytes))) ? Number(req.query.maxTotalBytes) : 50 * 1024 * 1024;

      // Normalize paths (they are relative paths as used in filesMap keys)
      const normalized = paths.map(p => p.split(path.sep).join('/'));

      // IMPORTANT: iterate over *requested paths*, not just ones we can currently read,
      // and always return one record per requested path.
      // This prevents clients from treating transient read/parse failures as deletions.
      const requested = normalized.map(rel => ({ rel, meta: filesMap.get(rel) || null }));

      const out = [];
      let total = 0;

      for (const { rel, meta: f } of requested) {
        try {
          // If the server no longer knows this path, report it explicitly (deletion/tombstone)
          if (!f) {
            out.push({
              webkitRelativePath: rel,
              name: path.posix.basename(rel),
              content: null,
              deleted: true
            });
            if (out.length >= limitRaw) break;
            continue;
          }

          if (!f.webkitRelativePath) continue;

          const size = Number(f.size || 0);

          // If the file is too large, don't omit it—return a placeholder instead.
          if (size > maxFileSizeRaw) {
            out.push({
              webkitRelativePath: f.webkitRelativePath,
              name: f.name,
              content: null,
              skipped: true,
              error: 'too-large'
            });
            if (out.length >= limitRaw) break;
            continue;
          }

          if (maxTotalBytesRaw !== Infinity && total + size > maxTotalBytesRaw) {
            out.push({
              webkitRelativePath: f.webkitRelativePath,
              name: f.name,
              content: null,
              skipped: true,
              error: 'max-total-bytes'
            });
            if (out.length >= limitRaw) break;
            continue;
          }

          const full = f.fullPath || path.join(rootDir, f.webkitRelativePath);

          let content = null;
          try {
            content = await fs.readFile(full, 'utf8');
          } catch (e) {
            failureTimestamps.set(f.webkitRelativePath, Date.now());
            out.push({
              webkitRelativePath: f.webkitRelativePath,
              name: f.name,
              content: null,
              unavailable: true,
              error: 'read-failed'
            });
            if (out.length >= limitRaw) break;
            continue;
          }

          // If this is a chatSessions file, validate JSON shape.
          if (f.webkitRelativePath.includes('chatSessions')) {
            try {
              const parsed = JSON.parse(content || '{}');
              const ok =
                (Array.isArray(parsed.requests) && parsed.requests.length > 0) ||
                (Array.isArray(parsed.messages) && parsed.messages.length > 0) ||
                (Array.isArray(parsed.conversation) && parsed.conversation.length > 0) ||
                (Array.isArray(parsed.entries) && parsed.entries.length > 0) ||
                (Array.isArray(parsed.items) && parsed.items.length > 0);

              if (!ok) {
                failureTimestamps.set(f.webkitRelativePath, Date.now());
                out.push({
                  webkitRelativePath: f.webkitRelativePath,
                  name: f.name,
                  content: null,
                  unavailable: true,
                  error: 'shape-mismatch'
                });
                if (out.length >= limitRaw) break;
                continue;
              }
            } catch (e) {
              failureTimestamps.set(f.webkitRelativePath, Date.now());
              out.push({
                webkitRelativePath: f.webkitRelativePath,
                name: f.name,
                content: null,
                unavailable: true,
                error: 'parse-failed'
              });
              if (out.length >= limitRaw) break;
              continue;
            }
          }

          out.push({ webkitRelativePath: f.webkitRelativePath, name: f.name, content });
          total += size;

          if (out.length >= limitRaw) break;
        } catch (e) {
          // If anything unexpected happens, return a placeholder instead of omitting
          out.push({
            webkitRelativePath: (f && f.webkitRelativePath) ? f.webkitRelativePath : rel,
            name: (f && f.name) ? f.name : path.posix.basename(rel),
            content: null,
            unavailable: true,
            error: 'server-exception'
          });
          if (out.length >= limitRaw) break;
        }
      }

      return res.json(out);
    }

    // No explicit `paths` requested — return a bounded list of metadata.
    // Defaults are strict to avoid returning huge payloads. Override via query params.
    const limit = (typeof req.query.limit !== 'undefined') ? Math.max(1, Number(req.query.limit)) : 1000;
    const maxFileSize = (typeof req.query.maxFileSize !== 'undefined' && isFinite(Number(req.query.maxFileSize))) ? Number(req.query.maxFileSize) : 5 * 1024 * 1024; // 5 MB per file
    const maxTotalBytes = (typeof req.query.maxTotalBytes !== 'undefined' && isFinite(Number(req.query.maxTotalBytes))) ? Number(req.query.maxTotalBytes) : 100 * 1024 * 1024; // 100 MB total by default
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
        // guard per-file size (based on stat size)
        const size = Number(f.size || 0);
        if (size > maxFileSize) continue;
        if (maxTotalBytes !== Infinity && total + size > maxTotalBytes) break;

        // Return metadata only to avoid sending file contents
        out.push({ webkitRelativePath: f.webkitRelativePath, name: f.name, size, mtimeMs: f.mtimeMs || 0, filePath: f.fullPath || '' });
        total += size;
        if (out.length >= limit) break;
      } catch (e) {
        // skip problematic file
        continue;
      }
    }

    try { console.debug('/workspace-files returning bounded list count=', out.length, 'totalBytes=', total); } catch (e) {}

    // Read file contents on demand for the bounded set so clients receive usable file objects.
    const results = [];
    for (const item of out) {
      try {
        const full = item.filePath || path.join(rootDir, item.webkitRelativePath || '');
        let content = null;
        try { content = await fs.readFile(full, 'utf8'); } catch (e) { content = null; }
        // NOTE: Do not schema-validate chatSessions here; formats vary across VS Code/Copilot versions.
        // Return the raw JSON content and let the client decide how to interpret it.
        results.push({ webkitRelativePath: item.webkitRelativePath, name: item.name, size: item.size, mtimeMs: item.mtimeMs || 0, filePath: item.filePath || '', content });
      } catch (e) {
        // skip problematic file
        continue;
      }
    }

    return res.json(results);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// Helper utilities for summary extraction
function _workspaceHashFromRel(rel) {
  const parts = String(rel || '').split('/');
  return parts.find(p => p.length === 32 && /^[a-f0-9]+$/i.test(p)) || '';
}

function _chatEditingSessionIdFromRel(rel) {
  const parts = String(rel || '').split('/');
  const idx = parts.indexOf('chatEditingSessions');
  return (idx !== -1 && parts[idx + 1]) ? parts[idx + 1] : '';
}

function _pickTitleFromObj(data) {
  try {
    return (
      data.title || data.name || data.subject || data.sessionTitle || data.chatTitle ||
      (data.metadata && (data.metadata.title || data.metadata.name)) ||
      data.customTitle ||
      ''
    );
  } catch (e) { return ''; }
}

function _pickTimestampFromObj(data) {
  try {
    const reqs = Array.isArray(data.requests) ? data.requests : [];
    const r0 = reqs.length ? reqs[0] : null; // prefer FIRST request with timestamp
    return (
      (r0 && (r0.timestamp || r0.createdAt)) ||
      data.createdAt ||
      data.creationDate ||
      data.updatedAt ||
      (data.metadata && (data.metadata.createdAt || data.metadata.creationDate || data.metadata.updatedAt)) ||
      ''
    );
  } catch (e) { return ''; }
}

// Parse various timestamp shapes into epoch ms, with sensible fallbacks
function toMs(ts, fallbackMs = 0) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  const s = String(ts || '').trim();
  if (!s) return fallbackMs;
  if (/^\d{13}$/.test(s)) return Number(s); // epoch ms
  if (/^\d{10}$/.test(s)) return Number(s) * 1000; // epoch seconds
  const d = Date.parse(s);
  return Number.isFinite(d) ? d : fallbackMs;
}

// Parse JSONL (JSON Lines) format
function parseJsonl(content) {
  try {
    const lines = content.split('\n').filter(line => line.trim());
    if (lines.length === 0) return null;

    let state = {};
    
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        
        if (entry.kind === 0) {
          // Initial state
          state = entry.v || {};
        } else if (entry.kind === 1 && entry.k && entry.v !== undefined) {
          // Update operation - set value at keyPath
          const keyPath = entry.k;
          let target = state;
          for (let i = 0; i < keyPath.length - 1; i++) {
            const key = keyPath[i];
            // Handle array indices
            if (typeof key === 'number' || /^\d+$/.test(key)) {
              const idx = typeof key === 'number' ? key : parseInt(key, 10);
              if (!Array.isArray(target)) target = [];
              while (target.length <= idx) target.push(null);
              if (target[idx] === null || target[idx] === undefined) {
                target[idx] = {};
              }
              target = target[idx];
            } else {
              if (!target[key]) target[key] = {};
              target = target[key];
            }
          }
          const finalKey = keyPath[keyPath.length - 1];
          if (typeof finalKey === 'number' || /^\d+$/.test(finalKey)) {
            const idx = typeof finalKey === 'number' ? finalKey : parseInt(finalKey, 10);
            if (!Array.isArray(target)) target = [];
            while (target.length <= idx) target.push(null);
            target[idx] = entry.v;
          } else {
            target[finalKey] = entry.v;
          }
        } else if (entry.kind === 2 && entry.k && entry.v !== undefined) {
          // Array set/replace operation - v is the complete array value
          const keyPath = entry.k;
          let target = state;
          for (let i = 0; i < keyPath.length - 1; i++) {
            const key = keyPath[i];
            // Handle array indices
            if (typeof key === 'number' || /^\d+$/.test(key)) {
              const idx = typeof key === 'number' ? key : parseInt(key, 10);
              if (!Array.isArray(target)) target = [];
              while (target.length <= idx) target.push(null);
              if (target[idx] === null || target[idx] === undefined) {
                target[idx] = {};
              }
              target = target[idx];
            } else {
              if (!target[key]) target[key] = {};
              target = target[key];
            }
          }
          const finalKey = keyPath[keyPath.length - 1];
          if (typeof finalKey === 'number' || /^\d+$/.test(finalKey)) {
            const idx = typeof finalKey === 'number' ? finalKey : parseInt(finalKey, 10);
            if (!Array.isArray(target)) target = [];
            while (target.length <= idx) target.push(null);
            target[idx] = entry.v;
          } else {
            // Append new requests instead of replacing the entire array
            if (finalKey === 'requests' && Array.isArray(entry.v)) {
              if (!Array.isArray(target[finalKey])) {
                target[finalKey] = entry.v;
              } else {
                for (const item of entry.v) {
                  if (item !== null && item !== undefined) {
                    target[finalKey].push(item);
                  }
                }
              }
            } else {
              target[finalKey] = entry.v;
            }
          }
        }
      } catch (e) {
        // Skip malformed lines
      }
    }
    
    return state;
  } catch (e) {
    return null;
  }
}

// Reads file if needed, but NEVER returns null (never drops a chat from the list)
async function getChatSummary(fileObj, opts = {}) {
  const maxReadBytes = Number(opts.maxReadBytes || 0); // 0 = no cap
  const storedTitle = String(opts.storedTitle || '');
  const workspaceName = String(opts.workspaceName || '');

  const id = String(fileObj.name || '').replace(/\.(json|jsonl)$/i, '');
  const filePath = fileObj.webkitRelativePath || '';
  const workspaceHash = _workspaceHashFromRel(filePath);
  const folderName = workspaceHash || 'Unknown';
  const isJsonl = String(fileObj.name || '').endsWith('.jsonl');

  let title = storedTitle.trim();
  let timestamp = '';
  let status = 'ok';
  let error = '';

  // If we still need info, try reading/parsing
  if (!title || !timestamp) {
    const full = fileObj.fullPath || path.join(rootDir, filePath);
    try {
      let txt = '';
      if (maxReadBytes > 0) {
        const buf = await fs.readFile(full);
        txt = buf.slice(0, maxReadBytes).toString('utf8');
      } else {
        txt = await fs.readFile(full, 'utf8');
      }

      // Handle both JSON and JSONL formats
      const data = isJsonl ? parseJsonl(txt) : JSON.parse(txt || '{}');
      if (!data) {
        status = 'parse-failed';
        error = 'Failed to parse JSONL';
      } else {

      // Check for empty chat (no requests)
      const hasRequests = Array.isArray(data.requests) && data.requests.length > 0;
      
      if (!title) {
        title = String(_pickTitleFromObj(data) || '').trim();
        if (!title && hasRequests) {
          const first = data.requests.find(r => r?.message?.role === 'user' || r?.role === 'user' || r?.message?.text) || data.requests[0];
          const msg = first?.message?.text || first?.message?.content || first?.text || first?.content || '';
          if (typeof msg === 'string' && msg.trim()) title = msg.split('\n')[0].slice(0, 120);
        }
      }

      // Mark chats with no requests as empty
      if (!hasRequests) {
        status = 'empty';
        error = 'Chat has no messages';
      }

      if (!timestamp) timestamp = String(_pickTimestampFromObj(data) || '').trim();
      }
    } catch (e) {
      status = 'read/parse-failed';
      error = String(e && e.message ? e.message : e);
    }
  }

  // last-resort fallbacks (never blank)
  if (!title) title = 'Untitled';
  // Compute ms using robust parser (handles numeric epoch strings)
  const ms = toMs(timestamp, Number(fileObj.mtimeMs || 0));
  timestamp = ms ? new Date(ms).toISOString() : '';

  return {
    id,
    title,
    timestamp,
    timestampMs: Number(ms || Number(fileObj.mtimeMs || 0)),
    workspace: workspaceName,
    workspaceHash,
    folderName,
    filePath,
    mtimeMs: Number(fileObj.mtimeMs || 0),
    size: Number(fileObj.size || 0),
    status,
    error
  };
}

// Return lightweight summaries for all chatSessions/*.json and *.jsonl files
app.get('/workspace-chat-summaries', async (req, res) => {
  try {
    const limit = (typeof req.query.limit !== 'undefined') ? Math.max(1, Number(req.query.limit)) : 5000;
    const maxFileSize = (typeof req.query.maxFileSize !== 'undefined' && isFinite(Number(req.query.maxFileSize)))
      ? Number(req.query.maxFileSize)
      : 50 * 1024 * 1024; // allow big chats in list (we won't drop them)

    const debugMode = String(req.query.debug || '').toLowerCase() === '1';

    // Build workspaceHash -> nice name map from workspace.json
    const workspaceMap = new Map();
    for (const f of filesMap.values()) {
      try {
        if (!f?.webkitRelativePath || f.name !== 'workspace.json') continue;
        const full = f.fullPath || path.join(rootDir, f.webkitRelativePath);
        const txt = await fs.readFile(full, 'utf8').catch(() => null);
        if (!txt) continue;
        const data = JSON.parse(txt);
        const hash = _workspaceHashFromRel(f.webkitRelativePath);
        if (!hash) continue;

        let name = '';
        if (data.folder && typeof data.folder === 'string') {
          const folderPath = data.folder;
          if (folderPath.startsWith('file://')) {
            const url = new URL(folderPath);
            name = decodeURIComponent(url.pathname).split('/').filter(Boolean).pop() || '';
          } else {
            name = folderPath.split('/').pop() || folderPath.split('\\').pop() || '';
          }
        } else if (data.workspace && typeof data.workspace === 'string') {
          const wp = data.workspace;
          if (wp.startsWith('file://')) {
            const url = new URL(wp);
            const fileName = decodeURIComponent(url.pathname).split('/').pop() || '';
            name = fileName.replace(/\.code-workspace$/i, '');
          } else {
            const fileName = wp.split('/').pop() || wp.split('\\').pop() || '';
            name = fileName.replace(/\.code-workspace$/i, '');
          }
        }

        if (!name) name = 'Unknown Project';
        workspaceMap.set(hash, name);
      } catch (e) {
        // ignore
      }
    }

    // Build chatId -> stored title map from chatEditingSessions/*/state.json
    const titleMap = new Map();
    for (const f of filesMap.values()) {
      try {
        const rel = f?.webkitRelativePath || '';
        if (!rel.includes('chatEditingSessions') || !rel.endsWith('/state.json')) continue;

        const sessId = _chatEditingSessionIdFromRel(rel);
        if (!sessId) continue;

        const full = f.fullPath || path.join(rootDir, rel);
        const txt = await fs.readFile(full, 'utf8').catch(() => null);
        if (!txt) continue;
        const data = JSON.parse(txt);

        const t = String(_pickTitleFromObj(data) || '').trim();
        if (t) titleMap.set(sessId, t);
      } catch (e) {
        // ignore
      }
    }

    // Collect chatSessions candidates (do not drop by bytes; sort newest by mtime)
    const candidates = Array.from(filesMap.values())
      .filter(f => {
        if (!f?.webkitRelativePath || !f?.name) return false;
        if (!f.webkitRelativePath.includes('chatSessions')) return false;
        return /^[a-f0-9-]+\.(json|jsonl)$/i.test(f.name);
      })
      .sort((a, b) => Number(b.mtimeMs || 0) - Number(a.mtimeMs || 0));

    const stats = {
      candidates: candidates.length,
      returned: 0,
      tooLarge: 0,
      parseFailed: 0,
      ok: 0
    };

    const summaries = [];
    for (const f of candidates) {
      if (summaries.length >= limit) break;

      const wsHash = _workspaceHashFromRel(f.webkitRelativePath);
      const wsName = workspaceMap.get(wsHash) || '';

      const id = String(f.name).replace(/\.(json|jsonl)$/i, '');
      const storedTitle = titleMap.get(id) || '';

      if (Number(f.size || 0) > maxFileSize) stats.tooLarge++;

      const s = await getChatSummary(f, { storedTitle, workspaceName: wsName });
      if (s.status === 'ok') stats.ok++;
      else stats.parseFailed++;

      summaries.push(s);
    }

    stats.returned = summaries.length;

    if (debugMode) return res.json({ summaries, stats });

    return res.json(summaries);
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
});

// Return full chat data for a single chat id (file name without .json/.jsonl)
app.get('/workspace-chat/:id', async (req, res) => {
  try {
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'Missing id' });
    let file = null;
    for (const f of filesMap.values()) {
      try {
        if (!f || !f.name || !f.webkitRelativePath) continue;
        if (!f.webkitRelativePath.includes('chatSessions')) continue;
        if (String(f.name).replace(/\.(json|jsonl)$/i, '') === id) { file = f; break; }
      } catch (e) {}
    }
    if (!file) return res.status(404).json({ error: 'Chat not found' });
    const fullPath = file.fullPath || path.join(rootDir, file.webkitRelativePath || '');
    let content = '';
    try {
      content = await fs.readFile(fullPath, 'utf8');
    } catch (e) {
      return res.status(500).json({ error: 'Failed to read chat file' });
    }

    // Handle JSONL files - parse and return as JSON
    const isJsonl = String(file.name || '').endsWith('.jsonl');
    if (isJsonl) {
      try {
        const parsed = parseJsonl(content);
        if (!parsed) {
          return res.status(500).json({ error: 'Failed to parse JSONL' });
        }
        return res.json(parsed);
      } catch (e) {
        return res.status(500).json({ error: 'Failed to parse JSONL content' });
      }
    }

    // Serve raw JSON text to avoid server-side double-parse/stringify for large files.
    try {
      res.type('application/json').send(content);
    } catch (e) {
      return res.status(500).json({ error: 'Failed to send chat content' });
    }
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
});

// Search chats by text (scans files on demand; bounded by limits)
app.get('/search-chats', async (req, res) => {
  try {
    const qRaw = String(req.query.q || '').trim();
    const q = qRaw.toLowerCase();
    if (!q) return res.json([]);
    const limit = Math.max(1, Number(req.query.limit || 100));
    const maxFileSize = (typeof req.query.maxFileSize !== 'undefined' && isFinite(Number(req.query.maxFileSize))) ? Number(req.query.maxFileSize) : 5 * 1024 * 1024; // 5MB
    const searchMessagesOnly = String(req.query.messages || '').toLowerCase() === 'true';

    const matches = [];
    for (const f of filesMap.values()) {
      try {
        if (!f || !f.webkitRelativePath) continue;
        if (!f.webkitRelativePath.includes('chatSessions')) continue;
        if (!f.name || !f.name.match(/^[a-f0-9-]+\.(json|jsonl)$/i)) continue;
        const size = Number(f.size || 0);
        if (size > maxFileSize) continue;

        const full = f.fullPath || path.join(rootDir, f.webkitRelativePath);
        let content = null;
        try { content = await fs.readFile(full, 'utf8'); } catch (e) { continue; }

        if (!content) continue;
        const low = content.toLowerCase();
        let matched = false;
        let title = '';
        if (!searchMessagesOnly && low.includes(q)) matched = true;
        try {
          const data = JSON.parse(content || '{}');
          title = data.title || data.name || '';
          if (!matched && Array.isArray(data.requests)) {
            for (const r of data.requests) {
              try {
                const txt = ((r && (r.message && (r.message.content || r.message.text))) || r.text || '') + '';
                if (txt && txt.toLowerCase().includes(q)) { matched = true; break; }
              } catch (e) {}
            }
          }
        } catch (e) {
          // ignore JSON parse failures for search
        }

        if (matched) {
          matches.push({ id: String(f.name).replace(/\.json$/i, ''), name: f.name, webkitRelativePath: f.webkitRelativePath, title: String(title || '').slice(0,200) });
          if (matches.length >= limit) break;
        }
      } catch (e) {
        continue;
      }
    }
    return res.json(matches);
  } catch (e) {
    return res.status(500).json({ error: String(e) });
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

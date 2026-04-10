class GitHubCopilotChatReader {
    constructor() {
        // --- Old working state ---
        this.chats = [];
        this.showJsonPane = false;
        this.clientVerbose = false; // controlled by server watcher-config
        this._debugScroll = true; // turn on verbose scroll/debug logging
        this._jsonStickyAnchor = null;
        this._jsonAnchorObserver = null;
        this._jsonAnchorStopAt = 0;
        this._jsonAnchorRuns = 0;
        this._jsonUserScrolledAt = 0;
        this.clientShowStatus = false; // show status-level logs
        this.fileContentMap = new Map(); // track last-seen file contents to ignore no-op changes
        this._recentlyProcessedPaths = new Map();
        this._processDebounceMs = 1000; // shorter debounce for snappier updates
        this._lastProcessAt = 0;
        this._lastFetchRequestedAt = 0;
        // Rate-limit full (path-less) fetches to avoid repeated heavy scans
        this._fullFetchWindowStart = 0;
        this._fullFetchCount = 0;
        this._fullFetchWindowMs = 5000; // window for counting full fetches (shorter)
        this._maxFullFetchesPerWindow = 6; // allow more frequent full fetches during active use
        this.filteredChats = [];
        this.selectedChat = null;
        this.currentSearchTerm = '';
        this.searchResults = [];
        this.currentSearchIndex = -1;
        this.searchMode = 'text'; // 'text' or 'regex'
        this.overlaySearchMode = 'text'; // 'text' or 'regex'
        // watcher websocket state
        this.watcherWS = null;
        this.watcherReconnectDelay = 1000;
        this.watcherDebounceTimer = null;
        this.watcherReconnectAttempts = 0;
        // Track retry attempts for files that appear incomplete during processing
        this._fileRetryAttempts = new Map();
        this._hasAnyChatsProcessed = false;
        // summaries and on-demand bodies
        this.chatSummaries = [];
        this.chatBodies = {};

        // --- Virtualization state ---
        this.jsonVirtual = {
            first: 0,
            size: 30,
            total: 0,
            avgHeight: 40,
            scrollTop: 0
        };
        this.chatVirtual = {
            first: 0,
            size: 30,
            total: 0,
            avgHeight: 80,
            scrollTop: 0
        };

        // Stable DOM rendering + lazy hydration state
        this._renderedChatId = null;
        this._renderedChatMsgCount = 0;
        this._chatObserver = null;
        this._chatHtmlCache = new Map();
        this._chatClickHooked = false;
        this._suspendJsonBackgroundHydration = false;
        this._jsonSnippetCache = new Map(); // key: `${chatId}:${msgIndex}` -> json string
        this._jsonSearchToken = 0;
        this._globalSearchHits = new Map(); // chatId -> { count, preview }
        this._globalSearchToken = 0;
        this._chatTextCache = new Map(); // chatId -> big string

        // --- Init ---
        this.init();
    }

    async searchJson(q, isRegex = false) {
        try {
            const container = document.getElementById('jsonMessagesContainer');
            if (!container) return;
            // track user scrolls so we don’t fight them when re-centering
            try {
                if (!container._jsonScrollHooked) {
                    container.addEventListener('scroll', () => {
                        this._jsonUserScrolledAt = Date.now();
                    }, { passive: true, capture: true });
                    container._jsonScrollHooked = true;
                }
            } catch (e) {}

            // default args from UI when not provided
            try {
                if (typeof q !== 'string') {
                    q = (document.getElementById('jsonSearchInput')?.value || '').trim();
                } else {
                    q = q.trim();
                }
                if (typeof isRegex !== 'boolean') {
                    isRegex = !!document.getElementById('jsonSearchRegexModeBtn')?.classList.contains('active');
                }
            } catch (e) {}

            // clear previous highlights and state
            this.clearJsonSearch(true);
            console.debug('searchJson: query=', q, 'isRegex=', isRegex);
            if (!q) return;

            this._jsonSearchMatches = []; // DOM-created spans (capped)
            this._jsonSearchMatchesFull = []; // full logical match list
            this._jsonSearchIndex = -1;

            // New approach: compute match offsets in the exact JSON string we render into <pre>
            const chat = this.selectedChat;
            if (!chat) return;

            // ensure shells exist
            try { await this.renderJsonPaneMessages(chat); } catch (e) {}

            const token = ++this._jsonSearchToken;

            this._jsonSearchMatchesFull = [];
            this._jsonSearchMatches = [];
            this._jsonSearchIndex = -1;

            const MAX = 4000;

            // Build regex safe copy
            let patternRe = null;
            try {
                if (isRegex) patternRe = new RegExp(q, 'gi');
                else patternRe = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
            } catch (e) { return; }

            for (let msgIndex = 0; msgIndex < chat.messages.length; msgIndex++) {
                if (token !== this._jsonSearchToken) return;
                try {
                    const txt = this._getJsonSnippetString(chat, msgIndex);
                    if (!txt) continue;
                    const flags = patternRe.flags.includes('g') ? patternRe.flags : (patternRe.flags + 'g');
                    const rr = new RegExp(patternRe.source, flags);
                    let m;
                    while ((m = rr.exec(txt)) !== null) {
                        this._jsonSearchMatchesFull.push({ msgIndex, start: m.index, length: m[0].length, text: m[0] });
                        if (m.index === rr.lastIndex) rr.lastIndex++;
                        if (this._jsonSearchMatchesFull.length >= MAX) break;
                    }
                } catch (e) {}
                if (this._jsonSearchMatchesFull.length >= MAX) break;
            }

            const total = this._jsonSearchMatchesFull.length;
            if (!total) {
                const info = document.getElementById('jsonSearchResults'); if (info) info.textContent = 'No results';
                return;
            }

            this._jsonSearchIndex = 0;
            try { await this._gotoJsonSearchResult(0, 'searchJson-first'); } catch (e) {}
            const counter = document.getElementById('jsonSearchCounter'); if (counter) counter.textContent = `1 of ${total}`;
            const info = document.getElementById('jsonSearchResults'); if (info) info.textContent = `1 of ${total}`;
        } catch (e) { console.error('searchJson failed', e); }
    }

    async goToNextJsonResult() {
        const full = this._jsonSearchMatchesFull || [];
        if (!full.length) return;
        this._jsonSearchIndex = (this._jsonSearchIndex + 1) % full.length;
        await this._gotoJsonSearchResult(this._jsonSearchIndex, 'next');
        const total = full.length;
        const counter = document.getElementById('jsonSearchCounter'); if (counter) counter.textContent = `${this._jsonSearchIndex + 1} of ${total}`;
        const info = document.getElementById('jsonSearchResults'); if (info) info.textContent = `${this._jsonSearchIndex + 1} of ${total}`;
    }

    async goToPreviousJsonResult() {
        const full = this._jsonSearchMatchesFull || [];
        if (!full.length) return;
        this._jsonSearchIndex = (this._jsonSearchIndex - 1 + full.length) % full.length;
        await this._gotoJsonSearchResult(this._jsonSearchIndex, 'prev');
        const total = full.length;
        const counter = document.getElementById('jsonSearchCounter'); if (counter) counter.textContent = `${this._jsonSearchIndex + 1} of ${total}`;
        const info = document.getElementById('jsonSearchResults'); if (info) info.textContent = `${this._jsonSearchIndex + 1} of ${total}`;
    }

    clearJsonSearch(keepInput = false) {
        try {
            const container = document.getElementById('jsonMessagesContainer');
            if (!container) return;
            container.querySelectorAll('.json-message.search-hit').forEach(el => el.classList.remove('search-hit','current'));
            // restore any modified pre content by resetting to plain text (do not remove/replace spans directly)
            container.querySelectorAll('pre').forEach(pre => {
                try { pre.textContent = pre.textContent || ''; } catch (e) {}
            });
            this._jsonSearchMatches = [];
            this._jsonSearchMatchesFull = [];
            this._jsonSearchIndex = -1;
            try { this._clearTransientJsonHighlight(); } catch (e) {}
            if (!keepInput) {
                try { const q = document.getElementById('jsonSearchInput'); if (q) q.value = ''; } catch (e) {}
                try { const info = document.getElementById('jsonSearchResults'); if (info) info.textContent = ''; } catch (e) {}
            }
            try { const counter = document.getElementById('jsonSearchCounter'); if (counter) counter.textContent = ''; } catch (e) {}
        } catch (e) {}
    }

    _ensureJsonSearchBox(opts = {}) {
        try {
            if (document.getElementById('jsonSearchBox')) return; // already present
            const headerTop = document.querySelector('.chat-header-top');
            const box = document.createElement('div');
            box.className = 'chat-search-box';
            box.id = 'jsonSearchBox';
            box.style.display = 'none'; // hidden until JSON pane opens

            // build inner structure to EXACTLY mirror chat search (no wrapper divs)
            const modeToggle = document.createElement('div');
            modeToggle.className = 'search-mode-toggle';
            const textBtn = document.createElement('button'); textBtn.className = 'mode-btn active'; textBtn.id = 'jsonSearchTextModeBtn'; textBtn.textContent = 'Text';
            const regexBtn = document.createElement('button'); regexBtn.className = 'mode-btn'; regexBtn.id = 'jsonSearchRegexModeBtn'; regexBtn.textContent = 'Regex';
            modeToggle.appendChild(textBtn); modeToggle.appendChild(regexBtn);

            const input = document.createElement('input'); input.type = 'text'; input.id = 'jsonSearchInput'; input.placeholder = 'Search JSON...'; input.autocomplete = 'off';
            const prev = document.createElement('button'); prev.id = 'jsonSearchPrev'; prev.textContent = '↑';
            const next = document.createElement('button'); next.id = 'jsonSearchNext'; next.textContent = '↓';
            const clear = document.createElement('button'); clear.id = 'jsonSearchClear'; clear.textContent = 'Clear';
            const info = document.createElement('span'); info.className = 'search-results-info'; info.id = 'jsonSearchResults';

            // Add all children directly to box (same structure as chat search)
            box.appendChild(modeToggle);
            box.appendChild(input);
            box.appendChild(prev);
            box.appendChild(next);
            box.appendChild(clear);
            box.appendChild(info);

            if (opts.placeUnderChatHeader && headerTop) {
                const chatSearch = headerTop.querySelector('#chatSearchBox');
                if (chatSearch && chatSearch.parentElement) chatSearch.parentElement.insertBefore(box, chatSearch.nextSibling);
                else headerTop.appendChild(box);
            } else if (headerTop) {
                headerTop.appendChild(box);
            } else {
                // fallback: insert into json pane above messages
                const pane = document.getElementById('jsonPane');
                const blurb = pane && pane.querySelector('#jsonPaneBlurb');
                const anchor = pane && pane.querySelector('#jsonMessagesContainer');
                if (blurb && blurb.parentElement) blurb.parentElement.insertBefore(box, blurb.nextSibling);
                else if (anchor && pane) pane.insertBefore(box, anchor);
                else if (pane) pane.appendChild(box);
            }

            // Wire handlers
            let debounce = null;
            input.addEventListener('input', (e) => { clearTimeout(debounce); debounce = setTimeout(() => this.searchJson(), 200); });
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(debounce);
                    // If results exist, advance; otherwise run search
                    const total = (this._jsonSearchMatchesFull && this._jsonSearchMatchesFull.length) || (this._jsonSearchMatches && this._jsonSearchMatches.length) || 0;
                    if (total > 0) {
                        if (e.shiftKey) this.goToPreviousJsonResult();
                        else this.goToNextJsonResult();
                    } else {
                        this.searchJson();
                    }
                }
            });
            prev.addEventListener('click', () => this.goToPreviousJsonResult());
            next.addEventListener('click', () => this.goToNextJsonResult());
            clear.addEventListener('click', () => { input.value = ''; this.clearJsonSearch(); });
            textBtn.addEventListener('click', () => { textBtn.classList.add('active'); regexBtn.classList.remove('active'); this.searchJson(); });
            regexBtn.addEventListener('click', () => { regexBtn.classList.add('active'); textBtn.classList.remove('active'); this.searchJson(); });
        } catch (e) {
            console.error('_ensureJsonSearchBox failed', e);
        }
    }

    // Build a RegExp from user input and mode. Returns RegExp or null.
    buildUserRegex(input, mode) {
        try {
            const q = String(input || '');
            if (!q) return null;
            if (mode === 'regex') {
                try {
                    let pattern = q;
                    let flags = 'gi';
                    const m = pattern.match(/^\(\?([a-z]+)\)/i);
                    if (m) {
                        const allowed = (m[1] || '').toLowerCase().replace(/[^gimsuy]/g, '');
                        pattern = pattern.slice(m[0].length);
                        flags = Array.from(new Set((flags + allowed).split(''))).join('');
                    }
                    return new RegExp(pattern, flags);
                } catch (e) { return null; }
            }
            // Text mode: always escape special chars so any literal string works
            const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            try { return new RegExp(esc, 'gi'); } catch (e) { return null; }
        } catch (e) { return null; }
    }

    // Prune noisy fields from JSON so the viewer focuses on message text and important keys
    pruneNoise(obj) {
        try {
            if (obj === null || typeof obj !== 'object') return obj;
            if (Array.isArray(obj)) {
                const arr = obj.map(it => this.pruneNoise(it)).filter(v => v !== undefined && (typeof v !== 'object' || (Array.isArray(v) ? v.length : Object.keys(v).length)));
                return arr.length ? arr : undefined;
            }
            const out = {};
            for (const k of Object.keys(obj)) {
                try {
                    const v = obj[k];
                    if (v === undefined) continue;
                    if (v === null || typeof v !== 'object') { out[k] = v; continue; }
                    const pv = this.pruneNoise(v);
                    if (pv === undefined) continue;
                    if (typeof pv === 'object' && !Array.isArray(pv) && Object.keys(pv).length === 0) continue;
                    out[k] = pv;
                } catch (e) {}
            }
            return Object.keys(out).length ? out : undefined;
        } catch (e) { return undefined; }
    }

    async init() {
        if (this._initPromise) return this._initPromise;
        this._initPromise = (async () => {
        // Mirror server verbosity to reduce console noise unless server asked for logs
        try { await this.fetchWatcherConfig(); } catch (e) {}
        // Load saved preferences (auto-detect setting, etc.)
        try { this.loadPreferences(); } catch (e) {}
        this.bindEvents();
        // Inject CSS to hide any .json-pane-header so the tip blurb sits flush
        try {
            const existing = document.getElementById('copilot-hide-json-header');
            if (!existing) {
                const s = document.createElement('style');
                s.id = 'copilot-hide-json-header';
                s.textContent = '.json-pane-header{display:none !important;}';
                document.head.appendChild(s);
            }
        } catch (e) {}
        // Ensure `showJsonBtn` click handler is bound even if the element wasn't present
        try {
            const showJsonBtn = document.getElementById('showJsonBtn');
            if (showJsonBtn) {
                // Attach a resilient handler that toggles the pane and calls openJsonPane()
                showJsonBtn.addEventListener('click', (e) => {
                    try {
                        this.showJsonPane = !this.showJsonPane;
                        if (this.showJsonPane) {
                            showJsonBtn.classList.add('active');
                            this.openJsonPane();
                        } else {
                            showJsonBtn.classList.remove('active');
                            this.closeJsonPane();
                        }
                    } catch (err) {}
                });
            }
        } catch (e) {}
        // Fallback: document-level delegate in case the button is dynamically replaced
        try {
            document.addEventListener('click', (ev) => {
                try {
                    const t = ev.target;
                    if (!t) return;
                    // If clicked element or its parent is the showJsonBtn, handle toggle
                    if (t.id === 'showJsonBtn' || (t.parentElement && t.parentElement.id === 'showJsonBtn')) {
                        ev.preventDefault();
                        const btn = document.getElementById('showJsonBtn');
                        if (!btn) return;
                        this.showJsonPane = !this.showJsonPane;
                        if (this.showJsonPane) {
                            try { btn.classList.add('active'); } catch (e) {}
                            try { this.openJsonPane(); } catch (e) {}
                        } else {
                            try { btn.classList.remove('active'); } catch (e) {}
                            try { this.closeJsonPane(); } catch (e) {}
                        }
                    }
                } catch (e) {}
            });
        } catch (e) {}
        this.updateChatCount();
        // Auto-trigger folder selection on first visit
        this.showInitialMessage();
            // Try auto-detecting workspaceStorage on init, then connect watcher
            try {
                if (this.prefs?.autoDetect !== false) {
                    await this.autoDetectWatcher();
                }
            } catch (e) {
                // ignore
            }
            // Attempt to connect to a local watcher server (optional)
            this.connectToWatcher();
            // Load chat summaries (lightweight) so the selector can populate quickly
            try { await this.loadChatSummaries(); } catch (e) { /* ignore */ }
        })();
        return this._initPromise;
    }

    loadPreferences() {
        try {
            const raw = localStorage.getItem('copilotChatReader.prefs');
            this.prefs = raw ? JSON.parse(raw) : { autoDetect: true };
            // ensure defaults
            if (typeof this.prefs.autoDetect === 'undefined') this.prefs.autoDetect = true;
            if (typeof this.prefs.showStatus === 'undefined') this.prefs.showStatus = false;
            if (typeof this.prefs.verbose === 'undefined') this.prefs.verbose = false;
            if (typeof this.prefs.prefsOpen === 'undefined') this.prefs.prefsOpen = false;
            if (typeof this.prefs.wrapCode === 'undefined') this.prefs.wrapCode = false;
            // reflect UI
            const chk = document.getElementById('prefAutoDetect');
            if (chk) chk.checked = !!this.prefs.autoDetect;
            // mirror saved log prefs into checkboxes if present
            const prefVerboseEl = document.getElementById('prefVerbose');
            const prefShowStatusEl = document.getElementById('prefShowStatus');
            if (prefVerboseEl) prefVerboseEl.checked = !!this.prefs.verbose;
            if (prefShowStatusEl) prefShowStatusEl.checked = !!this.prefs.showStatus;
            // restore prefs modal open state
            const prefsModal = document.getElementById('prefsModal');
            if (prefsModal) prefsModal.style.display = this.prefs.prefsOpen ? 'block' : 'none';
            // Apply wrap preference to body class so CSS can react
            try {
                if (this.prefs.wrapCode) document.body.classList.add('wrap-code');
                else document.body.classList.remove('wrap-code');
            } catch (e) {}
        } catch (e) {
            this.prefs = { autoDetect: true };
        }
    }

    savePreferences() {
        try {
            localStorage.setItem('copilotChatReader.prefs', JSON.stringify(this.prefs || {}));
        } catch (e) {}
    }

    async fetchWatcherConfig() {
        try {
            const res = await fetch('http://localhost:3001/watcher-config');
            if (!res.ok) return;
            const cfg = await res.json();
            this.clientVerbose = !!cfg.verbose;
            this.clientShowStatus = !!cfg.showStatus;
            // Mirror into saved preferences
            this.prefs = this.prefs || {};
            this.prefs.verbose = !!cfg.verbose;
            this.prefs.showStatus = !!cfg.showStatus;
            this.savePreferences();
        } catch (e) {
            // ignore
        }
    }

    async setWatcherConfig(level) {
        // level: 'quiet' | 'status' | 'verbose'
        const body = { verbose: false, showStatus: false };
        if (level === 'status') body.showStatus = true;
        if (level === 'verbose') { body.showStatus = true; body.verbose = true; }

        try {
            const res = await fetch('http://localhost:3001/watcher-config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            if (!res.ok) throw new Error('Failed to set watcher-config');
            const data = await res.json();
            this.clientVerbose = !!data.config.verbose;
            this.clientShowStatus = !!data.config.showStatus;
        } catch (e) {
            console.warn('Could not update watcher-config:', e.message);
        }
    }

    logVerbose(...args) {
        if (this.clientVerbose) console.debug(...args);
    }

    logStatus(...args) {
        if (this.clientShowStatus) console.info(...args);
    }

    appendWatcherLog(entry) {
        try {
            const watcherLogsEl = document.getElementById('watcherLogs');
            if (!watcherLogsEl || !entry) return;
            // Respect current UI preferences for which levels to show
            const level = (entry.level || 'info').toLowerCase();
            const showVerbose = !!(this.prefs && this.prefs.verbose);
            const showStatus = !!(this.prefs && this.prefs.showStatus);
            if (level === 'debug' && !showVerbose) return;
            if (level === 'info' && !showStatus && !showVerbose) return;
            const line = document.createElement('div');
            line.className = 'watcher-log-entry';
            const up = entry.level ? String(entry.level).toUpperCase() : 'INFO';
            line.textContent = `[${entry.ts || new Date().toISOString()}] ${up}: ${entry.text || ''}`;
            watcherLogsEl.appendChild(line);
            // auto-scroll to bottom
            watcherLogsEl.scrollTop = watcherLogsEl.scrollHeight;
        } catch (e) {
            // ignore
        }
    }

    async autoDetectWatcher() {
        // Retry with backoff so we catch the server while it's still deferring its initial scan.
        const MAX_ATTEMPTS = 10;
        const DELAY_MS = 300; // total ~3s max
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                this.logVerbose(`Auto-detect attempt ${attempt}/${MAX_ATTEMPTS}`);
                const res = await fetch('http://localhost:3001/auto-set-watch-path', { method: 'POST' });
                        if (res.ok) {
                    const data = await res.json();
                    if (data.ok && data.path) {
                        const fileInfo = document.getElementById('fileInfo');
                        if (fileInfo) fileInfo.textContent = `Watcher auto-set to ${data.path}`;
                        // Trigger an immediate fetch of workspace files for quick UI update
                                try { await this.loadChatSummaries(); } catch (e) { /* ignore */ }
                        return true;
                    } else {
                        // Server responded but didn't find a workspaceStorage; stop retrying
                        return false;
                    }
                }
            } catch (e) {
                // server not reachable yet; continue retrying
            }

            // Wait before next attempt
            await new Promise(resolve => setTimeout(resolve, DELAY_MS));
        }

        console.warn('Auto-detect failed after multiple attempts');
        return false;
    }

    initPanelResize() {
        const handle = document.getElementById('panelResizeHandle');
        const leftPanel = document.querySelector('.chat-list-panel');
        if (!handle || !leftPanel) return;

        let isResizing = false;
        let startX = 0;
        let startWidth = 0;

        handle.addEventListener('mousedown', (e) => {
            isResizing = true;
            startX = e.clientX;
            startWidth = leftPanel.offsetWidth;
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            e.preventDefault();
        });

        document.addEventListener('mousemove', (e) => {
            if (!isResizing) return;
            const delta = e.clientX - startX;
            const newWidth = Math.max(200, Math.min(600, startWidth + delta));
            leftPanel.style.width = `${newWidth}px`;
        });

        document.addEventListener('mouseup', () => {
            if (isResizing) {
                isResizing = false;
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
            }
        });
    }

    bindEvents() {
        document.getElementById('loadRealChatsBtn').addEventListener('click', () => this.loadRealChats());
        document.getElementById('fileInput').addEventListener('change', (e) => this.handleFiles(e.target.files));
        
        const globalInput = document.getElementById('searchInput');
        if (globalInput) {
            // create button + spinner (once)
            if (!document.getElementById('globalSearchBtn')) {
                const btn = document.createElement('button');
                btn.id = 'globalSearchBtn';
                btn.textContent = 'Search';
                btn.title = 'Search all chats (Enter)';

                const spinWrap = document.createElement('span');
                spinWrap.id = 'globalSearchSpinner';
                spinWrap.style.display = 'none';
                spinWrap.innerHTML = `<span class="spinner"></span>`;

                globalInput.insertAdjacentElement('afterend', btn);
                btn.insertAdjacentElement('afterend', spinWrap);

                btn.addEventListener('click', () => this.performGlobalSearch(globalInput.value));
            }

            globalInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this.performGlobalSearch(globalInput.value);
                }
            });
        }
        
        // Dedicated chat search events (debounced to avoid lag on every keystroke)
        let _chatSearchDebounce = null;
        document.getElementById('chatSearchInput').addEventListener('input', (e) => {
            clearTimeout(_chatSearchDebounce);
            _chatSearchDebounce = setTimeout(() => this.performChatSearch(e.target.value), 200);
        });
        document.getElementById('chatSearchInput').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                clearTimeout(_chatSearchDebounce);
                // If we already have results, advance; otherwise run search first
                const fullCount = (this.searchResultsFull && this.searchResultsFull.length) || (this.searchResults && this.searchResults.length) || 0;
                if (fullCount > 0) {
                    if (e.shiftKey) this.goToPreviousResult();
                    else this.goToNextResult();
                } else {
                    this.performChatSearch(document.getElementById('chatSearchInput').value);
                    // After search, go to first result if any logical matches
                    const afterCount = (this.searchResultsFull && this.searchResultsFull.length) || (this.searchResults && this.searchResults.length) || 0;
                    if (afterCount > 0) {
                        this.currentSearchIndex = 0;
                        this.updateCurrentHighlight();
                    }
                }
            }
        });
        document.getElementById('chatSearchPrev').addEventListener('click', () => this.goToPreviousResult());
        document.getElementById('chatSearchNext').addEventListener('click', () => this.goToNextResult());
        document.getElementById('chatSearchClear').addEventListener('click', () => this.clearChatSearch());
        // Wrap toggle button for code blocks
        try {
            const wrapBtn = document.getElementById('wrapCodeBtn');
            if (wrapBtn) {
                wrapBtn.addEventListener('click', () => {
                    try {
                        this.prefs = this.prefs || {};
                        this.prefs.wrapCode = !this.prefs.wrapCode;
                        this.savePreferences();
                        if (this.prefs.wrapCode) {
                            document.body.classList.add('wrap-code');
                            wrapBtn.classList.add('active');
                        } else {
                            document.body.classList.remove('wrap-code');
                            wrapBtn.classList.remove('active');
                        }
                    } catch (e) {}
                });
                // set initial state
                try {
                    if (this.prefs && this.prefs.wrapCode) {
                        document.body.classList.add('wrap-code');
                        wrapBtn.classList.add('active');
                    } else {
                        document.body.classList.remove('wrap-code');
                        wrapBtn.classList.remove('active');
                    }
                } catch (e) {}
            }
            // Show-in-JSON button
            const showJsonBtn = document.getElementById('showJsonBtn');
            const closeJsonBtn = document.getElementById('closeJsonBtn');
            if (showJsonBtn) {
                showJsonBtn.addEventListener('click', () => {
                    try {
                        this.showJsonPane = !this.showJsonPane;
                        // toggle active class to make it blue when active
                        if (this.showJsonPane) {
                            showJsonBtn.classList.add('active');
                            this.openJsonPane();
                        } else {
                            showJsonBtn.classList.remove('active');
                            this.closeJsonPane();
                        }
                    } catch (e) {}
                });
                // initial state reflect
                try { if (this.showJsonPane) showJsonBtn.classList.add('active'); else showJsonBtn.classList.remove('active'); } catch (e) {}
            }
            if (closeJsonBtn) {
                // repurpose close button: close the tip (blurb) rather than closing the whole pane
                closeJsonBtn.addEventListener('click', () => {
                    try {
                        const blurb = document.getElementById('jsonPaneBlurb');
                        if (blurb) {
                            blurb.style.display = 'none';
                            this._jsonBlurbHidden = true;
                        }
                    } catch (e) {}
                });
            }
            // copyJsonBtn removed: raw-JSON viewer/copy removed per preference
        } catch (e) {}
        
        // Panel resize handle
        this.initPanelResize();
        
        // Header collapse toggle
        const toggleHeaderBtn = document.getElementById('toggleHeaderDetails');
        const headerDetails = document.getElementById('headerDetails');
        if (toggleHeaderBtn && headerDetails) {
            toggleHeaderBtn.addEventListener('click', () => {
                const isCollapsed = headerDetails.classList.toggle('collapsed');
                toggleHeaderBtn.classList.toggle('collapsed', isCollapsed);
                const chatHeader = document.querySelector('.chat-header');
                if (chatHeader) {
                    chatHeader.classList.toggle('compact', isCollapsed);
                }
            });
        }
        
        // Preferences modal controls will handle log-level toggles
        // Preferences modal
        const prefsBtn = document.getElementById('prefsBtn');
        const toggleNavBtn = document.getElementById('toggleNavBtn');
        const prefsModal = document.getElementById('prefsModal');
        const prefAutoDetect = document.getElementById('prefAutoDetect');
        const setWatchPathBtn = document.getElementById('setWatchPathBtn');
        const chooseWatchPath = document.getElementById('chooseWatchPath');
        const autoDetectNow = document.getElementById('autoDetectNow');

        // prefs button toggles the modal; open -> fetch logs/config and populate path
        // Delegated click handler for chat list items (avoids fragile inline onclick)
        try {
            const chatListEl = document.getElementById('chatList');
            if (chatListEl && !chatListEl._clickBound) {
                chatListEl.addEventListener('click', (ev) => {
                    const item = ev.target?.closest?.('.chat-item');
                    const id = item?.dataset?.chatId;
                    if (id) {
                        console.info('[ui] chat click', { id });
                        this.selectChat(id);
                    }
                });
                chatListEl._clickBound = true;
            }
        } catch (e) {}
        if (prefsBtn && prefsModal) {
            prefsBtn.addEventListener('click', async () => {
                const wasOpen = prefsModal.style.display === 'block';
                if (wasOpen) {
                    prefsModal.style.display = 'none';
                    this.prefs.prefsOpen = false;
                    this.savePreferences();
                    return;
                }

                // opening modal: populate current watch path and fetch logs/config
                try {
                    const res = await fetch('http://localhost:3001/watch-path');
                    if (res.ok) {
                        const data = await res.json();
                        const inp = document.getElementById('prefWatchPath');
                        if (inp && data.path) inp.value = data.path;
                    }
                } catch (e) {}

                prefsModal.style.display = 'block';
                this.prefs.prefsOpen = true;
                this.savePreferences();

                // fetch recent logs
                try {
                    const res2 = await fetch('http://localhost:3001/watcher-logs');
                    if (res2.ok) {
                        const data = await res2.json();
                        const watcherLogsEl = document.getElementById('watcherLogs');
                        if (watcherLogsEl && Array.isArray(data.logs)) {
                            watcherLogsEl.innerHTML = '';
                            data.logs.forEach(entry => this.appendWatcherLog(entry));
                        }
                    }
                } catch (e) {}

                // fetch server config and mirror into local UI
                try {
                    const res3 = await fetch('http://localhost:3001/watcher-config');
                    if (res3.ok) {
                        const cfg = await res3.json();
                        const prefVerboseEl = document.getElementById('prefVerbose');
                        const prefShowStatusEl = document.getElementById('prefShowStatus');
                        if (prefVerboseEl) prefVerboseEl.checked = !!cfg.verbose;
                        if (prefShowStatusEl) prefShowStatusEl.checked = !!cfg.showStatus;
                        // mirror into internal state
                        this.clientVerbose = !!cfg.verbose;
                        this.clientShowStatus = !!cfg.showStatus;
                        this.prefs.verbose = !!cfg.verbose;
                        this.prefs.showStatus = !!cfg.showStatus;
                        this.savePreferences();
                    }
                } catch (e) {}
            });
        }

        if (toggleNavBtn) {
            toggleNavBtn.addEventListener('click', () => {
                try {
                    document.body.classList.toggle('nav-open');
                } catch (e) {}
            });
        }

        if (prefAutoDetect) {
            prefAutoDetect.addEventListener('change', (e) => {
                this.prefs = this.prefs || {};
                this.prefs.autoDetect = !!e.target.checked;
                this.savePreferences();
            });
        }

        if (setWatchPathBtn) {
            setWatchPathBtn.addEventListener('click', async () => {
                const inp = document.getElementById('prefWatchPath');
                if (!inp) return;
                const p = inp.value.trim();
                if (!p) return alert('Enter a path');
                try {
                    const res = await fetch('http://localhost:3001/set-watch-path', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p })
                    });
                    const data = await res.json();
                    if (res.ok && data.ok) {
                        alert('Watcher set to ' + data.path);
                        // Clear last-seen file contents so subsequent scans are processed
                        try { this.fileContentMap = new Map(); } catch (e) {}
                    } else {
                        alert('Failed to set watcher: ' + (data.error || JSON.stringify(data)));
                    }
                } catch (e) { alert('Error: ' + e.message); }
            });
        }

        if (chooseWatchPath) {
            chooseWatchPath.addEventListener('click', async () => {
                if (window.electronAPI && window.electronAPI.showOpenDialog) {
                    const res = await window.electronAPI.showOpenDialog({ properties: ['openDirectory'] });
                    if (res && !res.canceled && res.filePaths && res.filePaths[0]) {
                        const inp = document.getElementById('prefWatchPath');
                        if (inp) inp.value = res.filePaths[0];
                    }
                } else {
                    alert('Folder chooser only available in the Electron app');
                }
            });
        }

        if (autoDetectNow) {
            autoDetectNow.addEventListener('click', async () => {
                try {
                    const res = await fetch('http://localhost:3001/auto-set-watch-path', { method: 'POST' });
                    const data = await res.json();
                    if (res.ok && data.ok) {
                        alert('Auto-detect set watcher to ' + data.path);
                        const inp = document.getElementById('prefWatchPath');
                        if (inp) inp.value = data.path;
                    } else {
                        alert('Auto-detect failed: ' + (data.error || JSON.stringify(data)));
                    }
                } catch (e) { alert('Error: ' + e.message); }
            });
        }
        
        // Mode toggle buttons
        document.getElementById('textModeBtn').addEventListener('click', () => this.setSearchMode('text'));
        document.getElementById('regexModeBtn').addEventListener('click', () => this.setSearchMode('regex'));
        document.getElementById('chatSearchTextModeBtn').addEventListener('click', () => this.setChatSearchMode('text'));
        document.getElementById('chatSearchRegexModeBtn').addEventListener('click', () => this.setChatSearchMode('regex'));
        document.getElementById('overlayTextModeBtn').addEventListener('click', () => this.setOverlaySearchMode('text'));
        document.getElementById('overlayRegexModeBtn').addEventListener('click', () => this.setOverlaySearchMode('regex'));
        
        // In-chat search events (overlay)
        const inChatInput = document.getElementById('inChatSearchInput');
        if (inChatInput) {
            let _overlayChatSearchDebounce = null;
            inChatInput.addEventListener('input', (e) => {
                clearTimeout(_overlayChatSearchDebounce);
                _overlayChatSearchDebounce = setTimeout(() => this.performInChatSearch(e.target.value), 200);
            });
            inChatInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(_overlayChatSearchDebounce);
                    const fullCount = (this.searchResultsFull && this.searchResultsFull.length) || (this.searchResults && this.searchResults.length) || 0;
                    if (fullCount > 0) {
                        if (e.shiftKey) this.goToPreviousResult();
                        else this.goToNextResult();
                    } else {
                        this.performInChatSearch(inChatInput.value);
                        const afterCount = (this.searchResultsFull && this.searchResultsFull.length) || (this.searchResults && this.searchResults.length) || 0;
                        if (afterCount > 0) {
                            this.currentSearchIndex = 0;
                            this.updateCurrentHighlight();
                        }
                    }
                }

                if (e.key === 'Escape') {
                    this.closeInChatSearch();
                }
            });
        }

        // Watcher logs UI and controls
        const watcherLogsEl = document.getElementById('watcherLogs');
        const prefVerboseEl = document.getElementById('prefVerbose');
        const prefShowStatusEl = document.getElementById('prefShowStatus');
        const clearLogsBtn = document.getElementById('clearLogsBtn');

        async function postWatcherConfig(verbose, showStatus) {
            try {
                const r = await fetch('http://localhost:3001/watcher-config', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ verbose, showStatus })
                });
                if (!r.ok) return null;
                return await r.json();
            } catch (e) { return null; }
        }

        if (prefVerboseEl) {
            prefVerboseEl.addEventListener('change', async (e) => {
                const verbose = !!e.target.checked;
                const showStatus = !!(prefShowStatusEl && prefShowStatusEl.checked);
                const res = await postWatcherConfig(verbose, showStatus);
                if (res && res.config) {
                    this.clientVerbose = !!res.config.verbose;
                    this.clientShowStatus = !!res.config.showStatus;
                    this.prefs.verbose = !!res.config.verbose;
                    this.prefs.showStatus = !!res.config.showStatus;
                    this.savePreferences();
                }
            });
        }

        if (prefShowStatusEl) {
            prefShowStatusEl.addEventListener('change', async (e) => {
                const showStatus = !!e.target.checked;
                const verbose = !!(prefVerboseEl && prefVerboseEl.checked);
                const res = await postWatcherConfig(verbose, showStatus);
                if (res && res.config) {
                    this.clientVerbose = !!res.config.verbose;
                    this.clientShowStatus = !!res.config.showStatus;
                    this.prefs.verbose = !!res.config.verbose;
                    this.prefs.showStatus = !!res.config.showStatus;
                    this.savePreferences();
                }
            });
        }

        if (clearLogsBtn && watcherLogsEl) {
            clearLogsBtn.addEventListener('click', () => { watcherLogsEl.innerHTML = ''; });
        }
        document.getElementById('prevResult').addEventListener('click', () => this.goToPreviousResult());
        document.getElementById('nextResult').addEventListener('click', () => this.goToNextResult());
        document.getElementById('closeSearch').addEventListener('click', () => this.closeInChatSearch());
        
        // Keyboard shortcuts
        document.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'f' && this.selectedChat) {
                e.preventDefault();
                this.openInChatSearch();
            }
        });
    }

    showInitialMessage() {
        const chatList = document.getElementById('chatList');
        chatList.innerHTML = `
            <div class="loading">
                <h4>Ready to Load Your Chats</h4>
                <p>Click "Select Workspace Storage Folder" above to get started.</p>
                <div style="margin: 1rem 0; padding: 1rem; background-color: #2d2d30; border-radius: 8px; border-left: 4px solid #007acc;">
                    <strong>💡 Tip:</strong> Navigate to:<br>
                    <code style="background-color: #3c3c3c; padding: 0.2rem 0.4rem; border-radius: 3px; font-family: monospace;">~/Library/Application Support/Code/User/workspaceStorage/</code>
                </div>
            </div>
        `;
    }

    loadRealChats() {
        document.getElementById('fileInput').click();
    }

    async handleFiles(files) {
        const loadButton = document.getElementById('loadRealChatsBtn');
        const chatList = document.getElementById('chatList');
        const fileInfo = document.getElementById('fileInfo');
        // Preserve the chat list scroll position and height before we replace the DOM
        const initialChatListScroll = chatList ? chatList.scrollTop : 0;
        const initialChatListScrollHeight = chatList ? chatList.scrollHeight : 0;
        
        
        loadButton.disabled = true;
        loadButton.textContent = 'Processing...';
        chatList.innerHTML = '<div class="loading"><div class="spinner"></div>Processing workspace storage...</div>';
        
        try {
            const chatSessions = [];
            const titleMap = new Map(); // Store titles found in editing sessions
            const workspaceMap = new Map(); // Store workspace names found in workspace.json files
            let processedFiles = 0;
            let chatFiles = 0;
            
            // Convert FileList to Array
            const fileArray = Array.from(files);
            // Keep a reference so other handlers can use the last-loaded list safely
            this._lastFileArray = fileArray;
            
            this.logStatus(`\n=== STARTING FILE PROCESSING ===`);
            this.logStatus(`Total files to process: ${fileArray.length}`);
            
            // Debug: Show some file paths to understand structure
            this.logStatus('Sample file paths:');
            fileArray.slice(0, 10).forEach(file => {
                this.logStatus(`  ${file.webkitRelativePath}`);
            });
            this.logStatus('===============================\n');
            
            // Show file info
            fileInfo.style.display = 'block';
            fileInfo.textContent = `Processing ${fileArray.length} files from workspace storage...`;
            
            // First pass: Look for workspace.json files to get actual project names
            let workspaceFilesFound = 0;
            for (const file of fileArray) {
                if (file.name === 'workspace.json') {
                    workspaceFilesFound++;
                    try {
                        const content = await this.readFileAsText(file);
                        const workspaceData = JSON.parse(content);
                        
                        // Extract workspace hash from path
                        const pathParts = file.webkitRelativePath.split('/');
                        const workspaceHash = pathParts.find(part => part.length === 32 && /^[a-f0-9]+$/.test(part));
                        
                        this.logVerbose(`\n=== WORKSPACE.JSON DEBUG for ${file.webkitRelativePath} ===`);
                        this.logVerbose('Workspace hash from path:', workspaceHash);
                        this.logVerbose('Full workspace data:', workspaceData);
                        this.logVerbose('workspaceData.folder:', workspaceData.folder);
                        this.logVerbose('workspaceData.workspace:', workspaceData.workspace);
                        this.logVerbose('workspaceData keys:', Object.keys(workspaceData));
                        
                        let folderName = null;
                        
                        if (workspaceHash) {
                            // Try multiple extraction methods
                            if (workspaceData.folder) {
                                // Original method - extract from folder path
                                const folderPath = workspaceData.folder;
                                folderName = folderPath.split('/').pop() || folderPath.split('\\\\').pop();
                                
                                // Handle URI format (like file:///path/to/folder)
                                if (folderPath.startsWith('file://')) {
                                    const url = new URL(folderPath);
                                    folderName = url.pathname.split('/').pop();
                                }
                            } else if (workspaceData.workspace) {
                                // New method - extract from workspace file path
                                const workspacePath = workspaceData.workspace;
                                this.logVerbose('Extracting from workspace path:', workspacePath);
                                
                                try {
                                    if (workspacePath.startsWith('file://')) {
                                        // Handle URL format: file:///Users/user/Documents/projects/project-name.code-workspace
                                        const url = new URL(workspacePath);
                                        const pathname = decodeURIComponent(url.pathname);
                                        const fileName = pathname.split('/').pop();
                                        // Remove .code-workspace extension to get project name
                                        folderName = fileName.replace(/\\.code-workspace$/, '');
                                        this.logVerbose('Extracted from URL:', pathname, '->', fileName, '->', folderName);
                                    } else {
                                        // Handle regular path
                                        const fileName = workspacePath.split('/').pop() || workspacePath.split('\\\\').pop();
                                        folderName = fileName.replace(/\\.code-workspace$/, '');
                                    }
                                } catch (error) {
                                    this.logVerbose('Error parsing workspace path:', error);
                                    folderName = 'Unknown Project';
                                }
                            }
                            
                            folderName = folderName || 'Unknown Project';
                            workspaceMap.set(workspaceHash, folderName);
                            this.logVerbose(`Mapped workspace: ${workspaceHash} -> ${folderName}`);
                        } else {
                            this.logVerbose(`Skipped workspace: missing hash`);
                        }
                        this.logVerbose('=================================\n');
                    } catch (error) {
                        this.logVerbose(`Error parsing workspace.json ${file.webkitRelativePath}:`, error);
                    }
                }
            }
            
            this.logVerbose(`\n=== WORKSPACE PROCESSING SUMMARY ===`);
            this.logVerbose(`Found ${workspaceFilesFound} workspace.json files`);
            this.logVerbose(`Successfully mapped ${workspaceMap.size} workspaces:`);
            workspaceMap.forEach((name, hash) => {
                this.logVerbose(`  ${hash} -> ${name}`);
            });
            this.logVerbose('====================================\n');
            
            // Second pass: Look for titles in chatEditingSessions folders
            for (const file of fileArray) {
                if (file.webkitRelativePath.includes('chatEditingSessions') && file.name.endsWith('.json')) {
                    try {
                        const content = await this.readFileAsText(file);
                        const editingData = JSON.parse(content);
                        
                        // Extract session ID from filename or path
                        const sessionId = file.name.replace('.json', '');
                        
                        // Look for title in editing session data
                        let title = null;
                        if (editingData.title) title = editingData.title;
                        else if (editingData.name) title = editingData.name;
                        else if (editingData.subject) title = editingData.subject;
                        else if (editingData.sessionTitle) title = editingData.sessionTitle;
                        
                        if (title && typeof title === 'string' && title.trim()) {
                            titleMap.set(sessionId, title.trim());
                            this.logVerbose(`Found title for ${sessionId}: "${title}"`);
                        }
                    } catch (error) {
                        // Ignore parsing errors in editing sessions
                    }
                }
            }
            
            // Third pass: Process chat sessions
            for (const file of fileArray) {
                processedFiles++;
                
                // Look for chat session JSON or JSONL files
                if (file.name.match(/^[a-f0-9-]+\.(json|jsonl)$/) && file.webkitRelativePath.includes('chatSessions')) {
                    try {
                        const content = await this.readFileAsText(file);
                        // Handle both JSON and JSONL formats
                        const isJsonl = file.name.endsWith('.jsonl');
                        const parsed = isJsonl ? this.parseJsonl(content) : JSON.parse(content);
                        const chatData = this.normalizeChatData(parsed);
                        
                        // Debug: log the structure of the first few files
                        if (chatFiles < 5) {
                            this.logVerbose(`\n=== DETAILED STRUCTURE for ${file.name} ===`);
                            this.logVerbose('Full chatData object:', chatData);
                            this.logVerbose('Top-level keys:', Object.keys(chatData));
                            this.logVerbose('Title search results:');
                            this.logVerbose('  chatData.title:', chatData.title);
                            this.logVerbose('  chatData.name:', chatData.name);
                            this.logVerbose('  chatData.subject:', chatData.subject);
                            this.logVerbose('  chatData.sessionTitle:', chatData.sessionTitle);
                            this.logVerbose('  chatData.chatTitle:', chatData.chatTitle);
                            this.logVerbose('  chatData.metadata:', chatData.metadata);
                            if (chatData.requests && chatData.requests[0]) {
                                this.logVerbose('First request full object:', chatData.requests[0]);
                                this.logVerbose('First request keys:', Object.keys(chatData.requests[0]));
                            }
                            this.logVerbose('=================================\n');
                        }
                        
                        if (chatData.requests && chatData.requests.length > 0) {
                            const sessionId = file.name.replace('.json', '');
                            const storedTitle = titleMap.get(sessionId);
                            
                            // Get workspace info
                            const pathParts = file.webkitRelativePath.split('/');
                            const workspaceHash = pathParts.find(part => part.length === 32 && /^[a-f0-9]+$/.test(part));
                            const workspaceName = workspaceHash ? workspaceMap.get(workspaceHash) : null;
                            
                            this.logVerbose(`\n=== CHAT PROCESSING ${file.name} ===`);
                            this.logVerbose('Extracted workspace hash:', workspaceHash);
                            this.logVerbose('Found workspace name:', workspaceName);
                            this.logVerbose('Available workspace mappings:', Array.from(workspaceMap.entries()));
                            this.logVerbose('=====================================\n');
                            
                            const chat = this.parseChatSession(chatData, file, storedTitle, workspaceName, workspaceHash);
                            if (chat) {
                                chatSessions.push(chat);
                                chatFiles++;
                            }
                        }
                    } catch (error) {
                        console.warn(`Error parsing ${file.name}:`, error);
                    }
                }
                
                // Update progress
                if (processedFiles % 10 === 0) {
                    fileInfo.textContent = `Processed ${processedFiles}/${files.length} files, found ${chatFiles} chats...`;
                    await new Promise(resolve => setTimeout(resolve, 1));
                }
            }
            
            // Filter out empty chats before sorting
            const validChats = chatSessions.filter(chat => {
                const hasValidTitle = chat.title && chat.title.trim() && chat.title !== 'Untitled Chat' && chat.title !== 'Untitled';
                const hasMessages = Array.isArray(chat.messages) && chat.messages.length > 0;
                return hasValidTitle || hasMessages;
            });
            
            // Deduplicate by chat ID
            const chatMap = new Map();
            for (const chat of validChats) {
                if (!chatMap.has(chat.id)) {
                    chatMap.set(chat.id, chat);
                }
            }
            
            this.chats = Array.from(chatMap.values()).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
            this.filteredChats = [...this.chats];
            this.renderChatList();
            this.updateChatCount();
            
            // Mark that we've now processed at least one batch containing chats
            try { this._hasAnyChatsProcessed = this._hasAnyChatsProcessed || (chatFiles > 0) || (Array.isArray(this.chats) && this.chats.length > 0); } catch (e) {}

            fileInfo.textContent = `✅ Loaded ${chatSessions.length} chat sessions from ${files.length} files`;

            // Prompt user to set the local watcher to this folder so hot-updates will target it.
            try {
                let suggested = '';
                if (fileArray && fileArray.length > 0 && fileArray[0].webkitRelativePath.includes('workspaceStorage')) {
                    suggested = '~/Library/Application Support/Code/User/workspaceStorage';
                }
                const watchPath = prompt('Enter absolute path to the folder to watch for live updates (leave blank to skip):', suggested);
                if (watchPath && watchPath.trim()) {
                    // If the user supplied an absolute path, set it directly
                    fetch('http://localhost:3001/set-watch-path', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ path: watchPath.trim() })
                    }).then(async (res) => {
                        try {
                            const data = await res.json();
                            if (res.ok && data.ok) {
                                fileInfo.textContent += ` — Watcher set to ${data.path}`;
                            } else {
                                fileInfo.textContent += ` — Watcher not set: ${data.error || JSON.stringify(data)}`;
                            }
                        } catch (e) {
                            fileInfo.textContent += ' — Watcher response parse error';
                        }
                    }).catch((e) => {
                        fileInfo.textContent += ` — Could not contact watcher: ${e.message}`;
                    });
                }
            } catch (e) {
                // ignore prompt failures
            }
            
        } catch (error) {
            console.error('Error processing files:', error);
            chatList.innerHTML = '<div class="loading">Error processing files. Make sure you selected the correct folder.</div>';
            fileInfo.textContent = '❌ Error processing files';
        } finally {
            loadButton.disabled = false;
            loadButton.textContent = 'Select Workspace Storage Folder';
        }
    }

    readFileAsText(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error);
            reader.readAsText(file);
        });
    }

    parseJsonl(content) {
        // Parse JSONL (JSON Lines) format - each line is a JSON object
        // Format uses incremental updates: kind=0 (initial), kind=1 (update property), kind=2 (set/replace array)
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
                        let target =state;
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
                            // Special handling for requests array: append new requests instead of replacing
                            if (finalKey === 'requests' && Array.isArray(entry.v)) {
                                // If target[finalKey] doesn't exist yet, just set it
                                if (!Array.isArray(target[finalKey])) {
                                    target[finalKey] = entry.v;
                                } else {
                                    // Append non-null items from incoming array
                                    const existing = target[finalKey];
                                    const incoming = entry.v;
                                    incoming.forEach((item) => {
                                        if (item !== null && item !== undefined) {
                                            existing.push(item);
                                        }
                                    });
                                }
                            } else {
                                target[finalKey] = entry.v;
                            }
                        }
                    }
                } catch (e) {
                    // Skip malformed lines
                    console.warn('Failed to parse JSONL line:', e);
                }
            }
            
            return state;
        } catch (e) {
            console.error('Failed to parse JSONL content:', e);
            return null;
        }
    }

    normalizeChatData(data) {
        try {
            if (!data || typeof data !== 'object') return {};

            // Unwrap common nesting patterns
            for (const k of ['data', 'session', 'chat', 'payload']) {
                if (data[k] && typeof data[k] === 'object') {
                    const inner = data[k];
                    if (Array.isArray(inner.requests) || Array.isArray(inner.messages) || Array.isArray(inner.conversation)) {
                        data = inner;
                        break;
                    }
                }
            }
            return data;
        } catch (e) {
            return data || {};
        }
    }

    parseChatSession(chatData, file, storedTitle, workspaceName, workspaceHash) {
        try {
            if (!chatData || !file) return null;
            // Accept multiple possible chat formats (Copilot/VS Code versions vary)
            const reqs =
                (Array.isArray(chatData.requests) && chatData.requests) ||
                (Array.isArray(chatData.messages) && chatData.messages) ||
                (Array.isArray(chatData.conversation) && chatData.conversation) ||
                (Array.isArray(chatData.turns) && chatData.turns) ||
                (Array.isArray(chatData.items) && chatData.items) ||
                (Array.isArray(chatData.entries) && chatData.entries) ||
                (Array.isArray(chatData.history) && chatData.history);

            if (reqs && !Array.isArray(chatData.requests)) chatData.requests = reqs;

            if (!Array.isArray(chatData.requests) || chatData.requests.length === 0) return null;

            this.logVerbose(`\n--- PARSING CHAT FILE ${file.name} ---`);
            this.logVerbose('First request structure:');
            if (chatData.requests[0]) {
                this.logVerbose('  Keys:', Object.keys(chatData.requests[0]));
                this.logVerbose('  message field:', chatData.requests[0].message);
                this.logVerbose('  message type:', typeof chatData.requests[0].message);
                if (chatData.requests[0].message) {
                    this.logVerbose('  message keys:', Object.keys(chatData.requests[0].message));
                    this.logVerbose('  message.role:', chatData.requests[0].message.role);
                    this.logVerbose('  message.content:', chatData.requests[0].message.content);
                }
            }
            
            // Use provided workspace info or extract from file path
            const pathParts = file.webkitRelativePath.split('/');
            const extractedHash = pathParts.find(part => part.length === 32 && /^[a-f0-9]+$/.test(part));
            const finalWorkspaceHash = workspaceHash || extractedHash;
            
            // For workspace name, use the actual project name from workspace.json if available
            const finalWorkspaceName = workspaceName || (finalWorkspaceHash ? `Workspace ${finalWorkspaceHash.substring(0, 8)}...` : 'Unknown');
            
            // The folder name should always be the workspaceStorage folder hash
            const workspaceStorageFolder = finalWorkspaceHash;
            
            // Helper function to extract text content from various structures
            const extractContent = (obj) => {
                if (typeof obj === 'string') {
                    return obj;
                }
                if (obj && typeof obj === 'object') {
                    // GitHub Copilot uses 'text' field for messages
                    if (obj.text && typeof obj.text === 'string') {
                        return obj.text;
                    }
                    // Check for common content fields
                    if (obj.content && typeof obj.content === 'string') {
                        return obj.content;
                    }
                    if (obj.value && typeof obj.value === 'string') {
                        return obj.value;
                    }
                    // Check for nested message
                    if (obj.message && typeof obj.message === 'string') {
                        return obj.message;
                    }
                    if (obj.message && obj.message.content) {
                        return extractContent(obj.message.content);
                    }
                    if (obj.message && obj.message.text) {
                        return extractContent(obj.message.text);
                    }
                    // If it's an array, try the first element
                    if (Array.isArray(obj) && obj.length > 0) {
                        return extractContent(obj[0]);
                    }
                }
                return null;
            };
            
            // First, try to use stored title from chatEditingSessions
            let title = 'Untitled Chat';
            let firstUserMessage = null;
            
            if (storedTitle) {
                title = storedTitle;
                this.logVerbose(`Using stored title: "${title}"`);
            }
            // Check for customTitle field (seen in the logs!)
            else if (chatData.customTitle && typeof chatData.customTitle === 'string' && chatData.customTitle.trim()) {
                title = chatData.customTitle.trim();
                this.logVerbose(`Using customTitle: "${title}"`);
            }
            // Then try to find stored title in common GitHub Copilot title fields
            else if (chatData.title && typeof chatData.title === 'string' && chatData.title.trim()) {
                title = chatData.title.trim();
            } else if (chatData.name && typeof chatData.name === 'string' && chatData.name.trim()) {
                title = chatData.name.trim();
            } else if (chatData.subject && typeof chatData.subject === 'string' && chatData.subject.trim()) {
                title = chatData.subject.trim();
            } else if (chatData.sessionTitle && typeof chatData.sessionTitle === 'string' && chatData.sessionTitle.trim()) {
                title = chatData.sessionTitle.trim();
            } else if (chatData.chatTitle && typeof chatData.chatTitle === 'string' && chatData.chatTitle.trim()) {
                title = chatData.chatTitle.trim();
            } else if (chatData.metadata?.title && typeof chatData.metadata.title === 'string' && chatData.metadata.title.trim()) {
                title = chatData.metadata.title.trim();
            } else if (chatData.metadata?.name && typeof chatData.metadata.name === 'string' && chatData.metadata.name.trim()) {
                title = chatData.metadata.name.trim();
            } else {
                // If no stored title found, fall back to deriving from first user message
                this.logVerbose('No stored title found, searching through requests...');
                for (const request of chatData.requests) {
                    let userContent = null;
                    this.logVerbose('Checking request:', {
                        message: request.message,
                        messageRole: request.message?.role,
                        hasContent: !!request.message?.content
                    });
                    
                    // Check GitHub Copilot message structure: {text: "...", parts: [...]}
                    if (request.message && request.message.text) {
                        userContent = extractContent(request.message.text);
                        this.logVerbose('Found user message from text field:', userContent?.substring(0, 100));
                        if (userContent) {
                            firstUserMessage = userContent;
                            this.logVerbose('Using user message for title:', userContent.substring(0, 50));
                            break;
                        }
                    }
                    // Check traditional structure
                    else if (request.message && request.message.role === 'user') {
                        userContent = extractContent(request.message.content);
                        this.logVerbose('Found user message content:', userContent?.substring(0, 100));
                    } else if (request.role === 'user') {
                        userContent = extractContent(request.content) || extractContent(request);
                    } else if (request.prompt) {
                        userContent = extractContent(request.prompt);
                    } else if (request.input) {
                        userContent = extractContent(request.input);
                    }
                    
                    if (userContent) {
                        firstUserMessage = userContent;
                        this.logVerbose('Using user message for title:', userContent.substring(0, 50));
                        break;
                    }
                }
                
                if (firstUserMessage) {
                    // Clean up the title - take first line or first 100 characters
                    title = firstUserMessage.split('\n')[0].substring(0, 100).trim();
                    if (title.length === 100) {
                        title += '...';
                    }
                } else {
                    this.logVerbose('NO USER MESSAGE FOUND - staying with Untitled Chat');
                }
            }
            
            // Pick a safe ISO timestamp without inventing "now"
            const pickIso = (v) => {
                if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString();
                const s = String(v || '').trim();
                if (!s) return '';
                if (/^\d{10,}$/.test(s)) return new Date(Number(s)).toISOString();
                const t = Date.parse(s);
                return Number.isFinite(t) ? new Date(t).toISOString() : '';
            };

            const firstReq = chatData.requests?.[0];
            const timestamp =
                pickIso(firstReq?.timestamp || firstReq?.createdAt) ||
                pickIso(chatData.createdAt) ||
                pickIso(chatData.creationDate) ||
                pickIso(chatData.updatedAt) ||
                pickIso(file?.mtimeMs) ||
                '';
            
            // Parse messages with better logic
            const messages = [];
            
            // Extract file attachments from requests for diff generation
            const fileAttachments = new Map(); // filePath -> content
            for (const request of chatData.requests) {
                try {
                    // Check for attachments in metadata or renderedUserMessage
                    const metadata = request.result?.metadata || request.metadata;
                    const rendered = metadata?.renderedUserMessage || request.renderedUserMessage;
                    
                    if (Array.isArray(rendered)) {
                        for (const item of rendered) {
                            if (item.type === 1 && item.text) {
                                // Parse attachment tags from text
                                const attachmentRegex = /<attachment[^>]*filePath="([^"]+)"[^>]*>([\s\S]*?)<\/attachment>/g;
                                let match;
                                while ((match = attachmentRegex.exec(item.text)) !== null) {
                                    const filePath = match[1];
                                    const content = match[2];
                                    if (filePath && content) {
                                        fileAttachments.set(filePath, content);
                                    }
                                }
                            }
                        }
                    }
                } catch (e) {
                    // Ignore attachment parsing errors
                }
            }

            // NOTE: safeAppend is defined inside the response-processing block
            // so it can access the `currentMessage` variable in that scope.
            
            for (let reqIdx = 0; reqIdx < chatData.requests.length; reqIdx++) {
                const request = chatData.requests[reqIdx];
                // Skip null/undefined requests
                if (!request || typeof request !== 'object') continue;
                
                // Handle user message - GitHub Copilot format: {text: "...", parts: [...]}
                if (request.message && request.message.text) {
                    let content = null;
                    try {
                        const mt = request.message.text;
                        if (mt && typeof mt === 'object' && Array.isArray(mt.parts) && mt.parts.length > 0) {
                            content = mt.parts.map(p => extractContent(p) || '').filter(Boolean).join('\n\n');
                        } else {
                            content = extractContent(mt);
                        }
                    } catch (e) { content = extractContent(request.message.text); }
                    if (content) {
                        messages.push({
                            type: 'user',
                            content: content,
                            _requestIndex: reqIdx
                        });
                    }
                }
                // Handle traditional format
                else if (request.message && request.message.role === 'user') {
                    const content = extractContent(request.message.content);
                    if (content) {
                        messages.push({
                            type: 'user',
                            content: content
                        });
                    }
                } else if (request.role === 'user') {
                    const content = extractContent(request.content) || extractContent(request);
                    if (content) {
                        messages.push({
                            type: 'user',
                            content: content
                        });
                    }
                }
                
                // Handle assistant message in same request
                if (request.message && request.message.role === 'assistant') {
                    let content = null;
                    try {
                        const mt = request.message.content || request.message;
                        if (mt && typeof mt === 'object' && Array.isArray(mt.parts) && mt.parts.length > 0) {
                            content = mt.parts.map(p => extractContent(p) || '').filter(Boolean).join('\n\n');
                        } else {
                            content = extractContent(mt);
                        }
                    } catch (e) { content = extractContent(request.message.content); }
                    if (content) {
                        messages.push({
                            type: 'assistant',
                            content: content,
                            _requestIndex: reqIdx
                        });
                    }
                } else if (request.role === 'assistant') {
                    const content = extractContent(request.content) || extractContent(request);
                    if (content) {
                        messages.push({
                            type: 'assistant',
                            content: content,
                            _requestIndex: reqIdx
                        });
                    }
                }
                
                // Handle response array or object
                if (request.response) {
                    const responses = Array.isArray(request.response) ? request.response : [request.response];
                    let currentMessage = '';
                    const currentSegments = [];
                    const edits = [];

                    // Helper to append to currentMessage safely without losing object detail
                    const safeAppend = (part) => {
                        if (part == null) return;
                        // Keep the raw segment so we can render later without coercion
                        currentSegments.push(part);

                        const safeStringify = (obj) => {
                            const seen = new WeakSet();
                            return JSON.stringify(obj, (k, v) => {
                                if (typeof v === 'bigint') return String(v);
                                if (v && typeof v === 'object') {
                                    if (seen.has(v)) return '[Circular]';
                                    seen.add(v);
                                }
                                return v;
                            }, 2);
                        };

                        let chunk = '';
                        try {
                            if (typeof part === 'string') {
                                chunk = part;
                            } else if (Array.isArray(part)) {
                                // Join array items, stringify objects inside using safeStringify
                                chunk = part.map(p => (typeof p === 'string') ? p : safeStringify(p)).join('\n\n');
                            } else {
                                // For objects, produce a fenced JSON code block so renderer treats it as code
                                const json = safeStringify(part);
                                chunk = '```json\n' + json + '\n```';
                            }
                        } catch (e) {
                            try {
                                // Final fallback: attempt safeStringify, then toString
                                const json = safeStringify(part);
                                chunk = '```json\n' + json + '\n```';
                            } catch (e2) {
                                try { chunk = String(part); } catch (e3) { chunk = ''; }
                            }
                        }

                        if (chunk) currentMessage += chunk;
                    };
                    
                    for (const response of responses) {
                        // Handle different response kinds
                        if (response.kind === 'inlineReference' && response.inlineReference) {
                            const ref = response.inlineReference;
                            let refName = ref.name;
                            
                            // If no name, extract from path/fsPath
                            if (!refName) {
                                const pathStr = ref.fsPath || ref.path || ref.external || '';
                                if (pathStr) {
                                    // Remove file:// protocol if present
                                    const cleanPath = pathStr.replace(/^file:\/\/\//, '').replace(/%40/g, '@').replace(/%20/g, ' ');
                                    refName = cleanPath.split('/').pop() || cleanPath;
                                }
                            }
                            
                            // Final fallbacks
                            refName = refName || ref.value || ref.text || 'file';
                            safeAppend(`\`${refName}\``);
                        } else if (response.kind === 'codeblockUri' && response.uri) {
                            const fileName = response.uri.fsPath?.split('/').pop() 
                                || response.uri.path?.split('/').pop() 
                                || response.uri.fsPath 
                                || response.uri.path 
                                || 'file';
                            safeAppend(`\n\n📝 **Edited** \`${fileName}\``);
                        } else if (response.kind === 'textEditGroup') {
                            try {
                                const filePath = response.uri?.path || response.uri?.fsPath || '';
                                const fileName = filePath ? (filePath.split('/').pop() || filePath) : 'file';
                                const originalContent = fileAttachments.get(filePath) || '';
                                
                                if (response.edits && Array.isArray(response.edits)) {
                                    for (const editPair of response.edits) {
                                        if (Array.isArray(editPair) && editPair.length > 0) {
                                            for (const edit of editPair) {
                                                if (edit.text && edit.range) {
                                                    edits.push({
                                                        file: fileName,
                                                        fullPath: filePath,
                                                        text: edit.text,
                                                        range: edit.range,
                                                        originalContent: originalContent
                                                    });
                                                }
                                            }
                                        }
                                    }
                                }
                            } catch (e) {}
                            continue;
                        } else if (response.kind === 'toolInvocationSerialized') {
                            // Render a compact tool usage label when not hidden
                            if (response.presentation !== 'hidden') {
                                let label = '';
                                const im = response.invocationMessage;
                                if (typeof im === 'string') label = im;
                                else if (im && typeof im.value === 'string') label = im.value;
                                // Show past-tense when complete, else invocation message
                                if (response.isComplete && response.pastTenseMessage) {
                                    const pm = response.pastTenseMessage;
                                    if (typeof pm === 'string') label = pm;
                                    else if (pm && typeof pm.value === 'string') label = pm.value;
                                }
                                if (label) safeAppend(`\n\n> 🔧 ${label}\n`);
                            }
                            continue;
                        } else if (response.kind === 'prepareToolInvocation' || response.kind === 'undoStop') {
                            continue;
                        } else if (response.kind === 'markdownContent' && response.content) {
                            // markdownContent wraps a MarkdownString in .content.value
                            const v = (typeof response.content === 'string') ? response.content : (response.content.value || '');
                            if (v) safeAppend(v);
                        } else if (response.value && typeof response.value === 'string') {
                            safeAppend(response.value);
                        } else if (response.value && typeof response.value === 'object' && typeof response.value.value === 'string') {
                            // MarkdownString object: { value: "text", supportThemeIcons: false, ... }
                            safeAppend(response.value.value);
                        } else {
                            const content = extractContent(response.message) || extractContent(response);
                            if (content) {
                                safeAppend(content);
                            }
                        }
                        
                        // Check for terminal commands in toolCalls
                        if (response.toolCalls && Array.isArray(response.toolCalls)) {
                            // Flush current message before adding tool calls
                            if (currentMessage.trim()) {
                                messages.push({
                                    type: 'assistant',
                                    content: currentMessage.trim()
                                });
                                currentMessage = '';
                            }
                            
                            for (const toolCall of response.toolCalls) {
                                if (toolCall.name === 'run_in_terminal' && toolCall.arguments) {
                                    try {
                                        const args = JSON.parse(toolCall.arguments);
                                        if (args.command) {
                                            messages.push({
                                                type: 'assistant',
                                                content: `\`\`\`bash\n${args.command}\n\`\`\``
                                            });
                                        }
                                    } catch (e) {
                                        console.error('Error parsing toolCall arguments:', e);
                                    }
                                }
                            }
                        }
                    }
                    
                    // Flush any remaining message content
                    const hasSegments = currentSegments.some(seg => {
                        try {
                            const s = typeof seg === 'string' ? seg : JSON.stringify(seg);
                            return s && s.trim().length > 0;
                        } catch (e) {
                            return false;
                        }
                    });
                    if (currentMessage.trim() || hasSegments) {
                        const msg = {
                            type: 'assistant',
                            content: currentMessage.trim(),
                            _rawSegments: currentSegments.slice(),
                            _requestIndex: reqIdx
                        };
                        if (edits.length > 0) msg.edits = edits;
                        messages.push(msg);
                    }
                }
                
                // Check for toolCallRounds in result.metadata (newer format)
                // Only process if request.response was not already handled above to avoid duplication
                else if (request.result && request.result.metadata && request.result.metadata.toolCallRounds) {
                    for (const round of request.result.metadata.toolCallRounds) {
                        // Add the response text first
                        if (round.response) {
                            messages.push({
                                type: 'assistant',
                                content: round.response
                            });
                        }
                        
                        // Then add terminal commands from toolCalls
                        if (round.toolCalls && Array.isArray(round.toolCalls)) {
                            for (const toolCall of round.toolCalls) {
                                if (toolCall.name === 'run_in_terminal' && toolCall.arguments) {
                                    try {
                                        const args = JSON.parse(toolCall.arguments);
                                        if (args.command) {
                                            messages.push({
                                                type: 'assistant',
                                                content: `\`\`\`bash\n${args.command}\n\`\`\``
                                            });
                                        }
                                    } catch (e) {
                                        console.error('Error parsing toolCall arguments in toolCallRounds:', e);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            
            this.logVerbose(`Final title for ${file.name}: "${title}"`);
            this.logVerbose(`Parsed chat "${title}" with ${messages.length} messages from file ${file.name}`);
            if (messages.length > 0) {
                this.logVerbose('First message preview:', messages[0].content.substring(0, 50) + '...');
            }
            this.logVerbose('--- END PARSING ---\n');
            // Ensure all message contents are safe strings or fenced JSON code blocks
            const _safeStringifyForNormalization = (obj) => {
                const seen = new WeakSet();
                return JSON.stringify(obj, (k, v) => {
                    if (typeof v === 'bigint') return String(v);
                    if (v && typeof v === 'object') {
                        if (seen.has(v)) return '[Circular]';
                        seen.add(v);
                    }
                    return v;
                }, 2);
            };

            for (const m of messages) {
                try {
                    if (m && typeof m.content !== 'string') {
                        try {
                            const json = _safeStringifyForNormalization(m.content);
                            m.content = '```json\n' + json + '\n```';
                        } catch (e) {
                            try {
                                const json2 = _safeStringifyForNormalization(m.content);
                                m.content = '```json\n' + json2 + '\n```';
                            } catch (e2) {
                                try { m.content = String(m.content); } catch (e3) { m.content = ''; }
                            }
                        }
                    }
                } catch (e) {
                    try { m.content = String(m.content); } catch (e2) { m.content = ''; }
                }
            }

            return {
                id: file.name.replace('.json', ''),
                title: title,
                timestamp: timestamp,
                workspace: finalWorkspaceName,
                workspaceHash: finalWorkspaceHash,
                folderName: workspaceStorageFolder,
                filePath: file.webkitRelativePath,
                messages: messages,
                // keep original request objects to allow showing the exact JSON snippet
                originalRequests: chatData.requests,
                // Avoid duplicating huge raw content in memory during parsing
                rawContent: null
            };
            
        } catch (error) {
            console.error('Error parsing chat session:', error, chatData);
            return null;
        }
    }

    async scanWorkspaceStorage() {
        // Mock implementation - in a real app, this would scan the actual file system
        // For demonstration, we'll create some sample chat data based on the structure we found
        
        const mockChats = [
            {
                id: 'mock-1',
                title: 'Help me create a React component for user authentication',
                timestamp: '2024-01-10T14:30:00Z',
                workspace: 'react-auth-project',
                messages: [
                    {
                        type: 'user',
                        content: 'Help me create a React component for user authentication'
                    },
                    {
                        type: 'assistant',
                        content: 'I\'ll help you create a React authentication component. Here\'s a basic implementation:\n\n```jsx\nimport React, { useState } from \'react\';\n\nconst AuthComponent = () => {\n  const [email, setEmail] = useState(\'\');\n  const [password, setPassword] = useState(\'\');\n  const [isLogin, setIsLogin] = useState(true);\n\n  const handleSubmit = async (e) => {\n    e.preventDefault();\n    // Authentication logic here\n  };\n\n  return (\n    <form onSubmit={handleSubmit}>\n      <input \n        type="email" \n        value={email}\n        onChange={(e) => setEmail(e.target.value)}\n        placeholder="Email"\n      />\n      <input \n        type="password" \n        value={password}\n        onChange={(e) => setPassword(e.target.value)}\n        placeholder="Password"\n      />\n      <button type="submit">\n        {isLogin ? \'Login\' : \'Sign Up\'}\n      </button>\n    </form>\n  );\n};\n\nexport default AuthComponent;\n```'
                    }
                ]
            },
            {
                id: 'mock-2',
                title: 'How to implement error handling in Node.js Express',
                timestamp: '2024-01-09T11:15:00Z',
                workspace: 'express-api-project',
                messages: [
                    {
                        type: 'user',
                        content: 'How to implement error handling in Node.js Express?'
                    },
                    {
                        type: 'assistant',
                        content: 'Here\'s how to implement comprehensive error handling in Express.js:\n\n## 1. Basic Error Handling Middleware\n\n```javascript\n// Error handling middleware (must be last)\napp.use((err, req, res, next) => {\n  console.error(err.stack);\n  \n  // Default error response\n  const statusCode = err.statusCode || 500;\n  const message = err.message || \'Internal Server Error\';\n  \n  res.status(statusCode).json({\n    error: {\n      message,\n      ...(process.env.NODE_ENV === \'development\' && { stack: err.stack })\n    }\n  });\n});\n```\n\n## 2. Custom Error Classes\n\n```javascript\nclass AppError extends Error {\n  constructor(message, statusCode) {\n    super(message);\n    this.statusCode = statusCode;\n    this.isOperational = true;\n    \n    Error.captureStackTrace(this, this.constructor);\n  }\n}\n\nmodule.exports = AppError;\n```'
                    }
                ]
            }
        ];

        // Simulate network delay
        await new Promise(resolve => setTimeout(resolve, 1000));
        
        this.chats = mockChats;
        this.filteredChats = [...this.chats];
        this.updateChatCount();
    }

    async loadChatSummaries() {
        if (this._loadSummariesPromise) return this._loadSummariesPromise;

        this._loadSummariesPromise = (async () => {
            const debug = !!(this.prefs?.verbose || this.prefs?.showStatus);
            const url = `http://localhost:3001/workspace-chat-summaries?limit=99999${debug ? '&debug=1' : ''}`;

            const res = await fetch(url);
            if (!res.ok) throw new Error('Failed to fetch chat summaries');

            const payload = await res.json();
            const summaries = Array.isArray(payload) ? payload : (payload.summaries || []);
            const stats = (!Array.isArray(payload) && payload.stats) ? payload.stats : null;

            summaries.sort((a, b) => Number(b.timestampMs || b.mtimeMs || 0) - Number(a.timestampMs || a.mtimeMs || 0));

            const sig = summaries.map(s => `${s.id}:${s.timestampMs || s.mtimeMs || 0}:${s.title || ''}`).join('|');
            // Expose summaries for debugging and ensure problems array always exists
            try { window.__chatSummaries = summaries; } catch (e) {}
            try { window.__chatSummaryProblems = []; } catch (e) {}

            if (sig === this._lastSummariesSig) return this.chatSummaries;
            this._lastSummariesSig = sig;

            if (stats && debug) console.info('workspace-chat-summaries stats:', stats);
            if (debug) {
                const bad = summaries.filter(s => (s.status && s.status !== 'ok') || !s.title || s.title === 'Untitled');
                console.info('problematic summaries (sample):', bad.slice(0, 25));
                window.__chatSummaryProblems = bad;
            }

            // Filter out empty chats (no title/requests and untitled)
            const validSummaries = summaries.filter(s => {
                // Skip chats explicitly marked as empty
                if (s.status === 'empty') return false;
                // Keep chats that have a real title (not empty, not "Untitled Chat")
                const hasValidTitle = s.title && s.title.trim() && s.title !== 'Untitled Chat' && s.title !== 'Untitled';
                // Or keep if it has messages/requests indicated
                const hasContent = (s.messageCount && s.messageCount > 0) || (s.requestCount && s.requestCount > 0);
                return hasValidTitle || hasContent;
            });

            // Deduplicate by chat ID
            const summaryMap = new Map();
            for (const summary of validSummaries) {
                if (!summaryMap.has(summary.id)) {
                    summaryMap.set(summary.id, summary);
                }
            }

            this.chatSummaries = Array.from(summaryMap.values());
            this.filteredChats = [...this.chatSummaries];
            this.renderChatList();
            this.updateChatCount();
            return this.chatSummaries;
        })();

        try { return await this._loadSummariesPromise; }
        finally { this._loadSummariesPromise = null; }
    }

    filterChats(searchTerm) {
        this.currentSearchTerm = String(searchTerm || '');
        const term = this.currentSearchTerm.trim();
        const isRegexMode = this.searchMode === 'regex';

        // Base list: prefer summaries (authoritative) if present, otherwise parsed chats
        const base = (Array.isArray(this.chatSummaries) && this.chatSummaries.length)
            ? this.chatSummaries
            : (Array.isArray(this.chats) ? this.chats : []);

        let regex = null;
        if (isRegexMode && term) {
            try { regex = new RegExp(term, 'i'); } catch (e) { regex = null; }
        }
        const lower = term.toLowerCase();

        this.filteredChats = base.filter(chat => {
            try {
                // Full chat objects have messages
                if (Array.isArray(chat.messages)) {
                    const content = chat.messages.map(m => String(m.content || '')).join(' ');
                    if (!term) return true;
                    return isRegexMode ? (regex ? regex.test(content) : true) : content.toLowerCase().includes(lower);
                }

                // Summaries: filter by title/workspace/id/filePath
                const hay = `${chat.title || ''} ${chat.workspace || ''} ${chat.id || ''} ${chat.filePath || ''}`;
                if (!term) return true;
                return isRegexMode ? (regex ? regex.test(hay) : true) : hay.toLowerCase().includes(lower);
            } catch (e) {
                return !term;
            }
        });

        this.renderChatList();
        this.updateChatCount();
    }

    renderChatList() {
        const chatList = document.getElementById('chatList');
        // preserve scroll position to avoid jarring jumps when only content updates
        // If a preserved scroll value was provided by the caller (e.g. during server processing), prefer that
        const prevScroll = (typeof this._preservedChatListScroll === 'number') ? this._preservedChatListScroll : (chatList ? chatList.scrollTop : 0);

        if (this.filteredChats.length === 0) {
            chatList.innerHTML = '<div class="loading">No chats found matching your search.</div>';
            if (chatList) chatList.scrollTop = prevScroll;
            return;
        }

        chatList.innerHTML = this.filteredChats.map(chat => {
            const ms =
                Number(chat.timestampMs) ||
                Number(chat.mtimeMs) ||
                (typeof chat.timestamp === 'number' ? chat.timestamp : 0) ||
                (/^\d{10,}$/.test(String(chat.timestamp || '')) ? Number(chat.timestamp) : Date.parse(chat.timestamp || ''));

            const date = (ms && Number.isFinite(ms))
                ? new Date(ms).toLocaleString('en-US', { year:'numeric', month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' })
                : 'Unknown date';

            if (date === 'Unknown date' && !(this._loggedBadDate && this._loggedBadDate.has(chat.id))) {
                try {
                    this._loggedBadDate = this._loggedBadDate || new Set();
                    this._loggedBadDate.add(chat.id);
                    console.warn('[date] Unknown date', { id: chat.id, timestamp: chat.timestamp, timestampMs: chat.timestampMs, mtimeMs: chat.mtimeMs });
                } catch (e) {}
            }

            return `
                <div class="chat-item ${chat.id === this.selectedChat?.id ? 'selected' : ''}"
                     data-chat-id="${this.escapeHtml(chat.id)}">
                    <div class="chat-item-title">${this.escapeHtml(chat.title)}</div>
                    <div class="chat-item-date">${date}</div>
                    <div class="chat-item-workspace">${this.escapeHtml(chat.workspace)}</div>
                    <div class="chat-item-folder">📁 ${this.escapeHtml(chat.folderName || 'Unknown')}</div>
                </div>
            `;
        }).join('');

        // restore previous scrollTop as close as possible (immediate best-effort)
        if (chatList) chatList.scrollTop = prevScroll;

        // Schedule a post-render correction to handle layout timing (images, fonts, CSS)
        (function(pScroll, pHeight, pClientH, elRef) {
            try {
                // Clear preserved values on the instance immediately to avoid reuse
                try { delete this._preservedChatListScroll; } catch (e) {}
                try { delete this._preservedChatListScrollHeight; } catch (e) {}
                try { delete this._preservedChatListClientHeight; } catch (e) {}
            } catch (e) {}

            const applyCorrection = () => {
                try {
                    const el = elRef;
                    if (!el) return;
                    const newHeight = el.scrollHeight || 0;
                    const clientH = el.clientHeight || 0;
                    let desired;
                    if (typeof pHeight === 'number' && pHeight > 0 && typeof pClientH === 'number' && pClientH > 0) {
                        const prevBottomDist = pHeight - ((pScroll || 0) + pClientH);
                        const NEAR_BOTTOM_PX = 40;
                        if (prevBottomDist <= NEAR_BOTTOM_PX) {
                            desired = Math.max(0, newHeight - clientH);
                        } else if (prevBottomDist >= 0) {
                            desired = Math.max(0, Math.min(newHeight - clientH, newHeight - prevBottomDist - clientH));
                        } else {
                            desired = Math.min(pScroll || 0, Math.max(0, newHeight - clientH));
                        }
                    } else {
                        desired = Math.min(pScroll || 0, Math.max(0, newHeight - clientH));
                    }
                    el.scrollTop = desired;
                } catch (e) {}
            };

            try { requestAnimationFrame(applyCorrection); } catch (e) {}
            try { setTimeout(applyCorrection, 40); } catch (e) {}
        }).call(this, prevScroll, this._preservedChatListScrollHeight, this._preservedChatListClientHeight, chatList);
    }

    restoreChatListScroll(prevScroll, prevScrollHeight) {
        try {
            const el = document.getElementById('chatList');
            if (!el) return;
            const newHeight = el.scrollHeight || 0;
            const clientH = el.clientHeight || 0;
            // Simple viewer-style restore: prefer original scrollTop but clamp to bottom if content shrank/grew
            const desired = Math.min((typeof prevScroll === 'number' ? prevScroll : 0), Math.max(0, newHeight - clientH));
            try { el.scrollTop = desired; } catch (e) {}
            try { requestAnimationFrame(() => { try { el.scrollTop = desired; } catch (e) {} }); } catch (e) {}
            try { setTimeout(() => { try { el.scrollTop = desired; } catch (e) {} }, 50); } catch (e) {}
        } catch (e) {
            // ignore
        }
    }

    // Lightweight selection update — toggles CSS class without rebuilding the whole list
    _updateChatListSelection() {
        try {
            const chatList = document.getElementById('chatList');
            if (!chatList) return;
            const items = chatList.querySelectorAll('.chat-item');
            const selId = this.selectedChat?.id;
            for (const item of items) {
                const id = item.dataset?.chatId || null;
                if (id) item.classList.toggle('selected', id === selId);
            }
        } catch (e) {}
    }

    async selectChat(chatId) {
        const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        console.info('[selectChat] start', { chatId });

        try {
            const summary = (this.chatSummaries || []).find(s => s.id === chatId);
            console.info('[selectChat] summary found?', { chatId, found: !!summary, summary });

            if (summary) {
                this.chatBodies ||= {};

                if (!this.chatBodies[chatId]) {
                    const chatContentEl = document.getElementById('chatContent');
                    if (chatContentEl) chatContentEl.innerHTML = '<div class="loading"><div class="spinner"></div>Loading chat...</div>';

                    // timeout guard so you SEE it failing
                    const ac = new AbortController();
                    const timeout = setTimeout(() => ac.abort(new Error('fetch timeout')), 20000);

                    let rawText = '';
                    try {
                        const res = await fetch(`http://localhost:3001/workspace-chat/${encodeURIComponent(chatId)}`, { signal: ac.signal });
                        console.info('[selectChat] fetch response', { chatId, status: res.status, ok: res.ok });

                        rawText = await res.text();
                        console.info('[selectChat] fetched bytes', { chatId, bytes: rawText.length });

                        if (!res.ok) throw new Error(`Failed to fetch chat body: ${res.status}`);

                        let raw;
                        try { raw = JSON.parse(rawText); }
                        catch (e) {
                            console.error('[selectChat] JSON.parse failed', { chatId, err: String(e), preview: rawText.slice(0, 400) });
                            throw e;
                        }

                        const normalized = this.normalizeChatData(raw);
                        const fakeFile = { name: `${chatId}.json`, webkitRelativePath: summary.filePath || `${chatId}.json` };

                        const pathParts = String(fakeFile.webkitRelativePath).split('/');
                        const workspaceHash = pathParts.find(p => p.length === 32 && /^[a-f0-9]+$/i.test(p)) || null;

                        const storedTitle = summary.title && !/^untitled\b/i.test(summary.title.trim()) ? summary.title.trim() : null;

                        const parsedChat = this.parseChatSession(
                            normalized,
                            fakeFile,
                            storedTitle,
                            summary.workspace,
                            workspaceHash
                        );

                        console.info('[selectChat] parseChatSession result', {
                            chatId,
                            ok: !!parsedChat,
                            messages: parsedChat?.messages?.length || 0,
                            title: parsedChat?.title
                        });

                        if (!parsedChat || !Array.isArray(parsedChat.messages) || parsedChat.messages.length === 0) {
                            throw new Error('Parsed chat had no messages (format mismatch?)');
                        }

                        parsedChat.rawContent = (typeof rawText === 'string' && rawText.length <= 20 * 1024 * 1024) ? rawText : null;
                        parsedChat._rawTooLarge = (typeof rawText === 'string' && rawText.length > 20 * 1024 * 1024);
                        this.chatBodies[chatId] = parsedChat;
                    } finally {
                        clearTimeout(timeout);
                    }
                }

                this.selectedChat = this.chatBodies[chatId];
            } else {
                this.selectedChat = this.chats.find(c => c.id === chatId) || null;
            }

            if (!this.selectedChat) {
                console.warn('[selectChat] selectedChat is null after selection', { chatId });
                return;
            }

            // If opening a chat, position virtual window to show newest messages and mark for initial scroll
            try {
                if (this.selectedChat && Array.isArray(this.selectedChat.messages) && this.selectedChat.messages.length > 0) {
                    this.chatVirtual.first = Math.max(0, (this.selectedChat.messages.length || 0) - this.chatVirtual.size);
                    this._pendingInitialChatScroll = true;
                }
            } catch (e) {}

            try { if (this.showJsonPane) this.closeJsonPane(); } catch (e) {}

            try { this.renderChatViewer(); } catch (e) { console.error('renderChatViewer failed', e); }
            try { this._updateChatListSelection(); } catch (e) {}

            try { this.clearAllSearches(); } catch (e) {}

            try { const csb = document.getElementById('chatSearchBox'); if (csb) csb.style.display = 'grid'; } catch (e) {}

            try {
                const globalSearchTerm = (document.getElementById('searchInput') && document.getElementById('searchInput').value) ? document.getElementById('searchInput').value.trim() : '';
                if (globalSearchTerm) {
                    const chatSearchInput = document.getElementById('chatSearchInput');
                    if (chatSearchInput) chatSearchInput.value = globalSearchTerm;
                    try { this.performChatSearch(globalSearchTerm); } catch (e) {}
                }
            } catch (e) {}

            try {
                if (window.innerWidth && window.innerWidth < 900) {
                    document.body.classList.remove('nav-open');
                }
            } catch (e) {}

            console.info('[selectChat] done', { chatId, ms: Math.round(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0) });
        } catch (e) {
            console.error('[selectChat] FAILED', { chatId, err: e?.stack || String(e) });
            const chatContentEl = document.getElementById('chatContent');
            if (chatContentEl) chatContentEl.innerHTML = `<div class="loading">Failed to load chat: ${this.escapeHtml(String(e?.message || e))}</div>`;
        }
    }

    renderChatViewer() {
        const chat = this.selectedChat;
        const chatContent = document.getElementById('chatContent');
        if (!chat || !chatContent) return;

        // Set header info (restore legacy header population)
        try {
            if (document.getElementById('chatTitle')) {
                document.getElementById('chatTitle').textContent = chat.title || '';
            }
            if (document.getElementById('chatDate')) {
                const date = new Date(chat.timestamp || '').toLocaleDateString('en-US', {
                    year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit'
                });
                document.getElementById('chatDate').textContent = date;
            }
            if (document.getElementById('chatWorkspace')) {
                document.getElementById('chatWorkspace').textContent = `Workspace: ${chat.workspace || ''}`;
            }
            if (document.getElementById('chatFolder')) {
                if (chat.folderName) {
                    document.getElementById('chatFolder').textContent = `Storage Folder: ${chat.folderName}`;
                    document.getElementById('chatFolder').style.display = 'block';
                } else {
                    document.getElementById('chatFolder').style.display = 'none';
                }
            }
            if (document.getElementById('chatFilePath')) {
                if (chat.filePath) {
                    document.getElementById('chatFilePath').textContent = `File: ${chat.filePath}`;
                    document.getElementById('chatFilePath').style.display = 'block';
                } else {
                    document.getElementById('chatFilePath').style.display = 'none';
                }
            }

            const controlsRow = document.getElementById('chatControlsRow');
            if (controlsRow) controlsRow.style.display = 'flex';
            const showJsonBtn = document.getElementById('showJsonBtn');
            if (showJsonBtn) showJsonBtn.style.display = 'inline-block';
            const headerChevron = document.getElementById('toggleHeaderDetails');
            if (headerChevron) headerChevron.style.display = 'inline-flex';
        } catch (e) {}

        // Bind click handler ONCE (don’t reassign per render)
        if (!this._chatClickHooked) {
            this._chatClickHooked = true;
            chatContent.addEventListener('click', async (e) => {
                try {
                    let el = e.target;
                    while (el && !el.classList?.contains('message')) el = el.parentElement;
                    if (!el) return;

                    const idx = Number(el.dataset.msgIndex);
                    if (!Number.isFinite(idx)) return;

                    const snippet = this._extractSnippetFromClickEvent(e, el);
                    this._lastChatClick = {
                        ts: Date.now(),
                        msgIndex: idx,
                        snippet,
                        targetTag: e.target?.tagName || null,
                        targetClass: e.target?.className || null
                    };

                    this._trace('ui:chatClick', { idx, snippet });

                    // Only scroll/highlight JSON when the JSON pane is already open.
                    if (this.showJsonPane) {
                        await this.showJsonForMessage(idx);
                    } else {
                        this._trace('ui:chatClick:jsonPaneClosed', { idx });
                        // Do not auto-open the JSON pane on message click per user preference
                        return;
                    }
                } catch (err) {
                    console.error('[ui] chat click handler failed', err);
                }
            });
        }

        const total = Array.isArray(chat.messages) ? chat.messages.length : 0;

        // First time for this chat: full (lightweight) render
        if (this._renderedChatId !== chat.id) {
            this._renderedChatId = chat.id;
            this._renderedChatMsgCount = 0;
            
            // IMPORTANT: reset observer so the new chat's shells get observed/hydrated
            try { this._chatObserver?.disconnect(); } catch (e) {}
            this._chatObserver = null;
            
            chatContent.innerHTML = '';

            const frag = document.createDocumentFragment();
            for (let i = 0; i < total; i++) frag.appendChild(this._createMessageShell(chat, i));
            chatContent.appendChild(frag);
            this._renderedChatMsgCount = total;

            this._ensureChatObserver();

            // On open: scroll to bottom (chat UX)
            // On open: scroll to top (show inception/messages start)
            requestAnimationFrame(() => {
                try { chatContent.scrollTop = 0; } catch (e) {}
            });

            console.info('[renderChatViewer] initial render', { chatId: chat.id, total });
            return;
        }

        // Same chat: only append if new messages arrived
        if (total > this._renderedChatMsgCount) {
            const frag = document.createDocumentFragment();
            for (let i = this._renderedChatMsgCount; i < total; i++) {
                frag.appendChild(this._createMessageShell(chat, i));
            }
            chatContent.appendChild(frag);
            console.info('[renderChatViewer] appended shells', {
                chatId: chat.id,
                added: total - this._renderedChatMsgCount,
                total
            });
            this._renderedChatMsgCount = total;
        }

        this._ensureChatObserver();
    }

    openJsonPane() {
        try {
            const pane = document.getElementById('jsonPane');
            if (pane) pane.style.display = 'flex';
            this.showJsonPane = true;
            // fill with current selected chat if any
            if (this.selectedChat) {
                // Render structured JSON messages; do NOT auto-scroll to message 0
                try { this.renderJsonPaneMessages(this.selectedChat); } catch (e) {}
            }

            // Move close button into blurb row and add JSON search box if needed
            try {
                const blurb = document.getElementById('jsonPaneBlurb');
                const closeBtn = document.getElementById('closeJsonBtn');
                if (blurb && closeBtn && closeBtn.parentElement !== blurb) {
                    // style the close button for blurb row
                    closeBtn.style.display = 'inline-block';
                    closeBtn.style.marginLeft = '8px';
                    closeBtn.style.padding = '0.15rem 0.4rem';
                    closeBtn.style.verticalAlign = 'middle';
                    blurb.appendChild(closeBtn);
                }
                // ensure a json search box is present (inserted under chat search for consistent styling)
                this._ensureJsonSearchBox({ placeUnderChatHeader: true });
                // make sure the json search box is visible when pane is open
                try { const jsb = document.getElementById('jsonSearchBox'); if (jsb) jsb.style.display = 'grid'; } catch (e) {}
                // show or hide blurb according to persisted state
                try { blurb.style.display = this._jsonBlurbHidden ? 'none' : 'block'; } catch (e) {}
            } catch (e) {}
            // Update button state
            const showJsonBtn = document.getElementById('showJsonBtn');
            if (showJsonBtn) showJsonBtn.classList.add('active');
        } catch (e) {}
    }

    _createMessageShell(chat, idx) {
        const message = chat.messages[idx];
        const role = message.type === 'user' ? 'user' : 'assistant';
        const roleLabel = message.type === 'user' ? 'You' : 'GitHub Copilot';

        const msgDiv = document.createElement('div');
        msgDiv.className = `message ${role}`;
        msgDiv.dataset.msgIndex = String(idx);
        msgDiv.dataset.chatId = chat.id;
        msgDiv.dataset.hydrated = '0';

        const headerDiv = document.createElement('div');
        headerDiv.className = 'message-header';
        headerDiv.textContent = roleLabel;

        const contentDiv = document.createElement('div');
        contentDiv.className = 'message-content';
        const preview = (typeof message.content === 'string' ? message.content : '')
            .split('\n')[0]
            .slice(0, 220);
        contentDiv.textContent = preview || '…';
        contentDiv.style.opacity = '0.65';

        msgDiv.appendChild(headerDiv);
        msgDiv.appendChild(contentDiv);

        return msgDiv;
    }

    _ensureChatObserver() {
        const root = document.getElementById('chatContent');
        if (!root) return;

        if (!this._chatObserver) {
            this._chatObserver = new IntersectionObserver((entries) => {
                const chat = this.selectedChat;
                if (!chat) return;

                for (const ent of entries) {
                    if (!ent.isIntersecting) continue;

                    const el = ent.target;
                    const chatId = el.dataset.chatId;
                    if (chatId !== chat.id) continue;

                    const idx = Number(el.dataset.msgIndex);
                    if (!Number.isFinite(idx)) continue;

                    try { this._trace?.('chat:hydrate:visible', { chatId, idx }); } catch (e) {}
                    this._hydrateMessageIfNeeded(chat, idx, el);
                }
            }, { root, rootMargin: '800px 0px', threshold: 0.01 });

            try { this._trace?.('chat:observer:created', { root: 'chatContent' }); } catch (e) {}
        }

        // NEW: observe any shells that were appended after the observer was created
        const toObserve = root.querySelectorAll('.message:not([data-observed="1"])');
        for (const el of toObserve) {
            try {
                el.dataset.observed = '1';
                this._chatObserver.observe(el);
            } catch (e) {}
        }

        try { this._trace?.('chat:observer:observeBatch', { count: toObserve.length }); } catch (e) {}
    }

    _hydrateMessageIfNeeded(chat, idx, msgEl) {
        try {
            if (msgEl.dataset.hydrated === '1') return;

            const key = `${chat.id}:${idx}`;
            const cached = this._chatHtmlCache.get(key);
            const contentDiv = msgEl.querySelector('.message-content');
            if (!contentDiv) return;

            if (cached) {
                contentDiv.innerHTML = cached;
                contentDiv.style.opacity = '';
                msgEl.dataset.hydrated = '1';
                return;
            }

            // Render markdown once (this is the expensive part)
            const message = chat.messages[idx];
            const html = this.formatMessageContent(message.content, message.edits);
            this._chatHtmlCache.set(key, html);

            contentDiv.innerHTML = html;
            contentDiv.style.opacity = '';
            msgEl.dataset.hydrated = '1';
        } catch (e) {}
    }

    closeJsonPane() {
        try {
            // Cancel any in-progress JSON hydration
            this._jsonRenderGeneration = (this._jsonRenderGeneration || 0) + 1;
            const pane = document.getElementById('jsonPane');
            if (pane) pane.style.display = 'none';
            this.showJsonPane = false;
            try { const jsb = document.getElementById('jsonSearchBox'); if (jsb) jsb.style.display = 'none'; } catch (e) {}
            const showJsonBtn = document.getElementById('showJsonBtn');
            if (showJsonBtn) showJsonBtn.classList.remove('active');
            // Clear render state to prevent stale data and render-lock deadlocks
            try {
                const container = document.getElementById('jsonMessagesContainer');
                if (container) container.innerHTML = '';
            } catch (e) {}
            try {
                const viewerContent = document.getElementById('jsonViewerContent');
                if (viewerContent) viewerContent.style.display = 'none';
            } catch (e) {}
            this._renderedJsonForChatId = null;
            this._jsonRenderLock = false;
            this._currentJsonRaw = '';
            this._currentJsonRawChatId = null;
        } catch (e) {}
    }

    async showJsonForMessage(msgIndex) {
        try {
            if (!this.selectedChat) return;
            const chat = this.selectedChat;

            // Ensure pane visible (without calling openJsonPane to avoid recursion)
            try {
                const pane = document.getElementById('jsonPane');
                if (pane) pane.style.display = 'flex';
            } catch (e) {}

            try { await this.renderJsonPaneMessages(chat); } catch (e) {}

            // Hydrate a focused window around the requested message (avoid hydrating top-of-chat)
            try { await this.hydrateJsonWindow(chat, msgIndex, 2); } catch (e) { console.debug('showJsonForMessage: hydrateJsonWindow failed', e); }

            // Remove any JSON pane title/header so the tip sits at the top
            try {
                const title = document.getElementById('jsonPaneTitle');
                if (title && title.parentElement) title.parentElement.removeChild(title);
            } catch (e) {}
            try {
                const header = document.querySelector('.json-pane-header');
                if (header && header.parentElement) header.parentElement.removeChild(header);
            } catch (e) {}

            // Ensure blurb has a close 'x' so users can hide it and make pane flush
            try {
                const blurb = document.getElementById('jsonPaneBlurb');
                if (blurb) {
                    if (!blurb.querySelector('.json-blurb-close')) {
                        const btn = document.createElement('button');
                        btn.className = 'json-blurb-close';
                        btn.title = 'Hide tip';
                        btn.textContent = '✕';
                        btn.style.marginLeft = '8px';
                        // Square button appearance
                        btn.style.width = '28px';
                        btn.style.height = '28px';
                        btn.style.display = 'inline-flex';
                        btn.style.alignItems = 'center';
                        btn.style.justifyContent = 'center';
                        btn.style.background = 'transparent';
                        btn.style.border = '1px solid rgba(255,255,255,0.06)';
                        btn.style.borderRadius = '6px';
                        btn.style.color = 'inherit';
                        btn.style.cursor = 'pointer';
                        btn.style.padding = '0';
                        btn.addEventListener('click', () => {
                            try { blurb.style.display = 'none'; } catch (e) {}
                            try { this._jsonBlurbHidden = true; } catch (e) {}
                        });
                        // place the button at the end of the blurb
                        blurb.appendChild(btn);
                    }
                    // respect previously hidden state
                    if (this._jsonBlurbHidden) blurb.style.display = 'none';
                }
            } catch (e) {}

            // Highlight the corresponding JSON message box and scroll to it
            try { this.highlightJsonMessageForChatIndex(chat, msgIndex); } catch (err) { console.error('highlightJsonMessage error:', err && (err.stack || err)); }

            // Cache raw JSON per chat to avoid redundant re-parsing
            if (this._currentJsonRawChatId !== chat.id) {
                try {
                    if (chat.rawContent) {
                        this._currentJsonRaw = chat.rawContent;
                    } else {
                        this._currentJsonRaw = JSON.stringify({ id: chat.id, title: chat.title, messages: chat.messages }, null, 2);
                    }
                    this._currentJsonRawChatId = chat.id;
                } catch (e) { this._currentJsonRaw = ''; }
            }

            this.showJsonPane = true;
        } catch (e) {
            console.error('Could not show JSON for message:', e && (e.stack || e));
        }
    }

    async renderJsonPaneMessages(chat) {
        if (this._jsonRenderLock) return;
        this._jsonRenderLock = true;
        // Cancel any prior progressive render
        this._jsonRenderGeneration = (this._jsonRenderGeneration || 0) + 1;
        const gen = this._jsonRenderGeneration;
        try {
            if (!chat) return;
            const container = document.getElementById('jsonMessagesContainer');
            if (!container) return;
            if (this._renderedJsonForChatId === chat.id) return;

            container.innerHTML = '';

            // Pre-compute pruned JSON strings in one pass to avoid per-message cost during DOM build
            const messageData = [];
            for (let idx = 0; idx < chat.messages.length; idx++) {
                const message = chat.messages[idx];
                let snippetForJson = null;
                if (chat.originalRequests && typeof message._requestIndex !== 'undefined' && chat.originalRequests[message._requestIndex]) {
                    snippetForJson = chat.originalRequests[message._requestIndex];
                } else {
                    snippetForJson = { role: message.type, content: message.content };
                }
                // Determine source text for mapping/highlighting
                let sourceText = '';
                try {
                    if (snippetForJson) {
                        const msgField = snippetForJson.message || snippetForJson;
                        if (msgField?.parts && Array.isArray(msgField.parts) && msgField.parts.length > 0) {
                            sourceText = msgField.parts.map(p => (p && p.text) ? p.text : '').filter(Boolean).join('\n\n');
                        } else if (typeof msgField.text === 'string' && msgField.text.trim()) {
                            sourceText = msgField.text;
                        } else if (typeof snippetForJson.text === 'string' && snippetForJson.text.trim()) {
                            sourceText = snippetForJson.text;
                        } else if (typeof snippetForJson.content === 'string' && snippetForJson.content.trim()) {
                            sourceText = snippetForJson.content;
                        }
                    }
                } catch (e) { sourceText = ''; }
                if (!sourceText && typeof message.content === 'string') sourceText = message.content;

                messageData.push({ message, idx, snippetForJson, sourceText });
            }

            // Build lightweight shells with just headers (no JSON stringify yet)
            const frag = document.createDocumentFragment();
            const pendingEls = [];
            for (const md of messageData) {
                const { message, idx, sourceText } = md;
                const role = message.type === 'user' ? 'user' : 'assistant';
                const roleLabel = message.type === 'user' ? 'You' : 'GitHub Copilot';

                const msgEl = document.createElement('div');
                msgEl.className = 'json-message ' + role;
                msgEl.dataset.msgIndex = String(idx);
                msgEl.dataset.msgType = message.type || 'assistant';
                msgEl.dataset.sourceText = sourceText || '';
                if (typeof message._requestIndex !== 'undefined') msgEl.dataset.requestIndex = String(message._requestIndex);

                const header = document.createElement('div');
                header.className = 'json-message-header';
                // Show a one-line preview in the header so it's useful before JSON loads
                const preview = (sourceText || '').split('\n')[0].slice(0, 120);
                header.textContent = `${roleLabel} — ${preview || '(message)'}`;

                const contentDiv = document.createElement('div');
                contentDiv.className = 'json-message-content';
                contentDiv.style.display = 'none'; // hidden until expanded or hydrated

                msgEl.appendChild(header);
                msgEl.appendChild(contentDiv);

                // Only collapse/expand on double-click to the header
                header.addEventListener('dblclick', async (ev) => {
                    try {
                        ev.stopPropagation();

                        msgEl.classList.toggle('expanded');

                        // hydrate on first expand
                        if (msgEl.classList.contains('expanded') && msgEl.dataset.hydrated !== '1') {
                            const idx = Number(msgEl.dataset.msgIndex);
                            if (Number.isFinite(idx)) await this._forceHydrateJsonMessage(chat, idx, msgEl);
                        }

                        const cd = msgEl.querySelector('.json-message-content');
                        if (cd) cd.style.display = msgEl.classList.contains('expanded') ? '' : 'none';
                    } catch (e) {}
                });
                
                // Add cursor style to indicate header is clickable
                header.style.cursor = 'pointer';

                frag.appendChild(msgEl);
                pendingEls.push({ msgEl, contentDiv, md });
            }
            container.appendChild(frag);

            // Hydrate an initial visible window to avoid freezing the main thread.
            const INITIAL_HYDRATE = 15;
            for (let i = 0; i < Math.min(INITIAL_HYDRATE, pendingEls.length); i++) {
                if (this._jsonRenderGeneration !== gen) break;
                try {
                    const { msgEl } = pendingEls[i];
                    const idx = Number(msgEl.dataset && msgEl.dataset.msgIndex);
                    if (!Number.isNaN(idx)) await this._forceHydrateJsonMessage(chat, idx, msgEl);
                } catch (e) {}
            }

            // Background: gradually hydrate the rest during idle time
            // Note: do not auto-run background hydration if suspended (race with scrolling)
            try { if (!this._suspendJsonBackgroundHydration) this.backgroundHydrateAllJsonMessages(chat); } catch (e) {}

            this._renderedJsonForChatId = chat.id;
        } catch (e) {
            console.error('Failed to render JSON messages:', e && (e.stack || e));
        } finally {
            this._jsonRenderLock = false;
        }
    }

    // Hydrate a single JSON message element with its full JSON content
    _hydrateJsonMessage(entry) {
        try {
            const { contentDiv, md } = entry;
            const { snippetForJson } = md;
            const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

            let jsonSnippet = '';
            try {
                jsonSnippet = this._getJsonSnippetString(chat, msgIndex);
            } catch (e) { try { jsonSnippet = String(snippetForJson); } catch (e2) { jsonSnippet = ''; } }

            const full = document.createElement('div');
            full.className = 'json-message-full';
            full.style.padding = '0.5rem 1rem';

            const pre = document.createElement('pre');
            pre.style.margin = '0';
            pre.style.whiteSpace = 'pre-wrap';
            pre.style.overflowX = 'auto';

            const src = md.sourceText || '';
            let matched = false;
            if (src) {
                try {
                    const escapedJson = escapeHtml(jsonSnippet);
                    const escapedForJson = JSON.stringify(src).slice(1, -1);
                    const escapedForJsonHtml = escapeHtml(escapedForJson);
                    const idx = escapedJson.indexOf(escapedForJsonHtml);
                    if (idx !== -1) {
                        pre.innerHTML = escapedJson.slice(0, idx) + '<span class="json-value-text">' + escapedForJsonHtml + '</span>' + escapedJson.slice(idx + escapedForJsonHtml.length);
                        matched = true;
                    }
                } catch (e) {}
            }
            if (!matched) pre.textContent = jsonSnippet;

            full.appendChild(pre);
            contentDiv.appendChild(full);
            // Show content only if the message is expanded or is currently highlighted
            try {
                const shouldShow = entry.msgEl && (entry.msgEl.classList.contains('expanded') || entry.msgEl.classList.contains('highlighted'));
                contentDiv.style.display = shouldShow ? '' : 'none';
            } catch (e) { contentDiv.style.display = 'none'; }
            try { contentDiv.dataset.hydrated = '1'; } catch (e) {}
            try { entry.msgEl && (entry.msgEl.dataset.hydrated = '1'); } catch (e) {}
            entry._hydrated = true;
        } catch (e) {}
    }

    async highlightJsonMessage(index) {
        try {
            const container = document.getElementById('jsonMessagesContainer');
            if (!container) return;
            // Remove previous highlights
            const prev = container.querySelectorAll('.json-message.highlighted');
            prev.forEach(p => p.classList.remove('highlighted'));

            const el = container.querySelector(`.json-message[data-msg-index="${index}"]`);
            if (el) {
                el.classList.add('highlighted', 'expanded');
                try {
                    // Hydrate target so content is available for mapping/scroll
                    try { await this._forceHydrateJsonMessage(this.selectedChat, Number(index), el); } catch (e) {}
                    const cd = el.querySelector('.json-message-content'); if (cd) cd.style.display = '';

                    // Prefer scrolling the exact JSON value node that contains the message text
                    const containerScroll = document.getElementById('jsonMessagesContainer');
                    // Scroll the message container element itself to avoid
                    // offsetParent/positioning mismatches from inner nodes.
                    const to = el;
                    if (containerScroll && to) this.scrollToMiddle(containerScroll, to);
                    else if (to) try { to.scrollIntoView({ block: 'center' }); } catch (e) {}
                } catch (e) { console.error('scrollIntoView failed:', e); }
            } else {
                // Fallback: if message box not found, show the raw pre content
                const pre = document.getElementById('jsonViewerContent');
                if (pre) {
                    pre.style.display = 'block';
                    try { pre.textContent = this._currentJsonRaw || ''; } catch (err) { pre.textContent = String(this._currentJsonRaw || ''); }
                }
            }
        } catch (e) {
            console.error('highlightJsonMessage failed:', e && (e.stack || e));
        }
    }

    // Attempt to compute a short snippet of text in the chat viewer nearest to the last click
    _getClickedSnippetFromChat(chatMsgIndex) {
        try {
            const click = this._lastChatClick;
            if (!click || click.msgIndex !== chatMsgIndex) return null;
            const chatContent = document.getElementById('chatContent');
            if (!chatContent) return null;
            const msgEl = chatContent.querySelector(`.message[data-msg-index="${chatMsgIndex}"]`);
            if (!msgEl) return null;
            const x = click.x, y = click.y;
            let range = null;
            if (document.caretRangeFromPoint) {
                range = document.caretRangeFromPoint(x, y);
            } else if (document.caretPositionFromPoint) {
                const pos = document.caretPositionFromPoint(x, y);
                if (pos) {
                    range = document.createRange();
                    range.setStart(pos.offsetNode, pos.offset);
                    range.setEnd(pos.offsetNode, pos.offset);
                }
            }
            if (!range) return null;
            const node = range.startContainer;
            if (!node || !msgEl.contains(node)) return null;
            const text = node.nodeValue || '';
            const idx = range.startOffset || 0;

            // Progressive window: try several sizes for a meaningful phrase
            const WINDOW_SIZES = [60, 40, 24, 12, 8];
            for (let w = 0; w < WINDOW_SIZES.length; ++w) {
                const win = WINDOW_SIZES[w];
                const start = Math.max(0, idx - Math.floor(win / 2));
                const snippet = text.slice(start, start + win).trim();
                if (snippet && snippet.replace(/\s/g, '').length >= 4) {
                    const out = snippet.replace(/\s+/g, ' ').trim();
                    try { console.debug('click-snippet: found', out, 'for msg', chatMsgIndex); } catch (e) {}
                    return out;
                }
            }

            // fallback to the word under cursor
            const left = text.slice(0, idx).replace(/.*[\s\n]/, '');
            const right = text.slice(idx).replace(/[\s\n].*/, '');
            const word = (left + right).trim();
            if (word && word.length >= 2) {
                try { console.debug('click-snippet: fallback-word', word, 'for msg', chatMsgIndex); } catch (e) {}
                return word;
            }
            // If caret-based approach failed to find a snippet, fallback to using the message's text content
            try {
                const fullText = (msgEl.innerText || msgEl.textContent || '').replace(/\s+/g, ' ').trim();
                if (fullText && fullText.length >= 4) {
                    const mid = Math.floor(fullText.length / 2);
                    const start = Math.max(0, mid - 60);
                    const snippet = fullText.slice(start, start + 120).trim();
                    if (snippet) {
                        const out2 = snippet.replace(/\s+/g, ' ').trim();
                        try { console.debug('click-snippet: fallback-fullText', out2, 'for msg', chatMsgIndex); } catch (e) {}
                        return out2;
                    }
                }
            } catch (e) {}
            return null;
        } catch (e) { try { console.debug('click-snippet: error', e); } catch (e2) {} return null; }
    }

    // Map a chat viewer message index to the corresponding JSON pane message and highlight it
    highlightJsonMessageForChatIndex(chat, chatMsgIndex) {
        (async () => {
            try {
                if (!chat) return;
                const container = document.getElementById('jsonMessagesContainer');
                if (!container) return;

                // Grab the clicked snippet IMMEDIATELY (captured at event time) before any hydration
                const clickedSnippet = this._getClickedSnippetFromChat(chatMsgIndex);
                this._trace('jsonHighlight:start', { chatMsgIndex, clickedSnippet });

                // Start scroll monitor for diagnostics
                try { this._startScrollMonitor(container, 9000, 'highlightJsonMessageForChatIndex'); } catch (e) {}

                // Hydrate a small window around the target message to ensure it's present
                try { await this.hydrateJsonWindow(chat, chatMsgIndex, 2); } catch (e) { 
                    this._trace('jsonHighlight:hydrateJsonWindow:failed', { e: e && (e.stack || e.message || e) }); 
                }

                // Ensure the newly-inserted <pre> nodes are painted and text nodes are normalized
                try { await this._afterNextPaint(); } catch (e) {}

                try {
                    const maybeEl = container.querySelector(`.json-message[data-msg-index="${chatMsgIndex}"]`);
                    if (maybeEl) {
                        const maybePre = maybeEl.querySelector && maybeEl.querySelector('pre');
                        if (maybePre) {
                            try { maybePre.getBoundingClientRect(); } catch (e) {}
                            try { this.normalizeTextNodes(maybePre); } catch (e) {}
                            try { await this._afterNextPaint(); } catch (e) {}
                        }
                    }
                } catch (e) {}

                const el = container.querySelector(`.json-message[data-msg-index="${chatMsgIndex}"]`);
                if (!el) {
                    this._trace('jsonHighlight:noMessageEl', { chatMsgIndex });
                    return;
                }

                // Remove previous highlights
                try { container.querySelectorAll('.json-message.highlighted').forEach(p => p.classList.remove('highlighted')); } catch (e) {}
                try {
                    el.classList.add('highlighted', 'expanded');
                    try { await this._forceHydrateJsonMessage(chat, chatMsgIndex, el); } catch (e) {}
                    const cd = el.querySelector('.json-message-content'); if (cd) cd.style.display = '';
                } catch (e) {}

                await this._afterNextPaint();

                const pre = el.querySelector('pre');
                let marker = null;

                if (pre && clickedSnippet) {
                    // NEW: Build all needle variants (raw snippet, JSON-escaped, diff-stripped, etc.)
                    const needles = this._buildJsonNeedles(clickedSnippet);
                    this._trace('jsonHighlight:needles', { clickedSnippet, needles: needles.length });

                    const rawJson = this._getJsonSnippetString(chat, chatMsgIndex) || pre.textContent || '';
                    const cleanJson = rawJson.replace(/\s+/g, ' ').trim();

                    let foundPos = -1;
                    let foundLen = 0;
                    let foundNeedle = null;

                    // Try each needle variant in order of preference
                    for (let i = 0; i < needles.length; i++) {
                        const n = needles[i];
                        if (n.length < 2) continue;

                        // Try progressive windows for each needle
                        const WINDOW_SIZES = [60, 40, 24, 12, 8];
                        for (let w = 0; w < WINDOW_SIZES.length; w++) {
                            let snippet = n;
                            if (snippet.length > WINDOW_SIZES[w]) snippet = snippet.slice(0, WINDOW_SIZES[w]);
                            const normalized = snippet.replace(/\s+/g, ' ').trim();
                            if (normalized.length < 2) continue;

                            const pos = cleanJson.indexOf(normalized);
                            if (pos !== -1) {
                                foundPos = pos;
                                foundLen = normalized.length;
                                foundNeedle = normalized;
                                this._trace('jsonHighlight:found', { 
                                    needleIndex: i, 
                                    window: WINDOW_SIZES[w], 
                                    needle: foundNeedle, 
                                    pos: foundPos 
                                });
                                break;
                            }
                        }

                        if (foundPos !== -1) break;

                        // Fallback: substring shrinking for this needle
                        if (n.length > 4) {
                            for (let l = n.length; l >= 4; l--) {
                                const shrunk = n.slice(0, l).replace(/\s+/g, ' ').trim();
                                if (shrunk.length < 2) continue;
                                const pos = cleanJson.indexOf(shrunk);
                                if (pos !== -1) {
                                    foundPos = pos;
                                    foundLen = shrunk.length;
                                    foundNeedle = shrunk;
                                    this._trace('jsonHighlight:foundShrunk', { 
                                        needleIndex: i, 
                                        shrunkLen: l, 
                                        needle: foundNeedle, 
                                        pos: foundPos 
                                    });
                                    break;
                                }
                            }
                        }

                        if (foundPos !== -1) break;
                    }

                    if (foundPos !== -1) {
                        // Map clean (normalized) position back to raw JSON string offsets
                        const mapped = this._mapCleanToRawRange(rawJson, foundPos, foundLen);
                        const start = mapped.start || 0;
                        const length = mapped.length || foundLen;
                        this._trace('jsonHighlight:mapped', { foundPos, foundLen, start, length, foundNeedle });

                        // Suspend background hydration to avoid mid-scroll DOM churn
                        this._suspendJsonBackgroundHydration = true;
                        try {
                            // Expand only the target message so it contributes height
                            try { el.classList.add('expanded'); } catch (e) {}

                            // Ensure hydrated and painted
                            try { await this._forceHydrateJsonMessage(chat, chatMsgIndex, el); } catch (e) {}
                            await this._waitForStableScrollHeight(container, 120, 1500);

                            // Two-pass settle: scroll based on Range rects which are stable across DOM splits
                            try { await this._scrollPreOffset(container, pre, start, length); } catch (e) { /* ignore */ }
                            await this._waitForStableScrollHeight(container, 80, 800);
                            try { await this._scrollPreOffset(container, pre, start, length); } catch (e) { /* ignore */ }

                            // Materialize a visual marker only AFTER scrolling to avoid affecting layout
                            try { marker = this._materializeSpanAt(pre, start, length, 'json-snippet-marker current'); } catch (e) {}
                            try { if (marker) marker.classList.add('json-clicked-snippet'); } catch (e) {}

                            this._trace('jsonHighlight:scrollDone', { 
                                marker: !!marker, 
                                containerScroll: container.scrollTop,
                                elOffsetTop: el.offsetTop
                            });
                        } finally {
                            this._suspendJsonBackgroundHydration = false;
                        }

                        // Post-scroll verification: check if snippet is actually present in the rendered <pre>
                        try {
                            const fullPre = pre.textContent || '';
                            const messageObj = (chat && chat.messages && chat.messages[chatMsgIndex]) ? chat.messages[chatMsgIndex] : null;
                            const messageId = messageObj && (messageObj.id || messageObj.messageId || messageObj._id) ? (messageObj.id || messageObj.messageId || messageObj._id) : 'n/a';

                            // First try a raw search in the pre text
                            const rawPos = foundNeedle ? fullPre.indexOf(foundNeedle) : -1;
                            if (rawPos !== -1) {
                                const preview = fullPre.slice(Math.max(0, rawPos - 120), rawPos + (foundNeedle ? foundNeedle.length : 40) + 120);
                                this._trace('jsonHighlight:verify:rawMatch', { 
                                    messageIndex: chatMsgIndex, 
                                    messageId, 
                                    rawPos, 
                                    rawPreview: preview, 
                                    preLength: fullPre.length 
                                });
                            } else {
                                const normFull = fullPre.replace(/\s+/g, ' ').trim();
                                const foundNormPos = foundNeedle ? normFull.indexOf(foundNeedle) : -1;
                                if (foundNormPos !== -1) {
                                    const mapped2 = this._mapCleanToRawRange(fullPre, foundNormPos, foundNeedle.length);
                                    const rawStart = mapped2.start || 0;
                                    const rawLen = mapped2.length || foundNeedle.length || 0;
                                    const preview = fullPre.slice(Math.max(0, rawStart - 120), rawStart + rawLen + 120);
                                    this._trace('jsonHighlight:verify:normMatch', { 
                                        messageIndex: chatMsgIndex, 
                                        messageId, 
                                        foundNormPos, 
                                        rawStart, 
                                        rawLen, 
                                        preLength: fullPre.length, 
                                        preview 
                                    });
                                } else {
                                    this._trace('jsonHighlight:verify:noMatch', { 
                                        messageIndex: chatMsgIndex, 
                                        messageId, 
                                        foundNeedle, 
                                        preLength: fullPre.length 
                                    });
                                }
                            }

                            // Capture viewport layout for diagnostics
                            try {
                                const containerScroll = document.getElementById('jsonMessagesContainer');
                                const containerRect = containerScroll ? { 
                                    scrollTop: containerScroll.scrollTop, 
                                    clientH: containerScroll.clientHeight, 
                                    scrollH: containerScroll.scrollHeight 
                                } : null;
                                const elRect = el ? { offsetTop: el.offsetTop, offsetHeight: el.offsetHeight } : null;
                                let markerTop = null;
                                try { if (marker) markerTop = (marker.getBoundingClientRect && marker.getBoundingClientRect().top) || null; } catch (e) { markerTop = null; }
                                let visiblePreview = null;
                                try {
                                    const top = containerScroll ? containerScroll.scrollTop : 0;
                                    const bottom = containerScroll ? (containerScroll.scrollTop + containerScroll.clientHeight) : 0;
                                    const msgs = Array.from(container.querySelectorAll('.json-message'));
                                    const visibleParts = [];
                                    for (const m of msgs) {
                                        try {
                                            const mTop = m.offsetTop;
                                            const mBottom = mTop + (m.offsetHeight || 0);
                                            if ((mBottom >= top && mTop <= bottom)) {
                                                const p = m.querySelector && m.querySelector('pre') ? m.querySelector('pre').textContent || '' : m.textContent || '';
                                                if (p) visibleParts.push(p.replace(/\s+/g, ' ').slice(0, 400));
                                            }
                                        } catch (e) {}
                                        if (visibleParts.length >= 6) break;
                                    }
                                    if (visibleParts.length > 0) visiblePreview = visibleParts.join('\n---\n');
                                } catch (e) { visiblePreview = null; }
                                this._trace('jsonHighlight:verify:layout', { containerRect, elRect, markerTop, visiblePreview });
                            } catch (e) { /* ignore */ }
                        } catch (e) { this._trace('jsonHighlight:verify:failed', { e: e && (e.stack || e.message || e) }); }
                    } else {
                        this._trace('jsonHighlight:noMatch', { 
                            clickedSnippet, 
                            needlesCount: needles.length, 
                            jsonPreview: cleanJson.slice(0, 500) 
                        });
                    }
                }

                // Fallback: scroll the message box if no marker was created
                if (!marker) {
                    this._trace('jsonHighlight:fallback:noMarker', { chatMsgIndex });
                    try { this.scrollToMiddle(container, el); } catch (e) { 
                        try { el.scrollIntoView({ block: 'center' }); } catch (ee) {} 
                    }

                    // Post-check across all messages after a short wait to see if the clicked snippet exists somewhere
                    try { await new Promise(r => setTimeout(r, 2000)); } catch (e) {}
                    try {
                        const needle = (clickedSnippet || '').replace(/\s+/g, ' ').trim();
                        if (needle && needle.length > 0) {
                            const allMsgs = Array.from(container.querySelectorAll('.json-message'));
                            let foundAny = false;
                            for (let mi = 0; mi < allMsgs.length; mi++) {
                                try {
                                    const mEl = allMsgs[mi];
                                    const mPre = mEl.querySelector && mEl.querySelector('pre') ? mEl.querySelector('pre') : null;
                                    const text = mPre ? (mPre.textContent || '') : (mEl.textContent || '');
                                    const norm = text.replace(/\s+/g, ' ').trim();
                                    const pos = norm.indexOf(needle);
                                    if (pos !== -1) {
                                        const messageObj = (chat && chat.messages && chat.messages[mi]) ? chat.messages[mi] : null;
                                        const messageId = messageObj && (messageObj.id || messageObj.messageId || messageObj._id) ? (messageObj.id || messageObj.messageId || messageObj._id) : 'n/a';
                                        const preview = norm.slice(Math.max(0, pos - 40), pos + needle.length + 40);
                                        this._trace('jsonHighlight:fallback:foundInMsg', { 
                                            msgIndex: mi, 
                                            messageId, 
                                            pos, 
                                            preview 
                                        });
                                        foundAny = true;
                                        break;
                                    }
                                } catch (e) { /* continue */ }
                            }
                            if (!foundAny) {
                                this._trace('jsonHighlight:fallback:notFoundAnywhere', { 
                                    needle, 
                                    containerPreview: (container.textContent || '').slice(0, 200) 
                                });
                            }
                        }
                    } catch (e) { this._trace('jsonHighlight:fallback:checkFailed', { e: e && (e.stack || e.message || e) }); }
                }
            } catch (e) { 
                this._trace('jsonHighlight:topLevelError', { e: e && (e.stack || e.message || e) });
                console.error('highlightJsonMessageForChatIndex failed', e); 
            }
            finally {
                try { this._stopScrollMonitor(); } catch (e) {}
            }
        })();
    }

    formatMessageContent(content, edits) {
        // Ensure content is a string first - wrap objects in JSON fences
        if (typeof content !== 'string') {
            try {
                const json = JSON.stringify(content, (k, v) => (typeof v === 'bigint' ? String(v) : v), 2);
                content = '```json\n' + json + '\n```';
            } catch (e) {
                content = String(content);
            }
        }

        // Use marked + DOMPurify if available for full markdown support
        if (typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined') {
            try {
                const self = this;
                const renderer = new marked.Renderer();

                // Custom code block renderer to handle diffs
                // marked v5+ passes a single token object; v4 passes (code, infostring, escaped)
                renderer.code = function(codeOrToken, infostring, escaped) {
                    let text, lang;
                    if (codeOrToken && typeof codeOrToken === 'object' && !Array.isArray(codeOrToken)) {
                        text = String(codeOrToken.text ?? codeOrToken.code ?? '');
                        lang = String(codeOrToken.lang ?? codeOrToken.language ?? '').trim();
                    } else {
                        text = String(codeOrToken || '');
                        lang = (infostring || '').trim();
                    }
                    if (lang === 'diff' || self.looksLikeDiff(text)) {
                        return self.renderDiffBlock(text.trim(), lang);
                    }
                    return `<pre><code class="language-${self.escapeHtml(lang || 'text')}">${self.escapeHtml(text)}</code></pre>`;
                };

                // Parse markdown and sanitize
                const raw = marked.parse(content, { renderer: renderer, gfm: true, breaks: true });
                let sanitized = DOMPurify.sanitize(raw);

                // Append edits
                if (edits && Array.isArray(edits) && edits.length > 0) {
                    sanitized += this.renderEdits(edits);
                }

                return sanitized;
            } catch (err) {
                console.error('Markdown rendering error:', err);
                // fall through to simple fallback
            }
        }

        // Fallback simple rendering (escaped pre)
        return `<pre>${this.escapeHtml(String(content))}</pre>`;
    }

    // Render a collection of edits (diff-like) as HTML
    renderEdits(edits) {
        if (!edits || !Array.isArray(edits) || edits.length === 0) return '';
        // Group edits by file so each group gets a header
        const groups = new Map();
        for (const edit of edits) {
            const key = edit.fullPath || edit.file || 'file';
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(edit);
        }
        let out = '<div class="edits-container">';
        for (const [filePath, fileEdits] of groups) {
            // Extract filename from path, prefer non-empty values
            let displayPath = 'file';
            if (filePath && filePath !== 'file') {
                displayPath = filePath.includes('/') ? filePath.split('/').pop() : filePath;
            }
            // If still generic, try the first edit's file field
            if (displayPath === 'file' && fileEdits.length > 0 && fileEdits[0].file && fileEdits[0].file !== 'file') {
                displayPath = fileEdits[0].file;
            }
            out += `<div class="edit-group">`;
            out += `<div class="edit-file-header">\uD83D\uDCDD Edited: ${this.escapeHtml(displayPath)}</div>`;
            const merged = this.mergeConsecutiveEdits(fileEdits);
            for (const e of merged) {
                if (!e.lines) e.lines = this.parseEditLines(e);
                out += this.renderSingleEdit(e);
            }
            out += '</div>';
        }
        out += '</div>';
        return out;
    }

    // Heuristic to detect diff-like blocks
    looksLikeDiff(code) {
        if (!code || typeof code !== 'string') return false;
        const lines = code.split('\n');
        let diffLike = 0;
        for (const ln of lines.slice(0, 40)) {
            const t = ln.trim();
            if (t.startsWith('+') || t.startsWith('-') || t.startsWith('@@')) diffLike++;
        }
        return diffLike >= 2;
    }

    // Render a simple diff block with line-level classes
    renderDiffBlock(code, lang) {
        const lines = (code || '').split('\n');
        let html = `<div class="diff-block language-${this.escapeHtml(lang || 'diff')}">`;
        for (const line of lines) {
            const safe = this.escapeHtml(line);
            let cls = 'diff-line';
            if (line.startsWith('+')) cls = 'diff-added';
            else if (line.startsWith('-')) cls = 'diff-removed';
            else if (line.startsWith('@@')) cls = 'diff-hunk';
            html += `<div class="${cls}"><span class="diff-text">${safe}</span></div>`;
        }
        html += '</div>';
        return html;
    }

    mergeConsecutiveEdits(edits) {
        if (edits.length === 0) return [];
        
        // Sort by line number
        const sorted = [...edits].sort((a, b) => {
            const aStart = a.range?.startLineNumber || 0;
            const bStart = b.range?.startLineNumber || 0;
            return aStart - bStart;
        });
        
        const merged = [];
        let current = { ...sorted[0], lines: this.parseEditLines(sorted[0]) };
        
        for (let i = 1; i < sorted.length; i++) {
            const next = sorted[i];
            const nextLines = this.parseEditLines(next);
            const currentEnd = current.range?.endLineNumber || 0;
            const nextStart = next.range?.startLineNumber || 0;
            
            // Merge if consecutive or overlapping
            if (nextStart <= currentEnd + 1) {
                current.lines.push(...nextLines);
                current.range = {
                    startLineNumber: current.range?.startLineNumber || 0,
                    endLineNumber: Math.max(currentEnd, next.range?.endLineNumber || 0)
                };
            } else {
                merged.push(current);
                current = { ...next, lines: nextLines };
            }
        }
        merged.push(current);
        return merged;
    }

    // Myers diff algorithm for line-by-line comparison (same as git diff)
    computeLineDiff(oldLines, newLines) {
        const m = oldLines.length;
        const n = newLines.length;
        const max = m + n;
        
        // V array stores the furthest reaching D-path
        const v = {};
        v[1] = 0;
        
        const trace = [];
        
        // Myers algorithm: find shortest edit script
        for (let d = 0; d <= max; d++) {
            trace.push({ ...v });
            
            for (let k = -d; k <= d; k += 2) {
                let x;
                
                // Choose whether to go down or right
                if (k === -d || (k !== d && v[k - 1] < v[k + 1])) {
                    x = v[k + 1]; // Move down (insertion)
                } else {
                    x = v[k - 1] + 1; // Move right (deletion)
                }
                
                let y = x - k;
                
                // Extend diagonal as far as possible (matching lines)
                while (x < m && y < n && oldLines[x] === newLines[y]) {
                    x++;
                    y++;
                }
                
                v[k] = x;
                
                // Found the endpoint
                if (x >= m && y >= n) {
                    return this._backtrackMyersDiff(trace, oldLines, newLines, d);
                }
            }
        }
        
        // Fallback: shouldn't reach here
        return this._backtrackMyersDiff(trace, oldLines, newLines, trace.length - 1);
    }
    
    // Backtrack through Myers diff trace to build the edit script
    _backtrackMyersDiff(trace, oldLines, newLines, d) {
        const m = oldLines.length;
        const n = newLines.length;
        
        let x = m;
        let y = n;
        const diff = [];
        
        for (let depth = d; depth >= 0; depth--) {
            const v = trace[depth];
            const k = x - y;
            
            let prevK;
            if (k === -depth || (k !== depth && v[k - 1] < v[k + 1])) {
                prevK = k + 1;
            } else {
                prevK = k - 1;
            }
            
            const prevX = v[prevK];
            const prevY = prevX - prevK;
            
            // Add diagonal (matching) lines
            while (x > prevX && y > prevY) {
                x--;
                y--;
                diff.unshift({ 
                    type: 'context', 
                    oldLine: x, 
                    newLine: y, 
                    content: oldLines[x] 
                });
            }
            
            // Add the edit operation
            if (depth > 0) {
                if (x === prevX) {
                    // Insertion
                    y--;
                    diff.unshift({ 
                        type: 'added', 
                        newLine: y, 
                        content: newLines[y] 
                    });
                } else {
                    // Deletion
                    x--;
                    diff.unshift({ 
                        type: 'removed', 
                        oldLine: x, 
                        content: oldLines[x] 
                    });
                }
            }
        }
        
        return diff;
    }

    parseEditLines(edit) {
        const newText = String(edit.text || '');
        const newLines = newText.split('\n');
        // Remove trailing empty line from split
        if (newLines.length > 1 && newLines[newLines.length - 1] === '') newLines.pop();
        
        const startLine = edit.range?.startLineNumber || 1;
        const endLine = edit.range?.endLineNumber || startLine;
        
        // Check if the text already has diff markers
        const hasDiffMarkers = newLines.some(ln => /^[+-][^+-]/.test(ln));
        
        if (hasDiffMarkers) {
            // Already has diff markers, parse them as before
            return newLines.map((content, idx) => {
                let type = 'context';
                let displayContent = content;
                
                if (/^\+[^+]/.test(content)) {
                    type = 'added';
                    displayContent = content.slice(1);
                } else if (/^-[^-]/.test(content)) {
                    type = 'removed';
                    displayContent = content.slice(1);
                } else if (content.startsWith('@@')) {
                    type = 'context';
                } else if (content.startsWith(' ') || content.startsWith('\t') || !content.trim()) {
                    type = 'context';
                }
                
                return {
                    number: startLine + idx,
                    content: displayContent,
                    type
                };
            });
        }
        
        // No diff markers - generate a proper line-by-line diff using original content
        const originalContent = edit.originalContent || '';
        if (originalContent && startLine && endLine) {
            const originalLines = originalContent.split('\n');
            
            // Extract the old lines that are being replaced
            const oldLines = originalLines.slice(startLine - 1, endLine);
            
            // Compute line-by-line diff
            const diff = this.computeLineDiff(oldLines, newLines);
            
            // Convert to display format with context around changes
            const result = [];
            const CONTEXT_LINES = 3; // Show 3 lines of context around changes
            
            // Find change boundaries
            let hasChanges = false;
            for (let i = 0; i < diff.length; i++) {
                if (diff[i].type !== 'context') {
                    hasChanges = true;
                    break;
                }
            }
            
            if (!hasChanges) {
                // No changes, show first few and last few lines as context
                const maxContext = 5;
                for (let i = 0; i < Math.min(diff.length, maxContext); i++) {
                    result.push({
                        number: startLine + (diff[i].oldLine || 0),
                        content: diff[i].content,
                        type: 'context'
                    });
                }
                if (diff.length > maxContext * 2) {
                    result.push({
                        number: startLine + maxContext,
                        content: `... ${diff.length - maxContext * 2} unchanged lines ...`,
                        type: 'context'
                    });
                }
                for (let i = Math.max(maxContext, diff.length - maxContext); i < diff.length; i++) {
                    result.push({
                        number: startLine + (diff[i].oldLine || 0),
                        content: diff[i].content,
                        type: 'context'
                    });
                }
                return result;
            }
            
            // Show changes with context
            let lastIncluded = -1;
            for (let i = 0; i < diff.length; i++) {
                const item = diff[i];
                
                // Include if it's a change, or if it's context near a change
                let include = item.type !== 'context';
                
                if (!include) {
                    // Check if this context line is near a change
                    for (let j = Math.max(0, i - CONTEXT_LINES); j <= Math.min(diff.length - 1, i + CONTEXT_LINES); j++) {
                        if (diff[j].type !== 'context') {
                            include = true;
                            break;
                        }
                    }
                }
                
                if (include) {
                    // Check if we need to add a gap indicator
                    if (lastIncluded >= 0 && i - lastIncluded > 1) {
                        const gap = i - lastIncluded - 1;
                        if (gap > CONTEXT_LINES * 2) {
                            result.push({
                                number: startLine + (diff[lastIncluded].oldLine || 0) + 1,
                                content: `... ${gap} unchanged lines ...`,
                                type: 'context'
                            });
                        } else {
                            // Include the gap lines as context
                            for (let g = lastIncluded + 1; g < i; g++) {
                                result.push({
                                    number: startLine + (diff[g].oldLine || diff[g].newLine || 0),
                                    content: diff[g].content,
                                    type: 'context'
                                });
                            }
                        }
                    }
                    
                    result.push({
                        number: startLine + (item.oldLine !== undefined ? item.oldLine : (item.newLine || 0)),
                        content: item.content,
                        type: item.type
                    });
                    
                    lastIncluded = i;
                }
            }
            
            return result;
        }
        
        // Fallback: just show as added lines (no original content available)
        return newLines.map((content, idx) => ({
            number: startLine + idx,
            content: content,
            type: 'added'
        }));
    }

    renderSingleEdit(edit) {
        if (!edit.lines || edit.lines.length === 0) return '';
        
        let html = '<div class="edit-block"><div class="edit-lines">';
        for (const line of edit.lines) {
            const lineClass = line.type === 'added' ? 'edit-line-added' : 
                             line.type === 'removed' ? 'edit-line-removed' : 
                             'edit-line-context';
            html += `<div class="edit-line ${lineClass}">`;
            html += `<span class="edit-line-number">${line.number}</span>`;
            html += `<span class="edit-line-content">${this.escapeHtml(line.content)}</span>`;
            html += '</div>';
        }
        html += '</div></div>';
        return html;
    }

    updateChatCount() {
        const count = Array.isArray(this.filteredChats) ? this.filteredChats.length
            : (Array.isArray(this.chats) ? this.chats.length : 0);
        const el = document.getElementById('chatCount');
        if (el) el.textContent = `${count} chat${count !== 1 ? 's' : ''} found`;
    }

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    // In-chat search functionality
    clearAllSearches() {
        // Clear overlay search
        document.getElementById('inChatSearch').style.display = 'none';
        document.getElementById('inChatSearchInput').value = '';
        
        // Clear dedicated chat search
        document.getElementById('chatSearchInput').value = '';
        document.getElementById('chatSearchResults').textContent = '';
        
        // Clear highlights and reset state
        this.clearSearchHighlights();
        this.searchResults = [];
        this.currentSearchIndex = -1;
        this.currentSearchTerm = '';
    }

    // Dedicated chat search (in header)
    performChatSearch(searchTerm) {
        try {
            this.currentSearchTerm = (searchTerm || '').trim();
            this.clearSearchHighlights();
            this.searchResults = [];
            this.currentSearchIndex = -1;

            if (!this.currentSearchTerm || !this.selectedChat) {
                this.updateChatSearchCounter();
                return;
            }
            const regex = this.buildUserRegex(this.currentSearchTerm, this.searchMode === 'regex' ? 'regex' : 'text');
            if (!regex) { this.updateChatSearchCounter(); return; }

            this.highlightSearchTerms(regex);
            this.updateChatSearchCounter();

            const total = (this.searchResultsFull && this.searchResultsFull.length) || (this.searchResults && this.searchResults.length) || 0;
            if (total > 0) {
                this.currentSearchIndex = 0;
                // Tag the first DOM-created span for logical index 0 so navigation recognizes it
                try {
                    const first = this.searchResults[0];
                    if (first && !first.dataset.li) first.dataset.li = '0';
                } catch (e) {}
                this.updateCurrentHighlight();
            }
        } catch (error) {
            console.error('Error performing chat search:', error);
        }
    }

    clearChatSearch() {
        document.getElementById('chatSearchInput').value = '';
        this.performChatSearch('');
    }

    setSearchMode(mode) {
        this.searchMode = mode;
        document.getElementById('textModeBtn').classList.toggle('active', mode === 'text');
        document.getElementById('regexModeBtn').classList.toggle('active', mode === 'regex');

        // Reapply the filter with the new mode
        this.filterChats(this.currentSearchTerm);
    }

    setChatSearchMode(mode) {
        this.searchMode = mode;
        document.getElementById('chatSearchTextModeBtn').classList.toggle('active', mode === 'text');
        document.getElementById('chatSearchRegexModeBtn').classList.toggle('active', mode === 'regex');

        // Reapply the search with the new mode
        const searchTerm = document.getElementById('chatSearchInput').value;
        if (searchTerm) {
            this.performChatSearch(searchTerm);
        }
    }

    setOverlaySearchMode(mode) {
        this.overlaySearchMode = mode;
        document.getElementById('overlayTextModeBtn').classList.toggle('active', mode === 'text');
        document.getElementById('overlayRegexModeBtn').classList.toggle('active', mode === 'regex');

        // Reapply the search with the new mode
        const searchTerm = document.getElementById('inChatSearchInput').value;
        if (searchTerm) {
            this.performInChatSearch(searchTerm);
        }
    }

    updateChatSearchCounter() {
        const counter = document.getElementById('chatSearchResults');
        const count = (this.searchResultsFull && this.searchResultsFull.length) || (this.searchResults && this.searchResults.length) || 0;
        if (count === 0) counter.textContent = this.currentSearchTerm ? 'No results' : '';
        else counter.textContent = `${Math.max(1, this.currentSearchIndex + 1)} of ${count}`;

        // Update button states
        const prevBtn = document.getElementById('chatSearchPrev');
        const nextBtn = document.getElementById('chatSearchNext');
        prevBtn.disabled = count === 0;
        nextBtn.disabled = count === 0;
    }

    highlightSearchTerms(regex) {
        const chatContent = document.getElementById('chatContent');

        // Clear any existing highlights first
        this.clearSearchHighlights();

        if (!regex) {
            return;
        }

        // Keep a full logical list of matches (for counting and navigation)
        this.searchResultsFull = [];

        // Search ALL messages in the chat, not just DOM-rendered ones
        if (this.selectedChat && Array.isArray(this.selectedChat.messages)) {
            const flags = (regex.flags || '').includes('g') ? regex.flags : (regex.flags || '') + 'g';
            
            for (let msgIndex = 0; msgIndex < this.selectedChat.messages.length; msgIndex++) {
                const msg = this.selectedChat.messages[msgIndex];
                if (!msg || !msg.content) continue;
                
                const content = String(msg.content);
                const msgRe = new RegExp(regex.source, flags);
                let m;
                while ((m = msgRe.exec(content)) !== null) {
                    this.searchResultsFull.push({ msgIndex, text: m[0], start: m.index, length: m[0].length });
                    if (m.index === msgRe.lastIndex) msgRe.lastIndex++;
                }
            }
        }

        // Now highlight matches in currently-rendered DOM elements (up to a cap)
        this._applyDomHighlights(regex);

        this.logVerbose(`Found ${this.searchResultsFull.length} logical matches (${this.searchResults.length} highlighted DOM nodes)`);
    }

    _applyDomHighlights(regex) {
        const chatContent = document.getElementById('chatContent');
        if (!chatContent) return;

        const MAX_TOTAL_HIGHLIGHTS = 500;
        let totalHighlights = 0;

        // Create a TreeWalker to find text nodes for in-place highlighting (limited).
        // Use a non-mutating per-node regex instance so lastIndex doesn't interfere.
        const nodeRegex = new RegExp(regex.source, regex.flags || 'gi');
        const walker = document.createTreeWalker(chatContent, NodeFilter.SHOW_TEXT, null, false);
        const nodesToProcess = [];
        let n;
        while ((n = walker.nextNode())) {
            const parentEl = n.parentElement;
            if (parentEl && parentEl.classList && parentEl.classList.contains('search-highlight')) continue;
            try {
                nodeRegex.lastIndex = 0;
                if (n.nodeValue && nodeRegex.test(n.nodeValue)) nodesToProcess.push(n);
            } catch (e) {
                // ignore malformed per-node tests
            }
        }

        // Replace text nodes with fragments containing highlighted spans up to the cap
        for (const textNode of nodesToProcess) {
            if (totalHighlights >= MAX_TOTAL_HIGHLIGHTS) break;
            const parent = textNode.parentNode;
            const text = textNode.nodeValue || '';
            const frag = document.createDocumentFragment();
            let lastIndex = 0;
            let matchCount = 0;
            regex.lastIndex = 0;
            let match;
            const MAX_MATCHES_PER_NODE = 100;
            while ((match = regex.exec(text)) !== null && matchCount < MAX_MATCHES_PER_NODE && totalHighlights < MAX_TOTAL_HIGHLIGHTS) {
                matchCount++;
                totalHighlights++;
                if (match.index === regex.lastIndex) regex.lastIndex++;
                if (match.index > lastIndex) frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
                const mark = document.createElement('span');
                mark.className = 'search-highlight';
                mark.textContent = match[0];
                frag.appendChild(mark);
                lastIndex = match.index + match[0].length;
            }
            if (lastIndex < text.length) frag.appendChild(document.createTextNode(text.slice(lastIndex)));
            if (frag.childNodes.length > 0) {
                try { parent.replaceChild(frag, textNode); } catch (e) {}
            }
        }

        // Collect DOM-created highlights (may be capped)
        this.searchResults = Array.from(chatContent.querySelectorAll('.search-highlight'));
    }

    // Apply DOM highlights to a single already-hydrated message element.
    // Called after per-message hydration so navigation always has properly-styled spans to target.
    _applyDomHighlightsToMsg(msgEl, regex) {
        if (!msgEl || !regex) return;
        try {
            const nodeRegex = new RegExp(regex.source, regex.flags || 'gi');
            const walker = document.createTreeWalker(msgEl, NodeFilter.SHOW_TEXT, null, false);
            const nodesToProcess = [];
            let n;
            while ((n = walker.nextNode())) {
                const parentEl = n.parentElement;
                if (parentEl && parentEl.classList && parentEl.classList.contains('search-highlight')) continue;
                try {
                    nodeRegex.lastIndex = 0;
                    if (n.nodeValue && nodeRegex.test(n.nodeValue)) nodesToProcess.push(n);
                } catch (e) {}
            }
            for (const textNode of nodesToProcess) {
                const parent = textNode.parentNode;
                if (!parent) continue;
                const text = textNode.nodeValue || '';
                const frag = document.createDocumentFragment();
                let lastIndex = 0;
                regex.lastIndex = 0;
                let match;
                while ((match = regex.exec(text)) !== null) {
                    if (match.index === regex.lastIndex) regex.lastIndex++;
                    if (match.index > lastIndex) frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
                    const mark = document.createElement('span');
                    mark.className = 'search-highlight';
                    mark.textContent = match[0];
                    frag.appendChild(mark);
                    lastIndex = match.index + match[0].length;
                }
                if (lastIndex < text.length) frag.appendChild(document.createTextNode(text.slice(lastIndex)));
                if (frag.childNodes.length > 0) {
                    try { parent.replaceChild(frag, textNode); } catch (e) {}
                }
            }
        } catch (e) {}
    }

    openInChatSearch() {
        if (!this.selectedChat) return;
        // Clear dedicated search when using overlay
        this.clearChatSearch();
        document.getElementById('inChatSearch').style.display = 'flex';
        document.getElementById('inChatSearchInput').focus();
    }

    closeInChatSearch() {
        document.getElementById('inChatSearch').style.display = 'none';
        document.getElementById('inChatSearchInput').value = '';
        this.clearSearchHighlights();
        this.searchResults = [];
        this.currentSearchIndex = -1;
        this.updateSearchCounter();
    }

    performInChatSearch(searchTerm) {
        try {
            document.getElementById('chatSearchInput').value = '';

            this.currentSearchTerm = searchTerm.trim();
            this.clearSearchHighlights();
            this.searchResults = [];
            this.currentSearchIndex = -1;

            if (!this.currentSearchTerm || !this.selectedChat) {
                this.updateSearchCounter();
                return;
            }

            const regex = this.buildUserRegex(this.currentSearchTerm, this.overlaySearchMode === 'regex' ? 'regex' : 'text');
            if (!regex) {
                this.updateSearchCounter();
                return;
            }

            this.highlightSearchTerms(regex);
            this.updateSearchCounter();

            // Go to first result if any found
            const total = (this.searchResultsFull && this.searchResultsFull.length) || (this.searchResults && this.searchResults.length) || 0;
            if (total > 0) {
                this.currentSearchIndex = 0;
                this.updateCurrentHighlight();
            }
        } catch (error) {
            console.error('Error performing in-chat search:', error);
        }
    }

    highlightTextInNode(textNode, searchTerm) {
        const parent = textNode.parentNode;
        const text = textNode.nodeValue;
        const lowerText = text.toLowerCase();
        const lowerSearchTerm = searchTerm.toLowerCase();
        let lastIndex = 0;
        let index = 0;

        const fragment = document.createDocumentFragment();
        let hasMatches = false;

        while ((index = lowerText.indexOf(lowerSearchTerm, lastIndex)) !== -1) {
            hasMatches = true;
            
            // Add text before match
            if (index > lastIndex) {
                fragment.appendChild(document.createTextNode(text.slice(lastIndex, index)));
            }

            // Add highlighted match
            const mark = document.createElement('span');
            mark.className = 'search-highlight';
            mark.textContent = text.slice(index, index + lowerSearchTerm.length);
            fragment.appendChild(mark);

            lastIndex = index + lowerSearchTerm.length;
        }

        // Add remaining text
        if (lastIndex < text.length) {
            fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
        }

        // Only replace if we found matches
        if (hasMatches) {
            parent.replaceChild(fragment, textNode);
        }
    }

    clearSearchHighlights() {
        const chatContent = document.getElementById('chatContent');
        if (!chatContent) return;
        
        const highlights = chatContent.querySelectorAll('.search-highlight');
        if (highlights.length === 0) return;

        // Batch: collect unique parents, then do replacements, then normalize parents only
        const parents = new Set();
        for (const hl of highlights) {
            const p = hl.parentNode;
            if (p) {
                p.replaceChild(document.createTextNode(hl.textContent), hl);
                parents.add(p);
            }
        }
        // Normalize only affected parents to merge adjacent text nodes
        for (const p of parents) {
            try { p.normalize(); } catch (e) {}
        }
        // Also clear any transient highlight we may have created for navigation
        try { this._clearTransientHighlight(); } catch (e) {}
        // Reset logical and DOM match lists and indices
        try { this.searchResultsFull = []; } catch (e) {}
        try { this.searchResults = []; } catch (e) {}
        try { this.currentSearchIndex = -1; } catch (e) {}
    }

    // Transient highlight helpers: used to highlight a single logical match even when
    // DOM highlights are capped. We operate on text nodes to avoid clobbering markup.
    _clearTransientHighlight() {
        try {
            if (!this._transient || !this._transient.span) { this._transient = null; return; }
            const span = this._transient.span;
            const parent = span.parentNode;
            if (!parent) { this._transient = null; return; }
            const text = span.textContent || '';
            const txtNode = document.createTextNode(text);
            parent.replaceChild(txtNode, span);
            // Normalize to merge text nodes
            try { parent.normalize(); } catch (e) {}
        } catch (e) {}
        this._transient = null;
    }

    _ensureTransientHighlight(match, ordinal = 0) {
        try {
            // Clear existing transient first
            this._clearTransientHighlight();
            if (!match || typeof match.msgIndex === 'undefined') return null;
            const chatContent = document.getElementById('chatContent');
            if (!chatContent) return null;
            const msgEl = chatContent.querySelector(`.message[data-msg-index="${match.msgIndex}"]`);
            if (!msgEl) return null;

            // Walk text nodes to find the N-th (ordinal) occurrence of the search text
            const walker = document.createTreeWalker(msgEl, NodeFilter.SHOW_TEXT, null, false);
            let node;
            const needle = String(match.text || '').toLowerCase();
            let skipped = 0;
            while ((node = walker.nextNode())) {
                const nv = node.nodeValue || '';
                let searchFrom = 0;
                while (true) {
                    const idx = nv.toLowerCase().indexOf(needle, searchFrom);
                    if (idx === -1) break;
                    if (skipped >= ordinal) {
                        // Split: node=[before], matchNode=[matched text], rest=[after]
                        const matchNode = node.splitText(idx);
                        matchNode.splitText(needle.length); // creates [after], matchNode stays as [matched text]
                        const span = document.createElement('span');
                        span.className = 'search-highlight-transient';
                        span.textContent = matchNode.nodeValue;
                        matchNode.parentNode.replaceChild(span, matchNode);
                        this._transient = { span, msgEl };
                        return span;
                    }
                    skipped++;
                    searchFrom = idx + needle.length;
                }
            }
        } catch (e) {}
        return null;
    }

    _clearTransientJsonHighlight() {
        try {
            if (!this._jsonTransient || !this._jsonTransient.span) { this._jsonTransient = null; return; }
            const span = this._jsonTransient.span;
            const parent = span.parentNode;
            if (!parent) { this._jsonTransient = null; return; }
            const text = span.textContent || '';
            const txtNode = document.createTextNode(text);
            parent.replaceChild(txtNode, span);
            try { parent.normalize(); } catch (e) {}
        } catch (e) {}
        this._jsonTransient = null;
    }

    _ensureTransientJsonHighlight(match) {
        try {
            this._clearTransientJsonHighlight();
            if (!match || !match.msgEl) return null;
            const pre = match.msgEl.querySelector('pre');
            if (!pre) return null;
            const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT, null, false);
            let node;
            const needle = String(match.text || '').toLowerCase();
            while ((node = walker.nextNode())) {
                const nv = node.nodeValue || '';
                const idx = nv.toLowerCase().indexOf(needle);
                if (idx !== -1) {
                    // Split: node=[before], matchNode=[matched text], rest=[after]
                    const matchNode = node.splitText(idx);
                    matchNode.splitText(needle.length); // creates [after], matchNode stays as [matched text]
                    const span = document.createElement('span');
                    span.className = 'json-search-transient';
                    span.textContent = matchNode.nodeValue;
                    matchNode.parentNode.replaceChild(span, matchNode);
                    this._jsonTransient = { span, msgEl: match.msgEl };
                    return span;
                }
            }
        } catch (e) {}
        return null;
    }

    // Materialize a span at the exact start/length of a logical match inside a chat message
    _materializeMatchSpan(container, match, spanClass = 'search-highlight') {
        try {
            if (!container || !match || typeof match.msgIndex === 'undefined') return null;
            const msgEl = container.querySelector(`.message[data-msg-index="${match.msgIndex}"]`);
            if (!msgEl) return null;
            const start = Math.max(0, Number(match.start) || 0);
            const len = (typeof match.length !== 'undefined' ? Number(match.length) : String(match.text || '').length) || 0;
            if (len === 0) return null;

            const walker = document.createTreeWalker(msgEl, NodeFilter.SHOW_TEXT, null, false);
            let node;
            let offset = 0;
            while ((node = walker.nextNode())) {
                const text = node.nodeValue || '';
                const nextOffset = offset + text.length;
                if (start < nextOffset) {
                    const localStart = start - offset;
                    const localEnd = Math.min(text.length, localStart + len);
                    const before = node.splitText(localStart);
                    const after = before.splitText(localEnd - localStart);
                    const span = document.createElement('span');
                    span.className = spanClass;
                    span.textContent = before.nodeValue;
                    before.parentNode.replaceChild(span, before);
                    try { after.parentNode.normalize(); } catch (e) {}
                    return span;
                }
                offset = nextOffset;
            }
        } catch (e) {}
        return null;
    }

    // Materialize a span inside a JSON message `pre` at the recorded offset/length
    _materializeJsonSpan(match) {
        try {
            if (!match || !match.msgEl) return null;
            const pre = match.msgEl.querySelector('pre') || match.msgEl;
            if (!pre) return null;
            const start = Math.max(0, Number(match.start) || 0);
            const len = (typeof match.length !== 'undefined' ? Number(match.length) : String(match.text || '').length) || 0;
            if (len === 0) return null;

            const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT, null, false);
            let node;
            let offset = 0;
            while ((node = walker.nextNode())) {
                const text = node.nodeValue || '';
                const nextOffset = offset + text.length;
                if (start < nextOffset) {
                    const localStart = start - offset;
                    const localEnd = Math.min(text.length, localStart + len);
                    const before = node.splitText(localStart);
                    const after = before.splitText(localEnd - localStart);
                    const span = document.createElement('span');
                    span.className = 'json-search-highlight';
                    span.textContent = before.nodeValue;
                    before.parentNode.replaceChild(span, before);
                    try { after.parentNode.normalize(); } catch (e) {}
                    return span;
                }
                offset = nextOffset;
            }
        } catch (e) {}
        return null;
    }

    // Map a "clean" offset (collapsed whitespace) back to raw string offsets
    _mapCleanToRawRange(raw, cleanStart, cleanLen) {
        const isWS = (ch) => /\s/.test(ch);
        let rawStart = -1, rawEnd = -1;
        let cleanIdx = 0, lastWS = false;
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i], ws = isWS(ch);
            if (ws) {
                if (lastWS) continue;
                lastWS = true;
                if (cleanIdx === cleanStart && rawStart === -1) rawStart = i;
                cleanIdx++;
                if (cleanIdx === cleanStart + cleanLen && rawEnd === -1) rawEnd = i;
            } else {
                lastWS = false;
                if (cleanIdx === cleanStart && rawStart === -1) rawStart = i;
                cleanIdx++;
                if (cleanIdx === cleanStart + cleanLen && rawEnd === -1) rawEnd = i + 1;
            }
        }
        if (rawStart === -1) rawStart = 0;
        if (rawEnd === -1) rawEnd = raw.length;
        return { start: rawStart, length: Math.max(0, rawEnd - rawStart) };
    }

    // Materialize a span at a raw character range inside <pre>
    _materializeSpanAt(pre, start, length, cls = 'json-snippet-marker') {
        try {
            const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT, null, false);
            let node; let offset = 0;
            while ((node = walker.nextNode())) {
                const txt = node.nodeValue || '';
                const nextOffset = offset + txt.length;
                if (start < nextOffset) {
                    const localStart = start - offset;
                    const localEnd = Math.min(txt.length, localStart + length);
                    const before = node.splitText(localStart);
                    const after = before.splitText(localEnd - localStart);
                    const span = document.createElement('span');
                    span.className = cls;
                    span.textContent = before.nodeValue;
                    before.parentNode.replaceChild(span, before);
                    try { after.parentNode.normalize(); } catch (e) {}
                    return span;
                }
                offset = nextOffset;
            }
        } catch (e) {}
        return null;
    }

    // Try to scroll the JSON pane to the visible chat snippet (robust to escaped JSON/code fences)
    async _scrollJsonToVisibleSnippet(chatMsgIndex, jsonMsgEl) {
        try {
            if (!jsonMsgEl) return false;
            const chatContent = document.getElementById('chatContent');
            const chatMsg = chatContent?.querySelector(`.message[data-msg-index="${chatMsgIndex}"] .message-content`);
            if (!chatMsg) return false;

            const _t0 = Date.now();

            // Helpers
            const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
            const escapeQuotes = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
            const stripCodeFence = (s) => String(s || '').replace(/^```[a-z]*\s*/i, '').replace(/```$/,'').trim();

            // Build candidate snippets to search for
            const chatText = chatMsg.innerText || '';
            const base = norm(chatText);
            const variants = [];
            if (base) variants.push(base);
            const escaped = escapeQuotes(base);
            if (escaped && escaped !== base) variants.push(escaped);
            const fenceStripped = stripCodeFence(base);
            if (fenceStripped && fenceStripped.length >= 6) variants.push(fenceStripped);
            // Always have a needle; if none found, use the full chat text truncated
            if (variants.length === 0 && base) variants.push(base);
            if (variants.length === 0) variants.push(norm(chatText));
            // Dedup
            const seen = new Set(); const uniq = [];
            for (const v of variants) { if (!seen.has(v)) { uniq.push(v); seen.add(v); } }
            if (uniq.length === 0) return false;

            const pre = jsonMsgEl.querySelector('pre');
            if (!pre) return false;
            const raw = pre.textContent || '';
            const cleanRaw = norm(raw);

            // Try to find any variant in the clean JSON text; always narrow long needles
            let found = null; let variantUsed = null;
            let matchedBy = 'variant';
            for (const v of uniq) {
                // Try progressive shortening too, from longer to shorter
                const tries = [v];
                if (v.length > 180) tries.push(v.slice(0,180));
                if (v.length > 140) tries.push(v.slice(0,140));
                if (v.length > 100) tries.push(v.slice(0,100));
                if (v.length > 70)  tries.push(v.slice(0,70));
                if (v.length > 50)  tries.push(v.slice(0,50));
                if (v.length > 30)  tries.push(v.slice(0,30));
                for (const t of tries) {
                    const needle = norm(t);
                    if (!needle) continue;
                    const pos = cleanRaw.indexOf(needle);
                    if (pos !== -1) { found = { cleanStart: pos, cleanLen: needle.length }; variantUsed = needle; break; }
                }
                if (found) break;
            }
            // If no full-variant match found, try token/window-based matching (short unique fragments)
            if (!found) {
                try {
                    const seed = norm(base || '');
                    const words = seed.split(' ').filter(Boolean);
                    // try sliding windows of words from longer to shorter
                    const MAX_WINDOW = 12;
                    const maxWindow = Math.min(MAX_WINDOW, words.length);
                    outer: for (let w = maxWindow; w >= 1; w--) {
                        for (let startIdx = 0; startIdx + w <= words.length; startIdx++) {
                            const windowText = words.slice(startIdx, startIdx + w).join(' ');
                            if (windowText.length < 8) continue; // skip tiny tokens
                            const needle = norm(windowText).slice(0, 240);
                            const pos = cleanRaw.indexOf(needle);
                            if (pos !== -1) {
                                // try to expand around this pos to include some surrounding context up to 200 chars
                                let expandStart = Math.max(0, pos - 30);
                                let expandEnd = Math.min(cleanRaw.length, pos + needle.length + 30);
                                // expand to word boundaries
                                while (expandStart > 0 && cleanRaw[expandStart] !== ' ') expandStart--;
                                while (expandEnd < cleanRaw.length && cleanRaw[expandEnd] !== ' ') expandEnd++;
                                const cleanLen = Math.min(200, expandEnd - expandStart);
                                found = { cleanStart: expandStart, cleanLen };
                                variantUsed = needle;
                                break outer;
                            }
                        }
                    }
                } catch (e) {}
            }
            // If still not found, try progressive sampling of the chat text (good for very long messages)
            if (!found) {
                try {
                    const chatFull = (chatMsg.innerText || '').replace(/\s+/g, ' ').trim();
                    const sample = this._progressiveSampleMatch(pre, chatFull, cleanRaw);
                    if (sample && typeof sample.cleanStart === 'number') {
                        found = { cleanStart: sample.cleanStart, cleanLen: sample.cleanLen || sample.variant.length };
                        variantUsed = sample.variant;
                        matchedBy = 'sample';
                    }
                } catch (e) {}
            }
            if (!found) return false;

            // Map clean offsets back to raw offsets (whitespace-collapsed mapping)
            let { start, length } = this._mapCleanToRawRange(raw, found.cleanStart, found.cleanLen);
            // Expand the materialized span to provide a larger visual target so centering is stable
            let marker = null;
            let effStart = start, effLen = length; // effective offsets matching the created marker
            try {
                const MIN_MARKER_CHARS = 120;
                const EXPAND_PAD = 30;
                const rawLen = raw.length || 0;
                const expandedStart = Math.max(0, start - EXPAND_PAD);
                const expandedEnd = Math.min(rawLen, start + Math.max(length, MIN_MARKER_CHARS) + EXPAND_PAD);
                const expandedLen = Math.max(0, expandedEnd - expandedStart);
                this._dbg && this._dbg('scrollJsonToVisibleSnippet: expanding marker', { chatMsgIndex, originalStart: start, originalLen: length, expandedStart, expandedLen });
                marker = this._materializeSpanAt(pre, expandedStart, expandedLen, 'json-snippet-marker current');
                if (marker) { effStart = expandedStart; effLen = expandedLen; }
                else { marker = this._materializeSpanAt(pre, start, length, 'json-snippet-marker current'); effStart = start; effLen = length; }
            } catch (e) {
                marker = this._materializeSpanAt(pre, start, length, 'json-snippet-marker current'); effStart = start; effLen = length;
            }
            // If mapping-based materialization failed, try direct raw substring searches as a fallback.
            if (!marker) {
                try {
                    const tryStr = (variantUsed || '').trim();
                    const candidates = [];
                    if (tryStr) candidates.push(tryStr);
                    // escaped JSON form
                    if (tryStr) candidates.push(tryStr.replace(/\\/g, '\\\\').replace(/"/g, '\\"'));
                    // shorter prefixes
                    for (let l = Math.min(200, tryStr.length); l >= 20; l = Math.floor(l * 0.66)) {
                        candidates.push(tryStr.slice(0, l));
                    }
                    // also try small unique tokens from the variant
                    const words = (tryStr || '').split(/\s+/).filter(Boolean);
                    for (let i = 0; i < Math.min(6, words.length); i++) {
                        const w = words[i]; if (w && w.length >= 4) candidates.push(w);
                    }
                    let foundRawIndex = -1; let foundCandidate = null;
                    for (const c of candidates) {
                        if (!c) continue;
                        const idx = raw.indexOf(c);
                        if (idx !== -1) { foundRawIndex = idx; foundCandidate = c; break; }
                    }
                    if (foundRawIndex !== -1) {
                        start = foundRawIndex;
                        length = (foundCandidate || '').length || Math.min(200, raw.length - start);
                        // expand fallback candidate to create a taller marker for stable centering
                        const pad = 20;
                        const s = Math.max(0, start - pad);
                        const l = Math.min(raw.length - s, Math.max(length, 80) + pad * 2);
                        marker = this._materializeSpanAt(pre, s, l, 'json-snippet-marker current');
                        if (marker) { effStart = s; effLen = l; } else { marker = this._materializeSpanAt(pre, start, length, 'json-snippet-marker current'); effStart = start; effLen = length; }
                        if (foundRawIndex !== -1) matchedBy = 'raw';
                    }
                } catch (e) {}
            }
            const container = document.getElementById('jsonMessagesContainer');
            if (marker && container) {
                const _t1 = Date.now();
                const chatPreview = chatText.replace(/\s+/g, ' ').slice(0, 300);
                const cleanPreview = cleanRaw.slice(Math.max(0, found.cleanStart - 60), found.cleanStart + Math.min(found.cleanLen + 60, 400));
                const rawPreview = raw.slice(Math.max(0, effStart - 120), effStart + Math.min(effLen + 120, 600)).replace(/\s+/g, ' ');

                // compute pre-based snippet and DOM node snippet for accurate debugging
                let preText = '';
                try { preText = (pre && pre.textContent) ? pre.textContent : raw; } catch (e) { preText = raw; }
                const preSnippetCenter = preText.slice(Math.max(0, effStart - 80), effStart + Math.min(effLen + 80, 400)).replace(/\s+/g, ' ');
                let domSnippet = null;
                try {
                    const loc = this._locateJsonMatchNode({ start: effStart, length: effLen, msgEl: jsonMsgEl });
                    if (loc && loc.node) domSnippet = (loc.node.nodeValue || '').slice(loc.localStart, loc.localEnd);
                } catch (e) {}

                this._dbg('scrollJsonToVisibleSnippet', {
                    chatMsgIndex,
                    matchedVariant: (variantUsed || uniq.find(v => cleanRaw.indexOf(norm(v)) !== -1) || '').toString().slice(0, 240),
                    matchedBy,
                    durationMs: (_t1 - _t0),
                    cleanStart: found.cleanStart,
                    cleanLen: found.cleanLen,
                    rawStart: effStart,
                    rawLen: effLen,
                    chatPreview,
                    chatFullLen: (chatText || '').length,
                    cleanPreview,
                    rawPreview,
                    preSnippet: preSnippetCenter,
                    domSnippet,
                    markerCreated: !!marker
                });
                await this._afterNextPaint();
                // Prefer scrolling by computing the range rect directly to avoid relying on DOM splits
                try { await this._scrollPreOffset(container, pre, effStart, effLen); } catch (e) { try { this.scrollToMiddle(container, marker); } catch (ee) {} }
                // set sticky anchor so later layout changes re-center
                try {
                    const anchor = this._setJsonStickyAnchor(pre, effStart, effLen);
                    // attempt immediate reposition in case initial paint missed layout
                    try { this._repositionJsonAnchor(container); } catch (e) {}
                    try { setTimeout(() => { try { this._repositionJsonAnchor(container); } catch (e) {} }, 60); } catch (e) {}

                    // Verify the centered visible message actually contains our matched variant/context.
                    // If not, lazy-loading likely misled us; eagerly hydrate all messages once and retry.
                    try {
                        // Verify that the block at the center of the container is the target block
                        // Primary check: center block's data-msg-index must equal the requested chatMsgIndex.
                        const verifyContainsVariant = (variant) => {
                            try {
                                const cRect = container.getBoundingClientRect();
                                const cx = cRect.left + 10;
                                const cy = cRect.top + (container.clientHeight / 2);
                                let elAt = document.elementFromPoint(cx, cy);
                                while (elAt && elAt !== container && !elAt.classList.contains('json-message')) elAt = elAt.parentElement;
                                if (!elAt || !elAt.classList.contains('json-message')) return false;
                                // Primary deterministic check: is this the block with the expected data-msg-index?
                                try {
                                    if (String(elAt.dataset.msgIndex) === String(chatMsgIndex)) {
                                        // Optional double-check: ensure the <pre> contains the variant (if provided)
                                        if (!variant) return true;
                                        const p = elAt.querySelector('pre');
                                        if (!p) return true;
                                        const txt = p.textContent || '';
                                        if (!txt) return true;
                                        const normalizedTxt = (txt || '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
                                        const needle = (variant || '').replace(/\\\\/g, '\\').replace(/\\"/g, '"').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
                                        if (!needle) return true;
                                        return normalizedTxt.indexOf(needle) !== -1;
                                    }
                                } catch (e) { return false; }
                                return false;
                            } catch (e) { return false; }
                        };

                        let triedFullHydrate = false;
                        const ok = verifyContainsVariant(variantUsed || (uniq.find(v => cleanRaw.indexOf(norm(v)) !== -1) || ''));
                        this._dbg && this._dbg('scrollJsonToVisibleSnippet: verifyContainsVariant', { chatMsgIndex, ok });
                        if (ok) {
                            try { anchor._settled = true; } catch (e) {}
                        }
                        if (!ok && !triedFullHydrate) {
                            triedFullHydrate = true;
                            // Eagerly hydrate all json messages (one-time fallback)
                            try {
                                const all = Array.from(container.querySelectorAll('.json-message'));
                                for (const el of all) {
                                    try {
                                        const idx = Number(el.dataset && el.dataset.msgIndex);
                                        if (!Number.isNaN(idx)) await this._forceHydrateJsonMessage(this.selectedChat || null, idx, el);
                                    } catch (e) {}
                                }
                            } catch (e) {}
                            await this._afterNextPaint();
                            // retry scrolling to the effective offsets
                            try { await this._scrollPreOffset(container, pre, effStart, effLen); } catch (e) { try { this.scrollToMiddle(container, marker); } catch (ee) {} }
                            try { this._repositionJsonAnchor(container); } catch (e) {}
                        }
                    } catch (e) {}
                } catch (e) {}
                return true;
            }
        } catch (e) {}
        return false;
    }

    // Force-hydrate a single json-message element if it is not yet hydrated.
    // Uses the selected chat data to rebuild the snippet so <pre> exists before scrolling.
    async _forceHydrateJsonMessage(chat, msgIndex, msgEl) {
        try {
            if (!chat || !msgEl) return;
            const already = msgEl.dataset && msgEl.dataset.hydrated === '1';
            if (already) return;

            const contentDiv = msgEl.querySelector('.json-message-content');
            if (!contentDiv) return;
            // Clear any stub
            contentDiv.innerHTML = '';

            // Build the snippet similar to _hydrateJsonMessage
            const message = chat.messages[msgIndex];
            if (!message) return;
            let snippetForJson = null;
            if (chat.originalRequests && typeof message._requestIndex !== 'undefined') {
                snippetForJson = chat.originalRequests[message._requestIndex] || null;
            } else {
                snippetForJson = { role: message.type, content: message.content };
            }

            const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            let jsonSnippet = '';
            try {
                jsonSnippet = this._getJsonSnippetString(chat, msgIndex);
            } catch (e) { try { jsonSnippet = String(snippetForJson); } catch (e2) { jsonSnippet = ''; } }

            const full = document.createElement('div');
            full.className = 'json-message-full';
            full.style.padding = '0.5rem 1rem';

            const pre = document.createElement('pre');
            pre.style.margin = '0';
            pre.style.whiteSpace = 'pre-wrap';
            pre.style.overflowX = 'auto';

            pre.textContent = jsonSnippet;
            full.appendChild(pre);
            contentDiv.appendChild(full);
            // Show content only if the message is expanded or is currently highlighted
            try {
                const shouldShow = msgEl.classList.contains('expanded') || msgEl.classList.contains('highlighted');
                contentDiv.style.display = shouldShow ? '' : 'none';
            } catch (e) { contentDiv.style.display = 'none'; }

            try { msgEl.dataset.hydrated = '1'; } catch (e) {}
            try { console.debug('forceHydrate: hydrated msgIndex', msgIndex, 'for chat', chat && chat.id); } catch (e) {}
            // Force a paint/layout so the browser materializes the new <pre> immediately
            try {
                if (pre && pre.getBoundingClientRect) pre.getBoundingClientRect();
                await this._afterNextPaint();
                try { console.debug('forceHydrate: painted msgIndex', msgIndex); } catch (e) {}
            } catch (e) { /* ignore */ }
            try {
                if (msgEl && msgEl.offsetHeight > 0) {
                    this.jsonVirtual = this.jsonVirtual || { avgHeight: 40 };
                    this.jsonVirtual.avgHeight = Math.round((this.jsonVirtual.avgHeight * 9 + msgEl.offsetHeight) / 10);
                }
            } catch (e) {}
        } catch (e) {}
    }

    // Quick hydrate variant that does not await a paint. Useful for bulk hydration
    // where awaiting per-item paints causes UI freezes. Marks dataset.hydrated
    // and inserts the <pre> but returns immediately.
    _forceHydrateJsonMessageQuick(chat, msgIndex, msgEl) {
        try {
            if (!chat || !msgEl) return;
            const already = msgEl.dataset && msgEl.dataset.hydrated === '1';
            if (already) return;

            const contentDiv = msgEl.querySelector('.json-message-content');
            if (!contentDiv) return;
            contentDiv.innerHTML = '';

            const message = chat.messages[msgIndex];
            if (!message) return;
            let snippetForJson = null;
            if (chat.originalRequests && typeof message._requestIndex !== 'undefined') {
                snippetForJson = chat.originalRequests[message._requestIndex] || null;
            } else {
                snippetForJson = { role: message.type, content: message.content };
            }

            let jsonSnippet = '';
            try {
                const displayJson = this.pruneNoise(snippetForJson || {});
                jsonSnippet = JSON.stringify(displayJson, null, 2);
            } catch (e) { try { jsonSnippet = String(snippetForJson); } catch (e2) { jsonSnippet = ''; } }

            const full = document.createElement('div');
            full.className = 'json-message-full';
            full.style.padding = '0.5rem 1rem';

            const pre = document.createElement('pre');
            pre.style.margin = '0';
            pre.style.whiteSpace = 'pre-wrap';
            pre.style.overflowX = 'auto';

            pre.textContent = jsonSnippet;
            full.appendChild(pre);
            contentDiv.appendChild(full);
            contentDiv.style.display = '';

            try { msgEl.dataset.hydrated = '1'; } catch (e) {}
            try { console.debug('forceHydrateQuick: hydrated msgIndex', msgIndex); } catch (e) {}
            try {
                if (msgEl && msgEl.offsetHeight > 0) {
                    this.jsonVirtual = this.jsonVirtual || { avgHeight: 40 };
                    this.jsonVirtual.avgHeight = Math.round((this.jsonVirtual.avgHeight * 9 + msgEl.offsetHeight) / 10);
                }
            } catch (e) {}
        } catch (e) {}
    }

    // Hydrate a range (window) of JSON messages around a center index.
    async hydrateJsonWindow(chat, centerIdx, windowSize = 5) {
        try {
            if (!chat) return;
            const container = document.getElementById('jsonMessagesContainer');
            if (!container) return;
            const msgs = Array.from(container.querySelectorAll('.json-message'));
            const minIdx = Math.max(0, centerIdx - windowSize);
            const maxIdx = Math.min(msgs.length - 1, centerIdx + windowSize);
            for (let i = minIdx; i <= maxIdx; i++) {
                try {
                    const m = msgs[i];
                    const idx = Number(m.dataset && m.dataset.msgIndex);
                    if (Number.isNaN(idx)) continue;
                    if (m.dataset && m.dataset.hydrated === '1') continue;
                    await this._forceHydrateJsonMessage(chat, idx, m);
                } catch (e) {}
            }
        } catch (e) {}
    }

    _getJsonSnippetString(chat, msgIndex) {
        try {
            if (!chat) return '';
            const key = `${chat.id}:${msgIndex}`;
            let s = this._jsonSnippetCache.get(key);
            if (typeof s === 'string') return s;

            const message = chat.messages[msgIndex];
            if (!message) return '';
            let snippetForJson = null;
            if (chat.originalRequests && typeof message._requestIndex !== 'undefined') {
                snippetForJson = chat.originalRequests[message._requestIndex] || null;
            } else {
                snippetForJson = { role: message.type, content: message.content };
            }
            const displayJson = this.pruneNoise(snippetForJson || {});
            s = JSON.stringify(displayJson, null, 2);
            try { this._jsonSnippetCache.set(key, s); } catch (e) {}
            return s;
        } catch (e) { return '';}    
    }

    _trace(topic, data = {}) {
        try {
            const entry = { ts: Date.now(), topic, ...data };
            window.__copilotReaderTrace = window.__copilotReaderTrace || [];
            window.__copilotReaderTrace.push(entry);
            if (this.clientVerbose || this._debugScroll) console.debug('[trace]', entry);
        } catch (e) {}
    }

    _extractSnippetFromClickEvent(ev, msgEl) {
        try {
            const diffLine = ev.target?.closest?.('.diff-line, .diff-added, .diff-removed, .diff-hunk, .edit-line, .edit-line-content');
            if (diffLine) {
                const t = (diffLine.innerText || diffLine.textContent || '').replace(/\s+/g, ' ').trim();
                if (t.length >= 2) return t.slice(0, 240);
            }

            let range = null;
            if (document.caretRangeFromPoint) {
                range = document.caretRangeFromPoint(ev.clientX, ev.clientY);
            } else if (document.caretPositionFromPoint) {
                const pos = document.caretPositionFromPoint(ev.clientX, ev.clientY);
                if (pos) {
                    range = document.createRange();
                    range.setStart(pos.offsetNode, pos.offset);
                    range.setEnd(pos.offsetNode, pos.offset);
                }
            }

            if (range) {
                const node = range.startContainer;
                if (node && msgEl.contains(node) && node.nodeType === Node.TEXT_NODE) {
                    const text = node.nodeValue || '';
                    const idx = range.startOffset || 0;
                    const WINDOW_SIZES = [60, 40, 24, 12, 8];
                    for (const win of WINDOW_SIZES) {
                        const start = Math.max(0, idx - Math.floor(win / 2));
                        const snippet = text.slice(start, start + win).trim();
                        if (snippet && snippet.replace(/\s/g, '').length >= 4) {
                            return snippet.replace(/\s+/g, ' ').trim();
                        }
                    }
                    const left = text.slice(0, idx).replace(/.*[\s\n]/, '');
                    const right = text.slice(idx).replace(/[\s\n].*/, '');
                    const word = (left + right).trim();
                    if (word.length >= 2) return word;
                }
            }

            const full = (msgEl.innerText || msgEl.textContent || '').replace(/\s+/g, ' ').trim();
            if (full) return full.slice(0, 200);
        } catch (e) {}
        return null;
    }

    _getClickedSnippetFromChat(chatMsgIndex) {
        try {
            const click = this._lastChatClick;
            if (!click || click.msgIndex !== chatMsgIndex) return null;
            if (click.ts && (Date.now() - click.ts > 8000)) return null;
            return click.snippet || null;
        } catch (e) { return null; }
    }

    _buildJsonNeedles(snippet) {
        const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const out = [];
        const base = norm(snippet);
        if (base) out.push(base);
        
        // Add JSON-escaped variant (handles emoji as unicode escapes like \uD83D\uDD27)
        try {
            const jsonEsc = norm(JSON.stringify(String(snippet)).slice(1, -1));
            if (jsonEsc && jsonEsc !== base) out.push(jsonEsc);
        } catch (e) {}
        
        // Add manually double-escaped variant
        if (base) {
            const manualEsc = norm(base.replace(/\\/g, '\\\\').replace(/"/g, '\\"'));
            if (manualEsc !== base) out.push(manualEsc);
        }
        
        // Strip leading diff markers (+, -, @)
        if (/^[+\-@]/.test(base)) {
            const stripped = norm(base.replace(/^[+\-@ ]+/, ''));
            if (stripped) out.push(stripped);
        }
        
        // Handle emoji: extract text after emoji characters
        if (/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u.test(base)) {
            const afterEmoji = norm(base.replace(/^[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\s]+/u, ''));
            if (afterEmoji && afterEmoji.length >= 4) out.push(afterEmoji);
        }
        
        return Array.from(new Set(out)).filter(s => s && s.length >= 2).slice(0, 20);
    }

    _debugJsonViewport(tag, expectedMsgIndex, anchorEl) {
        try {
            const container = document.getElementById('jsonMessagesContainer');
            if (!container) return;

            const centerY = (container.scrollTop || 0) + (container.clientHeight / 2);
            const msgs = Array.from(container.querySelectorAll('.json-message'));

            let centerMsgIndex = null;
            for (const m of msgs) {
                const top = m.offsetTop;
                const bottom = top + (m.offsetHeight || 0);
                if (centerY >= top && centerY <= bottom) { centerMsgIndex = m.dataset.msgIndex; break; }
            }

            const top = container.scrollTop;
            const bottom = top + container.clientHeight;
            const visible = [];
            for (const m of msgs) {
                const mTop = m.offsetTop;
                const mBottom = mTop + (m.offsetHeight || 0);
                if (mBottom >= top && mTop <= bottom) {
                    const pre = m.querySelector('pre');
                    visible.push({ msgIndex: m.dataset.msgIndex, expanded: m.classList.contains('expanded'), highlighted: m.classList.contains('highlighted'), hasCurrent: !!m.querySelector('.json-search-current'), preview: (pre?.textContent || m.textContent || '').replace(/\s+/g, ' ').slice(0,180) });
                }
                if (visible.length >= 10) break;
            }

            const cRect = container.getBoundingClientRect();
            const aRect = anchorEl?.getBoundingClientRect?.();
            const anchorInfo = aRect ? { topInContainerPx: Math.round(aRect.top - cRect.top), h: Math.round(aRect.height) } : null;

            const log = { tag, expectedMsgIndex: String(expectedMsgIndex), centerMsgIndex, scrollTop: container.scrollTop, clientH: container.clientHeight, scrollH: container.scrollHeight, anchorInfo, visible };
            console.debug('json-viewport', log);
            window.__jsonViewportLogs = window.__jsonViewportLogs || [];
            window.__jsonViewportLogs.push(log);
        } catch (e) {}
    }

    async _getChatTextForGlobalSearch(chatId) {
        try {
            const cached = this._chatTextCache.get(chatId);
            if (typeof cached === 'string') return cached;

            if (this.chatBodies && this.chatBodies[chatId] && Array.isArray(this.chatBodies[chatId].messages)) {
                const txt = this.chatBodies[chatId].messages.map(m => String(m.content || '')).join('\n\n');
                this._chatTextCache.set(chatId, txt);
                return txt;
            }

            const res = await fetch(`http://localhost:3001/workspace-chat/${encodeURIComponent(chatId)}`);
            if (!res.ok) return '';
            const raw = await res.json();
            const normalized = this.normalizeChatData(raw);
            const summary = (this.chatSummaries || []).find(s => s.id === chatId) || {};
            const fakeFile = { name: `${chatId}.json`, webkitRelativePath: summary.filePath || `${chatId}.json` };
            const pathParts = String(fakeFile.webkitRelativePath).split('/');
            const workspaceHash = pathParts.find(p => p.length === 32 && /^[a-f0-9]+$/i.test(p)) || null;
            const storedTitle = summary.title && !/^untitled\b/i.test(summary.title.trim()) ? summary.title.trim() : null;
            const parsed = this.parseChatSession(normalized, fakeFile, storedTitle, summary.workspace, workspaceHash);
            if (!parsed || !Array.isArray(parsed.messages)) return '';
            this.chatBodies ||= {};
            this.chatBodies[chatId] = parsed;
            const txt = parsed.messages.map(m => String(m.content || '')).join('\n\n');
            this._chatTextCache.set(chatId, txt);
            return txt;
        } catch (e) { return ''; }
    }

    _countMatches(text, regex) {
        try {
            if (!text) return { count: 0, preview: '' };
            const flags = regex.flags.includes('g') ? regex.flags : (regex.flags + 'g');
            const re = new RegExp(regex.source, flags);
            let m, count = 0;
            let firstIdx = -1, firstLen = 0;
            while ((m = re.exec(text)) !== null) {
                if (count === 0) { firstIdx = m.index; firstLen = m[0].length; }
                count++;
                if (m.index === re.lastIndex) re.lastIndex++;
                if (count > 5000) break;
            }
            const preview = firstIdx >= 0 ? text.slice(Math.max(0, firstIdx - 40), firstIdx + firstLen + 120).replace(/\s+/g, ' ') : '';
            return { count, preview };
        } catch (e) { return { count: 0, preview: '' }; }
    }

    async performGlobalSearch(term) {
        const token = ++this._globalSearchToken;
        try {
            const sp = document.getElementById('globalSearchSpinner');
            if (sp) sp.style.display = 'inline-block';
            const btn = document.getElementById('globalSearchBtn');
            if (btn) btn.disabled = true;
        } catch (e) {}
        
        try {
            const q = String(term || '').trim();
            const base = (Array.isArray(this.chatSummaries) && this.chatSummaries.length) ? this.chatSummaries : (Array.isArray(this.chats) ? this.chats : []);
            console.info('[globalSearch] start', { q, mode: this.searchMode, totalChats: base.length });
            window.__globalSearchLogs = window.__globalSearchLogs || [];
            window.__globalSearchLogs.push({ ts: Date.now(), phase: 'start', q, total: base.length });
            if (!q) {
                this._globalSearchHits = new Map();
                this.filteredChats = [...base];
                this.renderChatList();
                this.updateChatCount();
                console.info('[globalSearch] cleared');
                return;
            }
            const regex = this.buildUserRegex(q, this.searchMode === 'regex' ? 'regex' : 'text');
            if (!regex) { console.warn('[globalSearch] invalid regex'); return; }
            const hits = new Map();
            const CONCURRENCY = 4; let idx = 0; let scanned = 0;
            const worker = async () => {
                while (idx < base.length && token === this._globalSearchToken) {
                    const my = idx++; const chatId = base[my].id;
                    try {
                        const text = await this._getChatTextForGlobalSearch(chatId);
                        if (token !== this._globalSearchToken) return;
                        const { count, preview } = this._countMatches(text || '', regex);
                        scanned++;
                        if (count > 0) hits.set(chatId, { count, preview });
                        if (scanned % 25 === 0) console.info('[globalSearch] progress', { scanned, hits: hits.size });
                    } catch (e) { scanned++; }
                }
            };
            await Promise.all(Array.from({ length: CONCURRENCY }, worker));
            if (token !== this._globalSearchToken) { console.info('[globalSearch] canceled'); return; }
            this._globalSearchHits = hits;
            this.filteredChats = base.filter(c => hits.has(c.id));
            this.renderChatList();
            this.updateChatCount();
            console.info('[globalSearch] done', { scanned, hits: hits.size });
            window.__globalSearchLogs.push({ ts: Date.now(), phase: 'done', q, scanned, hits: hits.size });
        } catch (e) { console.debug('performGlobalSearch failed', e); }
        finally {
            // Only hide if we are still the latest search
            try {
                if (token === this._globalSearchToken) {
                    const sp = document.getElementById('globalSearchSpinner');
                    if (sp) sp.style.display = 'none';
                    const btn = document.getElementById('globalSearchBtn');
                    if (btn) btn.disabled = false;
                }
            } catch (e) {}
        }
    }

    async _gotoJsonSearchResult(i, reason = 'nav') {
        try {
            const chat = this.selectedChat;
            const container = document.getElementById('jsonMessagesContainer');
            if (!chat || !container) return;
            const full = this._jsonSearchMatchesFull || [];
            const match = full[i];
            if (!match) return;

            // Ensure pane is open + messages are rendered before trying to expand/scroll
            if (!this.showJsonPane) {
                this._trace('jsonSearch:openPane', { reason });
                try { this.openJsonPane(); } catch (e) {}
                try { await this._afterNextPaint(); } catch (e) {}
            }
            if (this._renderedJsonForChatId !== chat?.id) {
                this._trace('jsonSearch:renderJsonPaneMessages', { chatId: chat?.id, reason });
                try { await this.renderJsonPaneMessages(chat); } catch (e) {}
            }

            const msgIndex = match.msgIndex;

            try { this._clearTransientJsonHighlight(); } catch (e) {}

            const msgEl = container.querySelector(`.json-message[data-msg-index="${msgIndex}"]`);
            if (!msgEl) return;

            msgEl.classList.add('expanded');
            msgEl.classList.add('search-hit');
            msgEl.classList.add('highlighted');
            this._trace('jsonSearch:expand', { msgIndex, reason });
            await this._forceHydrateJsonMessage(chat, msgIndex, msgEl);
            const cd = msgEl.querySelector('.json-message-content'); if (cd) cd.style.display = '';

            await this._afterNextPaint();

            const pre = msgEl.querySelector('pre');
            if (!pre) return;

            const marker = this._materializeSpanAt(pre, match.start, match.length, 'json-search-current');
            if (marker) { this._jsonTransient = { span: marker, msgEl }; }

            this._suspendJsonBackgroundHydration = true;
            try {
                await this._waitForStableScrollHeight(container, 80, 800);
                await this._scrollPreOffset(container, pre, match.start, match.length);
                await this._afterNextPaint();
                await this._scrollPreOffset(container, pre, match.start, match.length);
            } finally {
                this._suspendJsonBackgroundHydration = false;
            }

            this._debugJsonViewport(`json-nav:${reason}`, msgIndex, marker);

            const isMarkerVisible = (() => {
                try {
                    if (!marker) return false;
                    const cr = container.getBoundingClientRect();
                    const mr = marker.getBoundingClientRect();
                    return (mr.bottom >= cr.top) && (mr.top <= cr.bottom);
                } catch (e) { return false; }
            })();

            if (!isMarkerVisible) {
                try { await this.scrollToMiddle(container, marker || msgEl); } catch (e) {}
                await this._afterNextPaint();
                try { await this._scrollPreOffset(container, pre, match.start, match.length); } catch (e) {}
                this._debugJsonViewport(`json-nav:${reason}:fallback-center-marker`, msgIndex, marker);
            }
        } catch (e) { console.debug('_gotoJsonSearchResult failed', e); }
    }

    // Background hydrator that uses requestIdleCallback where available to gradually
    // hydrate the remainder without blocking user interactions.
    backgroundHydrateAllJsonMessages(chat) {
        try {
            if (this._suspendJsonBackgroundHydration) return;
            const container = document.getElementById('jsonMessagesContainer');
            if (!container || !chat) return;
            const msgs = Array.from(container.querySelectorAll('.json-message'));
            let idx = 0;
            const step = (deadline) => {
                try {
                    while (idx < msgs.length && (deadline ? deadline.timeRemaining() > 8 : true)) {
                        const m = msgs[idx];
                        try {
                            const msgIdx = Number(m.dataset && m.dataset.msgIndex);
                            if (!Number.isNaN(msgIdx) && m.dataset.hydrated !== '1') {
                                // quick hydrate (non-awaiting) to keep UI snappy
                                this._forceHydrateJsonMessageQuick(chat, msgIdx, m);
                            }
                        } catch (e) {}
                        idx++;
                    }
                } catch (e) {}
                if (idx < msgs.length) {
                    if (window.requestIdleCallback) window.requestIdleCallback(step, { timeout: 500 });
                    else setTimeout(() => step({ timeRemaining: () => 20 }), 100);
                }
            };
            if (window.requestIdleCallback) window.requestIdleCallback(step, { timeout: 500 });
            else setTimeout(() => step({ timeRemaining: () => 20 }), 100);
        } catch (e) {}
    }

    // Ensure all .json-message blocks for a chat are hydrated (used before performing a full JSON search)
    async hydrateAllJsonMessages(chat) {
        // Eagerly hydrate ALL json-message blocks synchronously (no batching)
        if (!chat) return;
        const container = document.getElementById('jsonMessagesContainer');
        if (!container) return;
        // If not rendered yet, render them first (force synchronous render)
        if (this._renderedJsonForChatId !== chat.id) {
            try { await this.renderJsonPaneMessages(chat); } catch (e) { console.debug('hydrateAllJsonMessages: renderJsonPaneMessages failed', e); }
        }
        const msgs = Array.from(container.querySelectorAll('.json-message'));
        console.debug('hydrateAllJsonMessages: hydrating', msgs.length, 'messages for chat', chat && chat.id);

        // First pass: quick bulk hydration without awaiting paints to avoid freezing.
        const BULK_CHUNK = 12;
        for (let i = 0; i < msgs.length; i += BULK_CHUNK) {
            const end = Math.min(i + BULK_CHUNK, msgs.length);
            for (let j = i; j < end; j++) {
                try {
                    const el = msgs[j];
                    const idx = Number(el.dataset && el.dataset.msgIndex);
                    if (!Number.isNaN(idx)) {
                        this._forceHydrateJsonMessageQuick(chat, idx, el);
                    }
                } catch (e) { console.debug('hydrateAllJsonMessages: quick hydrate failed for index', j, e); }
            }
            // Yield so browser can process input/paint intermittently
            await new Promise(r => setTimeout(r, 0));
        }
        // Post-hydration verification: ensure the <pre> elements are actually painted and contain text.
        try {
            const isGoodPre = (pre) => {
                try {
                    if (!pre) return false;
                    const txt = (pre.textContent || '').trim();
                    if (!txt || txt.length < 6) return false;
                    if ((pre.clientHeight || 0) > 0) return true;
                    const r = pre.getBoundingClientRect();
                    return !!(r && r.height && r.height > 0);
                } catch (e) { return false; }
            };

            let attempts = 0;
            const maxAttempts = 20;
            let allGood = false;
            while (attempts < maxAttempts) {
                const preEls = msgs.map(m => (m.querySelector && m.querySelector('pre')) || null);
                const goodCount = preEls.reduce((acc, p) => acc + (isGoodPre(p) ? 1 : 0), 0);
                if (goodCount === msgs.length) { allGood = true; break; }

                // Try to nudge missing ones: re-run forceHydrate for any not-hydrated or small
                for (let k = 0; k < msgs.length; k++) {
                    try {
                        const m = msgs[k];
                        const p = m.querySelector && m.querySelector('pre');
                        const hydratedFlag = m.dataset && m.dataset.hydrated === '1';
                        if (!hydratedFlag || !isGoodPre(p)) {
                            const idx = Number(m.dataset && m.dataset.msgIndex);
                            if (!Number.isNaN(idx)) await this._forceHydrateJsonMessage(chat, idx, m);
                            try { if (p && p.getBoundingClientRect) p.getBoundingClientRect(); } catch (e) {}
                        }
                    } catch (e) {}
                }

                // wait a couple frames for paint and yield
                await this._afterNextPaint();
                await new Promise(r => setTimeout(r, 30));
                attempts++;
                if (attempts === 1 || attempts % 5 === 0) console.debug('hydrateAllJsonMessages: verification attempt', attempts, 'goodCount=', goodCount, 'of', msgs.length);
            }

            const hydratedCount = msgs.filter(m => m.dataset && m.dataset.hydrated === '1').length;
            console.debug('hydrateAllJsonMessages: hydratedCount=', hydratedCount, 'of', msgs.length, 'verified=', allGood, 'attempts=', attempts);
        } catch (e) { console.debug('hydrateAllJsonMessages: post-verification failed', e); }
    }

    // Locate the exact text node and local offsets for a JSON match (uses absolute `match.start`).
    _locateJsonMatchNode(match) {
        try {
            if (!match || !match.msgEl) return null;
            const pre = match.msgEl.querySelector('pre') || match.msgEl;
            if (!pre) return null;
            const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT, null, false);
            let node;
            let offset = 0;
            const start = Math.max(0, Number(match.start) || 0);
            const len = (typeof match.length !== 'undefined' ? Number(match.length) : String(match.text || '').length) || 0;
            while ((node = walker.nextNode())) {
                const text = node.nodeValue || '';
                const nextOffset = offset + text.length;
                if (start < nextOffset) {
                    const localStart = Math.max(0, start - offset);
                    const localEnd = Math.min(text.length, localStart + len);
                    return { node, localStart, localEnd, pre, msgEl: match.msgEl };
                }
                offset = nextOffset;
            }
        } catch (e) {}
        return null;
    }

    normalizeTextNodes(element) {
        const walker = document.createTreeWalker(
            element,
            NodeFilter.SHOW_TEXT,
            null,
            false
        );
        
        let node;
        let nodesToNormalize = [];
        
        while (node = walker.nextNode()) {
            if (node.parentElement) {
                nodesToNormalize.push(node.parentElement);
            }
        }
        
        // Remove duplicates and normalize
        [...new Set(nodesToNormalize)].forEach(parent => {
            parent.normalize();
        });
    }

    // Scroll container so that the text at `pre` + `start` is centered.
    async _scrollPreOffset(container, pre, start, length) {
        try {
            if (!container || !pre) return;
            await this._afterNextPaint();
            const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT, null, false);
            let node; let offset = 0; let found = false; let rectTop = 0; let rectH = 0;
            while ((node = walker.nextNode())) {
                const txt = node.nodeValue || '';
                const next = offset + txt.length;
                if (start <= next) {
                    const local = Math.max(0, start - offset);
                    const range = document.createRange();
                    try { range.setStart(node, local); range.setEnd(node, Math.min(txt.length, local + (length || 0))); } catch (e) {}
                    const rects = range.getClientRects();
                    const rect = (rects && rects.length) ? rects[0] : range.getBoundingClientRect();
                    const containerRect = container.getBoundingClientRect();
                    rectTop = (rect && containerRect) ? (rect.top - containerRect.top + container.scrollTop) : 0;
                    rectH = (rect && rect.height) ? rect.height : 0;
                    found = true;
                    break;
                }
                offset = next;
            }
            if (!found) return;
            const newTop = Math.max(0, Math.min(container.scrollHeight, Math.round(rectTop)));
            const desired = newTop - Math.max(0, (container.clientHeight - rectH) / 2);
            const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
            const finalTop = Math.min(maxTop, Math.max(0, desired));
            container.scrollTo({ top: finalTop, behavior: 'auto' });
            this._dbg && this._dbg('scrollPreOffset rect', { offset: newTop, targetH: rectH, desired, finalTop, containerScrollTop: container.scrollTop, containerH: container.clientHeight, scrollH: container.scrollHeight });
        } catch (e) {}
    }

    // Wait for two animation frames to ensure the browser has painted the node.
    _afterNextPaint() {
        return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }

    // Wait until container.scrollHeight remains stable for `stableForMs` within `timeoutMs`.
    async _waitForStableScrollHeight(container, stableForMs = 120, timeoutMs = 1500) {
        try {
            if (!container) return true;
            const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
            let lastH = container.scrollHeight;
            let lastChange = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
            while (((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0 < timeoutMs) {
                await this._afterNextPaint();
                const h = container.scrollHeight;
                if (h !== lastH) {
                    lastH = h;
                    lastChange = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
                }
                if (((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - lastChange >= stableForMs) return true;
            }
            return false;
        } catch (e) { return false; }
    }

    _dbg(...args) {
        try { if (this._debugScroll) console.debug(...args); } catch (e) {}
    }

    // Start a short-lived scroll monitor that samples container scrollTop/scrollHeight
    // and records events to `window.__jsonScrollMonitor` for later inspection.
    _startScrollMonitor(container, durationMs = 5000, reason = 'manual') {
        try {
            if (!container) return;
            this._stopScrollMonitor();
            const logs = [];
            const t0 = Date.now();
            const sampleInterval = 80;
            const push = (r, note) => {
                try {
                    const now = Date.now();
                    const entry = { ts: now, deltaMs: now - t0, reason: r || reason, note: note || '', scrollTop: container.scrollTop, clientH: container.clientHeight, scrollH: container.scrollHeight };
                    logs.push(entry);
                    try { if (this._debugScroll) console.debug('scroll-monitor', entry); } catch (e) {}
                } catch (e) {}
            };

            // initial sample
            push('start', 'initial');

            // scroll event listener
            const onscroll = (ev) => { push('onscroll', 'user-or-programmatic'); };
            container.addEventListener('scroll', onscroll, { passive: true, capture: true });

            // mutation observer to detect DOM changes that affect scrollHeight
            const mo = new MutationObserver((mutations) => { push('mutation', 'dom-change'); });
            try { mo.observe(container, { childList: true, subtree: true, characterData: true, attributes: true }); } catch (e) {}

            // periodic sampler to catch mid-frame jumps
            const iid = setInterval(() => push('sample', 'interval'), sampleInterval);

            // store monitor state
            this._jsonScrollMonitor = { container, startAt: t0, intervalId: iid, onscroll, mutationObserver: mo, logs };

            // auto-stop
            this._jsonScrollMonitor.timeoutId = setTimeout(() => this._stopScrollMonitor(), Math.max(200, durationMs));
            try { console.debug('Scroll monitor started', { durationMs, reason }); } catch (e) {}
        } catch (e) { try { console.debug('startScrollMonitor failed', e); } catch (e2) {} }
    }

    _stopScrollMonitor() {
        try {
            const mon = this._jsonScrollMonitor;
            if (!mon) return;
            try { mon.container.removeEventListener('scroll', mon.onscroll, { capture: true }); } catch (e) {}
            try { clearInterval(mon.intervalId); } catch (e) {}
            try { clearTimeout(mon.timeoutId); } catch (e) {}
            try { mon.mutationObserver && mon.mutationObserver.disconnect(); } catch (e) {}
            // expose logs globally for inspection
            try { window.__jsonScrollMonitor = window.__jsonScrollMonitor || []; window.__jsonScrollMonitor.push({ startAt: mon.startAt, logs: mon.logs }); } catch (e) {}
            try { console.debug('Scroll monitor stopped — samples:', mon.logs.length); } catch (e) {}
            this._jsonScrollMonitor = null;
        } catch (e) { try { console.debug('stopScrollMonitor failed', e); } catch (e2) {} }
    }

    // Convenience: enable JSON scroll diagnostics on the jsonMessagesContainer.
    enableJsonScrollDiagnostics(durationMs = 8000) {
        try {
            const container = document.getElementById('jsonMessagesContainer');
            if (!container) { console.warn('enableJsonScrollDiagnostics: container not found'); return; }
            this._startScrollMonitor(container, durationMs, 'enableJsonScrollDiagnostics');
        } catch (e) { console.debug('enableJsonScrollDiagnostics failed', e); }
    }

    // Helper to set a persistent sticky anchor span inside `pre` at raw offsets
    _setJsonStickyAnchor(pre, start, length) {
        try {
            // Remove previous overlay anchor if present
            if (this._jsonStickyAnchor && this._jsonStickyAnchor.parentNode) {
                try { this._jsonStickyAnchor.parentNode.removeChild(this._jsonStickyAnchor); } catch (e) {}
                this._jsonStickyAnchor = null;
            }
        } catch (e) {}

        try {
            const container = document.getElementById('jsonMessagesContainer');
            if (!container || !pre) return null;

            // Compute pixel top relative to container using a Range at the raw offset
            const computeTop = (preEl, rawStart) => {
                try {
                    const walker = document.createTreeWalker(preEl, NodeFilter.SHOW_TEXT, null, false);
                    let node; let offset = 0;
                    while ((node = walker.nextNode())) {
                        const txt = node.nodeValue || '';
                        const next = offset + txt.length;
                        if (rawStart <= next) {
                            const local = Math.max(0, rawStart - offset);
                            const range = document.createRange();
                            try { range.setStart(node, local); range.setEnd(node, local); } catch (e) {}
                            const rects = range.getClientRects();
                            const rect = (rects && rects.length) ? rects[0] : range.getBoundingClientRect();
                            const containerRect = container.getBoundingClientRect();
                            const top = (rect && containerRect) ? (rect.top - containerRect.top + container.scrollTop) : 0;
                            return { top: top, height: (rect && rect.height) ? rect.height : 0 };
                        }
                        offset = next;
                    }
                } catch (e) {}
                return null;
            };

            const pos = computeTop(pre, start);
            if (!pos) return null;

            // Ensure container can host absolutely positioned overlay
            const cs = window.getComputedStyle(container);
            if (!cs || cs.position === 'static') container.style.position = 'relative';

            const anchor = document.createElement('div');
            anchor.dataset.jsonStickyAnchor = '1';
            anchor.style.position = 'absolute';
            anchor.style.left = '0';
            anchor.style.right = '0';
            anchor.style.height = '1px';
            anchor.style.pointerEvents = 'none';
            anchor.style.background = 'transparent';
            anchor.style.zIndex = '2';
            anchor.style.top = Math.max(0, Math.min(container.scrollHeight, Math.round(pos.top))) + 'px';
            // store metadata for repositioning
            anchor._pre = pre;
            anchor._start = start;
            anchor._length = length;
            anchor._rectHeight = pos.height || 0;

            container.appendChild(anchor);
            this._jsonStickyAnchor = anchor;
            return anchor;
        } catch (e) {}
        return null;
    }

    // Observe mutations and keep the anchor centered while layout changes occur
    _startJsonAnchorObserver(container) {
        try {
            if (this._jsonAnchorObserver) this._jsonAnchorObserver.disconnect();
            if (!this._jsonStickyAnchor || !container) return;
            this._jsonAnchorRuns = 0;
            this._jsonAnchorStopAt = Date.now() + 1500; // stop after ~1.5s

            const reposition = () => {
                try {
                    const anchor = this._jsonStickyAnchor;
                    if (!anchor || !anchor.isConnected) return;
                    if (!anchor._pre) return;
                    // If user just scrolled, don’t fight them
                    if (Date.now() - this._jsonUserScrolledAt < 300) return;

                    // compute new top using same method as _setJsonStickyAnchor
                    const walker = document.createTreeWalker(anchor._pre, NodeFilter.SHOW_TEXT, null, false);
                    let node; let offset = 0; let found = false; let rectTop = 0; let rectH = 0;
                    while ((node = walker.nextNode())) {
                        const txt = node.nodeValue || '';
                        const next = offset + txt.length;
                        if (anchor._start <= next) {
                            const local = Math.max(0, anchor._start - offset);
                            const range = document.createRange();
                            try { range.setStart(node, local); range.setEnd(node, local); } catch (e) {}
                            const rects = range.getClientRects();
                            const rect = (rects && rects.length) ? rects[0] : range.getBoundingClientRect();
                            const containerRect = container.getBoundingClientRect();
                            rectTop = (rect && containerRect) ? (rect.top - containerRect.top + container.scrollTop) : 0;
                            rectH = (rect && rect.height) ? rect.height : 0;
                            found = true;
                            break;
                        }
                        offset = next;
                    }
                    if (!found) return;

                    // update anchor position
                    const newTop = Math.max(0, Math.min(container.scrollHeight, Math.round(rectTop)));
                    anchor.style.top = newTop + 'px';
                    anchor._rectHeight = rectH;

                    // center if appropriate and not fighting user
                    if (Date.now() - this._jsonUserScrolledAt > 600 && !anchor._settled) {
                        const desired = newTop - Math.max(0, (container.clientHeight - rectH) / 2);
                        const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
                        const finalTop = Math.min(maxTop, Math.max(0, desired));
                        // Only adjust if the current scroll is meaningfully different to avoid visual "second" jumps
                        const cur = container.scrollTop || 0;
                        if (Math.abs(cur - finalTop) > Math.max(6, rectH / 6)) {
                            try { container.scrollTo({ top: finalTop, behavior: 'auto' }); } catch (e) { container.scrollTop = finalTop; }
                        }
                    }
                } catch (e) {}
            };

            const obs = new MutationObserver(() => {
                try {
                    if (Date.now() > this._jsonAnchorStopAt) { obs.disconnect(); return; }
                    if (this._jsonAnchorRuns++ > 8) { obs.disconnect(); return; }
                    // throttle repositioning slightly to avoid thrash
                    try { requestAnimationFrame(reposition); } catch (e) { reposition(); }
                } catch (e) {}
            });
            obs.observe(container, { childList: true, subtree: true, characterData: true, attributes: true });
            this._jsonAnchorObserver = obs;
        } catch (e) {}
    }

    // Immediate reposition helper used after anchor creation
    _repositionJsonAnchor(container) {
        try {
            if (!this._jsonStickyAnchor || !container) return;
            if (!this._jsonStickyAnchor._pre) return;
            // If user just scrolled, don't fight them
            if (Date.now() - this._jsonUserScrolledAt < 200) return;

            const anchor = this._jsonStickyAnchor;
            const walker = document.createTreeWalker(anchor._pre, NodeFilter.SHOW_TEXT, null, false);
            let node; let offset = 0; let found = false; let rectTop = 0; let rectH = 0;
            while ((node = walker.nextNode())) {
                const txt = node.nodeValue || '';
                const next = offset + txt.length;
                if (anchor._start <= next) {
                    const local = Math.max(0, anchor._start - offset);
                    const range = document.createRange();
                    try { range.setStart(node, local); range.setEnd(node, local); } catch (e) {}
                    const rects = range.getClientRects();
                    const rect = (rects && rects.length) ? rects[0] : range.getBoundingClientRect();
                    const containerRect = container.getBoundingClientRect();
                    rectTop = (rect && containerRect) ? (rect.top - containerRect.top + container.scrollTop) : 0;
                    rectH = (rect && rect.height) ? rect.height : 0;
                    found = true;
                    break;
                }
                offset = next;
            }
            if (!found) return;

            const newTop = Math.max(0, Math.min(container.scrollHeight, Math.round(rectTop)));
            anchor.style.top = newTop + 'px';
            anchor._rectHeight = rectH;

            if (Date.now() - this._jsonUserScrolledAt > 600 && !anchor._settled) {
                const desired = newTop - Math.max(0, (container.clientHeight - rectH) / 2);
                const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
                const finalTop = Math.min(maxTop, Math.max(0, desired));
                const cur = container.scrollTop || 0;
                if (Math.abs(cur - finalTop) > Math.max(6, rectH / 6)) {
                    try { container.scrollTo({ top: finalTop, behavior: 'auto' }); } catch (e) { container.scrollTop = finalTop; }
                }
            }
        } catch (e) {}
    }

    // Progressive sampling matcher: take sliding windows over chat text at several sizes
    _progressiveSampleMatch(pre, chatText, cleanRaw) {
        try {
            if (!chatText || !cleanRaw || !pre) return null;
            const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
            const text = norm(chatText);
            if (!text) return null;

            // Window sizes to try (chars), from large to small
            const windows = [800, 400, 200, 120, 80, 40, 20];
            const MAX_SAMPLES_PER_WINDOW = 6;
            for (const w of windows) {
                if (text.length < w) continue;
                const stepCount = Math.min(MAX_SAMPLES_PER_WINDOW, Math.ceil(text.length / w));
                for (let i = 0; i < stepCount; i++) {
                    const pos = Math.floor(i * (text.length - w) / Math.max(1, stepCount - 1));
                    const sample = text.slice(pos, pos + w).trim();
                    if (!sample || sample.length < 6) continue;
                    // try normalized sample first
                    const needle = norm(sample);
                    const foundPos = cleanRaw.indexOf(needle);
                    if (foundPos !== -1) {
                        return { cleanStart: foundPos, cleanLen: needle.length, variant: needle, samplePos: pos };
                    }
                    // try escaped/quoted variant
                    const esc = needle.replace(/\\/g, '\\\\').replace(/"/g, '\\\"');
                    const foundEsc = cleanRaw.indexOf(esc);
                    if (foundEsc !== -1) return { cleanStart: foundEsc, cleanLen: esc.length, variant: esc, samplePos: pos };
                }
            }
        } catch (e) {}
        return null;
    }

    // Get or create a stable DOM anchor for a chat search logical match.
    _getDomAnchor(match, fullList, logicalIndex) {
        try {
            const chatContent = document.getElementById('chatContent');
            if (!chatContent || !match) return null;
            const msgEl = chatContent.querySelector(`.message[data-msg-index="${match.msgIndex}"]`);
            if (!msgEl) return null;

            // 1) Prefer a direct span already tagged with the logical index
            const li = (typeof logicalIndex === 'number') ? logicalIndex : this.currentSearchIndex;
            try {
                const direct = msgEl.querySelector(`.search-highlight[data-li="${li}"]`);
                if (direct) return direct;
            } catch (e) {}

            // 2) Try to pick the N-th existing span in this message based on earlier matches.
            // Note: match.start is an offset into raw message.content (pre-render), not into the
            // rendered DOM text, so _materializeMatchSpan (offset-based) is intentionally NOT used
            // here. When no DOM span is found, the caller falls through to _ensureTransientHighlight
            // which searches by text content (correct for rendered HTML).
            const spans = Array.from(msgEl.querySelectorAll('.search-highlight'));
            if (spans.length > 0) {
                let ordinal = 0;
                for (let i = 0; i < (li || 0); i++) {
                    if (fullList[i] && fullList[i].msgIndex === match.msgIndex) ordinal++;
                }
                if (spans[ordinal]) return spans[ordinal];
            }
        } catch (e) {}
        return null;
    }

    // Get or create a stable DOM anchor for a JSON-pane logical match.
    _getJsonDomAnchor(match, fullList, logicalIndex) {
        try {
            if (!match || !match.msgEl) return null;
            const msgEl = match.msgEl;

            const li = (typeof logicalIndex === 'number') ? logicalIndex : this._jsonSearchIndex;
            try {
                const direct = msgEl.querySelector(`.json-search-highlight[data-li="${li}"]`);
                if (direct) return direct;
            } catch (e) {}

            const spans = Array.from(msgEl.querySelectorAll('.json-search-highlight'));
            if (spans.length > 0) {
                let ordinal = 0;
                for (let i = 0; i < (li || 0); i++) {
                    if (fullList[i] && fullList[i].msgEl === match.msgEl) ordinal++;
                }
                if (spans[ordinal]) return spans[ordinal];
            }

            try {
                const created = this._materializeJsonSpan(match);
                if (created) {
                    try { created.dataset.li = String(li); } catch (e) {}
                    return created;
                }
            } catch (e) {}
        } catch (e) {}
        return null;
    }

    // Locate the exact text node and local offsets for a chat match (uses absolute `match.start`).
    _locateMatchNode(match) {
        try {
            if (!match) return null;
            const chatContent = document.getElementById('chatContent');
            if (!chatContent) return null;
            const msgEl = chatContent.querySelector(`.message[data-msg-index="${match.msgIndex}"]`);
            if (!msgEl) return null;
            const walker = document.createTreeWalker(msgEl, NodeFilter.SHOW_TEXT, null, false);
            let node;
            let offset = 0;
            const start = Math.max(0, Number(match.start) || 0);
            const len = (typeof match.length !== 'undefined' ? Number(match.length) : String(match.text || '').length) || 0;
            while ((node = walker.nextNode())) {
                const text = node.nodeValue || '';
                const nextOffset = offset + text.length;
                if (start < nextOffset) {
                    const localStart = Math.max(0, start - offset);
                    const localEnd = Math.min(text.length, localStart + len);
                    return { node, localStart, localEnd, msgEl };
                }
                offset = nextOffset;
            }
        } catch (e) {}
        return null;
    }

    // Scroll helper: center `target` inside `container` using offset math (more stable).
    // Scroll helper: deterministic centering using a temporary marker and offsetTop chain.
    async scrollToMiddle(container, target) {
        if (!container || !target) return;
        // allow layout/paint to settle
        await this._afterNextPaint();
        // Try bounding-rect based centering first (more robust across inline/offsetParent contexts)
        try {
            const rects = (target.getClientRects && target.getClientRects()) || [];
            const rect = (rects && rects.length) ? rects[0] : (target.getBoundingClientRect && target.getBoundingClientRect());
            const containerRect = container.getBoundingClientRect && container.getBoundingClientRect();
            if (rect && containerRect) {
                const offset = rect.top - containerRect.top + container.scrollTop;
                const targetH = rect.height || (target.offsetHeight || 0);
                const desired = offset - Math.max(0, (container.clientHeight - targetH) / 2);
                const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
                const finalTop = Math.min(maxTop, Math.max(0, desired));
                container.scrollTo({ top: finalTop, behavior: 'auto' });
                this._dbg('scrollToMiddle rect', {
                    offset, targetH, desired, finalTop,
                    containerScrollTop: container.scrollTop,
                    containerH: container.clientHeight,
                    scrollH: container.scrollHeight
                });
                return;
            }
        } catch (e) {}

        // Fallback: legacy offsetParent-based marker insertion
        const cleanup = (m) => { try { m && m.parentNode && m.parentNode.removeChild(m); } catch (e) {} };
        let marker = null;
        try {
            marker = document.createElement('div');
            marker.style.height = '1px';
            marker.style.margin = '0';
            marker.style.padding = '0';
            marker.style.visibility = 'hidden';
            marker.dataset.__scroll_marker = '1';
            target.insertBefore(marker, target.firstChild || null);
            await this._afterNextPaint();

            // Walk offsetParent chain to the container
            let offset = 0, el = marker, guard = 0;
            while (el && el !== container && guard < 500) {
                offset += el.offsetTop || 0;
                el = el.offsetParent;
                guard++;
            }

            if (el === container) {
                const targetH = target.offsetHeight || marker.offsetHeight || 0;
                const desired = offset - Math.max(0, (container.clientHeight - targetH) / 2);
                const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
                const finalTop = Math.min(maxTop, Math.max(0, desired));
                container.scrollTo({ top: finalTop, behavior: 'auto' });
                this._dbg('scrollToMiddle offsetTop', {
                    offset, targetH, desired, finalTop,
                    containerScrollTop: container.scrollTop,
                    containerH: container.clientHeight,
                    scrollH: container.scrollHeight
                });
                cleanup(marker);
                return;
            }
        } catch (e) {}

        cleanup(marker);
        try { target.scrollIntoView({ block: 'center', behavior: 'auto' }); }
        catch (e) { this._dbg('scrollToMiddle fallback scrollIntoView', { hasContainer: !!container }); }
    }

    // Clear any 'current'/materialized/transient search spans so we can materialize a fresh one.
    _clearAllCurrentSearchSpans(container) {
        try {
            // Clear transient highlights first
            try { this._clearTransientHighlight(); } catch (e) {}
            try { this._clearTransientJsonHighlight(); } catch (e) {}

            const root = container || document;
            // Remove 'current' class from any existing highlight spans
            try {
                const els = (root.querySelectorAll && root.querySelectorAll('.search-highlight.current, .search-highlight-transient.current, .json-search-highlight.current, .json-search-transient.current')) || [];
                for (const el of els) {
                    try { el.classList.remove('current'); } catch (e) {}
                }
            } catch (e) {}
        } catch (e) {}
    }

    async updateCurrentHighlight() {
        // Remove current class from all DOM highlights
        try { this.searchResults.forEach(result => { if (result && result.classList) result.classList.remove('current'); }); } catch (e) {}

        // Use the full logical match list for navigation.
        const full = this.searchResultsFull || [];
        if (this.currentSearchIndex >= 0 && this.currentSearchIndex < full.length) {
            const match = full[this.currentSearchIndex];

            const chat = this.selectedChat;
            const chatContent = document.getElementById('chatContent');
            if (!chatContent) return;

            // Clear previously materialized/transient highlights so we can create a fresh one
            try { this._clearAllCurrentSearchSpans(chatContent); } catch (e) {}

            // Ensure the target message is fully hydrated before we try to locate/highlight text
            try {
                const msgEl = chatContent.querySelector(`.message[data-msg-index="${match.msgIndex}"]`);
                if (chat && msgEl) {
                    this._trace('chatSearch:ensureHydrated', { msgIndex: match.msgIndex });
                    this._hydrateMessageIfNeeded(chat, match.msgIndex, msgEl);
                    await this._afterNextPaint();
                }
            } catch (e) {}

            // Re-apply DOM highlights to this message after hydration (innerHTML replacement wipes
            // any spans that _applyDomHighlights put into the old preview text). This ensures
            // _getDomAnchor always has correctly-positioned, styled spans to target.
            try {
                const msgEl = chatContent.querySelector(`.message[data-msg-index="${match.msgIndex}"]`);
                if (msgEl && msgEl.querySelectorAll('.search-highlight').length === 0 && this.currentSearchTerm) {
                    const regex = this.buildUserRegex(this.currentSearchTerm, this.searchMode === 'regex' ? 'regex' : 'text');
                    if (regex) this._applyDomHighlightsToMsg(msgEl, regex);
                }
            } catch (e) {}

            // Compute ordinal: how many earlier logical matches are in this same message
            let ordinal = 0;
            for (let i = 0; i < this.currentSearchIndex; i++) {
                if (full[i] && full[i].msgIndex === match.msgIndex) ordinal++;
            }

            // Build or find a stable anchor for this logical match
            let anchor = null;
            try { anchor = this._getDomAnchor(match, full, this.currentSearchIndex); } catch (e) { anchor = null; }
            if (!anchor) {
                try { anchor = this._ensureTransientHighlight(match, ordinal); } catch (e) { anchor = null; }
            }
            if (!anchor) {
                try { anchor = chatContent.querySelector(`.message[data-msg-index="${match.msgIndex}"]`); } catch (e) { anchor = null; }
            }

            if (!anchor) return;
            try { anchor.classList.add('current'); } catch (e) {}

            // Ensure element has been painted; wait two frames for content-visibility cases
            try { await this._afterNextPaint(); } catch (e) {}
            try { this.scrollToMiddle(chatContent, anchor); } catch (e) {}
            this.logVerbose(`Scrolled to logical result ${this.currentSearchIndex + 1} of ${full.length}`);
        }
    }
    updateSearchCounter() {
        const counter = document.getElementById('searchCounter');
        const count = (this.searchResultsFull && this.searchResultsFull.length) || (this.searchResults && this.searchResults.length) || 0;
        if (count === 0) counter.textContent = '0/0';
        else counter.textContent = `${Math.max(1, this.currentSearchIndex + 1)}/${count}`;

        // Update button states
        const prevBtn = document.getElementById('prevResult');
        const nextBtn = document.getElementById('nextResult');
        prevBtn.disabled = count === 0;
        nextBtn.disabled = count === 0;
    }

    goToNextResult() {
        const full = (this.searchResultsFull && this.searchResultsFull.length) ? this.searchResultsFull : this.searchResults || [];
        if (!full || full.length === 0) return;
        this.currentSearchIndex = (this.currentSearchIndex + 1) % full.length;
        this.logVerbose(`Going to next logical result: ${this.currentSearchIndex + 1} of ${full.length}`);
        this.updateCurrentHighlight();
        this.updateChatSearchCounter();
        this.updateSearchCounter();
    }

    goToPreviousResult() {
        const full = (this.searchResultsFull && this.searchResultsFull.length) ? this.searchResultsFull : this.searchResults || [];
        if (!full || full.length === 0) return;
        this.currentSearchIndex = this.currentSearchIndex <= 0 ? full.length - 1 : this.currentSearchIndex - 1;
        this.logVerbose(`Going to previous logical result: ${this.currentSearchIndex + 1} of ${full.length}`);
        this.updateCurrentHighlight();
        this.updateChatSearchCounter();
        this.updateSearchCounter();
    }

    // --- Hot-reload / watcher integration ---
    connectToWatcher() {
        const url = 'ws://localhost:3001';
        const tryConnect = () => {
            try {
                this.watcherWS = new WebSocket(url);
                    this.watcherWS.addEventListener('open', () => {
                    this.logVerbose('Connected to local watcher at', url);
                    this.watcherReconnectAttempts = 0;
                    // request initial summaries (do not trigger heavy full workspace-files fetch)
                    try { this.loadChatSummaries && this.loadChatSummaries().catch(() => {}); } catch (e) {}
                });

                this.watcherWS.addEventListener('message', (evt) => {
                    try {
                            const msg = JSON.parse(evt.data);
                            this.logVerbose('Watcher message:', msg.type, msg.paths ? `(paths: ${msg.paths.length})` : '');
                        if (msg.type === 'log' && msg.entry) {
                            // server-sent log entry
                            this.appendWatcherLog(msg.entry);
                            return;
                        }

                        if (msg.type === 'ready') {
                            this.loadChatSummaries?.().catch(() => {});
                            return;
                        }

                        if (msg.type === 'changed') {
                            const paths = Array.isArray(msg.paths) ? msg.paths : [];
                            if (paths.length === 0) return; // ignore empty broadcasts

                            const relevant = paths.some(p => /(^|\/)chatSessions\/.*\.json$/i.test(p) || /(^|\/)chatEditingSessions\/.*\/state\.json$/i.test(p) || /(^|\/)workspace\.json$/i.test(p));
                            if (!relevant) return;

                            // Debounce summary refresh; do NOT do /workspace-files patch fetches anymore.
                            if (this.watcherDebounceTimer) clearTimeout(this.watcherDebounceTimer);
                            this.watcherDebounceTimer = setTimeout(() => {
                                this.loadChatSummaries && this.loadChatSummaries().catch(() => {});
                                this.watcherDebounceTimer = null;
                            }, 200);
                        }
                    } catch (e) {
                        console.error('Error parsing watcher message', e);
                    }
                });

                this.watcherWS.addEventListener('close', (e) => {
                    console.warn('Watcher websocket closed', e.code, e.reason);
                    this.watcherWS = null;
                    // reconnect with backoff
                    const delay = Math.min(30000, this.watcherReconnectDelay * Math.pow(1.5, this.watcherReconnectAttempts));
                    this.watcherReconnectAttempts++;
                    setTimeout(tryConnect, delay);
                });

                this.watcherWS.addEventListener('error', (e) => {
                    console.warn('Watcher websocket error', e);
                });
            } catch (e) {
                console.warn('Could not connect to watcher websocket', e.message);
                setTimeout(tryConnect, this.watcherReconnectDelay);
            }
        };

        tryConnect();
    }

    async fetchWorkspaceFiles(paths, source = 'unknown') {
        try {
            const nowReq = Date.now();
            // If requesting a full scan but we recently requested any fetch, skip to avoid overlapping heavy calls
            // Allow forcing full fetches for retry/open/auto-detect sources so we don't suppress initial population
            const isFullFetchReq = (!paths || !Array.isArray(paths) || paths.length === 0);
            const forceFullFetch = /retry|ws-open|ready|auto-detect/.test(String(source || ''));
            if (isFullFetchReq && !forceFullFetch && this._hasAnyChatsProcessed && (nowReq - (this._lastFetchRequestedAt || 0) < this._processDebounceMs)) {
                try { this.appendWatcherLog({ level: 'debug', text: `Skipping full fetch (${source}): recent fetch requested ${nowReq - (this._lastFetchRequestedAt||0)}ms ago` }); } catch (e) {}
                console.debug('Skipping full fetch due to recent request', source);
                return;
            }
            // mark that we've requested a fetch to help other callers avoid overlapping heavy requests
            try { this._lastFetchRequestedAt = nowReq; } catch (e) {}

            // If this is a full fetch (no paths provided), enforce simple rate-limiting
            const isFullFetch = !paths || !Array.isArray(paths) || paths.length === 0;
            if (isFullFetch) {
                try {
                    const wStart = this._fullFetchWindowStart || 0;
                    if (nowReq - wStart > this._fullFetchWindowMs) {
                        // reset window
                        this._fullFetchWindowStart = nowReq;
                        this._fullFetchCount = 0;
                    }
                    if ((this._fullFetchCount || 0) >= this._maxFullFetchesPerWindow) {
                        try { this.appendWatcherLog({ level: 'debug', text: `Rate-limiting full fetch (${source}) — suppressed` }); } catch (e) {}
                        console.debug('Suppressed full fetch due to rate limit', source);
                        return;
                    }
                    this._fullFetchCount = (this._fullFetchCount || 0) + 1;
                } catch (e) {
                    // ignore rate-limit errors
                }
            }

            // Build URL: ask for a higher limit on full fetches so we don't truncate
            let url = 'http://localhost:3001/workspace-files';
            if (paths && Array.isArray(paths) && paths.length > 0) {
                // Encode paths as JSON to support commas in names
                const encoded = encodeURIComponent(JSON.stringify(paths));
                url += `?paths=${encoded}`;
            } else {
                // full fetch: only pull files needed to build chats + titles + workspace names
                const filter = encodeURIComponent('/((?:chatSessions|chatEditingSessions)\\/.*\\.json$|workspace\\.json$)/i');
                url += `?limit=20000&maxTotalBytes=500000000&filter=${filter}`;
            }
            try { console.debug('Requesting workspace-files url:', url, 'source=', source); } catch (e) {}
            try { this.appendWatcherLog({ level: 'debug', text: `Requesting workspace-files (${source}): ${paths ? paths.length + ' path(s)' : 'all'}` }); } catch (e) {}
            const res = await fetch(url);
            // Read response body text so we can include server diagnostics on failure
            let resText = '';
            try { resText = await res.text(); } catch (e) { resText = ''; }
            if (!res.ok) {
                const statusInfo = `${res.status} ${res.statusText || ''}`.trim();
                // If the server reported an 'Invalid string length' error, try a limited retry immediately
                if (resText && String(resText).includes('Invalid string length')) {
                    try {
                        const base = 'http://localhost:3001/workspace-files';
                        let retryUrl = base;
                        if (paths && Array.isArray(paths) && paths.length > 0) {
                            const encoded = encodeURIComponent(JSON.stringify(paths));
                            retryUrl += `?paths=${encoded}&limit=200`;
                        } else {
                            retryUrl += '?limit=200';
                        }
                        try { console.debug('Server responded with Invalid string length — retrying with limit:', retryUrl); } catch (e) {}
                        const r2 = await fetch(retryUrl);
                        let txt2 = '';
                        try { txt2 = await r2.text(); } catch (e3) { txt2 = ''; }
                        if (!r2.ok) {
                            const statusInfo2 = `${r2.status} ${r2.statusText || ''}`.trim();
                            throw new Error(`Limited retry failed: ${statusInfo2}${txt2 ? ' - ' + txt2 : ''}`);
                        }
                        let files2;
                        try { files2 = JSON.parse(txt2 || '[]'); } catch (e6) { throw new Error('Limited retry returned non-JSON body'); }
                        try { this.appendWatcherLog({ level: 'info', text: `Limited retry fetched ${Array.isArray(files2) ? files2.length : '?'} files` }); } catch (e9) {}
                        this.logStatus('Fetched limited set from watcher server (immediate retry)');
                        await this.handleServerFiles(files2, source + '-limited-retry', { isPatch: Array.isArray(paths) && paths.length > 0 });
                        return;
                    } catch (retryErr) {
                        // If limited retry also fails, fall through and throw original error below
                        try { console.warn('Limited retry also failed', retryErr && (retryErr.stack || retryErr)); } catch (e) {}
                    }
                }
                throw new Error(`Failed to fetch workspace files: ${statusInfo}${resText ? ' - ' + resText : ''}`);
            }
            let files;
            try { files = JSON.parse(resText || '[]'); } catch (e) {
                // If server returned non-JSON but it was a 200, still surface the body for debugging
                throw new Error('Failed to parse workspace-files JSON response: ' + (resText || String(e)));
            }
            try { console.debug('workspace-files response count:', Array.isArray(files) ? files.length : '!=array', 'source=', source); } catch (e) {}
            try { this.appendWatcherLog({ level: 'info', text: `Fetched ${Array.isArray(files) ? files.length : '?'} file(s) from watcher server for ${paths ? paths.length : 'all'} path(s) [source: ${source}]` }); } catch (e) {}
            this.logStatus(`Fetched ${files.length} file(s) from watcher server for ${paths ? paths.length : 'all'} path(s) [source: ${source}]`);
            const isPatch = Array.isArray(paths) && paths.length > 0;
            // If this was an incremental fetch and the server returned nothing, do NOT treat it as authoritative.
            if (isPatch && Array.isArray(files) && files.length === 0) {
                this.logVerbose && this.logVerbose('Ignoring empty incremental /workspace-files response', source);
                return;
            }
            await this.handleServerFiles(files, source, { isPatch });
        } catch (e) {
            const errMsg = String(e && (e.message || e));
            console.warn('Could not fetch workspace files from watcher server:', errMsg);

            // If server failed with RangeError: Invalid string length (server tried to build an enormous string),
            // attempt a conservative retry with a 'limit' query param to ask server for a smaller payload.
            try {
                if (errMsg.includes('Invalid string length') || errMsg.includes('Invalid string')) {
                    const base = 'http://localhost:3001/workspace-files';
                    let retryUrl = base;
                    if (paths && Array.isArray(paths) && paths.length > 0) {
                        const encoded = encodeURIComponent(JSON.stringify(paths));
                        retryUrl += `?paths=${encoded}&limit=200`;
                    } else {
                        retryUrl += '?limit=200';
                    }
                    try { console.debug('Retrying limited workspace-files request to avoid server string-size error:', retryUrl); } catch (e2) {}
                    const r2 = await fetch(retryUrl);
                    let txt2 = '';
                    try { txt2 = await r2.text(); } catch (e3) { txt2 = ''; }
                    if (!r2.ok) {
                        const statusInfo = `${r2.status} ${r2.statusText || ''}`.trim();
                        try { this.appendWatcherLog({ level: 'warn', text: `Limited retry failed: ${statusInfo}` }); } catch (e4) {}
                        try { const fileInfo = document.getElementById('fileInfo'); if (fileInfo) fileInfo.textContent = `Watcher server error: ${statusInfo}`; } catch (e5) {}
                    } else {
                        let files2;
                        try { files2 = JSON.parse(txt2 || '[]'); } catch (e6) {
                            try { this.appendWatcherLog({ level: 'warn', text: 'Limited retry returned non-JSON body' }); } catch (e7) {}
                            try { const fileInfo = document.getElementById('fileInfo'); if (fileInfo) fileInfo.textContent = 'Watcher returned non-JSON on retry'; } catch (e8) {}
                            return;
                        }
                        try { this.appendWatcherLog({ level: 'info', text: `Limited retry fetched ${Array.isArray(files2) ? files2.length : '?'} files` }); } catch (e9) {}
                        this.logStatus('Fetched limited set from watcher server (retry)');
                        await this.handleServerFiles(files2, source + '-limited-retry', { isPatch: Array.isArray(paths) && paths.length > 0 });
                        return;
                    }
                }
            } catch (retryErr) {
                console.warn('Limited retry attempt failed', retryErr && (retryErr.stack || retryErr));
            }

            // Surface error to UI briefly
            try { const fileInfo = document.getElementById('fileInfo'); if (fileInfo) fileInfo.textContent = `Could not fetch workspace files: ${errMsg}`; } catch (e2) {}
        }
    }
    // Process files supplied by the watcher server (array of {webkitRelativePath, name, content})
    async handleServerFiles(filesArray, source = 'unknown', opts = {}) {
        const isPatch = !!opts.isPatch;
        const loadButton = document.getElementById('loadRealChatsBtn');
        const chatList = document.getElementById('chatList');
        const fileInfo = document.getElementById('fileInfo');

        // Capture current chat list scroll/size BEFORE we touch the DOM, so we can restore it later
        let capturedChatListScroll = 0;
        let capturedChatListScrollHeight = 0;
        let capturedChatListClientHeight = 0;
        try {
            if (chatList) {
                capturedChatListScroll = chatList.scrollTop || 0;
                capturedChatListScrollHeight = chatList.scrollHeight || 0;
                capturedChatListClientHeight = chatList.clientHeight || 0;
            }
        } catch (e) {}

        // Only show the big "Processing..." UI on full loads, not incremental patch updates.
        // Patch updates should be invisible to avoid flicker + accidental "empty list" states.
        try {
            if (!isPatch) {
                if (loadButton) { loadButton.disabled = true; loadButton.textContent = 'Processing...'; }
                if (chatList) chatList.innerHTML = '<div class="loading"><div class="spinner"></div>Processing workspace storage...</div>';
            }
        } catch (e) {}

        try {
            const now = Date.now();
            // Treat the very first bulk load as forced so it won’t be skipped or filtered
            const isInitialBulk = (!this._hasAnyChatsProcessed && Array.isArray(filesArray) && filesArray.length > 0);
            try { console.info('handleServerFiles START', { source: source, incoming: Array.isArray(filesArray) ? filesArray.length : filesArray }); } catch (e) {}
            try { window.__lastHandleServerFilesSummary = { status: 'in-progress', source: source, incoming: Array.isArray(filesArray) ? filesArray.length : filesArray }; } catch (e) {}
            // Snapshot chat count so we can log additions after processing
            let __initialChatCount = 0;
            try { __initialChatCount = Array.isArray(this.chats) ? this.chats.length : 0; } catch (e) { __initialChatCount = 0; }
            try { this.appendWatcherLog({ level: 'info', text: `handleServerFiles invoked — incoming files: ${Array.isArray(filesArray) ? filesArray.length : 0} [source: ${source}]` }); } catch (e) {}

            // quick rate-limit: avoid processing too frequently, but allow small incremental or immediate fetches
            // Allow forced processing for retry/ws-open/ready sources so retries/open scans are not throttled
            const forceProcess = isInitialBulk || /retry|ws-open|ready/.test(String(source || '')); // e.g. retry-empty, ws-open
            if (!forceProcess && this._hasAnyChatsProcessed && (now - this._lastProcessAt < this._processDebounceMs)) {
                const smallIncrement = Array.isArray(filesArray) && filesArray.length <= 5;
                const immediateSource = String(source || '').includes('immediate') || String(source || '') === 'ws-immediate';
                if (!smallIncrement && !immediateSource) {
                    if (fileInfo) fileInfo.textContent = 'Skipping rapid reprocess';
                    console.debug('Skipping reprocess: last run', now - this._lastProcessAt, 'ms ago [source]', source);
                    try { if (loadButton) { loadButton.disabled = false; loadButton.textContent = 'Select Workspace Storage Folder'; } } catch (e) {}
                    return;
                }
            }

            // Reserve the processing slot immediately to prevent overlapping runs
            try { this._lastProcessAt = now; } catch (e) {}
            // Note that we’ve processed at least one batch
            try { this._hasAnyChatsProcessed = this._hasAnyChatsProcessed || isInitialBulk; } catch (e) {}

            // Previously we skipped batches that lacked '/chatSessions/' paths to reduce noise.
            // That skipped legitimate chat files in some workspaces; process incoming file batches
            // and let subsequent filtering determine which files represent chats.

            // Filter out files whose content hasn't changed since last seen to reduce noise
            if (Array.isArray(filesArray) && filesArray.length > 0) {
                const filtered = [];
                const skipReasons = [];
                for (const f of filesArray) {
                    try {
                        const key = f.webkitRelativePath;
                        const prev = this.fileContentMap.get(key);
                        const recentTs = this._recentlyProcessedPaths.get(key) || 0;
                        // If we've processed this path recently and content hasn't changed, skip it
                        // UNLESS this is a forced pass (initial bulk/ready/retry/full).
                        if (!forceProcess && prev === f.content && (now - recentTs) < this._processDebounceMs) {
                            skipReasons.push({ path: key, reason: 'unchanged-recent' });
                            continue;
                        }
                        // Server placeholders: do not treat as deletions of the whole dataset.
                        // Just skip them (and let a future watcher event deliver the real content).
                        if (f && (f.deleted || f.unavailable || f.skipped)) {
                            skipReasons.push({
                                path: key,
                                reason: f.deleted ? 'deleted' : (f.unavailable ? 'unavailable' : 'skipped'),
                                error: f.error
                            });
                            continue;
                        }

                        // If the incoming file has no content, skip it (it may be mid-write)
                        if (!forceProcess && (!f || typeof f.content !== 'string' || !f.content.trim())) {
                            skipReasons.push({ path: key, reason: 'no-content' });
                            // schedule a retry attempt for this file
                            const prevAttempts = this._fileRetryAttempts.get(key) || 0;
                            if (prevAttempts < 3) this._fileRetryAttempts.set(key, prevAttempts + 1);
                            continue;
                        }
                        filtered.push(f);
                        this.fileContentMap.set(key, f.content);
                        // Mark this path as recently processed immediately so concurrent runs won't reprocess it
                        try { this._recentlyProcessedPaths.set(key, now); } catch (e) {}
                    } catch (e) {
                        // If anything goes wrong, include file for processing and log the error
                        try { skipReasons.push({ path: f && f.webkitRelativePath, reason: 'filter-exception', error: String(e) }); } catch (ee) {}
                        filtered.push(f);
                    }
                }
                // replace filesArray with the filtered set for processing
                filesArray = filtered;
                try { if (skipReasons.length) this.appendWatcherLog({ level: 'debug', text: `Watcher filter skipped ${skipReasons.length} file(s)` }); } catch (e) {}
                // Attach skipReasons for later inspection (useful in debugging flows)
                try { this._lastWatcherSkipReasons = skipReasons; } catch (e) {}
            }

            // Collect processing-time skip reasons (why a candidate file did not become a chat)
            const processingSkipReasons = [];
            // Track whether this fetch produced at least one valid chat
            let validChatsFound = false;
            // Collect candidate retry paths for files that look incomplete (parse failed / no requests).
            const retryCandidates = new Set();
            const MAX_RETRY_ATTEMPTS = 3;

            // If nothing to process after filtering, skip work
            if (!Array.isArray(filesArray) || filesArray.length === 0) {
                try { if (fileInfo) fileInfo.textContent = 'No changes to process'; } catch (e) {}
                try { this.appendWatcherLog({ level: 'info', text: 'No changes to process after filtering' }); } catch (e) {}
                try { if (loadButton) { loadButton.disabled = false; loadButton.textContent = 'Select Workspace Storage Folder'; } } catch (e) {}
                return;
            }

            const titleMap = new Map();
            let listChanged = false; // whether chat list needs re-render
            const workspaceMap = new Map();
            let processedFiles = 0;
            let chatFiles = 0;

            // Build quick lookup of existing chats
            const existingById = new Map(this.chats.map(c => [c.id, c]));
            const selectedId = this.selectedChat?.id;
            let selectedPrevScroll = 0;
            let selectedPrevScrollHeight = 0;
            const chatContentEl = document.getElementById('chatContent');
            if (chatContentEl && selectedId) {
                selectedPrevScroll = chatContentEl.scrollTop;
                selectedPrevScrollHeight = chatContentEl.scrollHeight;
            }

            // First pass: workspace.json
            for (const file of filesArray) {
                if (file.name === 'workspace.json') {
                    try {
                        const workspaceData = JSON.parse(file.content);
                        const pathParts = file.webkitRelativePath.split('/');
                        const workspaceHash = pathParts.find(part => part.length === 32 && /^[a-f0-9]+$/.test(part));
                        let folderName = null;
                        if (workspaceHash) {
                            if (workspaceData.folder) {
                                const folderPath = workspaceData.folder;
                                folderName = folderPath.split('/').pop() || folderPath.split('\\').pop();
                                if (folderPath.startsWith('file://')) {
                                    const url = new URL(folderPath);
                                    folderName = url.pathname.split('/').pop();
                                }
                            } else if (workspaceData.workspace) {
                                const workspacePath = workspaceData.workspace;
                                try {
                                    if (workspacePath.startsWith('file://')) {
                                        const url = new URL(workspacePath);
                                        const pathname = decodeURIComponent(url.pathname);
                                        const fileName = pathname.split('/').pop();
                                        folderName = fileName.replace(/\.code-workspace$/, '');
                                    } else {
                                        const fileName = workspacePath.split('/').pop() || workspacePath.split('\\\\').pop();
                                        folderName = fileName.replace(/\.code-workspace$/, '');
                                    }
                                } catch (e) {
                                    folderName = 'Unknown Project';
                                }
                            }

                            folderName = folderName || 'Unknown Project';
                            workspaceMap.set(workspaceHash, folderName);
                        }
                    } catch (e) {
                        // ignore
                    }
                }
            }

            // Second pass: titles in chatEditingSessions
            for (const file of filesArray) {
                if (file.webkitRelativePath.includes('chatEditingSessions') && file.name.endsWith('.json')) {
                    try {
                        const editingData = JSON.parse(file.content);
                        const sessionId = file.name.replace('.json', '');
                        let title = null;
                        if (editingData.title) title = editingData.title;
                        else if (editingData.name) title = editingData.name;
                        else if (editingData.subject) title = editingData.subject;
                        else if (editingData.sessionTitle) title = editingData.sessionTitle;
                        if (title && typeof title === 'string' && title.trim()) {
                            titleMap.set(sessionId, title.trim());
                        }
                    } catch (e) {}
                }
            }

            // Third pass: chatSessions — merge/incrementally update
            for (const file of filesArray) {
                processedFiles++;
                if (file.name.match(/^[a-f0-9-]+\.(json|jsonl)$/) && file.webkitRelativePath.includes('chatSessions')) {
                    try {
                        let chatData = null;
                        try {
                            // Handle both JSON and JSONL formats
                            const isJsonl = file.name.endsWith('.jsonl');
                            const parsed = isJsonl ? this.parseJsonl(file.content) : JSON.parse(file.content);
                            chatData = this.normalizeChatData(parsed);
                        } catch (parseErr) {
                            try { this.appendWatcherLog({ level: 'warn', text: `Failed to parse chat JSON: ${file.webkitRelativePath}` }); } catch (e) {}
                            try { processingSkipReasons.push({ path: file.webkitRelativePath, reason: 'parse-failed', error: String(parseErr) }); } catch (ee) {}
                            // schedule a retry for parse failures (file may be mid-write), but cap attempts
                            try {
                                const prev = this._fileRetryAttempts.get(file.webkitRelativePath) || 0;
                                if (prev < MAX_RETRY_ATTEMPTS) {
                                    this._fileRetryAttempts.set(file.webkitRelativePath, prev + 1);
                                    retryCandidates.add(file.webkitRelativePath);
                                } else {
                                    // stop retrying this path after reaching cap
                                    try { processingSkipReasons.push({ path: file.webkitRelativePath, reason: 'retry-maxed' }); } catch (ee) {}
                                }
                            } catch (ee) {}
                        }
                        if (!chatData) {
                            // skip this file - invalid JSON
                            continue;
                        }

                        // Accept multiple possible chat formats (Copilot/VS Code versions vary)
                        const reqs =
                            (Array.isArray(chatData.requests) && chatData.requests) ||
                            (Array.isArray(chatData.messages) && chatData.messages) ||
                            (Array.isArray(chatData.conversation) && chatData.conversation) ||
                            (Array.isArray(chatData.turns) && chatData.turns) ||
                            (Array.isArray(chatData.items) && chatData.items) ||
                            (Array.isArray(chatData.entries) && chatData.entries);

                        if (reqs && !Array.isArray(chatData.requests)) chatData.requests = reqs;

                        if (!Array.isArray(chatData.requests) || chatData.requests.length === 0) {
                            try { this.appendWatcherLog({ level: 'debug', text: `Skipping chat file with no recognizable message array: ${file.webkitRelativePath}` }); } catch (e) {}
                            try { processingSkipReasons.push({ path: file.webkitRelativePath, reason: 'no-message-array' }); } catch (ee) {}
                            continue;
                        }

                        const sessionId = file.name.replace('.json', '');
                        const storedTitle = titleMap.get(sessionId);
                        const pathParts = file.webkitRelativePath.split('/');
                        const workspaceHash = pathParts.find(part => part.length === 32 && /^[a-f0-9]+$/.test(part));
                        const workspaceName = workspaceHash ? workspaceMap.get(workspaceHash) : null;

                        const newChat = this.parseChatSession(chatData, file, storedTitle, workspaceName, workspaceHash);
                        if (!newChat) {
                            try { processingSkipReasons.push({ path: file.webkitRelativePath, reason: 'parseChatSession-returned-null' }); } catch (ee) {}
                        }
                        if (newChat) {
                            // mark that this fetch produced at least one valid chat
                            validChatsFound = true;
                            // success: clear any accumulated retry attempts for this path
                            try { this._fileRetryAttempts.delete(file.webkitRelativePath); } catch (e) {}
                            // Preserve original text content for JSON viewer
                            try { newChat.rawContent = file.content; } catch (e) { newChat.rawContent = null; }
                            chatFiles++;
                            const existing = existingById.get(newChat.id);
                            if (existing) {
                                // If message count increased, append only the new messages
                                if ((newChat.messages?.length || 0) > (existing.messages?.length || 0)) {
                                    const prevLen = existing.messages.length;
                                    const toAppend = newChat.messages.slice(prevLen);
                                    // Append only messages that are not duplicates of the previous message(s)
                                    for (const m of toAppend) {
                                        const last = existing.messages[existing.messages.length - 1];
                                        const lastContent = last ? String(last.content).trim() : null;
                                        const newContent = m ? String(m.content).trim() : null;
                                        const lastType = last ? last.type : null;
                                        const newType = m ? m.type : null;
                                        if (!last || lastType !== newType || lastContent !== newContent) {
                                            existing.messages.push(m);
                                        }
                                    }
                                    existing.timestamp = newChat.timestamp || existing.timestamp;
                                    existing.title = newChat.title || existing.title;
                                    existing.workspace = newChat.workspace || existing.workspace;

                                    // If the currently selected chat was updated, re-render viewer and preserve scroll
                                    if (selectedId === existing.id) {
                                        this.renderChatViewer();
                                        // restore scroll as close as possible
                                        await new Promise(resolve => setTimeout(resolve, 20));
                                        const newHeight = chatContentEl.scrollHeight || 0;
                                        const clientH = chatContentEl.clientHeight || 0;
                                        const desired = Math.min(selectedPrevScroll, Math.max(0, newHeight - clientH));
                                        chatContentEl.scrollTop = desired;
                                    }
                                    // message append may change recency/order or preview — mark listChanged
                                    listChanged = true;
                                } else {
                                    // No message change, but maybe title/workspace changed
                                    let changed = false;
                                    if (existing.title !== newChat.title) { existing.title = newChat.title; changed = true; }
                                    if (existing.workspace !== newChat.workspace) { existing.workspace = newChat.workspace; changed = true; }
                                    if (changed) {
                                        listChanged = true;
                                    }
                                }
                                } else {
                                    // New chat — add to list
                                    this.chats.push(newChat);
                                    listChanged = true;
                                    try { console.info('New chat added', { id: newChat.id, title: newChat.title }); } catch (e) {}
                                    try { this.appendWatcherLog({ level: 'info', text: `New chat added: ${newChat.id} ${String(newChat.title || '').substring(0,120)}` }); } catch (e) {}
                                }
                        }
                    } catch (e) {
                        try { processingSkipReasons.push({ path: file.webkitRelativePath, reason: 'processing-exception', error: String(e) }); } catch (ee) {}
                        // ignore other errors for robustness
                    }
                }
                else {
                    try { processingSkipReasons.push({ path: file.webkitRelativePath, reason: 'not-chatSessions-path' }); } catch (e) {}
                }

                if (processedFiles % 20 === 0) {
                    try { if (fileInfo) fileInfo.textContent = `Processed ${processedFiles}/${filesArray.length} files, found ${chatFiles} chats...`; } catch (e) {}
                    // Yield to the event loop more generously to keep UI responsive during heavy updates
                    await new Promise(resolve => setTimeout(resolve, 8));
                }
            }

            // record last processed time
            this._lastProcessAt = Date.now();

            // mark recently processed paths so we don't reprocess identical updates too soon
            try {
                for (const f of filesArray) {
                    try { this._recentlyProcessedPaths.set(f.webkitRelativePath, Date.now()); } catch (e) {}
                }
            } catch (e) {}

            // Sort chats and reapply filters only if the list changed (preserve scroll otherwise)
            // Preserve chat list scroll position across updates
            const chatListEl = document.getElementById('chatList');
            // Use captured values (from before we overwrote the DOM) when available
            const prevChatListScroll = (typeof capturedChatListScroll !== 'undefined' && capturedChatListScroll !== null) ? capturedChatListScroll : (chatListEl ? chatListEl.scrollTop : 0);
            const prevChatListScrollHeight = (typeof capturedChatListScrollHeight !== 'undefined' && capturedChatListScrollHeight !== null) ? capturedChatListScrollHeight : (chatListEl ? chatListEl.scrollHeight : 0);
            const prevChatListClientHeight = (typeof capturedChatListClientHeight !== 'undefined' && capturedChatListClientHeight !== null) ? capturedChatListClientHeight : (chatListEl ? chatListEl.clientHeight : 0);

            this.chats.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
            try {
                const finalCount = Array.isArray(this.chats) ? this.chats.length : 0;
                const added = finalCount - (__initialChatCount || 0);
                if (added > 0) {
                    try { console.info('handleServerFiles: chats added', { added, before: __initialChatCount, after: finalCount }); } catch (e) {}
                    try { this.appendWatcherLog({ level: 'info', text: `Added ${added} new chat(s) — total now ${finalCount}` }); } catch (e) {}
                    try { window.__lastHandleServerFilesSummary.added = added; } catch (e) {}
                }
            } catch (e) {}

            // If some files looked incomplete, attempt a limited retry to fetch them again shortly.
            try {
                if (retryCandidates && retryCandidates.size > 0) {
                    // only retry those still under the attempt cap
                    const retryList = Array.from(retryCandidates)
                        .filter(p => (this._fileRetryAttempts.get(p) || 0) < MAX_RETRY_ATTEMPTS)
                        .slice(0, 200);
                    try { console.info('Scheduling retry fetch for', retryList.length, 'candidate files'); } catch (e) {}
                    if (retryList.length > 0) {
                        // schedule a retry after a short delay so file writes can complete
                        setTimeout(() => {
                            try { this.loadChatSummaries && this.loadChatSummaries().catch(() => {}); } catch (e) { console.warn('Retry loadChatSummaries failed', e); }
                        }, 220);
                    }
                }
            } catch (e) {}
            // If we processed files but found no valid chats, avoid wiping the existing list.
            if (processedFiles > 0 && !validChatsFound && __initialChatCount > 0) {
                try { if (fileInfo) fileInfo.textContent = 'No valid chats found in this fetch; keeping previous chat list.'; } catch (e) {}
                try { console.warn('handleServerFiles: fetch returned no valid chats — preserving existing list'); } catch (e) {}
                listChanged = false;
            }

            if (listChanged) {
                // Provide preserved scroll values so renderChatList can use them immediately
                try { this._preservedChatListScroll = prevChatListScroll; } catch (e) {}
                try { this._preservedChatListScrollHeight = prevChatListScrollHeight; } catch (e) {}
                try { this._preservedChatListClientHeight = prevChatListClientHeight; } catch (e) {}

                this.filterChats(this.currentSearchTerm || '');
                // Ensure final restore in case rendering didn't honor the preserved value
                try { this.restoreChatListScroll(prevChatListScroll, prevChatListScrollHeight); } catch (e) {}
            } else {
                // nothing changed that affects the list - keep current rendering and just update counters
                this.updateChatCount();
                try { this._preservedChatListScroll = prevChatListScroll; } catch (e) {}
                try { this._preservedChatListScrollHeight = prevChatListScrollHeight; } catch (e) {}
                try { this._preservedChatListClientHeight = prevChatListClientHeight; } catch (e) {}
                try { this.restoreChatListScroll(prevChatListScroll, prevChatListScrollHeight); } catch (e) {}
            }
            // Guarantee at least one render if there are no chats so the UI shows the "no chats" state
            try {
                if (!Array.isArray(this.chats) || this.chats.length === 0) {
                    this.filteredChats = [];
                    try { this.renderChatList(); } catch (e) {}
                    try { this.updateChatCount(); } catch (e) {}
                }
            } catch (e) {}
            try { if (fileInfo) fileInfo.textContent = `✅ Loaded ${chatFiles} chat sessions from watcher`; } catch (e) {}
        } catch (error) {
            console.error('Error processing server files:', error);
            try { if (chatList) chatList.innerHTML = '<div class="loading">Error processing files from watcher.</div>'; } catch (e) {}
            try { if (fileInfo) fileInfo.textContent = '❌ Error processing files from watcher'; } catch (e) {}
        } finally {
            // Expose last run diagnostics for debugging in the browser console
            try { window.__lastWatcherSkipReasons = this._lastWatcherSkipReasons || []; } catch (e) {}
            try { window.__lastHandleServerFilesSummary = { chatFiles: chatFiles || 0, processedFiles: processedFiles || 0, incomingFiles: Array.isArray(filesArray) ? filesArray.length : 0 }; } catch (e) {}
            try {
                // Expose and log processing-time skip reasons collected during this run
                try { window.__lastProcessingSkipReasons = (typeof processingSkipReasons !== 'undefined') ? processingSkipReasons : []; } catch (e) { window.__lastProcessingSkipReasons = []; }
                try {
                    const prs = window.__lastProcessingSkipReasons || [];
                    const reasonCounts = prs.reduce((acc, it) => { acc[it.reason] = (acc[it.reason] || 0) + 1; return acc; }, {});
                    console.info('handleServerFiles summary', {
                        source: (typeof source !== 'undefined') ? source : null,
                        incoming: (Array.isArray(filesArray) ? filesArray.length : filesArray) || 0,
                        processedFiles: processedFiles || 0,
                        chatFiles: chatFiles || 0,
                        skipReasonCounts: reasonCounts,
                        sampleSkips: prs.slice(0, 12)
                    });
                } catch (e) {}
            } catch (e) {}
            try { if (loadButton) { loadButton.disabled = false; loadButton.textContent = 'Select Workspace Storage Folder'; } } catch (e) {}
            // Ensure the chat list isn't left showing the "Processing..." placeholder
            try {
                try { this.appendWatcherLog({ level: 'debug', text: 'handleServerFiles finalizing - forcing list render' }); } catch (e) {}
                this.filterChats(this.currentSearchTerm || '');
            } catch (e) {}
            // Mark the todo item completed
            try { window.__todoCompleted = true; } catch (e) {}
        }
    }
}

// Initialize the application
const chatReader = new GitHubCopilotChatReader();
// Add instruction for real implementation (verbose only)
// Removed demo-mode explanatory blob to reduce file size and tokens.

// Defensive bindings: ensure essential buttons work even if earlier bindEvents failed
window.addEventListener('load', () => {
    try {
        const loadBtn = document.getElementById('loadRealChatsBtn');
        if (loadBtn) loadBtn.addEventListener('click', () => chatReader.loadRealChats());
    } catch (e) {
        try { console.error('Defensive bindings failed', e); } catch (e2) {}
    }
});
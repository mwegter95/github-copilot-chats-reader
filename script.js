class GitHubCopilotChatReader {
    constructor() {
        this.chats = [];
        this.clientVerbose = false; // controlled by server watcher-config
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
        this.init();
    }

    async init() {
        // Mirror server verbosity to reduce console noise unless server asked for logs
        try { await this.fetchWatcherConfig(); } catch (e) {}
        // Load saved preferences (auto-detect setting, etc.)
        try { this.loadPreferences(); } catch (e) {}
        this.bindEvents();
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
                        try { await this.fetchWorkspaceFiles(undefined, 'auto-detect'); } catch (e) { /* ignore */ }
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

    bindEvents() {
        document.getElementById('loadRealChatsBtn').addEventListener('click', () => this.loadRealChats());
        document.getElementById('fileInput').addEventListener('change', (e) => this.handleFiles(e.target.files));
        document.getElementById('searchInput').addEventListener('input', (e) => this.filterChats(e.target.value));
        
        // Dedicated chat search events
        document.getElementById('chatSearchInput').addEventListener('input', (e) => this.performChatSearch(e.target.value));
        document.getElementById('chatSearchInput').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                if (e.shiftKey) {
                    this.goToPreviousResult();
                } else {
                    this.goToNextResult();
                }

                // Attempt automatic resolution: collect unique top-level segments and ask server to find workspaceStorage
                try {
                    const segments = Array.from(new Set(fileArray.map(f => (f.webkitRelativePath || '').split('/')[0]).filter(Boolean)));
                    if (segments.length > 0) {
                        fetch('http://localhost:3001/find-watch-path', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ segments })
                        }).then(async res => {
                            if (!res.ok) return;
                            const data = await res.json();
                            if (data.ok && data.path) {
                                fileInfo.textContent += ` — Watcher auto-set to ${data.path}`;
                            }
                        }).catch(() => {});
                    }
                } catch (e) {
                    // ignore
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
        } catch (e) {}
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
            inChatInput.addEventListener('input', (e) => this.performInChatSearch(e.target.value));
            inChatInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    if (e.shiftKey) {
                        this.goToPreviousResult();
                    } else {
                        this.goToNextResult();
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
                
                // Look for chat session JSON files
                if (file.name.match(/^[a-f0-9-]+\.json$/) && file.webkitRelativePath.includes('chatSessions')) {
                    try {
                        const content = await this.readFileAsText(file);
                        const chatData = JSON.parse(content);
                        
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
            
            this.chats = chatSessions.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
            this.filteredChats = [...this.chats];
            this.renderChatList();
            this.updateChatCount();
            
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

    parseChatSession(chatData, file, storedTitle = null, workspaceName = null, workspaceHash = null) {
        try {
            if (!chatData.requests || chatData.requests.length === 0) {
                return null;
            }
            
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
            
            // Get timestamp from the first request
            const timestamp = chatData.requests[0]?.timestamp || 
                            chatData.requests[0]?.createdAt || 
                            chatData.createdAt || 
                            new Date().toISOString();
            
            // Parse messages with better logic
            const messages = [];
            
            for (const request of chatData.requests) {
                // Handle user message - GitHub Copilot format: {text: "...", parts: [...]}
                if (request.message && request.message.text) {
                    const content = extractContent(request.message.text);
                    if (content) {
                        messages.push({
                            type: 'user',
                            content: content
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
                } else if (request.prompt) {
                    const content = extractContent(request.prompt);
                    if (content) {
                        messages.push({
                            type: 'user',
                            content: content
                        });
                    }
                }
                
                // Handle assistant message in same request
                if (request.message && request.message.role === 'assistant') {
                    const content = extractContent(request.message.content);
                    if (content) {
                        messages.push({
                            type: 'assistant',
                            content: content
                        });
                    }
                } else if (request.role === 'assistant') {
                    const content = extractContent(request.content) || extractContent(request);
                    if (content) {
                        messages.push({
                            type: 'assistant',
                            content: content
                        });
                    }
                }
                
                // Handle response array or object
                if (request.response) {
                    const responses = Array.isArray(request.response) ? request.response : [request.response];
                    let currentMessage = '';
                    const edits = [];
                    
                    for (const response of responses) {
                        // Handle different response kinds
                        if (response.kind === 'inlineReference' && response.inlineReference) {
                            // Add inline code reference
                            currentMessage += `\`${response.inlineReference.name}\``;
                        } else if (response.kind === 'codeblockUri' && response.uri) {
                            // Add file reference for edits
                            const fileName = response.uri.fsPath ? response.uri.fsPath.split('/').pop() : 'file';
                            currentMessage += `\n\n**Edited** ${fileName}`;
                        } else if (response.kind === 'textEditGroup') {
                            // Capture edit information for diff display
                            try {
                                const filePath = response.uri?.path || response.uri?.fsPath || '';
                                const fileName = filePath.split('/').pop() || filePath;
                                if (response.edits && Array.isArray(response.edits)) {
                                    for (const editPair of response.edits) {
                                        if (Array.isArray(editPair) && editPair.length > 0) {
                                            for (const edit of editPair) {
                                                if (edit.text && edit.range) {
                                                    edits.push({
                                                        file: fileName,
                                                        fullPath: filePath,
                                                        text: edit.text,
                                                        range: edit.range
                                                    });
                                                }
                                            }
                                        }
                                    }
                                }
                            } catch (e) {
                                // ignore parse errors
                            }
                            continue;
                        } else if (response.kind === 'toolInvocationSerialized' || response.kind === 'prepareToolInvocation') {
                            // Skip tool invocation metadata
                            continue;
                        } else if (response.value && typeof response.value === 'string') {
                            // Regular text content
                            currentMessage += response.value;
                        } else {
                            // Fallback to extractContent
                            const content = extractContent(response.message) || extractContent(response);
                            if (content) {
                                currentMessage += content;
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
                    if (currentMessage.trim()) {
                        const msg = {
                            type: 'assistant',
                            content: currentMessage.trim()
                        };
                        if (edits.length > 0) msg.edits = edits;
                        messages.push(msg);
                    }
                }
                
                // Check for toolCallRounds in result.metadata (newer format)
                if (request.result && request.result.metadata && request.result.metadata.toolCallRounds) {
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
            
            return {
                id: file.name.replace('.json', ''),
                title: title,
                timestamp: timestamp,
                workspace: finalWorkspaceName,
                workspaceHash: finalWorkspaceHash,
                folderName: workspaceStorageFolder,
                filePath: file.webkitRelativePath,
                messages: messages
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

    filterChats(searchTerm) {
        this.currentSearchTerm = searchTerm;
        const isRegexMode = this.searchMode === 'regex';
        const regex = isRegexMode ? new RegExp(searchTerm, 'i') : null;

        this.filteredChats = this.chats.filter(chat => {
            const content = chat.messages.map(msg => msg.content).join(' ');
            return isRegexMode ? regex.test(content) : content.toLowerCase().includes(searchTerm.toLowerCase());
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
            const date = new Date(chat.timestamp).toLocaleDateString('en-US', {
                year: 'numeric',
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });

            return `
                <div class="chat-item ${chat.id === this.selectedChat?.id ? 'selected' : ''}" 
                     onclick="chatReader.selectChat('${chat.id}')">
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

    selectChat(chatId) {
        this.selectedChat = this.chats.find(chat => chat.id === chatId);
        
        if (this.selectedChat) {
            this.renderChatViewer();
            this.renderChatList(); // Re-render to update selection
            
            // Clear any existing search state to prevent bugs
            this.clearAllSearches();
            
            // Show the dedicated chat search box
            document.getElementById('chatSearchBox').style.display = 'flex';
            
            // If there's a current global search term, put it in the chat search
            const globalSearchTerm = document.getElementById('searchInput').value.trim();
            if (globalSearchTerm) {
                document.getElementById('chatSearchInput').value = globalSearchTerm;
                this.performChatSearch(globalSearchTerm);
            }

            // On small screens, close the nav drawer after selecting a chat
            try {
                if (window.innerWidth && window.innerWidth < 900) {
                    document.body.classList.remove('nav-open');
                }
            } catch (e) {}
        }
    }

    renderChatViewer() {
        const chat = this.selectedChat;
        
        document.getElementById('chatTitle').textContent = chat.title;
        
        const date = new Date(chat.timestamp).toLocaleDateString('en-US', {
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
        
        document.getElementById('chatDate').textContent = date;
        document.getElementById('chatWorkspace').textContent = `Workspace: ${chat.workspace}`;
        
        // Display the workspaceStorage folder name
        const folderElement = document.getElementById('chatFolder');
        if (chat.folderName) {
            folderElement.textContent = `Storage Folder: ${chat.folderName}`;
            folderElement.style.display = 'block';
        } else {
            folderElement.style.display = 'none';
        }
        
        const chatContent = document.getElementById('chatContent');
        chatContent.innerHTML = chat.messages.map(message => {
            const role = message.type === 'user' ? 'user' : 'assistant';
            const roleLabel = message.type === 'user' ? 'You' : 'GitHub Copilot';
            
            return `
                <div class="message ${role}">
                    <div class="message-header">${roleLabel}</div>
                    <div class="message-content">${this.formatMessageContent(message.content, message.edits)}</div>
                </div>
            `;
        }).join('');
    }

    formatMessageContent(content, edits) {
        // Basic markdown-like formatting for code blocks
        content = this.escapeHtml(content);
        
        // Format code blocks (detect diff syntax)
        content = content.replace(/```(\w+)?\n([\s\S]*?)```/g, (match, lang, code) => {
            if (lang === 'diff' || this.looksLikeDiff(code)) {
                return this.renderDiffBlock(code.trim(), lang);
            }
            return `<pre><code class="language-${lang || 'text'}">${code.trim()}</code></pre>`;
        });
        
        // Format inline code
        content = content.replace(/`([^`]+)`/g, '<code>$1</code>');
        
        // Format line breaks
        content = content.replace(/\n/g, '<br>');
        
        // Append edit diffs if present
        if (edits && Array.isArray(edits) && edits.length > 0) {
            content += this.renderEdits(edits);
        }
        
        return content;
    }

    looksLikeDiff(code) {
        // Heuristic: check if code has lines starting with +, -, or @@
        const lines = code.split('\n');
        let diffLikeLines = 0;
        for (const line of lines.slice(0, 20)) {
            if (/^[+\-@]/.test(line.trim())) diffLikeLines++;
        }
        return diffLikeLines > 2;
    }

    renderDiffBlock(code, lang) {
        const lines = code.split('\n');
        const diffLines = lines.map(line => {
            let cls = 'diff-line';
            if (line.startsWith('+')) cls += ' diff-add';
            else if (line.startsWith('-')) cls += ' diff-remove';
            else if (line.startsWith('@@')) cls += ' diff-header';
            return `<div class="${cls}">${this.escapeHtml(line)}</div>`;
        }).join('');
        return `<div class="diff-viewer"><div class="diff-lang-label">${lang || 'diff'}</div><div class="diff-content">${diffLines}</div></div>`;
    }

    renderEdits(edits) {
        let html = '<div class="edits-section">';
        const fileGroups = {};
        for (const edit of edits) {
            if (!fileGroups[edit.file]) fileGroups[edit.file] = [];
            fileGroups[edit.file].push(edit);
        }
        for (const [fileName, fileEdits] of Object.entries(fileGroups)) {
            html += `<div class="edit-group"><div class="edit-file-header">📝 Edited: ${this.escapeHtml(fileName)}</div>`;
            
            // Merge and render edits
            const mergedEdits = this.mergeConsecutiveEdits(fileEdits);
            for (const edit of mergedEdits) {
                html += this.renderSingleEdit(edit);
            }
            html += '</div>';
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

    parseEditLines(edit) {
        const lines = edit.text.split('\n');
        const startLine = edit.range?.startLineNumber || 1;
        return lines.map((content, idx) => ({
            number: startLine + idx,
            content: content,
            type: 'added' // Default to added, could detect removals if we had old content
        }));
    }

    renderSingleEdit(edit) {
        if (!edit.lines || edit.lines.length === 0) return '';
        
        let html = '<div class="edit-block"><div class="edit-lines">';
        for (const line of edit.lines) {
            const lineClass = line.type === 'added' ? 'edit-line-added' : 'edit-line-removed';
            html += `<div class="edit-line ${lineClass}">`;
            html += `<span class="edit-line-number">${line.number}</span>`;
            html += `<span class="edit-line-content">${this.escapeHtml(line.content)}</span>`;
            html += '</div>';
        }
        html += '</div></div>';
        return html;
    }

    updateChatCount() {
        const count = this.filteredChats.length;
        document.getElementById('chatCount').textContent = 
            `${count} chat${count !== 1 ? 's' : ''} found`;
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
            this.currentSearchTerm = searchTerm.trim();
            this.clearSearchHighlights();
            this.searchResults = [];
            this.currentSearchIndex = -1;

            if (!this.currentSearchTerm || !this.selectedChat) {
                this.updateChatSearchCounter();
                return;
            }

            let regex;
            let pattern = this.currentSearchTerm;
            
            if (this.searchMode === 'regex') {
                // Regex mode - use pattern as-is
                try {
                    regex = new RegExp(pattern, 'gi');
                } catch (e) {
                    console.error('Invalid regex:', e);
                    alert('Invalid regex pattern: ' + e.message);
                    this.updateChatSearchCounter();
                    return;
                }
            } else {
                // Plain text search - escape special regex characters
                const escapedPattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                regex = new RegExp(escapedPattern, 'gi');
            }

            this.highlightSearchTerms(regex);
            this.updateChatSearchCounter();

            // Go to first result if any found
            if (this.searchResults.length > 0) {
                this.currentSearchIndex = 0;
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
        if (this.searchResults.length === 0) {
            counter.textContent = this.currentSearchTerm ? 'No results' : '';
        } else {
            counter.textContent = `${this.currentSearchIndex + 1} of ${this.searchResults.length}`;
        }

        // Update button states
        const prevBtn = document.getElementById('chatSearchPrev');
        const nextBtn = document.getElementById('chatSearchNext');
        prevBtn.disabled = this.searchResults.length === 0;
        nextBtn.disabled = this.searchResults.length === 0;
    }

    highlightSearchTerms(regex) {
        const chatContent = document.getElementById('chatContent');

        // Clear any existing highlights first
        this.clearSearchHighlights();

        if (!regex) {
            return;
        }

        // Create a new TreeWalker to find text nodes
        const walker = document.createTreeWalker(
            chatContent,
            NodeFilter.SHOW_TEXT,
            {
                acceptNode: function(node) {
                    // Skip nodes that are already inside highlight spans
                    if (node.parentElement && node.parentElement.classList.contains('search-highlight')) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    // Reset regex lastIndex before testing (important for global flag)
                    regex.lastIndex = 0;
                    // Only accept text nodes that match the regex
                    if (node.nodeValue && regex.test(node.nodeValue)) {
                        return NodeFilter.FILTER_ACCEPT;
                    }
                    return NodeFilter.FILTER_REJECT;
                }
            },
            false
        );

        const textNodes = [];
        let node;
        while (node = walker.nextNode()) {
            textNodes.push(node);
        }

        // Process each text node that matches the regex
        textNodes.forEach(textNode => {
            const parent = textNode.parentNode;
            const text = textNode.nodeValue;
            const fragment = document.createDocumentFragment();

            let lastIndex = 0;
            let match;
            let matchCount = 0;
            const MAX_MATCHES_PER_NODE = 100; // Prevent infinite loops

            // Reset regex before starting
            regex.lastIndex = 0;

            while ((match = regex.exec(text)) !== null && matchCount < MAX_MATCHES_PER_NODE) {
                matchCount++;
                
                // Prevent infinite loop on zero-width matches
                if (match.index === regex.lastIndex) {
                    regex.lastIndex++;
                    continue;
                }

                // Add text before match
                if (match.index > lastIndex) {
                    fragment.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
                }

                // Add highlighted match
                const mark = document.createElement('span');
                mark.className = 'search-highlight';
                mark.textContent = match[0];
                fragment.appendChild(mark);

                lastIndex = match.index + match[0].length;
            }

            // Add remaining text
            if (lastIndex < text.length) {
                fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
            }

            // Only replace if we actually found matches
            if (fragment.childNodes.length > 0) {
                parent.replaceChild(fragment, textNode);
            }
        });

        // Collect all highlighted elements after highlighting
        this.searchResults = Array.from(chatContent.querySelectorAll('.search-highlight'));

        this.logVerbose(`Found ${this.searchResults.length} search results for pattern: ${regex}`);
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

            let regex;
            let pattern = this.currentSearchTerm;
            
            if (this.overlaySearchMode === 'regex') {
                // Regex mode - use pattern as-is
                try {
                    regex = new RegExp(pattern, 'gi');
                } catch (e) {
                    console.error('Invalid regex:', e);
                    alert('Invalid regex pattern: ' + e.message);
                    this.updateSearchCounter();
                    return;
                }
            } else {
                // Plain text search - escape special regex characters
                const escapedPattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                regex = new RegExp(escapedPattern, 'gi');
            }

            this.highlightSearchTerms(regex);
            this.updateSearchCounter();

            // Go to first result if any found
            if (this.searchResults.length > 0) {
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
        highlights.forEach(highlight => {
            const parent = highlight.parentNode;
            if (parent) {
                // Replace the highlight with its text content
                const textNode = document.createTextNode(highlight.textContent);
                parent.replaceChild(textNode, highlight);
            }
        });
        
        // Normalize text nodes to merge adjacent ones
        this.normalizeTextNodes(chatContent);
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

    updateCurrentHighlight() {
        // Remove current class from all highlights
        this.searchResults.forEach(result => {
            if (result && result.classList) {
                result.classList.remove('current');
            }
        });
        
        if (this.currentSearchIndex >= 0 && this.currentSearchIndex < this.searchResults.length) {
            const currentResult = this.searchResults[this.currentSearchIndex];
            if (currentResult && currentResult.classList) {
                currentResult.classList.add('current');
                
                // Scroll to the current result with better positioning
                currentResult.scrollIntoView({
                    behavior: 'smooth',
                    block: 'center',
                    inline: 'nearest'
                });
                
                this.logVerbose(`Scrolled to result ${this.currentSearchIndex + 1} of ${this.searchResults.length}`);
            }
        }
    }

    updateSearchCounter() {
        const counter = document.getElementById('searchCounter');
        if (this.searchResults.length === 0) {
            counter.textContent = '0/0';
        } else {
            counter.textContent = `${this.currentSearchIndex + 1}/${this.searchResults.length}`;
        }

        // Update button states
        const prevBtn = document.getElementById('prevResult');
        const nextBtn = document.getElementById('nextResult');
        prevBtn.disabled = this.searchResults.length === 0;
        nextBtn.disabled = this.searchResults.length === 0;
    }

    goToNextResult() {
        if (this.searchResults.length === 0) return;
        
        this.currentSearchIndex = (this.currentSearchIndex + 1) % this.searchResults.length;
        this.logVerbose(`Going to next result: ${this.currentSearchIndex + 1} of ${this.searchResults.length}`);
        this.updateCurrentHighlight();
        this.updateChatSearchCounter();
        this.updateSearchCounter(); // Update overlay counter if visible
    }

    goToPreviousResult() {
        if (this.searchResults.length === 0) return;
        
        this.currentSearchIndex = this.currentSearchIndex <= 0 
            ? this.searchResults.length - 1 
            : this.currentSearchIndex - 1;
        this.logVerbose(`Going to previous result: ${this.currentSearchIndex + 1} of ${this.searchResults.length}`);
        this.updateCurrentHighlight();
        this.updateChatSearchCounter();
        this.updateSearchCounter(); // Update overlay counter if visible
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
                    // request initial file list
                    this.fetchWorkspaceFiles(undefined, 'ws-open');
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

                        if (msg.type === 'changed' || msg.type === 'ready') {
                            // If the server reports a single changed path, fetch it immediately for low latency.
                            if (msg.paths && Array.isArray(msg.paths) && msg.paths.length === 1) {
                                try {
                                    this.fetchWorkspaceFiles(msg.paths, 'ws-immediate');
                                } catch (e) { console.warn('Immediate fetch failed', e); }
                                return;
                            }

                                        // debounce fetches to coalesce rapid events
                                        if (this.watcherDebounceTimer) clearTimeout(this.watcherDebounceTimer);
                                        // capture message for the delayed callback to avoid closure/timing confusion
                                        const capturedMsg = msg;
                                        this.watcherDebounceTimer = setTimeout(() => {
                                            if (capturedMsg.paths && Array.isArray(capturedMsg.paths) && capturedMsg.paths.length > 0) {
                                                // Fetch only the changed files
                                                this.fetchWorkspaceFiles(capturedMsg.paths, 'ws-debounced');
                                            } else {
                                                this.fetchWorkspaceFiles(undefined, 'ws-debounced-full');
                                            }
                                            this.watcherDebounceTimer = null;
                                        }, 50); // shorter debounce for snappier reaction to watcher events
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
            if ((!paths || !Array.isArray(paths) || paths.length === 0) && (nowReq - (this._lastFetchRequestedAt || 0) < this._processDebounceMs)) {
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

            let url = 'http://localhost:3001/workspace-files';
            if (paths && Array.isArray(paths) && paths.length > 0) {
                // Encode paths as JSON to support commas in names
                const encoded = encodeURIComponent(JSON.stringify(paths));
                url += `?paths=${encoded}`;
            }
            try { console.debug('Requesting workspace-files url:', url, 'source=', source); } catch (e) {}
            try { this.appendWatcherLog({ level: 'debug', text: `Requesting workspace-files (${source}): ${paths ? paths.length + ' path(s)' : 'all'}` }); } catch (e) {}
            const res = await fetch(url);
            if (!res.ok) throw new Error('Failed to fetch workspace files');
            const files = await res.json();
            try { console.debug('workspace-files response count:', Array.isArray(files) ? files.length : '!=array', 'source=', source); } catch (e) {}
            try { this.appendWatcherLog({ level: 'info', text: `Fetched ${Array.isArray(files) ? files.length : '?'} file(s) from watcher server for ${paths ? paths.length : 'all'} path(s) [source: ${source}]` }); } catch (e) {}
            this.logStatus(`Fetched ${files.length} file(s) from watcher server for ${paths ? paths.length : 'all'} path(s) [source: ${source}]`);
            await this.handleServerFiles(files, source);
        } catch (e) {
            console.warn('Could not fetch workspace files from watcher server:', e.message);
        }
    }
    // Process files supplied by the watcher server (array of {webkitRelativePath, name, content})
    async handleServerFiles(filesArray, source = 'unknown') {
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

        // Defensive UI updates: only touch DOM if elements exist to avoid throwing
        try { if (loadButton) { loadButton.disabled = true; loadButton.textContent = 'Processing...'; } } catch (e) {}
        try { if (chatList) chatList.innerHTML = '<div class="loading"><div class="spinner"></div>Processing workspace storage...</div>'; } catch (e) {}

        try {
            const now = Date.now();
            try { this.appendWatcherLog({ level: 'info', text: `handleServerFiles invoked — incoming files: ${Array.isArray(filesArray) ? filesArray.length : 0} [source: ${source}]` }); } catch (e) {}

            // quick rate-limit: avoid processing too frequently, but allow small incremental or immediate fetches
            if (now - this._lastProcessAt < this._processDebounceMs) {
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

            // If the change batch contains only editing-session state updates, skip (they are noisy)
            const hasChatSessions = Array.isArray(filesArray) && filesArray.some(f => String(f.webkitRelativePath || '').includes('/chatSessions/'));
            if (!hasChatSessions) {
                if (fileInfo) fileInfo.textContent = 'No chatSessions changes — skipping';
                console.debug('Skipping batch: no /chatSessions/ paths present');
                try { this.appendWatcherLog({ level: 'info', text: 'Skipping batch: no /chatSessions/ paths present' }); } catch (e) {}
                try { if (loadButton) { loadButton.disabled = false; loadButton.textContent = 'Select Workspace Storage Folder'; } } catch (e) {}
                this._lastProcessAt = now;
                return;
            }

            // Filter out files whose content hasn't changed since last seen to reduce noise
            if (Array.isArray(filesArray) && filesArray.length > 0) {
                const filtered = [];
                for (const f of filesArray) {
                    try {
                        const key = f.webkitRelativePath;
                        const prev = this.fileContentMap.get(key);
                        const recentTs = this._recentlyProcessedPaths.get(key) || 0;
                        // If we've processed this path recently and content hasn't changed, skip it
                        if (prev === f.content && (now - recentTs) < this._processDebounceMs) {
                            continue;
                        }
                        filtered.push(f);
                        this.fileContentMap.set(key, f.content);
                        // Mark this path as recently processed immediately so concurrent runs won't reprocess it
                        try { this._recentlyProcessedPaths.set(key, now); } catch (e) {}
                    } catch (e) {
                        filtered.push(f);
                    }
                }
                // replace filesArray with the filtered set for processing
                filesArray = filtered;
            }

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
                if (file.name.match(/^[a-f0-9-]+\.json$/) && file.webkitRelativePath.includes('chatSessions')) {
                    try {
                        const chatData = JSON.parse(file.content);
                        if (chatData.requests && chatData.requests.length > 0) {
                            const sessionId = file.name.replace('.json', '');
                            const storedTitle = titleMap.get(sessionId);
                            const pathParts = file.webkitRelativePath.split('/');
                            const workspaceHash = pathParts.find(part => part.length === 32 && /^[a-f0-9]+$/.test(part));
                            const workspaceName = workspaceHash ? workspaceMap.get(workspaceHash) : null;

                            const newChat = this.parseChatSession(chatData, file, storedTitle, workspaceName, workspaceHash);
                            if (newChat) {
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
                                            } else {
                                                // skip duplicate message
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
                                }
                            }
                        }
                    } catch (e) {
                        // ignore
                    }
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
            try { if (fileInfo) fileInfo.textContent = `✅ Loaded ${chatFiles} chat sessions from watcher`; } catch (e) {}
        } catch (error) {
            console.error('Error processing server files:', error);
            try { if (chatList) chatList.innerHTML = '<div class="loading">Error processing files from watcher.</div>'; } catch (e) {}
            try { if (fileInfo) fileInfo.textContent = '❌ Error processing files from watcher'; } catch (e) {}
        } finally {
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
chatReader.logVerbose(`GitHub Copilot Chat Reader - Demo Mode

This is currently running in demo mode with mock data.

To implement the real functionality, you would need to:

1. Use Electron or a similar framework to access the file system
2. Scan the VS Code workspace storage directory:
    ~/Library/Application Support/Code/User/workspaceStorage/
3. Look for folders containing 'chatSessions' subdirectories
4. Parse the JSON files in those directories
5. Extract workspace information from workspace.json files

The basic structure is ready - you just need to replace the
scanWorkspaceStorage() method with actual file system access.
`);

// Defensive bindings: ensure essential buttons work even if earlier bindEvents failed
window.addEventListener('load', () => {
    try {
        const loadBtn = document.getElementById('loadRealChatsBtn');
        if (loadBtn) loadBtn.addEventListener('click', () => chatReader.loadRealChats());
    } catch (e) {
        try { console.error('Defensive bindings failed', e); } catch (e2) {}
    }
});
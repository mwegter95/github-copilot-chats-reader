const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const { spawn } = require('child_process');

let mainWindow = null;
let watcherProc = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  const indexPath = path.join(__dirname, '..', 'index.html');
  mainWindow.loadFile(indexPath);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function startWatcher() {
  try {
    const watcherPath = path.join(__dirname, '..', 'tools', 'watch-server.js');
    watcherProc = spawn(process.execPath, [watcherPath], {
      env: Object.assign({}, process.env),
      stdio: ['ignore', 'pipe', 'pipe']
    });

    watcherProc.stdout.on('data', (d) => {
      const s = String(d).trim();
      console.log('[watcher]', s);
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('watcher-log', { level: 'info', text: s });
      }
    });
    watcherProc.stderr.on('data', (d) => {
      const s = String(d).trim();
      console.error('[watcher]', s);
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('watcher-log', { level: 'error', text: s });
      }
    });

    watcherProc.on('exit', (code, signal) => {
      console.log(`watcher exited ${code || signal}`);
      watcherProc = null;
    });
  } catch (e) {
    console.error('Failed to spawn watcher', e);
  }
}

app.on('ready', () => {
  createWindow();
  startWatcher();
});

app.on('window-all-closed', () => {
  // Quit the app on macOS only when the user explicitly quits
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (watcherProc && !watcherProc.killed) {
    try { watcherProc.kill(); } catch (e) {}
  }
});

app.on('activate', () => {
  if (mainWindow === null) createWindow();
});

ipcMain.handle('show-open-dialog', async (evt, opts) => {
  const result = await dialog.showOpenDialog(mainWindow, opts);
  return result;
});

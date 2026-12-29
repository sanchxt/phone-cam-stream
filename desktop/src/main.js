'use strict';

const { app, BrowserWindow, Menu, ClipboardItem, Tray, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, shell, session, nativeImage, nativeTheme } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { autoUpdater } = require('electron-updater');
const QRCode = require('qrcode');

const DEFAULT_SERVER = 'https://cam.eravue.com';
const SERVER_OVERRIDE = process.env.PCS_SERVER;
// Set for a test copy running beside the real app: it uses this pipe and leaves the virtual camera alone (see preload.js).
const TEST_COPY = Boolean(process.env.PCS_PIPE);
const DEFAULTS = {
  server: DEFAULT_SERVER,
  room: null,
  source: 'phone',
  second: '',
  secondRoom: null,
  secondLayout: 'corner',
  secondSwapped: false,
  secondRotate: 0,
  secondSound: true,
  autoFrame: false,
  straighten: 0,
  deskRotate: 0,
  deskStyle: '',
  showCorner: true,
  upright: false,
  tagOn: false,
  tagName: '',
  tagTitle: '',
  recordMic: 'auto',
  presets: [],
  hotkeys: true,
  checkUpdates: true,
  skippedVersion: '',
  fill: false,
  mirror: false,
  rotate: 0,
  zoom: 1,
  panX: 0,
  panY: 0,
  sharpen: 0,
  background: 'none',
  blurAmount: 50,
  backdropColors: ['#1a1b3a', '#50407a', '#e9a58b'],
  backdropMotion: 50,
  backdropSize: 50,
  backdropGrain: 20,
  look: 'none',
  brightness: 0,
  contrast: 0,
  saturation: 0,
  warmth: 0,
  tint: 0,
  phoneMicOn: true,
  phoneAudioOut: '',
  phoneAudioDelay: 0,
  micDelayOn: false,
  micIn: 'default',
  micOut: '',
  micDelay: 120,
  closeToTray: true,
  launchAtLogin: false,
  appearance: 'system',
  accent: '',
  pane: 'picture',
};
// The window draws its own top strip, so the buttons Windows adds to it take the interface's colors (see style.css).
const FRAME = {
  light: { stage: '#f0efec', panel: '#f9f8f6', ink: '#1c1b19' },
  dark: { stage: '#141312', panel: '#1b1a19', ink: '#ecebe7' },
};

// Installed outside the system drive: keep settings and cache beside the app instead of in the user profile.
function useLocalDataFolder() {
  if (!app.isPackaged) return;
  const installDir = path.dirname(process.execPath);
  const systemRoot = path.parse(process.env.SystemRoot || 'C:\\Windows').root;
  if (path.parse(installDir).root.toLowerCase() === systemRoot.toLowerCase()) return;
  const data = path.join(installDir, 'data');
  try {
    fs.mkdirSync(data, { recursive: true });
    const probe = path.join(data, '.write-test');
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    app.setPath('userData', data);
  } catch {}
}
useLocalDataFolder();

const resources = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
const hostPath = app.isPackaged
  ? path.join(resources, 'vcam', 'phone-cam-host.exe')
  : path.join(__dirname, '..', '..', 'vcam', 'out', 'phone-cam-host.exe');
// VB-Audio's virtual audio cable, shipped as they publish it, for the microphone features.
const cableSetup = path.join(resources, app.isPackaged ? 'vbcable' : path.join('vendor', 'vbcable'), 'VBCABLE_Setup_x64.exe');
const trayIcon = app.isPackaged ? path.join(resources, 'tray.png') : path.join(__dirname, '..', 'build', 'tray.png');
const settingsFile = path.join(app.getPath('userData'), 'settings.json');

let settings = { ...DEFAULTS };
let window = null;
let tray = null;
let host = null;
let quitting = false;
let saveTimer = null;
let pickedWindow = null;
let covered = false;
let updateReady = '';
let lastFile = '';
let camera = { state: 'starting', detail: '' };

function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    // Background blur used to be a switch of its own.
    if (saved.blur && !saved.background) saved.background = 'blur';
    delete saved.blur;
    // The phone's mic used to be switched off by choosing no output. Now it has its own switch, and no choice means the virtual cable.
    if (saved.phoneAudioOut === 'off') saved.phoneAudioOut = '';
    settings = { ...DEFAULTS, ...saved };
  } catch {}
}

function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  } catch {}
}

// Sliders report every step while they are dragged, so wait for them to settle before writing the file.
function saveSettingsSoon() {
  saveTimer ||= setTimeout(saveSettings, 400);
}

function isVisible() {
  return Boolean(window && window.isVisible() && !window.isMinimized());
}

function setCamera(state, detail = '') {
  camera = { state, detail };
  window?.webContents.send('camera', camera);
}

function startCamera() {
  if (TEST_COPY) return setCamera('ready');
  if (!fs.existsSync(hostPath)) return setCamera('error', 'The virtual camera files are missing. Reinstall the app.');

  host = spawn(hostPath, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  host.stdout.on('data', (data) => {
    const line = data.toString().trim();
    if (line === 'ready') setCamera('ready');
    else if (line.startsWith('error')) {
      const code = line.split(' ')[1];
      setCamera(
        'error',
        code === '0x80040154'
          ? 'The virtual camera is not registered. Reinstall the app.'
          : `Windows could not start the virtual camera (${code}). It needs Windows 11.`
      );
    }
  });
  host.on('error', () => setCamera('error', 'The virtual camera helper could not be started.'));
  host.on('exit', () => {
    host = null;
    if (!quitting && camera.state === 'ready') setCamera('error', 'The virtual camera stopped unexpectedly. Restart the app.');
  });
}

// Every open window except this one, for choosing which to show on the phone. Minimized windows have no picture to list.
async function listWindows() {
  const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 320, height: 180 } });
  const own = window?.getMediaSourceId();
  return sources
    .filter((source) => source.id !== own && source.name && !source.thumbnail.isEmpty())
    .map((source) => ({ id: source.id, name: source.name, thumbnail: source.thumbnail.toDataURL() }));
}

// A new, dated file in the user's Videos or Pictures folder.
function newFile(kind, extension) {
  const folder = path.join(app.getPath(kind === 'photo' ? 'pictures' : 'videos'), 'Phone Cam Stream');
  fs.mkdirSync(folder, { recursive: true });
  const now = new Date();
  const local = new Date(now - now.getTimezoneOffset() * 60000).toISOString();
  return path.join(folder, `${local.slice(0, 10)} ${local.slice(11, 23).replace(/[:.]/g, '-')}.${extension}`);
}

// The user's own backdrop is copied beside the settings, so moving or deleting the original does not lose it.
const backdropFile = path.join(app.getPath('userData'), 'backdrop-image');

async function chooseBackdrop() {
  const { filePaths } = await dialog.showOpenDialog(window, {
    title: 'Choose a background picture',
    properties: ['openFile'],
    filters: [{ name: 'Pictures', extensions: ['jpg', 'jpeg', 'png', 'webp', 'avif', 'bmp', 'gif'] }],
  });
  return filePaths[0] ? fs.promises.readFile(filePaths[0]) : null;
}

function frame() {
  return nativeTheme.shouldUseDarkColors ? FRAME.dark : FRAME.light;
}

function applyAppearance() {
  nativeTheme.themeSource = ['light', 'dark'].includes(settings.appearance) ? settings.appearance : 'system';
}

function paintFrame() {
  if (!window) return;
  window.setTitleBarOverlay({ color: frame().panel, symbolColor: frame().ink });
  window.setBackgroundColor(frame().stage);
}

function showWindow() {
  if (!window) return createWindow();
  window.show();
  window.focus();
}

function createWindow() {
  window = new BrowserWindow({
    width: 1120,
    height: 720,
    minWidth: 940,
    minHeight: 640,
    show: !process.argv.includes('--hidden'),
    backgroundColor: frame().stage,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: frame().panel, symbolColor: frame().ink, height: 40 },
    autoHideMenuBar: true,
    icon: trayIcon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  window.removeMenu();
  window.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.on('close', (event) => {
    if (quitting || !settings.closeToTray) return;
    event.preventDefault();
    window.hide();
  });
  window.on('closed', () => (window = null));
  for (const change of ['show', 'hide', 'minimize', 'restore']) {
    window.on(change, () => window?.webContents.send('visible', isVisible()));
  }
}

// Shortcuts that work from any app. Returns the ones another program already owns.
function setHotkeys() {
  globalShortcut.unregisterAll();
  if (!settings.hotkeys) return [];
  const keys = { C: 'cover', S: 'show', R: 'record', P: 'photo' };
  for (let number = 1; number <= 9; number++) keys[number] = `preset${number}`;
  return Object.keys(keys).filter((key) => {
    try {
      return !globalShortcut.register(`Control+Alt+Shift+${key}`, () => window?.webContents.send('action', keys[key]));
    } catch {
      return true;
    }
  });
}

function showTray() {
  tray?.setToolTip(covered ? 'Phone Cam Stream (camera covered)' : 'Phone Cam Stream');
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Phone Cam Stream', click: showWindow },
      { label: 'Cover camera', type: 'checkbox', checked: covered, click: () => window?.webContents.send('action', 'cover') },
      ...(updateReady && updateReady !== settings.skippedVersion ? [{ label: `Version ${updateReady} is ready`, click: showWindow }] : []),
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ])
  );
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(trayIcon).resize({ width: 16, height: 16 }));
  showTray();
  tray.on('click', showWindow);
}

// New versions come from the project's GitHub releases. The interface decides when to download and when to install.
function setUpdates() {
  autoUpdater.logger = null;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  let found = '';

  // Just updated: the download has done its job. The installer may still be closing, so keep trying for a while.
  if (process.argv.includes('--updated') && process.env.LOCALAPPDATA) {
    fs.rm(path.join(process.env.LOCALAPPDATA, `${require('../package.json').name}-updater`, 'pending'), { recursive: true, force: true, maxRetries: 8, retryDelay: 500 }, () => {});
  }

  // Resolves to the newer version, or to nothing when this is the latest or the app runs from source.
  ipcMain.handle('update:check', async () => {
    const result = await autoUpdater.checkForUpdates();
    return (found = result?.isUpdateAvailable ? result.updateInfo.version : '');
  });
  ipcMain.handle('update:download', async () => {
    await autoUpdater.downloadUpdate();
    updateReady = found;
    showTray();
  });
  ipcMain.on('update:install', () => autoUpdater.quitAndInstall(true, true));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    loadSettings();
    applyAppearance();
    nativeTheme.on('updated', paintFrame);
    app.setAppUserModelId('com.sanchxt.phonecamstream');

    const allowed = ['media', 'speaker-selection', 'mediaKeySystem', 'display-capture'];
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(allowed.includes(permission)));
    session.defaultSession.setPermissionCheckHandler((_contents, permission) => allowed.includes(permission));

    // Only a window just chosen in the app can be captured, and each choice counts once.
    session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
      const video = pickedWindow;
      pickedWindow = null;
      callback(video ? { video } : {});
    });
    ipcMain.handle('windows:list', listWindows);
    ipcMain.handle('windows:pick', (_event, { id, name }) => {
      pickedWindow = { id: String(id), name: String(name) };
    });

    ipcMain.on('settings:get', (event) => (event.returnValue = { ...settings, server: SERVER_OVERRIDE || settings.server }));
    ipcMain.on('settings:set', (_event, patch) => {
      for (const key of Object.keys(patch)) {
        if (key in DEFAULTS && !(key === 'server' && SERVER_OVERRIDE)) settings[key] = patch[key];
      }
      saveSettingsSoon();
      if ('appearance' in patch) applyAppearance();
      if ('skippedVersion' in patch) showTray();
      if ('launchAtLogin' in patch) {
        app.setLoginItemSettings({ openAtLogin: Boolean(settings.launchAtLogin), args: ['--hidden'] });
      }
    });
    ipcMain.handle('hotkeys:set', setHotkeys);
    ipcMain.on('covered', (_event, on) => {
      covered = Boolean(on);
      showTray();
    });
    ipcMain.handle('camera:get', () => camera);
    ipcMain.handle('visible', isVisible);
    ipcMain.handle('qr', (_event, text) => QRCode.toDataURL(String(text), { margin: 1, width: 440, errorCorrectionLevel: 'M' }));
    ipcMain.handle('video:new', (_event, extension) => (lastFile = newFile('video', extension === 'mp4' ? 'mp4' : 'webm')));
    ipcMain.handle('photo:save', async (_event, bytes) => {
      const file = newFile('photo', 'png');
      await fs.promises.writeFile(file, bytes);
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })]);
      lastFile = file;
    });
    ipcMain.on('file:show', () => lastFile && shell.showItemInFolder(lastFile));
    ipcMain.handle('backdrop:choose', chooseBackdrop);
    ipcMain.handle('backdrop:keep', (_event, bytes) => fs.promises.writeFile(backdropFile, bytes));
    ipcMain.handle('backdrop:get', () => fs.promises.readFile(backdropFile).catch(() => null));
    ipcMain.handle('version', () => app.getVersion());
    // Its setup asks for administrator rights itself and shows its own window. An empty answer from openPath means it started.
    ipcMain.handle('cable:install', async () => fs.existsSync(cableSetup) && (await shell.openPath(cableSetup)) === '');
    ipcMain.on('sound:settings', () => shell.openExternal('ms-settings:sound'));
    ipcMain.on('open', (_event, url) => {
      if (/^https:\/\//.test(String(url))) shell.openExternal(url);
    });

    setUpdates();
    createWindow();
    createTray();
    startCamera();
  });

  app.on('before-quit', () => {
    quitting = true;
    globalShortcut.unregisterAll();
    if (saveTimer) saveSettings();
    host?.stdin.end();
  });
  app.on('window-all-closed', () => app.quit());
}

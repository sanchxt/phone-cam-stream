'use strict';

const { app, BrowserWindow, Menu, Tray, ipcMain, shell, session, nativeImage } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const QRCode = require('qrcode');

const DEFAULT_SERVER = 'https://cam.eravue.com';
const SERVER_OVERRIDE = process.env.PCS_SERVER;
const DEFAULTS = {
  server: DEFAULT_SERVER,
  room: null,
  fill: false,
  mirror: false,
  rotate: 0,
  zoom: 1,
  sharpen: 0,
  blur: false,
  blurAmount: 50,
  look: 'none',
  brightness: 0,
  contrast: 0,
  saturation: 0,
  warmth: 0,
  tint: 0,
  phoneAudioOut: 'off',
  phoneAudioDelay: 0,
  micDelayOn: false,
  micIn: 'default',
  micOut: '',
  micDelay: 120,
  closeToTray: true,
  launchAtLogin: false,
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
const trayIcon = app.isPackaged ? path.join(resources, 'tray.png') : path.join(__dirname, '..', 'build', 'tray.png');
const settingsFile = path.join(app.getPath('userData'), 'settings.json');

let settings = { ...DEFAULTS };
let window = null;
let tray = null;
let host = null;
let quitting = false;
let saveTimer = null;
let camera = { state: 'starting', detail: '' };

function loadSettings() {
  try {
    settings = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')) };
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
    backgroundColor: '#09090b',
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

function createTray() {
  tray = new Tray(nativeImage.createFromPath(trayIcon).resize({ width: 16, height: 16 }));
  tray.setToolTip('Phone Cam Stream');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Phone Cam Stream', click: showWindow },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ])
  );
  tray.on('click', showWindow);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    loadSettings();
    app.setAppUserModelId('com.sanchxt.phonecamstream');

    const allowed = ['media', 'speaker-selection', 'mediaKeySystem'];
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(allowed.includes(permission)));
    session.defaultSession.setPermissionCheckHandler((_contents, permission) => allowed.includes(permission));

    ipcMain.on('settings:get', (event) => (event.returnValue = { ...settings, server: SERVER_OVERRIDE || settings.server }));
    ipcMain.on('settings:set', (_event, patch) => {
      for (const key of Object.keys(patch)) {
        if (key in DEFAULTS && !(key === 'server' && SERVER_OVERRIDE)) settings[key] = patch[key];
      }
      saveSettingsSoon();
      if ('launchAtLogin' in patch) {
        app.setLoginItemSettings({ openAtLogin: Boolean(settings.launchAtLogin), args: ['--hidden'] });
      }
    });
    ipcMain.handle('camera:get', () => camera);
    ipcMain.handle('visible', isVisible);
    ipcMain.handle('qr', (_event, text) => QRCode.toDataURL(String(text), { margin: 1, width: 440, errorCorrectionLevel: 'M' }));
    ipcMain.handle('version', () => app.getVersion());
    ipcMain.on('open', (_event, url) => {
      if (/^https:\/\//.test(String(url))) shell.openExternal(url);
    });

    createWindow();
    createTray();
    startCamera();
  });

  app.on('before-quit', () => {
    quitting = true;
    if (saveTimer) saveSettings();
    host?.stdin.end();
  });
  app.on('window-all-closed', () => app.quit());
}

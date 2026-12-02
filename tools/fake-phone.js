'use strict';

// Stands in for a phone during development: opens the phone page with Chromium's synthetic camera and microphone.
// Usage (from desktop/): npx electron ../tools/fake-phone.js "http://localhost:8787/#<pairing code>"

const { app, BrowserWindow, session } = require('electron');

const url = process.argv.slice(2).find((arg) => arg.startsWith('http'));
if (!url) {
  console.error('Pass the pairing link from the desktop app.');
  process.exit(1);
}

app.commandLine.appendSwitch('use-fake-device-for-media-stream', `fps=${process.env.FAKE_FPS || 30}`);
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  const window = new BrowserWindow({ width: 406, height: 883, webPreferences: { backgroundThrottling: false } });
  window.webContents.on('console-message', (event) => console.log(`[page] ${event.message}`));
  await window.loadURL(url);
  await window.webContents.executeJavaScript("document.getElementById('begin').click()", true);
});

app.on('window-all-closed', () => app.quit());

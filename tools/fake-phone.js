'use strict';

// Stands in for a phone during development: opens the phone page with Chromium's synthetic camera and microphone.
// Usage (from desktop/): npx electron ../tools/fake-phone.js "http://localhost:8787/#<pairing code>"
// The synthetic camera can zoom, like a phone's. Set FAKE_ZOOM=0 to act like a camera that cannot.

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
  if (process.env.FAKE_ZOOM !== '0') {
    // Desktop Chromium only exposes zoom when the page asks for it; phones expose it without asking.
    await window.webContents.executeJavaScript(
      `const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
       navigator.mediaDevices.getUserMedia = (wanted) => open(wanted.video ? { ...wanted, video: { ...wanted.video, zoom: true } } : wanted);
       true;`,
      true
    );
  }
  await window.webContents.executeJavaScript("document.getElementById('begin').click()", true);
});

app.on('window-all-closed', () => app.quit());

'use strict';

// Renders web/icon.svg into the PNGs the installer, the tray and the phone page's home screen icon use. Run with: npx electron build/make-icons.js

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const web = path.join(__dirname, '..', '..', 'web');
const svg = fs.readFileSync(path.join(web, 'icon.svg'), 'utf8');

async function render(size, svg) {
  const window = new BrowserWindow({ width: size, height: size, show: false, frame: false, transparent: true, webPreferences: { offscreen: true } });
  const page = `<body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body>`;
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const image = (await window.webContents.capturePage()).resize({ width: size, height: size });
  window.destroy();
  return image;
}

app.disableHardwareAcceleration();
// Each size gets its own window, and closing one must not end the app.
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const icon = await render(512, svg);
  fs.writeFileSync(path.join(__dirname, 'icon.png'), icon.toPNG());
  fs.writeFileSync(path.join(__dirname, 'tray.png'), icon.resize({ width: 64, height: 64, quality: 'best' }).toPNG());
  for (const size of [192, 512]) fs.writeFileSync(path.join(web, `icon-${size}.png`), icon.resize({ width: size, height: size, quality: 'best' }).toPNG());
  // iPhones round the corners themselves and paint anything see-through black, so theirs is a full square.
  const square = await render(512, svg.replace(' rx="112"', ''));
  fs.writeFileSync(path.join(web, 'icon-180.png'), square.resize({ width: 180, height: 180, quality: 'best' }).toPNG());
  app.quit();
});

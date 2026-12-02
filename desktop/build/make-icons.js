'use strict';

// Renders web/icon.svg into the PNGs the installer and tray use. Run with: npx electron build/make-icons.js

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const svg = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'icon.svg'), 'utf8');

async function render(size) {
  const window = new BrowserWindow({ width: size, height: size, show: false, frame: false, transparent: true, webPreferences: { offscreen: true } });
  const page = `<body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body>`;
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const image = (await window.webContents.capturePage()).resize({ width: size, height: size });
  window.destroy();
  return image;
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const icon = await render(512);
  fs.writeFileSync(path.join(__dirname, 'icon.png'), icon.toPNG());
  fs.writeFileSync(path.join(__dirname, 'tray.png'), icon.resize({ width: 64, height: 64, quality: 'best' }).toPNG());
  app.quit();
});

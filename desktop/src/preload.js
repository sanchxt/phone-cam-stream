'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const net = require('node:net');
const fs = require('node:fs/promises');
const path = require('node:path');

const PIPE = process.env.PCS_PIPE || '\\\\.\\pipe\\PhoneCamStream.Frames';
const MAGIC = 0x46534350;
const readers = new Set();
let readerListener = null;
let recording = null;

// The virtual camera inside Windows' camera service connects here to pull frames.
const pipe = net.createServer((socket) => {
  readers.add(socket);
  readerListener?.(readers.size);
  socket.on('error', () => {});
  socket.on('close', () => {
    readers.delete(socket);
    readerListener?.(readers.size);
  });
});
pipe.on('error', () => {});
pipe.listen(PIPE);

function idleReaders(size) {
  const idle = [];
  for (const socket of readers) if (socket.writableLength < size) idle.push(socket);
  return idle;
}

contextBridge.exposeInMainWorld('api', {
  settings: () => ipcRenderer.sendSync('settings:get'),
  saveSettings: (patch) => ipcRenderer.send('settings:set', patch),
  camera: () => ipcRenderer.invoke('camera:get'),
  onCamera: (listener) => ipcRenderer.on('camera', (_event, state) => listener(state)),
  visible: () => ipcRenderer.invoke('visible'),
  onVisible: (listener) => ipcRenderer.on('visible', (_event, visible) => listener(visible)),
  qr: (text) => ipcRenderer.invoke('qr', text),
  installCable: () => ipcRenderer.invoke('cable:install'),
  windows: () => ipcRenderer.invoke('windows:list'),
  pickWindow: (source) => ipcRenderer.invoke('windows:pick', { id: source.id, name: source.name }),
  setHotkeys: () => ipcRenderer.invoke('hotkeys:set'),
  onAction: (listener) => ipcRenderer.on('action', (_event, action) => listener(action)),
  covered: (on) => ipcRenderer.send('covered', on),
  openSoundSettings: () => ipcRenderer.send('sound:settings'),
  version: () => ipcRenderer.invoke('version'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.send('update:install'),
  open: (url) => ipcRenderer.send('open', url),
  recording: {
    async open(extension) {
      const file = await ipcRenderer.invoke('video:new', extension);
      recording = { file, handle: await fs.open(file, 'wx') };
    },
    write: (bytes) => recording.handle.write(bytes),
    async close() {
      const { file, handle } = recording;
      recording = null;
      await handle.close();
      return file;
    },
  },
  savePhoto: (bytes) => ipcRenderer.invoke('photo:save', bytes),
  showFile: () => ipcRenderer.send('file:show'),
  chooseBackdrop: () => ipcRenderer.invoke('backdrop:choose'),
  keepBackdrop: (bytes) => ipcRenderer.invoke('backdrop:keep', bytes),
  backdropImage: () => ipcRenderer.invoke('backdrop:get'),
  finderFiles: async () => ({
    code: await fs.readFile(path.join(__dirname, '..', 'node_modules', '@mediapipe', 'tasks-vision', 'wasm', 'vision_wasm_internal.wasm')),
    model: await fs.readFile(path.join(__dirname, 'renderer', 'models', 'selfie_segmenter.tflite')),
  }),
  frames: {
    wanted: () => idleReaders(1).length > 0,
    onReaders: (listener) => (readerListener = listener),
    send(meta, bytes) {
      const targets = idleReaders(bytes.byteLength);
      if (!targets.length) return;
      const header = Buffer.alloc(24);
      header.writeUInt32LE(MAGIC, 0);
      header.writeUInt32LE(meta.flags >>> 0, 4);
      header.writeUInt32LE(meta.format >>> 0, 8);
      header.writeUInt32LE(meta.width >>> 0, 12);
      header.writeUInt32LE(meta.height >>> 0, 16);
      header.writeUInt32LE(bytes.byteLength, 20);
      const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (const socket of targets) {
        socket.write(header);
        socket.write(payload);
      }
    },
  },
});

'use strict';

// Feeds a moving test pattern to the virtual camera so it can be checked without a phone.
// Usage: node pattern.js [width] [height] [fps] [seconds] [flags]

const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const width = Number(process.argv[2] || 1280);
const height = Number(process.argv[3] || 720);
const fps = Number(process.argv[4] || 30);
const seconds = Number(process.argv[5] || 0);
const flags = Number(process.argv[6] || 0);

const PIPE = '\\\\.\\pipe\\PhoneCamStream.Frames';
const cw = (width + 1) >> 1;
const ch = (height + 1) >> 1;
const size = width * height + 2 * cw * ch;
const clients = new Set();

const server = net.createServer((socket) => {
  console.log('camera reader connected');
  clients.add(socket);
  socket.on('close', () => {
    clients.delete(socket);
    console.log('camera reader disconnected');
  });
  socket.on('error', () => {});
});
server.listen(PIPE, () => console.log(`pipe ready, sending ${width}x${height} at ${fps} fps`));

const host = spawn(path.join(__dirname, '..', 'out', 'phone-cam-host.exe'), [], { stdio: ['pipe', 'pipe', 'inherit'] });
host.stdout.on('data', (data) => console.log(`host: ${data.toString().trim()}`));
host.on('exit', (code) => {
  console.log(`host exited with ${code}`);
  process.exit(code || 0);
});

let tick = 0;
setInterval(() => {
  tick++;
  if (!clients.size) return;
  const packet = Buffer.alloc(24 + size);
  packet.writeUInt32LE(0x46534350, 0);
  packet.writeUInt32LE(flags, 4);
  packet.writeUInt32LE(0, 8);
  packet.writeUInt32LE(width, 12);
  packet.writeUInt32LE(height, 16);
  packet.writeUInt32LE(size, 20);
  const bar = (tick * 8) % width;
  for (let y = 0; y < height; y++) {
    const row = 24 + y * width;
    packet.fill(40 + ((y * 180) / height) | 0, row, row + width);
    packet.fill(235, row + bar, row + Math.min(width, bar + 24));
  }
  const chroma = 24 + width * height;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      packet[chroma + (y * cw + x) * 2] = 90 + ((x * 100) / cw) | 0;
      packet[chroma + (y * cw + x) * 2 + 1] = 200 - ((y * 100) / ch) | 0;
    }
  }
  for (const socket of clients) {
    if (socket.writableLength < size * 2) socket.write(packet);
  }
}, 1000 / fps);

function stop() {
  host.stdin.end();
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', stop);
if (seconds) setTimeout(stop, seconds * 1000);

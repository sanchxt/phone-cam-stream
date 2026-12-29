'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const WEB_ROOT = path.resolve(process.env.WEB_ROOT || path.join(__dirname, '..', 'web'));
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 5000);
const ICE_SERVERS = process.env.ICE_SERVERS
  ? JSON.parse(process.env.ICE_SERVERS)
  : [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];

// An optional relay (TURN server) for networks that block direct connections. It shares TURN_SECRET with this server.
const TURN_URLS = (process.env.TURN_URLS || '').split(',').map((url) => url.trim()).filter(Boolean);
const TURN_SECRET = process.env.TURN_SECRET || '';
const TURN_SECONDS = 24 * 3600;

const ROOM_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const ROLES = ['desktop', 'phone'];
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(self)',
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self' wss: ws:; img-src 'self' data:; media-src 'self' blob: mediastream:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
};

function send(res, status, body, type) {
  res.writeHead(status, { ...HEADERS, 'Content-Type': type, 'Cache-Control': 'no-cache' });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain');
  if (url.pathname === '/healthz') return send(res, 200, 'ok', 'text/plain');
  if (url.pathname === '/config.json') {
    return send(res, 200, JSON.stringify({ iceServers: ICE_SERVERS }), MIME['.json']);
  }

  const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
  const file = path.resolve(WEB_ROOT, relative);
  if (file !== WEB_ROOT && !file.startsWith(WEB_ROOT + path.sep)) return send(res, 404, 'Not found', 'text/plain');

  fs.readFile(file, (error, data) => {
    if (error) return send(res, 404, 'Not found', 'text/plain');
    send(res, 200, req.method === 'HEAD' ? '' : data, MIME[path.extname(file)] || 'application/octet-stream');
  });
});

// Relaying costs bandwidth, so its passwords are short-lived and only go to devices that have joined a room, never into
// the public config.json.
function iceServers() {
  if (!TURN_URLS.length || !TURN_SECRET) return ICE_SERVERS;
  const username = `${Math.floor(Date.now() / 1000) + TURN_SECONDS}:pcs`;
  const credential = createHmac('sha1', TURN_SECRET).update(username).digest('base64');
  return [...ICE_SERVERS, { urls: TURN_URLS, username, credential }];
}

const rooms = new Map();
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

function post(socket, message) {
  if (socket && socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
}

function other(socket) {
  const room = rooms.get(socket.room);
  return room && room[socket.role === 'desktop' ? 'phone' : 'desktop'];
}

function leave(socket) {
  const room = rooms.get(socket.room);
  if (!room || room[socket.role] !== socket) return;
  delete room[socket.role];
  post(other(socket), { type: 'peer', present: false });
  if (!room.desktop && !room.phone) rooms.delete(socket.room);
}

function join(socket, message) {
  const { room: id, role } = message;
  if (typeof id !== 'string' || !ROOM_PATTERN.test(id) || !ROLES.includes(role)) return socket.close(4000, 'bad join');
  if (!rooms.has(id) && rooms.size >= MAX_ROOMS) return socket.close(4003, 'server full');

  const room = rooms.get(id) || {};
  const key = typeof message.key === 'string' ? message.key.slice(0, 64) : '';
  // A guest link is for the first phone that opens it. That phone may come back, say after a reload, but no other can.
  if (role === 'phone' && room.once && room.guest !== undefined && room.guest !== key) return socket.close(4005, 'link used');

  rooms.set(id, room);
  const previous = room[role];
  socket.room = id;
  socket.role = role;
  socket.key = key;
  room[role] = socket;
  if (role === 'desktop') room.once = message.once === true;
  if (room.once && room.phone) room.guest ??= room.phone.key;
  if (previous) previous.close(4001, 'replaced');

  const peer = other(socket);
  post(socket, { type: 'joined', peer: Boolean(peer), iceServers: iceServers() });
  post(peer, { type: 'peer', present: true, iceServers: iceServers() });
}

wss.on('connection', (socket) => {
  socket.alive = true;
  socket.budget = 300;
  const joinTimer = setTimeout(() => socket.room || socket.close(4002, 'join timeout'), 10000);

  socket.on('pong', () => (socket.alive = true));
  socket.on('message', (raw) => {
    if (--socket.budget < 0) return socket.close(4004, 'rate limit');
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return socket.close(4000, 'bad message');
    }
    if (!socket.room) return message.type === 'join' ? join(socket, message) : socket.close(4000, 'join first');
    // The PC is done with a guest: their page is told so, and the link stops working.
    if (message.type === 'end' && socket.role === 'desktop') return other(socket)?.close(4006, 'ended');
    if (message.type === 'signal') post(other(socket), { type: 'signal', data: message.data });
  });
  socket.on('close', () => {
    clearTimeout(joinTimer);
    leave(socket);
  });
  socket.on('error', () => {});
});

setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.alive) {
      socket.terminate();
      continue;
    }
    socket.alive = false;
    socket.budget = 300;
    socket.ping();
  }
}, 20000).unref();

server.listen(PORT, HOST, () => console.log(`phone-cam-stream server listening on ${HOST}:${PORT}`));

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));

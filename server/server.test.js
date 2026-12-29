'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHmac } = require('node:crypto');
const path = require('node:path');
const WebSocket = require('ws');

const PORT = 18000 + (process.pid % 2000);
const SECRET = 'test-secret';
const room = (name) => name.padEnd(24, '0');
let server;

test.before(async () => {
  const env = { ...process.env, PORT, HOST: '127.0.0.1', TURN_URLS: 'turn:relay.test:3478', TURN_SECRET: SECRET };
  server = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => server.stdout.once('data', resolve));
});
test.after(() => server.kill());

// A device in a room, remembering what it was sent and how it was closed.
async function device(id, role, extra = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const seen = [];
  const waiting = [];
  const give = (item) => (waiting.length ? waiting.shift()(item) : seen.push(item));
  socket.on('message', (raw) => give(JSON.parse(raw)));
  socket.on('close', (code) => give({ closed: code }));
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(JSON.stringify({ type: 'join', room: id, role, ...extra }));
  return {
    next: () => (seen.length ? Promise.resolve(seen.shift()) : new Promise((resolve) => waiting.push(resolve))),
    send: (message) => socket.send(JSON.stringify(message)),
    close: () => socket.close(),
  };
}

test('passes messages between a PC and its phone', async () => {
  const pc = await device(room('pair'), 'desktop');
  assert.equal((await pc.next()).peer, false);
  const phone = await device(room('pair'), 'phone');
  assert.equal((await phone.next()).peer, true);
  assert.equal((await pc.next()).present, true);
  phone.send({ type: 'signal', data: { hello: 1 } });
  assert.deepEqual(await pc.next(), { type: 'signal', data: { hello: 1 } });
});

test('gives relay passwords to devices in a room, and never in the public settings', async () => {
  const pc = await device(room('relay'), 'desktop');
  const relay = (await pc.next()).iceServers.at(-1);
  assert.deepEqual(relay.urls, ['turn:relay.test:3478']);
  assert.equal(relay.credential, createHmac('sha1', SECRET).update(relay.username).digest('base64'));
  assert.ok(Number(relay.username.split(':')[0]) > Date.now() / 1000);
  const config = await (await fetch(`http://127.0.0.1:${PORT}/config.json`)).text();
  assert.ok(!config.includes('turn:'));
});

test('a new phone takes over an ordinary link', async () => {
  const pc = await device(room('own'), 'desktop');
  await pc.next();
  const first = await device(room('own'), 'phone');
  await first.next();
  await device(room('own'), 'phone');
  assert.deepEqual(await first.next(), { closed: 4001 });
});

test('a guest link works for one phone, which may come back', async () => {
  const pc = await device(room('guest'), 'desktop', { once: true });
  await pc.next();
  const first = await device(room('guest'), 'phone', { key: 'a' });
  assert.equal((await first.next()).type, 'joined');
  const second = await device(room('guest'), 'phone', { key: 'b' });
  assert.deepEqual(await second.next(), { closed: 4005 });
  first.close();
  await first.next();
  const stranger = await device(room('guest'), 'phone', { key: 'b' });
  assert.deepEqual(await stranger.next(), { closed: 4005 });
  const back = await device(room('guest'), 'phone', { key: 'a' });
  assert.equal((await back.next()).peer, true);
});

test('keeps a guest link to its guest when the server restarted and the phone came first', async () => {
  const guest = await device(room('order'), 'phone', { key: 'a' });
  await guest.next();
  const pc = await device(room('order'), 'desktop', { once: true });
  await pc.next();
  const other = await device(room('order'), 'phone', { key: 'b' });
  assert.deepEqual(await other.next(), { closed: 4005 });
});

test('the PC can end a guest, and a phone cannot end anything', async () => {
  const pc = await device(room('end'), 'desktop', { once: true });
  await pc.next();
  const guest = await device(room('end'), 'phone', { key: 'a' });
  await guest.next();
  await pc.next();
  guest.send({ type: 'end' });
  guest.send({ type: 'signal', data: 'still here' });
  assert.equal((await pc.next()).data, 'still here');
  pc.send({ type: 'end' });
  assert.deepEqual(await guest.next(), { closed: 4006 });
});

#!/usr/bin/env node
/*!
 * Casino floor relay — static files + a hand-rolled RFC 6455 websocket.
 *
 *   node server/server.mjs
 *   PORT=9000 HOST=0.0.0.0 BURN_MS=3000 node server/server.mjs
 *
 * Zero dependencies. All game rules live in ../station.js; this file only
 * moves JSON between the wire and one shared Station. Clients say:
 *
 *   {t:'hello'}                 -> {t:'welcome', you, color, room, players,
 *                                  chips, cigs}; everyone else hears join
 *   {t:'pos', x, y, f}          -> {t:'moved', id, x, y, f} to the same room
 *   {t:'settle', seq, delta}    -> {t:'wallet', seq, chips, cigs} to sender
 *   {t:'cashout', seq}          -> {t:'dispense', ...} to the floor + wallet
 *   {t:'room', room, seq}       -> {t:'roomed', room, players}, left/join
 *   {t:'bye'}                   -> polite goodbye
 *
 * HTTP: static files from the casino folder (ROOT), plus /__station — a
 * tiny, nameless status snapshot of that same Station.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* station.js is a classic script: loading it installs globalThis.Station. */
import '../station.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8910);
const HOST = process.env.HOST || '';
const station = Station.create({ burnMs: process.env.BURN_MS });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.zip': 'application/zip'
};

async function serveStatic(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch (e) {
    urlPath = '/';
  }

  /* Never serve dotfiles: a bare checkout has no .dockerignore filter. */
  if (/(^|\/)\.[^/]/.test(urlPath)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 — nothing to see here');
    return;
  }

  const file = path.normalize(path.join(ROOT, urlPath));
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 — outside the floor');
    return;
  }

  /* '/' (and any directory URL) falls through to its index.html. */
  let data, servedFile = file;
  try {
    data = await readFile(file);
  } catch (e) {
    if (e.code === 'EISDIR') {
      try {
        servedFile = path.join(file, 'index.html');
        data = await readFile(servedFile);
      } catch (e2) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 — nothing to see here');
        return;
      }
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 — nothing to see here');
      return;
    }
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(servedFile).toLowerCase()] ||
      'application/octet-stream',
    'Cache-Control': 'no-cache'
  });
  res.end(data);
}

/* ------------------------------------------------------------------ *
 * WebSocket, by hand — handshake, frame codec, ping/pong, close.
 * Client→server frames must be masked; server→client frames are not.
 * Continuations are assembled even though our messages are tiny.
 * ------------------------------------------------------------------ */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function makeFrame(opCode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2); header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10); header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opCode;
  return Buffer.concat([header, payload]);
}

function parseFrames(conn) {
  for (;;) {
    const b = conn.buf;
    if (b.length < 2) return;
    const fin = (b[0] & 0x80) !== 0;
    const op = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < 4) return;
      len = b.readUInt16BE(2); off = 4;
    } else if (len === 127) {
      if (b.length < 10) return;
      const big = b.readBigUInt64BE(2);
      if (big > 4n * 1024n * 1024n) return kill(conn);
      len = Number(big); off = 10;
    }
    if (!masked) return kill(conn);
    if (b.length < off + 4 + len) return;
    const mask = b.subarray(off, off + 4);
    const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    conn.buf = b.subarray(off + 4 + len);

    let opFinal = op, data = payload;
    if (!fin) {
      if (op >= 1 && op <= 2) { conn.fragOp = op; conn.fragParts = [payload]; }
      else if (op === 0 && conn.fragOp > 0) conn.fragParts.push(payload);
      continue;
    }
    if (op === 0 && conn.fragOp > 0) {
      conn.fragParts.push(payload);
      data = Buffer.concat(conn.fragParts);
      opFinal = conn.fragOp;
      conn.fragOp = -1; conn.fragParts = [];
    }
    handleFrame(conn, opFinal, data);
    if (conn.dead) return;
  }
}

function handleFrame(conn, op, data) {
  if (op === 8) {
    sendRaw(conn.socket, makeFrame(0x8, data.subarray(0, 2)));
    kill(conn); return;
  }
  if (op === 9) { sendRaw(conn.socket, makeFrame(0xA, data)); return; }
  if (op === 10) { conn.alive = true; return; }
  if (op !== 1) return;
  let msg;
  try { msg = JSON.parse(data.toString('utf8')); } catch (e) { return; }
  if (!msg || typeof msg !== 'object') return;
  if (--conn.budget < 0) return;
  try {
    conn.station.recv(msg);
    if (conn.station.dead) kill(conn);       /* {t:'bye'} */
  } catch (e) { /* one bad message never takes the floor down */ }
}

function sendRaw(socket, buf) { try { socket.write(buf); } catch (e) {} }
function kill(conn) {
  if (conn.dead) return;
  conn.dead = true;
  sockets.delete(conn);
  try { conn.station.close(); } catch (e) {}
  try { conn.socket.destroy(); } catch (e) {}
}

/* heartbeat + rate budget: 2000 messages per 5s, ping every 5s. */
setInterval(() => {
  for (const conn of sockets) {
    conn.budget = 2000;
    if (!conn.alive) { kill(conn); continue; }
    conn.alive = false;
    sendRaw(conn.socket, makeFrame(0x9, Buffer.alloc(0)));
  }
}, 5000).unref();

const sockets = new Set();

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (req.method === 'OPTIONS') {
    res.writeHead(204); res.end(); return;
  }
  if (url === '/__station') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify(station.snapshot()));
    return;
  }
  serveStatic(req, res).catch(() => {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('server error');
  });
});

server.on('upgrade', (req, socket) => {
  let urlPath;
  try { urlPath = new URL(req.url, 'http://x').pathname; }
  catch (e) { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (urlPath !== '/__ws' || !key ||
      String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.destroy(); return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  socket.setNoDelay(true);
  const conn = {
    socket, buf: Buffer.alloc(0), station: null, dead: false,
    alive: true, budget: 2000, fragOp: -1, fragParts: []
  };
  conn.station = station.open((msg) => {
    if (!conn.dead) sendRaw(conn.socket, makeFrame(0x1, Buffer.from(JSON.stringify(msg))));
  });
  sockets.add(conn);
  socket.on('data', (chunk) => {
    conn.buf = Buffer.concat([conn.buf, chunk]);
    parseFrames(conn);
  });
  socket.on('error', () => kill(conn));
  socket.on('close', () => kill(conn));
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log('[casino] folding the floor...');
  for (const conn of [...sockets]) kill(conn);
  station.destroy();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST || undefined, () => {
  console.log(`[casino] floor open at http://${HOST || 'localhost'}:${PORT}/ · ws at /__ws · serving ${ROOT}`);
});

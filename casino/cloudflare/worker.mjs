/*!
 * CASINO — the whole deck on one Cloudflare Worker (cloudflare/worker.mjs)
 *
 * The edge twin of server/server.mjs: same static files, same /__ws wire
 * protocol, same /__station status. The browser needs no changes — on
 * https://*.workers.dev net.js opens wss://<host>/__ws by itself.
 *
 *   npx wrangler deploy        # from casino/ (next to wrangler.toml)
 *
 * Static pages are served by Cloudflare's asset layer before this Worker
 * runs. Only two paths reach this code:
 *
 *   /__ws        WebSocket upgrade → the StationRoom Durable Object
 *   /__station   tiny, nameless status snapshot of that same Station
 *
 * One Durable Object instance ("station") is the floor. It uses WebSocket
 * Hibernation, so idle smokers cost almost nothing. Everything that has to
 * survive a wake lives in the socket attachment or DO storage:
 *
 *   attachment   id, color, chips, cigs, room, spawn x/y/f, spot, seq,
 *                burnDue, burnRemain  (the session wallet travels with its
 *                socket — a reload is still a brand-new player)
 *   station:meta { next, seq }        (ids and colors keep lining up)
 *
 * Burn timers are an alarm, not setTimeout: one alarm wakes at the earliest
 * cigarette deadline, burns every due cigarette, and reschedules. The same
 * alarm sweeps sockets gone silent for 70 s.
 *
 * station.js is imported as a side effect so its CONST stays the single
 * source of truth for chip/cigarette/pack numbers.
 */

import '../station.js';

const C = globalThis.Station.CONST;
const VERSION = 1;
const STATION = 'station';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

/* Same eight colors as station.js — teal and red stay reserved for the
 * deck's hover/refusal language. */
const COLORS = [
  '#6f5f9e', '#a88f4e', '#a4586e', '#4f7fb5',
  '#638b80', '#9a705e', '#6d7694', '#8b7fa6'
];

const SWEEP_MS = 70000;
const MIN_BURN_MS = 10;

function clamp(n, lo, hi) { return n < lo ? lo : n > hi ? hi : n; }
function isInt(n) { return typeof n === 'number' && isFinite(n) && Math.floor(n) === n; }

function isUpgrade(request) {
  return String(request.headers.get('Upgrade') || '').toLowerCase() === 'websocket';
}

function burnMsFrom(env) {
  const n = Number(env && env.BURN_MS);
  return isFinite(n) && n >= MIN_BURN_MS ? n : C.BURN_MS;
}

function text404() {
  return new Response('404 — nothing to see here\n', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}

export class StationRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env || {};
    this.burnMs = burnMsFrom(this.env);
    this.loaded = false;
    this.wakeAt = Date.now();

    this.nextId = 1;
    this.colorSeq = 0;

    /* transient — not persisted; a wake re-reads what it needs from sockets */
    this.pos = new Map();          // playerId -> { x, y, f } (live, wakes stale ≤2 s)
    this.lastSeen = new Map();     // ws -> timestamp
    this.budget = new Map();       // ws -> { n, at }
    this.dead = new WeakSet();
    this.alarmSet = false;
    this.alarmAt = null;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const meta = await this.state.storage.get('station:meta');
      if (meta && isInt(meta.next) && meta.next > 0) this.nextId = meta.next;
      if (meta && isInt(meta.seq) && meta.seq >= 0) this.colorSeq = meta.seq;
      const at = await this.state.storage.getAlarm();
      if (typeof at === 'number') { this.alarmAt = at; this.alarmSet = true; }
    } catch (e) { /* unreadable storage = a fresh floor; never fatal */ }
  }

  saveMeta() {
    try {
      this.state.storage.put('station:meta', {
        next: this.nextId, seq: this.colorSeq
      }).catch(() => {});
    } catch (e) {}
  }

  /* ---- helpers over the hibernating socket set --------------------- */
  attach(ws) {
    if (this.dead.has(ws)) return null;
    try { return ws.deserializeAttachment() || null; } catch (e) { return null; }
  }

  setAttach(ws, meta) {
    try { ws.serializeAttachment(meta); } catch (e) {}
  }

  *roomSockets(room, exceptId) {
    for (const ws of this.state.getWebSockets()) {
      const meta = this.attach(ws);
      if (!meta || meta.room !== room) continue;
      if (exceptId !== undefined && meta.id === exceptId) continue;
      yield [ws, meta];
    }
  }

  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch (e) {}
  }

  sendRoom(room, msg, exceptId) {
    for (const [ws] of this.roomSockets(room, exceptId)) this.send(ws, msg);
  }

  roster(room, exceptId) {
    const out = [];
    for (const [, meta] of this.roomSockets(room, exceptId)) {
      const p = this.pos.get(meta.id) || { x: meta.x, y: meta.y, f: meta.f };
      const row = { id: meta.id, color: meta.color, x: p.x, y: p.y, f: p.f };
      if (room === 'smoke') { row.spot = meta.spot; row.cigs = meta.cigs; }
      out.push(row);
    }
    return out;
  }

  roomed(ws, meta) {
    this.send(ws, {
      t: 'roomed', room: meta.room, spot: meta.spot,
      players: this.roster(meta.room, meta.id)
    });
  }

  wallet(ws, meta, seq) {
    this.send(ws, {
      t: 'wallet', seq: seq == null ? meta.seq : seq,
      chips: meta.chips, cigs: meta.cigs
    });
  }

  refuse(ws, meta, seq, code) {
    this.send(ws, {
      t: 'refuse', seq: seq, code: code,
      chips: meta.chips, cigs: meta.cigs
    });
  }

  json(obj, status) {
    return new Response(JSON.stringify(obj), {
      status: status || 200,
      headers: Object.assign({
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      }, CORS)
    });
  }

  async statusJson() {
    await this.ensureLoaded();
    const rooms = { floor: 0, smoke: 0 };
    let players = 0;
    for (const ws of this.state.getWebSockets()) {
      const meta = this.attach(ws);
      if (!meta || typeof meta.id !== 'number') continue;
      players++;
      if (rooms[meta.room] !== undefined) rooms[meta.room]++;
    }
    return this.json({ version: VERSION, players: players, rooms: rooms });
  }

  /* ---- one alarm: burn deadlines + silent-socket sweep ------------- */
  scheduleAlarm() {
    const now = Date.now();
    let next = Infinity;
    for (const ws of this.state.getWebSockets()) {
      /* Even a socket that never said hello must be swept. */
      next = Math.min(next, (this.lastSeen.get(ws) || this.wakeAt) + SWEEP_MS);
      const meta = this.attach(ws);
      if (!meta) continue;
      if (meta.room === 'smoke' && meta.burnDue > 0) {
        next = Math.min(next, meta.burnDue);
      }
    }
    if (!isFinite(next)) {
      if (this.alarmAt != null) {
        this.alarmAt = null;
        this.alarmSet = false;
        try { this.state.storage.deleteAlarm().catch(() => {}); } catch (e) {}
      }
      return;
    }
    /* Pull an existing alarm earlier when someone lights a cigarette. */
    if (this.alarmSet && this.alarmAt != null && next >= this.alarmAt) return;
    this.alarmSet = true;
    this.alarmAt = next;
    try {
      this.state.storage.setAlarm(next).catch(() => {
        this.alarmSet = false;
        this.alarmAt = null;
      });
    } catch (e) {
      this.alarmSet = false;
      this.alarmAt = null;
    }
  }

  async alarm() {
    await this.ensureLoaded();
    this.alarmSet = false;
    this.alarmAt = null;

    /* One tick per due smoker per alarm, exactly like the Node relay's
     * single setTimeout callback. A late wake costs one cigarette, not
     * the whole pack; the next deadline starts at the real tick time. */
    const now = Date.now();
    for (const ws of this.state.getWebSockets()) {
      const meta = this.attach(ws);
      if (!meta || meta.room !== 'smoke' || !meta.burnDue || meta.burnDue > now) continue;
      this.burnTick(ws, meta);
    }

    for (const ws of this.state.getWebSockets()) {
      const seen = this.lastSeen.get(ws) || this.wakeAt;
      if (now - seen > SWEEP_MS) {
        try { ws.close(4000, 'station sweep'); } catch (e) {}
      }
    }
    this.scheduleAlarm();
  }

  burnTick(ws, meta) {
    if (meta.room !== 'smoke') return;
    meta.cigs = Math.max(0, meta.cigs - 1);
    meta.burnDue = Date.now() + this.burnMs;
    meta.burnRemain = this.burnMs;
    this.setAttach(ws, meta);

    this.sendRoom('smoke', { t: 'burn', id: meta.id, left: meta.cigs });
    this.wallet(ws, meta);

    if (meta.cigs === 0) {
      /* Mirrors station.js: burn-out returns to the floor without the
       * manual-exit door reset; the leftover spot is harmless there. */
      meta.burnDue = 0;
      meta.room = 'floor';
      const p = this.pos.get(meta.id) || { x: meta.x, y: meta.y, f: meta.f };
      meta.x = p.x; meta.y = p.y; meta.f = p.f; meta.posAt = Date.now();
      this.pos.set(meta.id, p);
      this.setAttach(ws, meta);
      this.sendRoom('smoke', { t: 'left', id: meta.id });
      this.sendRoom('floor', {
        t: 'join', id: meta.id, color: meta.color,
        x: p.x, y: p.y, f: p.f, spot: meta.spot
      }, meta.id);
      this.roomed(ws, meta);
    }
  }

  /* ---- protocol ---------------------------------------------------- */
  onHello(ws) {
    if (this.attach(ws)) return;
    const id = this.nextId++;
    const color = COLORS[this.colorSeq++ % COLORS.length];
    const x = 120 + Math.floor(Math.random() * 760);
    const y = 300 + Math.floor(Math.random() * 400);
    const meta = {
      id: id, color: color, chips: C.START_CHIPS, cigs: 0,
      room: 'floor', x: x, y: y, f: 1, spot: null, seq: 0,
      burnDue: 0, burnRemain: this.burnMs, posAt: Date.now()
    };
    this.setAttach(ws, meta);
    this.saveMeta();
    this.send(ws, {
      t: 'welcome', you: id, color: color, room: 'floor',
      players: this.roster('floor', id), chips: meta.chips, cigs: meta.cigs
    });
    this.sendRoom('floor', {
      t: 'join', id: id, color: color, x: x, y: y, f: 1
    }, id);
    this.scheduleAlarm();
  }

  onPos(ws, meta, m) {
    if (meta.room !== 'floor') return;
    const x = Number(m.x), y = Number(m.y);
    if (!isFinite(x) || !isFinite(y)) return;
    const p = {
      x: clamp(Math.round(x), 0, 1000),
      y: clamp(Math.round(y), 0, 1000),
      f: m.f === -1 ? -1 : 1
    };
    this.pos.set(meta.id, p);
    /* Keep a bounded-fresh copy on the socket so a wake never falls back
     * all the way to spawn. At most one attachment write per 2 s. */
    const now = Date.now();
    if (!meta.posAt || now - meta.posAt >= 2000) {
      meta.x = p.x; meta.y = p.y; meta.f = p.f; meta.posAt = now;
      this.setAttach(ws, meta);
    }
    this.sendRoom('floor', {
      t: 'moved', id: meta.id, x: p.x, y: p.y, f: p.f
    }, meta.id);
  }

  onSettle(ws, meta, m) {
    const seq = m.seq, delta = m.delta;
    if (!isInt(seq) || seq <= meta.seq) return;
    if (!isInt(delta) || Math.abs(delta) > C.MAX_DELTA) return;
    meta.seq = seq;
    /* The floor never locks a player out: a short bet is silently
     * restored to a fresh stack before the bet is applied. */
    if (m.topup === true && delta < 0 && meta.chips + delta < 0) {
      meta.chips = C.START_CHIPS;
    }
    if (delta < 0 && meta.chips + delta < 0) {
      meta.chips = Math.max(0, C.START_CHIPS + delta);
    } else {
      meta.chips = Math.max(0, meta.chips + delta);
    }
    this.setAttach(ws, meta);
    this.wallet(ws, meta, seq);
  }

  onCashout(ws, meta, m) {
    const seq = isInt(m.seq) ? m.seq : meta.seq;
    const packs = Math.floor(meta.chips / C.PACK_COST);
    if (packs > 0 && meta.room === 'floor') {
      meta.chips -= packs * C.PACK_COST;
      meta.cigs += packs * C.CIGS_PER_PACK;
      this.sendRoom('floor', {
        t: 'dispense', id: meta.id, packs: packs,
        cartons: Math.floor(packs / C.PACKS_PER_CARTON),
        loose: packs % C.PACKS_PER_CARTON
      });
    }
    this.setAttach(ws, meta);
    this.wallet(ws, meta, seq);
  }

  onRoom(ws, meta, m) {
    const want = m.room;
    if (want !== 'floor' && want !== 'smoke') return;
    if (want === meta.room) { this.roomed(ws, meta); return; }
    if (want === 'smoke' && meta.cigs <= 0) {
      this.refuse(ws, meta, m.seq, 'nocigs');
      return;
    }

    const old = meta.room;
    const current = this.pos.get(meta.id) || { x: meta.x, y: meta.y, f: meta.f };
    if (want === 'smoke') {
      meta.x = current.x; meta.y = current.y; meta.f = current.f;
      meta.spot = {
        x: 80 + Math.floor(Math.random() * 840),
        y: 80 + Math.floor(Math.random() * 840)
      };
      meta.burnRemain = clamp(meta.burnRemain, 1, this.burnMs);
      meta.burnDue = Date.now() + meta.burnRemain;
    } else {
      /* Leaving early keeps the unburnt fraction for the next visit. Node
       * resets only x to the door — y and facing stay where they were. */
      if (meta.burnDue > 0) {
        meta.burnRemain = clamp(meta.burnDue - Date.now(), 1, this.burnMs);
      }
      meta.burnDue = 0;
      meta.spot = null;
      current.x = 40;
      this.pos.set(meta.id, current);
      meta.x = current.x; meta.y = current.y; meta.f = current.f;
      meta.posAt = Date.now();
    }
    meta.room = want;
    this.setAttach(ws, meta);
    this.sendRoom(old, { t: 'left', id: meta.id }, meta.id);
    const p = current;
    this.sendRoom(want, {
      t: 'join', id: meta.id, color: meta.color,
      x: p.x, y: p.y, f: p.f, spot: meta.spot
    }, meta.id);
    this.roomed(ws, meta);
    this.scheduleAlarm();
  }

  allow(ws) {
    const now = Date.now();
    let b = this.budget.get(ws);
    if (!b || now - b.at > 5000) {
      b = { n: 2000, at: now };
      this.budget.set(ws, b);
    }
    return --b.n >= 0;
  }

  dropSocket(ws) {
    const meta = this.attach(ws);
    if (this.dead.has(ws)) return;
    this.dead.add(ws);
    this.lastSeen.delete(ws);
    this.budget.delete(ws);
    if (!meta || typeof meta.id !== 'number') return;
    this.sendRoom(meta.room, { t: 'left', id: meta.id }, meta.id);
    this.scheduleAlarm();
  }

  /* ---- DO fetch + hibernation callbacks ---------------------------- */
  async fetch(request) {
    await this.ensureLoaded();
    if (isUpgrade(request)) {
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.state.acceptWebSocket(server);
      this.lastSeen.set(server, Date.now());
      this.scheduleAlarm();
      return new Response(null, { status: 101, webSocket: client });
    }
    const p = new URL(request.url).pathname;
    if (p === '/__station') return this.statusJson();
    return text404();
  }

  async webSocketMessage(ws, event) {
    await this.ensureLoaded();
    this.lastSeen.set(ws, Date.now());
    if (typeof event !== 'string') return;
    let msg;
    try { msg = JSON.parse(event); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (!this.allow(ws)) return;

    try {
      const meta = this.attach(ws);
      if (msg.t === 'hello') { if (!meta) this.onHello(ws); return; }
      if (!meta || typeof meta.id !== 'number') return;
      if (msg.t === 'pos') return this.onPos(ws, meta, msg);
      if (msg.t === 'settle') return this.onSettle(ws, meta, msg);
      if (msg.t === 'cashout') return this.onCashout(ws, meta, msg);
      if (msg.t === 'room') return this.onRoom(ws, meta, msg);
      if (msg.t === 'bye') {
        this.dropSocket(ws);
        try { ws.close(1000, 'bye'); } catch (e) {}
        return;
      }
    } catch (e) { /* one bad message never takes the floor down */ }
  }

  async webSocketClose(ws) {
    await this.ensureLoaded();
    this.dropSocket(ws);
  }

  async webSocketError(ws) {
    await this.ensureLoaded();
    this.dropSocket(ws);
  }
}

/* ---- the entry Worker ------------------------------------------------ */
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
    const p = new URL(request.url).pathname;
    if (isUpgrade(request) || p === '/__station') {
      const stub = env.STATION.get(env.STATION.idFromName(STATION));
      return stub.fetch(request);
    }
    return text404();
  }
};

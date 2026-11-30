/*
 * CASINO on Cloudflare Workers — Durable Object tests.
 * Run: node --test test/worker-do.test.mjs
 *
 * A tiny mock of the workerd surface worker.mjs actually touches —
 * WebSocketPair, acceptWebSocket/getWebSockets, storage + alarm, and the
 * hibernation attachment API — drives the same wire protocol as the Node
 * relay suite, plus the edge-only contracts:
 *
 *   [E] entry Worker routes /__ws + /__station + OPTIONS, 404 elsewhere
 *   [H] a brand-new DO over the same storage/sockets keeps wallets, seqs,
 *       ids, rooms, burn deadlines and the last position snapshot
 *   [A] one alarm burns one cigarette per due smoker and sweeps silent
 *       sockets — including sockets that never said hello
 *   [P] wrangler.toml / .assetsignore / root workflows guard the deploy
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const REPO = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(fn, { timeout = 1500, every = 10, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + what);
    await sleep(every);
  }
}

/* ------------------------------------------------------------------ *
 * The workerd mock
 * ------------------------------------------------------------------ */
function makeFakeWS() {
  const A = { role: 'client' };
  const B = { role: 'server' };
  const wire = (from, to) => ({
    send(data) {
      if (from._closed || to._closed) return;
      queueMicrotask(() => {
        if (to._closed) return;
        for (const h of to._handlers.message) h({ data });
      });
    },
    close(code, reason) {
      if (from._closed) return;
      from._closed = true;
      from._closeCode = code || 1000;
      queueMicrotask(() => {
        for (const h of to._handlers.close) h({ code: from._closeCode, reason });
      });
    }
  });
  for (const side of [A, B]) {
    side._handlers = { message: [], close: [], open: [] };
    side._closed = false;
    side.addEventListener = (ev, fn) => { if (side._handlers[ev]) side._handlers[ev].push(fn); };
  }
  Object.assign(A, wire(A, B));
  Object.assign(B, wire(B, A));
  B._attachment = null;
  B.serializeAttachment = function (v) { this._attachment = v === undefined ? null : v; };
  B.deserializeAttachment = function () { return this._attachment; };
  A.readyState = 1;
  return [A, B];
}

/* undici refuses a literal 101; workerd allows it */
const RealResponse = globalThis.Response;
function PatchedResponse(body, init) {
  if (init && init.status === 101) {
    const r = new RealResponse(null, { status: 200, headers: init.headers });
    Object.defineProperty(r, 'status', { value: 101 });
    Object.defineProperty(r, 'webSocket', { value: init.webSocket });
    return r;
  }
  return new RealResponse(body, init);
}
Object.setPrototypeOf(PatchedResponse, RealResponse);
PatchedResponse.prototype = RealResponse.prototype;
globalThis.Response = PatchedResponse;
globalThis.WebSocketPair = function WebSocketPair() { return makeFakeWS(); };

function makeState() {
  const store = new Map();
  const sockets = new Set();
  let alarmAt = null;
  const storage = {
    async get(k) { return store.get(k); },
    async put(k, v) { store.set(k, v); },
    async delete(k) { store.delete(k); },
    async setAlarm(t) { alarmAt = t; },
    async getAlarm() { return alarmAt; },
    async deleteAlarm() { alarmAt = null; }
  };
  return {
    storage,
    _store: store,
    _alarmAt: () => alarmAt,
    acceptWebSocket(ws) { sockets.add(ws); },
    getWebSockets() { return [...sockets].filter((s) => !s._closed); }
  };
}

const mod = await import(pathToFileURL(ROOT + '/cloudflare/worker.mjs').href);
const { StationRoom } = mod;
const worker = mod.default;

/* A live indirection so a test can evict DO and keep using old sockets. */
let DO = null, ENV = null;
function build(burnMs) {
  const state = makeState();
  const ns = {
    idFromName: () => 'station',
    get: () => ({ fetch: (req) => DO.fetch(req) })
  };
  ENV = { STATION: ns, BURN_MS: burnMs == null ? undefined : String(burnMs) };
  DO = new StationRoom(state, ENV);
  return state;
}
const live = {
  fetch: (req) => DO.fetch(req),
  webSocketMessage: (ws, ev) => DO.webSocketMessage(ws, ev),
  webSocketClose: (...args) => DO.webSocketClose(...args),
  alarm: () => DO.alarm()
};

class Client {
  constructor(label) {
    this.label = label;
    this.pending = [];
    this.dead = false;
  }

  async connect(runtime = live, path = '/__ws', sendHello = true) {
    const state = DO.state;
    const before = new Set(state.getWebSockets());
    const res = await runtime.fetch(new Request('https://station.test' + path, {
      headers: { Upgrade: 'websocket' }
    }));
    assert.equal(res.status, 101, 'upgrade refused');
    this.client = res.webSocket;
    this.client.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      this.pending.push(m);
    });
    this.client.addEventListener('close', () => { this.dead = true; });
    this.server = state.getWebSockets().find((s) => !before.has(s));
    assert.ok(this.server, 'no accepted server socket');
    /* Messages always go to the current DO, even when the upgrade came
     * through the entry Worker wrapper. */
    this._runtime = live;
    if (sendHello) this.send({ t: 'hello' });
    return this;
  }

  send(o) {
    this._runtime.webSocketMessage(this.server, JSON.stringify(o));
  }

  close() {
    this.client.close();
    this._runtime.webSocketClose(this.server, 1000, '', true);
  }

  clear() { this.pending.length = 0; }
  has(pred) { return this.pending.some(pred); }
  take(pred) {
    const i = this.pending.findIndex(pred);
    return i < 0 ? null : this.pending.splice(i, 1)[0];
  }
  expect(pred, what, ms = 1500) {
    return poll(() => this.take(pred) || null, { timeout: ms, what: `${this.label}: ${what}` });
  }
  attachment() { return this.server.deserializeAttachment(); }
}
const welcomed = (c, what) => c.expect((m) => m.t === 'welcome', what);

/* ------------------------------------------------------------------ */
test('deployment files: Worker, assets and root workflows are wired', () => {
  const wrangler = readFileSync(ROOT + '/wrangler.toml', 'utf8');
  const ignore = readFileSync(ROOT + '/.assetsignore', 'utf8');
  const dockerignore = readFileSync(ROOT + '/.dockerignore', 'utf8');
  const source = readFileSync(ROOT + '/cloudflare/worker.mjs', 'utf8');
  const pkg = JSON.parse(readFileSync(ROOT + '/package.json', 'utf8'));
  const ciPath = REPO + '/.github/workflows/ci.yml';
  const deployPath = REPO + '/.github/workflows/deploy.yml';

  assert.match(wrangler, /main = "cloudflare\/worker\.mjs"/);
  assert.match(wrangler, /name = "STATION"/);
  assert.match(wrangler, /class_name = "StationRoom"/);
  assert.match(wrangler, /new_sqlite_classes = \["StationRoom"\]/);
  assert.match(wrangler, /BURN_MS = "3000"/);
  assert.match(wrangler, /directory = "\."/);

  /* Compare active patterns, not substrings: a commented-out rule or a
   * relative `server` would pass a naive `includes` check but ship sources. */
  const activeIgnore = ignore.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  assert.deepEqual([...activeIgnore].sort(), [
    '/.git', '/.github', '/.wrangler', '/cloudflare', '/server',
    '/test', '/Dockerfile', '/compose.yml', '/.dockerignore',
    '/.assetsignore', '/wrangler.toml', '/package.json',
    '.DS_Store', '.env*', '*.zip', '*.log'
  ].sort());
  assert.match(dockerignore, /^\.wrangler$/m, 'local wrangler temps stay out of Docker builds');

  /* GitHub only sees workflows at the repository root, not under casino/.
   * The Docker test image copies only casino/, so check them when the repo
   * root is present (CI/local checkout) and just guard the stale location
   * inside the container. */
  assert.equal(existsSync(ROOT + '/.github/workflows/ci.yml'), false);
  assert.equal(existsSync(ROOT + '/.github/workflows/deploy.yml'), false);
  if (existsSync(ciPath) && existsSync(deployPath)) {
    const ci = readFileSync(ciPath, 'utf8');
    const deploy = readFileSync(deployPath, 'utf8');
    for (const [name, text] of [['ci.yml', ci], ['deploy.yml', deploy]]) {
      assert.match(text, /working-directory: casino/, `${name} runs in casino/`);
    }
    assert.match(ci, /npx --yes wrangler@latest deploy --dry-run/);
    assert.match(deploy, /npx --yes wrangler@latest deploy/);
    assert.match(deploy, /CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.CLOUDFLARE_ACCOUNT_ID \}\}/);
    assert.match(deploy,
      /if \[ -n "\$ACCOUNT" \]; then export CLOUDFLARE_ACCOUNT_ID="\$ACCOUNT"; else unset CLOUDFLARE_ACCOUNT_ID; fi/,
      'an empty account id is unset, not passed to wrangler');
  }
  for (const script of ['dev:worker', 'deploy', 'deploy:dry-run']) {
    assert.match(pkg.scripts[script], /npx --yes wrangler/, `${script} does not prompt to install`);
  }

  assert.equal(/from ['"]node:/.test(source), false, 'no Node imports in the Worker');
  assert.equal(/\bsetTimeout\s*\(/.test(source), false, 'burns use alarms, not timers');
  assert.equal(/process\.env/.test(source), false, 'no process.env in the Worker');
  assert.match(source, /import '\.\.\/station\.js'/);
  assert.match(source, /export class StationRoom/);
  assert.match(source, /export default/);
});

test('entry Worker: OPTIONS, /__station, upgrades, honest 404', async () => {
  build();
  const pre = await worker.fetch(new Request('https://station.test/anything', { method: 'OPTIONS' }), ENV);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), '*');

  const missing = await worker.fetch(new Request('https://station.test/nope.html'), ENV);
  assert.equal(missing.status, 404);

  const entry = { fetch: (req) => worker.fetch(req, ENV) };
  const a = await new Client('A').connect(entry);
  const wa = await welcomed(a, 'welcome via entry worker');
  assert.equal(wa.chips, 1000);

  const res = await worker.fetch(new Request('https://station.test/__station'), ENV);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  const status = await res.json();
  assert.deepEqual(status, { version: 1, players: 1, rooms: { floor: 1, smoke: 0 } });
  assert.equal(JSON.stringify(status).includes('guest'), false);
});

test('protocol parity: wallet, top-up, cashout, rooms and burn', async () => {
  build(60);
  const a = await new Client('A').connect();
  const b = await new Client('B').connect();
  const wa = await welcomed(a, 'welcome A');
  const wb = await welcomed(b, 'welcome B');
  assert.notEqual(wa.you, wb.you);
  assert.equal(wa.chips, 1000);
  assert.equal(wa.cigs, 0);
  a.clear(); b.clear();

  await a.send({ t: 'pos', x: -5, y: 9999, f: -1 });
  const moved = await b.expect((m) => m.t === 'moved', 'clamped move');
  assert.deepEqual([moved.x, moved.y, moved.f], [0, 1000, -1]);
  b.clear();

  await a.send({ t: 'settle', seq: 1, delta: -200 });
  let wallet = await a.expect((m) => m.t === 'wallet', 'wallet 1');
  assert.deepEqual([wallet.seq, wallet.chips], [1, 800]);
  assert.equal(b.has((m) => m.t === 'wallet'), false, 'wallet stays owner-only');

  await a.send({ t: 'settle', seq: 2, delta: -900, topup: true });
  wallet = await a.expect((m) => m.t === 'wallet' && m.seq === 2, 'top-up wallet');
  assert.deepEqual([wallet.chips, wallet.cigs], [100, 0]);
  assert.equal(a.has((m) => m.t === 'refuse'), false);

  await a.send({ t: 'settle', seq: 2, delta: 500 });   /* replay */
  await sleep(20);
  assert.equal(a.has((m) => m.t === 'wallet'), false, 'seq replay ignored');

  await a.send({ t: 'settle', seq: 3, delta: 1000 });
  wallet = await a.expect((m) => m.t === 'wallet' && m.seq === 3, 'rebuild the stack');
  assert.equal(wallet.chips, 1100);

  await a.send({ t: 'cashout', seq: 4 });
  const d = await a.expect((m) => m.t === 'dispense', 'dispense');
  assert.deepEqual([d.packs, d.cartons, d.loose], [1, 0, 1]);
  wallet = await a.expect((m) => m.t === 'wallet' && m.seq === 4, 'cashout wallet');
  assert.deepEqual([wallet.chips, wallet.cigs], [100, 10]);

  await b.send({ t: 'room', room: 'smoke', seq: 1 });
  const refusal = await b.expect((m) => m.t === 'refuse', 'nocigs');
  assert.deepEqual([refusal.code, refusal.seq], ['nocigs', 1]);

  await a.send({ t: 'room', room: 'smoke', seq: 5 });
  const ra = await a.expect((m) => m.t === 'roomed' && m.room === 'smoke', 'smoke roomed');
  assert.deepEqual(ra.players, []);
  assert.ok(ra.spot && Number.isFinite(ra.spot.x));

  await sleep(70);
  await live.alarm();
  let burn = await a.expect((m) => m.t === 'burn', 'first alarm burn');
  assert.equal(burn.left, 9);
  wallet = await a.expect((m) => m.t === 'wallet', 'burn wallet');
  assert.equal(wallet.cigs, 9);

  /* A very late wake must cost one cigarette, not drain the whole pack. */
  a.clear();
  await sleep(140);                      /* > two 60 ms burn intervals */
  const lateWakeAt = Date.now();
  await live.alarm();
  const lateBurns = a.pending.filter((m) => m.t === 'burn');
  assert.equal(lateBurns.length, 1, 'late alarm burns one cigarette only');
  assert.equal(lateBurns[0].left, 8);
  wallet = await a.expect((m) => m.t === 'wallet', 'late burn wallet');
  assert.equal(wallet.cigs, 8);
  const nextDue = a.attachment().burnDue;
  assert.ok(nextDue >= lateWakeAt + 59 && nextDue <= Date.now() + 61,
    'the next deadline is anchored to the wake, not the stale due time');

  await sleep(20);                       /* leave part-way through a cig */
  b.clear();
  await a.send({ t: 'room', room: 'floor', seq: 6 });
  await a.expect((m) => m.t === 'roomed' && m.room === 'floor', 'back to floor');
  const back = await b.expect((m) => m.t === 'join' && m.id === wa.you, 'floor join after smoke exit');
  assert.deepEqual([back.x, back.y, back.f], [40, 1000, -1], 'only x resets at the door');
  assert.deepEqual([a.attachment().x, a.attachment().y, a.attachment().f], [40, 1000, -1]);
  const partial = a.attachment().burnRemain;
  assert.ok(partial > 1 && partial < 60, `partial burn kept: ${partial}`);

  const reenteredAt = Date.now();
  await a.send({ t: 'room', room: 'smoke', seq: 7 });
  await a.expect((m) => m.t === 'roomed' && m.room === 'smoke', 're-entered smoke');
  assert.ok(a.attachment().burnDue > Date.now());
  assert.ok(Math.abs(a.attachment().burnDue - (reenteredAt + partial)) < 60,
    'resume uses leftover time, not a fresh pack');

  for (let i = 0; i < 12 && !a.has((m) => m.t === 'roomed' && m.room === 'floor'); i++) {
    await sleep(65);
    await live.alarm();
  }
  const last = a.pending.filter((m) => m.t === 'burn').pop();
  assert.equal(last.left, 0, 'the whole pack burns out');
  const forced = await a.expect((m) => m.t === 'roomed' && m.room === 'floor', 'forced floor');
  assert.ok(forced.players.some((p) => p.id === wb.you), 'B is still on the floor');

  await b.send({ t: 'bye' });
  const left = await a.expect((m) => m.t === 'left' && m.id === wb.you, 'bye broadcasts left');
  assert.equal(left.id, wb.you);
});

test('hibernation: a fresh DO keeps wallets, ids, deadlines and position', async () => {
  build(300);
  const a = await new Client('A').connect();
  const wa = await welcomed(a, 'welcome A');
  await a.send({ t: 'pos', x: 321, y: 654, f: -1 });
  await a.send({ t: 'cashout', seq: 1 });
  await a.expect((m) => m.t === 'wallet' && m.seq === 1, 'cashout wallet');
  await a.send({ t: 'room', room: 'smoke', seq: 2 });
  await a.expect((m) => m.t === 'roomed' && m.room === 'smoke', 'smoke before eviction');
  assert.deepEqual([a.attachment().x, a.attachment().y, a.attachment().f], [321, 654, -1],
    'entering smoke snapshots the last live position onto the socket');
  const dueBefore = a.attachment().burnDue;

  /* eviction: same storage, same live sockets, brand-new object */
  DO = new StationRoom(DO.state, ENV);

  await a.send({ t: 'settle', seq: 3, delta: 50 });
  const wallet = await a.expect((m) => m.t === 'wallet' && m.seq === 3, 'wallet after eviction');
  assert.deepEqual([wallet.chips, wallet.cigs], [50, 10]);
  assert.equal(a.attachment().burnDue, dueBefore, 'burn deadline survives the wake');

  const b = await new Client('B').connect();
  const wb = await welcomed(b, 'welcome after eviction');
  assert.equal(wb.you, wa.you + 1, 'ids continue from persisted meta');
  assert.deepEqual(wb.players, [], 'B sees only the floor; A is still smoking');
  assert.equal(a.attachment().chips, 50, 'A wallet survives on its socket');
  assert.equal(a.attachment().cigs, 10);
  assert.equal(a.attachment().room, 'smoke');
  assert.deepEqual([a.attachment().x, a.attachment().y, a.attachment().f], [321, 654, -1],
    'the last position snapshot survives the wake');

  await sleep(Math.max(0, dueBefore - Date.now()) + 15);
  await live.alarm();
  const burn = await a.expect((m) => m.t === 'burn', 'burn after eviction');
  assert.equal(burn.left, 9);
});

test('alarm sweep: a silent socket is closed and the room hears left', async () => {
  build();
  const a = await new Client('A').connect();
  const b = await new Client('B').connect();
  const wa = await welcomed(a, 'welcome A');
  await welcomed(b, 'welcome B');
  b.clear();

  DO.lastSeen.set(a.server, Date.now() - 71000);
  await live.alarm();
  assert.equal(a.dead, true, 'silent socket closed by the sweep');
  await DO.webSocketClose(a.server, 4000, 'station sweep', true);
  const left = await b.expect((m) => m.t === 'left' && m.id === wa.you, 'sweep left');
  assert.equal(left.id, wa.you);

  const res = await DO.statusJson();
  const status = await res.json();
  assert.equal(status.players, 1);
});

test('alarm sweep: a socket that never said hello is swept too', async () => {
  build();
  const ghost = await new Client('ghost').connect(live, '/__ws', false);
  assert.equal(ghost.attachment(), null, 'no player was minted');
  assert.equal(typeof DO.state._alarmAt(), 'number', 'upgrade schedules its own sweep');

  const before = await DO.statusJson();
  assert.deepEqual(await before.json(), {
    version: 1, players: 0, rooms: { floor: 0, smoke: 0 }
  });

  DO.lastSeen.set(ghost.server, Date.now() - 71000);
  await live.alarm();
  assert.equal(ghost.dead, true, 'pre-hello socket closed by the sweep');
  assert.equal(DO.state.getWebSockets().length, 0);
});

/* Relay integration tests — node --test test/
 * Every test boots a real server.mjs on a free port with BURN_MS=60 and
 * talks to it with Node's global WebSocket client. No test touches a real
 * pocket, and nothing is left listening or connected afterwards. */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/server.mjs', import.meta.url));

async function poll(fn, { timeout = 1500, every = 15, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) { last = e; }
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeout}ms waiting for ${what}` +
        (last ? `: ${last.message}` : ''));
    }
    await sleep(every);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close((err) => err ? reject(err) : resolve(port));
    });
  });
}

async function startFloor(t, burnMs = 60) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), BURN_MS: String(burnMs) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });

  const h = {
    port,
    child,
    sockets: new Set(),
    origin: `http://127.0.0.1:${port}`,
    ws: `ws://127.0.0.1:${port}/__ws`,
    logs: () => logs
  };
  t.after(async () => {
    for (const ws of h.sockets) { try { ws.terminate(); } catch (e) {} }
    await sleep(5);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      try {
        await poll(() => (child.exitCode !== null || child.signalCode !== null) ? true : null,
          { timeout: 1500, what: 'server shutdown' });
      } catch (e) {
        child.kill('SIGKILL');
      }
    }
  });

  await poll(async () => {
    const res = await fetch(`${h.origin}/__station`);
    if (!res.ok) throw new Error(`status ${res.status}`);
    await res.json();
    return true;
  }, { timeout: 3000, every: 20, what: 'relay to listen' });
  return h;
}

function connect(h) {
  const ws = new WebSocket(h.ws);
  h.sockets.add(ws);
  const c = {
    ws,
    inbox: [],
    send: async (msg) => {
      await poll(() => ws.readyState === WebSocket.OPEN ? true : null,
        { timeout: 1500, what: 'socket to open' });
      ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
    },
    clear: () => { c.inbox.length = 0; },
    has: (pred) => c.inbox.some(pred),
    take: (pred) => {
      const i = c.inbox.findIndex(pred);
      return i < 0 ? null : c.inbox.splice(i, 1)[0];
    },
    wait: (pred, what, timeout = 1500) =>
      poll(() => c.take(pred) || null, { timeout, what })
  };
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    c.inbox.push(msg);
  });
  ws.addEventListener('error', () => {}); /* close/error cleanup is in t.after */
  return c;
}

async function join(h, name) {
  const c = connect(h);
  await c.send({ t: 'hello', name });
  return c;
}
const welcomed = (c, what) => c.wait((m) => m.t === 'welcome', what);
async function quiet(c, pred, ms = 110) {
  c.clear();
  await sleep(ms);
  assert.equal(c.has(pred), false, 'unexpected message arrived');
}

test('hello/welcome: distinct ids, 1000 chips/0 cigs, roster, no names', async (t) => {
  const h = await startFloor(t);
  const a = await join(h, 'Alice');
  const wa = await welcomed(a, 'welcome A');
  assert.equal(wa.room, 'floor');
  assert.equal(wa.chips, 1000);
  assert.equal(wa.cigs, 0);
  assert.ok(Number.isInteger(wa.you));
  assert.deepEqual(wa.players, []);

  const b = await join(h, 'Bob');
  const wb = await welcomed(b, 'welcome B');
  assert.notEqual(wb.you, wa.you);
  assert.equal(wb.chips, 1000);
  assert.equal(wb.cigs, 0);
  const other = wb.players.find((p) => p.id === wa.you);
  assert.ok(other, 'B roster contains A');
  assert.equal(other.color, wa.color);
  const joined = await a.wait((m) => m.t === 'join' && m.id === wb.you, 'join A');
  assert.ok(Number.isFinite(joined.x) && Number.isFinite(joined.y));

  for (const m of [wa, wb, joined]) assert.equal('name' in m, false);
  assert.equal(JSON.stringify([wa, wb, joined]).includes('Alice'), false);
  assert.equal(JSON.stringify([wa, wb, joined]).includes('Bob'), false);
});

test('pos: same room only, clamped, non-numeric dropped', async (t) => {
  const h = await startFloor(t);
  const a = await join(h), b = await join(h);
  const wa = await welcomed(a, 'welcome A');
  await welcomed(b, 'welcome B');
  a.clear(); b.clear();

  await a.send({ t: 'pos', x: 20, y: 30, f: -1 });
  const moved = await b.wait((m) => m.t === 'moved', 'moved');
  assert.equal(moved.id, wa.you);
  assert.deepEqual([moved.x, moved.y, moved.f], [20, 30, -1]);
  assert.equal(a.has((m) => m.t === 'moved'), false, 'sender gets no echo');

  await a.send({ t: 'pos', x: -999, y: 9999, f: 1 });
  const clamped = await b.wait((m) => m.t === 'moved', 'clamped moved');
  assert.deepEqual([clamped.x, clamped.y, clamped.f], [0, 1000, 1]);

  await quiet(b, (m) => m.t === 'moved', 100); /* clear happens inside quiet */
  await a.send({ t: 'pos', x: 'not-a-number', y: 5 });
  await sleep(100);
  assert.equal(b.has((m) => m.t === 'moved'), false, 'NaN pos dropped');

  await a.send({ t: 'cashout', seq: 1 });
  await a.wait((m) => m.t === 'wallet' && m.seq === 1, 'cashout wallet');
  await a.send({ t: 'room', room: 'smoke', seq: 2 });
  await a.wait((m) => m.t === 'roomed' && m.room === 'smoke', 'smoke roomed');
  a.clear(); b.clear();
  await b.send({ t: 'pos', x: 111, y: 222 });
  await sleep(100);
  assert.equal(a.has((m) => m.t === 'moved'), false, 'floor pos never reaches smoke');
  await a.send({ t: 'pos', x: 333, y: 444 });
  await sleep(100);
  assert.equal(b.has((m) => m.t === 'moved'), false, 'smoke pos never reaches floor');
});

test('settle: wallet is owner-only, set/reset ignored, seq must increase and be an int', async (t) => {
  const h = await startFloor(t);
  const a = await join(h), b = await join(h);
  await welcomed(a, 'welcome A');
  await welcomed(b, 'welcome B');
  a.clear(); b.clear();

  await a.send({ t: 'settle', seq: 1, delta: 100 });
  const w1 = await a.wait((m) => m.t === 'wallet', 'wallet 1');
  assert.deepEqual({ seq: w1.seq, chips: w1.chips, cigs: w1.cigs },
    { seq: 1, chips: 1100, cigs: 0 });
  assert.equal(b.has((m) => m.t === 'wallet'), false, 'wallet stays with its owner');

  await a.send({ t: 'set', chips: 999999 });
  await a.send({ t: 'reset' });
  await sleep(100);
  assert.equal(a.has((m) => m.t === 'wallet'), false, 'set/reset ignored');

  await a.send({ t: 'settle', seq: 1, delta: 100 });   /* replay */
  await a.send({ t: 'settle', seq: 2.5, delta: 100 }); /* fractional seq */
  await a.send({ t: 'settle', seq: 2, delta: 1.5 });   /* fractional delta */
  await sleep(110);
  assert.equal(a.has((m) => m.t === 'wallet'), false, 'bad settles ignored');

  await a.send({ t: 'settle', seq: 2, delta: -100 });
  const w2 = await a.wait((m) => m.t === 'wallet', 'wallet 2');
  assert.deepEqual({ seq: w2.seq, chips: w2.chips, cigs: w2.cigs },
    { seq: 2, chips: 1000, cigs: 0 });
});

test('silent top-up: no refusal, stack is restored before a losing bet', async (t) => {
  const h = await startFloor(t);
  const a = await join(h);
  await welcomed(a, 'welcome');
  a.clear();

  await a.send({ t: 'settle', seq: 1, delta: -50 });
  const w1 = await a.wait((m) => m.t === 'wallet', 'top-up wallet');
  assert.equal(w1.chips, 950); /* 1000 + (-50), never a 'short' refusal */

  await a.send({ t: 'settle', seq: 2, delta: -2000 });
  const w2 = await a.wait((m) => m.t === 'wallet', 'emptied wallet');
  assert.equal(w2.chips, 0);

  await a.send({ t: 'settle', seq: 3, delta: -50 });
  const w3 = await a.wait((m) => m.t === 'wallet', 'second top-up wallet');
  assert.equal(w3.chips, 950);
  assert.equal(a.has((m) => m.t === 'refuse'), false, 'the floor never locks a player out');
});

test('top-up settle resets the stack before applying a short bet', async (t) => {
  const h = await startFloor(t);
  const a = await join(h);
  await welcomed(a, 'welcome');
  a.clear();

  await a.send({ t: 'settle', seq: 1, delta: -200 });
  const w1 = await a.wait((m) => m.t === 'wallet', 'mid stack');
  assert.equal(w1.chips, 800);

  a.clear();
  await a.send({ t: 'settle', seq: 2, delta: -900, topup: true });
  const w2 = await a.wait((m) => m.t === 'wallet' && m.seq === 2, 'top-up wallet');
  assert.equal(w2.chips, 100, '1000 - 900, not 800 - 900');
  assert.equal(a.has((m) => m.t === 'refuse'), false);
});

test('cashout: one pack dispensed, a second cashout is a calm wallet no-op', async (t) => {
  const h = await startFloor(t);
  const a = await join(h);
  const wa = await welcomed(a, 'welcome');
  a.clear();

  await a.send({ t: 'cashout', seq: 1 });
  const d = await a.wait((m) => m.t === 'dispense', 'dispense');
  assert.equal(d.id, wa.you);
  assert.deepEqual({ packs: d.packs, cartons: d.cartons, loose: d.loose },
    { packs: 1, cartons: 0, loose: 1 });
  const w1 = await a.wait((m) => m.t === 'wallet' && m.seq === 1, 'cashout wallet');
  assert.deepEqual({ chips: w1.chips, cigs: w1.cigs }, { chips: 0, cigs: 10 });

  a.clear();
  await a.send({ t: 'cashout', seq: 2 });
  const w2 = await a.wait((m) => m.t === 'wallet' && m.seq === 2, 'calm wallet');
  assert.deepEqual({ chips: w2.chips, cigs: w2.cigs }, { chips: 0, cigs: 10 });
  assert.equal(a.has((m) => m.t === 'refuse'), false);
  assert.equal(a.has((m) => m.t === 'dispense'), false, 'nothing left to dispense');
});

test('bouncer: no cigs gets nocigs; with cigs gets a smoke room with spots', async (t) => {
  const h = await startFloor(t);
  const a = await join(h), b = await join(h);
  const wa = await welcomed(a, 'welcome A');
  const wb = await welcomed(b, 'welcome B');
  a.clear(); b.clear();

  await a.send({ t: 'room', room: 'smoke', seq: 1 });
  const refusal = await a.wait((m) => m.t === 'refuse', 'nocigs refusal');
  assert.deepEqual({ code: refusal.code, seq: refusal.seq, chips: refusal.chips, cigs: refusal.cigs },
    { code: 'nocigs', seq: 1, chips: 1000, cigs: 0 });
  assert.equal(a.has((m) => m.t === 'roomed'), false);

  await a.send({ t: 'cashout', seq: 2 });
  await a.wait((m) => m.t === 'wallet' && m.seq === 2, 'A wallet');
  await b.send({ t: 'cashout', seq: 1 });
  await b.wait((m) => m.t === 'wallet' && m.seq === 1, 'B wallet');
  a.clear(); b.clear();

  await a.send({ t: 'room', room: 'smoke', seq: 3 });
  const ra = await a.wait((m) => m.t === 'roomed' && m.room === 'smoke', 'A smoke roomed');
  assert.deepEqual(ra.players, []);
  assert.ok(ra.spot && Number.isFinite(ra.spot.x), 'self spot is sent for the local smoker');
  await b.send({ t: 'room', room: 'smoke', seq: 2 });
  const rb = await b.wait((m) => m.t === 'roomed' && m.room === 'smoke', 'B smoke roomed');
  assert.equal(rb.players.length, 1);
  assert.equal(rb.players[0].id, wa.you);
  assert.ok(rb.players[0].spot && Number.isFinite(rb.players[0].spot.x) &&
    Number.isFinite(rb.players[0].spot.y), 'roster carries a smoke spot');
  assert.equal(rb.players[0].cigs, 10, 'roster carries the other smoker\'s count');

  const joined = await a.wait((m) => m.t === 'join' && m.id === wb.you, 'B joins smoke');
  assert.ok(joined.spot && Number.isFinite(joined.spot.x) &&
    Number.isFinite(joined.spot.y), 'join carries a smoke spot');
});

test('burn: smoke only, zero cigs ejects to floor, mid-cig exit resumes quickly', async (t) => {
  const h = await startFloor(t, 200);
  const a = await join(h);
  const wa = await welcomed(a, 'welcome');
  a.clear();

  await a.send({ t: 'cashout', seq: 1 });
  await a.wait((m) => m.t === 'wallet' && m.seq === 1, 'cashout wallet');
  await a.send({ t: 'room', room: 'smoke', seq: 2 });
  await a.wait((m) => m.t === 'roomed' && m.room === 'smoke', 'smoke roomed');

  const burn1 = await a.wait((m) => m.t === 'burn' && m.id === wa.you, 'first burn', 800);
  assert.equal(burn1.left, 9);
  const bw = await a.wait((m) => m.t === 'wallet', 'burn wallet');
  assert.equal(bw.cigs, 9);

  await sleep(60);                       /* leave part-way through the next cig */
  await a.send({ t: 'room', room: 'floor', seq: 3 });
  await a.wait((m) => m.t === 'roomed' && m.room === 'floor', 'floor roomed');
  await quiet(a, (m) => m.t === 'burn', 260); /* longer than one burn interval */
  assert.equal(a.has((m) => m.t === 'burn'), false, 'no burning outside smoke');

  await a.send({ t: 'room', room: 'smoke', seq: 4 });
  await a.wait((m) => m.t === 'roomed' && m.room === 'smoke', 're-entered smoke');
  const started = Date.now();
  const burn2 = await a.wait((m) => m.t === 'burn' && m.id === wa.you, 'resumed burn', 1000);
  const elapsed = Date.now() - started;
  assert.equal(burn2.left, 8, 'burn resumes with the next cig, not a fresh pack');
  assert.ok(elapsed < 180,
    `resumed tick took ${elapsed}ms — the partial burn must be honoured, not restarted`);

  const finalBurn = await a.wait((m) => m.t === 'burn' && m.left === 0, 'last burn', 3000);
  assert.equal(finalBurn.left, 0);
  const forced = await a.wait((m) => m.t === 'roomed' && m.room === 'floor', 'forced floor', 600);
  assert.deepEqual(forced.players, []);
});

test('disconnect broadcasts left; reconnect gets a new id and a fresh wallet', async (t) => {
  const h = await startFloor(t);
  const a = await join(h, 'First');
  const wa = await welcomed(a, 'welcome A');
  const b = await join(h, 'Second');
  const wb = await welcomed(b, 'welcome B');
  assert.ok(wb.players.some((p) => p.id === wa.you), 'B roster contains A');
  await a.wait((m) => m.t === 'join' && m.id === wb.you, 'A sees B join');
  b.clear();

  a.ws.close();
  await b.wait((m) => m.t === 'left' && m.id === wa.you, 'A left', 1000);

  const c = await join(h, 'Third');
  const wc = await welcomed(c, 'reconnect welcome');
  assert.notEqual(wc.you, wa.you);
  assert.equal(wc.chips, 1000);
  assert.equal(wc.cigs, 0);
  assert.ok(wc.players.some((p) => p.id === wb.you), 'roster omits the departed');
  assert.equal(wc.players.some((p) => p.id === wa.you), false);
  const status = await (await fetch(`${h.origin}/__station`)).json();
  assert.equal(status.players, 2);
});

test('static guards: dotfiles and encoded escape are 403; /__station has no names', async (t) => {
  const h = await startFloor(t);
  const a = await join(h, 'SecretHighRoller');
  await welcomed(a, 'welcome');

  assert.equal((await fetch(`${h.origin}/.assetsignore`)).status, 403);
  assert.equal((await fetch(`${h.origin}/%2e%2e%2fREADME.md`)).status, 403);

  const res = await fetch(`${h.origin}/__station`);
  assert.equal(res.status, 200);
  const text = await res.text();
  const body = JSON.parse(text);
  assert.equal(body.version, 1);
  assert.ok(body.players >= 1);
  assert.equal(typeof body.rooms.floor, 'number');
  assert.equal(typeof body.rooms.smoke, 'number');
  assert.equal('names' in body, false, 'status endpoint exposes no names');
  assert.equal(text.includes('SecretHighRoller'), false);

  const root = await fetch(`${h.origin}/`);
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-type') || '', /html/);
});

/* ============================================================================
   net.js — transport, wallet mirror, and settle batching.

   The station owns the real balance. This file keeps a synchronous mirror so
   the deck and its same-origin games never have to wait for a round trip.
   On http(s): one WebSocket to /__ws. On file:// (or an unreachable relay):
   a local Station running solo in this tab. No BroadcastChannel in the slice.
   ============================================================================ */
(function () {
  'use strict';

  var C = (window.Station && window.Station.CONST) || {
    START_CHIPS: 1000, CHIPS_PER_CIG: 100, CIGS_PER_PACK: 10,
    PACKS_PER_CARTON: 10, BURN_MS: 3000, PACK_COST: 1000, MAX_DELTA: 1000000
  };

  var State = {
    me: { id: null, color: null, chips: null, cigs: 0, room: 'floor', pos: { x: 500, y: 500, f: 1 }, spot: null },
    players: new Map(),
    connected: false,
    solo: false,
    status: 'idle'
  };

  var handlers = {};
  var confirmed = null;              // last wallet/refuse balance
  var pendingTotal = 0;              // not yet flushed
  var lastSource = 'game';
  var inflight = new Map();          // seq -> {delta, topup}
  var seq = 0;
  var flushTimer = null;
  var frame = null;
  var ws = null, station = null, conn = null, sendFn = null;
  var retry = 0, retryTimer = null, intentional = false, greeted = false;

  function on(name, fn) {
    (handlers[name] || (handlers[name] = [])).push(fn);
  }
  function emit(name, arg) {
    var list = handlers[name];
    if (!list) return;
    for (var i = 0; i < list.length; i++) { try { list[i](arg); } catch (e) { /* keep the loop alive */ } }
  }
  function send(msg) {
    if (sendFn) sendFn(msg);
  }
  function displayChips() {
    if (confirmed == null) return null;
    var bal = confirmed;
    inflight.forEach(function (e) {
      if (e.topup) bal = C.START_CHIPS;
      bal = Math.max(0, bal + e.delta);
    });
    return Math.max(0, bal + pendingTotal);
  }
  function postBalance() {
    if (!frame || State.me.chips == null) return;
    const w = frame.contentWindow;
    if (!w) return;                               // the iframe has not navigated yet
    try { w.postMessage({ __casinoBalance: true, balance: State.me.chips }, '*'); } catch (e) { }
  }
  function applyWallet(m) {
    confirmed = Math.max(0, Math.round(Number(m.chips) || 0));
    inflight.forEach(function (e, s) { if (s <= m.seq) inflight.delete(s); });
    State.me.chips = displayChips();
    State.me.cigs = Math.max(0, Math.round(Number(m.cigs) || 0));
    postBalance();
  }
  function resetForWelcome(m) {
    confirmed = m.chips;
    pendingTotal = 0;
    inflight.clear();
    seq = 0;
    State.players.clear();
    State.me = {
      id: m.you, color: m.color, chips: m.chips, cigs: m.cigs,
      room: m.room || 'floor', pos: { x: 500, y: 500, f: 1 }, spot: null
    };
    (m.players || []).forEach(function (p) { State.players.set(p.id, p); });
    State.connected = true;
    greeted = true;
    retry = 0;
    postBalance();
  }

  function handle(m) {
    if (!m || typeof m !== 'object') return;
    switch (m.t) {
      case 'welcome':
        resetForWelcome(m);
        emit('welcome', m);
        break;
      case 'roomed':
        State.me.room = m.room;
        State.me.spot = m.spot == null ? null : m.spot;
        State.players.clear();
        (m.players || []).forEach(function (p) { State.players.set(p.id, p); });
        emit('roomed', m);
        break;
      case 'join':
        State.players.set(m.id, m);
        emit('join', m);
        break;
      case 'left':
        State.players.delete(m.id);
        emit('left', m);
        break;
      case 'moved': {
        var p = State.players.get(m.id);
        if (p) { p.x = m.x; p.y = m.y; p.f = m.f; }
        emit('moved', m);
        break;
      }
      case 'wallet':
        applyWallet(m);
        emit('wallet', m);
        break;
      case 'refuse':
        applyWallet(m);
        emit('refuse', m);
        break;
      case 'dispense':
        emit('dispense', m);
        break;
      case 'burn':
        emit('burn', m);
        break;
      default:
        break;
    }
  }

  function flush() {
    flushTimer = null;
    var delta = pendingTotal;
    if (!delta) return;
    pendingTotal = 0;
    var s = ++seq;
    inflight.set(s, { delta: delta, topup: false });
    send({ t: 'settle', seq: s, game: lastSource, delta: delta });
  }
  function scheduleFlush() {
    if (flushTimer == null) flushTimer = setTimeout(flush, 250);
  }

  function wsUrl() {
    try {
      var q = new URLSearchParams(location.search);
      var raw = q.get('server');
      if (raw) {
        if (/^wss?:\/\//i.test(raw)) return raw;
        if (/^https?:\/\//i.test(raw)) return raw.replace(/^http/i, 'ws').replace(/\/$/, '') + '/__ws';
        return (location.protocol === 'https:' ? 'wss://' : 'ws://') + raw.replace(/\/$/, '') + '/__ws';
      }
      if (location.protocol === 'http:' || location.protocol === 'https:')
        return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/__ws';
    } catch (e) { /* file:// or weird URL */ }
    return null;
  }

  function startSolo() {
    if (station) return;
    State.solo = true;
    State.status = 'solo';
    station = window.Station.create({});
    conn = station.open(function (m) { handle(m); });
    sendFn = function (m) { conn.recv(m); };
    emit('status', State.status);
    send({ t: 'hello' });
  }

  function connect(url) {
    State.status = 'connecting';
    emit('status', State.status);
    try { ws = new WebSocket(url); } catch (e) { startSolo(); return; }
    ws.onopen = function () {
      retry = 0;
      State.status = 'connected';
      emit('status', State.status);
      sendFn = function (m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
      sendFn({ t: 'hello' });
    };
    ws.onmessage = function (e) {
      var m = null;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      handle(m);
    };
    ws.onerror = function () { /* close handler decides the fallback */ };
    ws.onclose = function () {
      ws = null;
      sendFn = null;
      State.connected = false;
      if (intentional || station) return;
      if (!greeted) { startSolo(); return; }             // relay never answered: solo
      retry++;
      var wait = Math.min(8000, Math.round(800 * Math.pow(1.7, retry - 1)));
      State.status = 'retrying';
      emit('status', State.status);
      retryTimer = setTimeout(function () { connect(url); }, wait);
    };
  }

  var Net = {
    State: State,
    C: C,

    on: on,

    join: function () {
      if (State.status !== 'idle') return;
      greeted = false;
      var url = wsUrl();
      if (url) connect(url);
      else startSolo();
    },

    get: function () { return State.me.chips == null ? C.START_CHIPS : State.me.chips; },

    /* Optimistic chip change. A short bet is silently promoted to a fresh
       starting stack before it is applied — the floor never locks a player out. */
    add: function (n, source) {
      n = Math.round(Number(n) || 0);
      if (!n) return Net.get();
      lastSource = source || (State.me.room === 'smoke' ? 'burn' : 'game');
      var cur = displayChips();
      if (cur == null) cur = C.START_CHIPS;
      // A short bet is its own settle: the station resets to a fresh stack
      // before applying it. Flush anything older first so order is preserved.
      if (n < 0 && cur + n < 0) {
        flush();
        var s = ++seq;
        inflight.set(s, { delta: n, topup: true });
        send({ t: 'settle', seq: s, game: lastSource, delta: n, topup: true });
        State.me.chips = displayChips();
        postBalance();
        return State.me.chips;
      }
      pendingTotal += n;
      State.me.chips = displayChips();
      postBalance();
      if (pendingTotal) scheduleFlush();
      return State.me.chips;
    },

    cashout: function () {
      flush();                           // never cash out with a bet still in the mailbox
      var s = ++seq;
      send({ t: 'cashout', seq: s });
    },

    room: function (room) {
      send({ t: 'room', room: room, seq: ++seq });
    },

    pos: function (x, y, f) {
      send({ t: 'pos', x: Math.round(x), y: Math.round(y), f: f === -1 ? -1 : 1 });
    },

    bye: function () { send({ t: 'bye' }); },

    setFrame: function (w) {
      frame = w || null;
      postBalance();
    },

    teardown: function () {
      intentional = true;
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (ws) { try { ws.close(); } catch (e) { } ws = null; }
      if (conn) { conn.close(); conn = null; }
      if (station) { station.destroy(); station = null; }
      sendFn = null;
      frame = null;
      State.connected = false;
      State.status = 'closed';
    }
  };

  window.Net = Net;
})();

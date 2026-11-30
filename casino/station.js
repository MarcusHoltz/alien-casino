/* ============================================================================
   station.js — the rules of the gambling floor.

   Classic script (no import/export) so the very same file runs in a browser on
   file:// and in the Node relay. The station is the only writer of chips and
   cigarettes; clients keep a mirror for synchronous reads.

   Public surface:
     Station.CONST
     Station.create({ burnMs }) -> station
       station.open(sendFn) -> conn
         conn.recv(msg)   client -> station
         conn.close()     disconnect
       station.snapshot()
       station.destroy()
   ============================================================================ */
(function (root) {
  'use strict';

  var CONST = {
    START_CHIPS: 1000,
    CHIPS_PER_CIG: 100,
    CIGS_PER_PACK: 10,
    PACKS_PER_CARTON: 10,
    BURN_MS: 3000,
    MAX_DELTA: 1000000,
    get PACK_COST() { return this.CHIPS_PER_CIG * this.CIGS_PER_PACK; }
  };

  // teal and red are reserved for hover/refusal on the deck
  var COLORS = [
    '#6f5f9e', '#a88f4e', '#a4586e', '#4f7fb5',
    '#638b80', '#9a705e', '#6d7694', '#8b7fa6'
  ];

  function clamp(n, lo, hi) { return n < lo ? lo : n > hi ? hi : n; }
  function isInt(n) { return typeof n === 'number' && isFinite(n) && Math.floor(n) === n; }

  function create(opts) {
    opts = opts || {};
    var burnMs = Number(opts.burnMs);
    if (!isFinite(burnMs) || burnMs < 10) burnMs = CONST.BURN_MS;

    var players = new Map();
    var rooms = { floor: new Set(), smoke: new Set() };
    var nextId = 1, colorSeq = 0, alive = true;

    function send(conn, msg) {
      if (!conn || conn.dead || typeof conn.send !== 'function') return;
      try { conn.send(msg); } catch (e) { /* a broken peer never breaks the floor */ }
    }
    function sendRoom(room, msg, except) {
      var set = rooms[room];
      if (!set) return;
      set.forEach(function (p) { if (p !== except) send(p.conn, msg); });
    }
    function roster(room, except) {
      var out = [];
      rooms[room].forEach(function (p) {
        if (p === except) return;
        var row = { id: p.id, color: p.color, x: p.pos.x, y: p.pos.y, f: p.pos.f };
        if (room === 'smoke') { row.spot = p.spot; row.cigs = p.cigs; }
        out.push(row);
      });
      return out;
    }
    function roomed(p) {
      send(p.conn, { t: 'roomed', room: p.room, spot: p.spot, players: roster(p.room, p) });
    }
    function wallet(p, seq) {
      send(p.conn, { t: 'wallet', seq: seq == null ? p.seq : seq, chips: p.chips, cigs: p.cigs });
    }
    function refuse(p, seq, code) {
      send(p.conn, { t: 'refuse', seq: seq, code: code, chips: p.chips, cigs: p.cigs });
    }
    function leaveRoom(p) { if (rooms[p.room]) rooms[p.room].delete(p); }
    function joinRoom(p, room) { leaveRoom(p); p.room = room; rooms[room].add(p); }

    function stopBurn(p) {
      if (p.burnTimer) { clearInterval(p.burnTimer); p.burnTimer = null; }
    }
    function startBurn(p, firstMs) {
      stopBurn(p);
      p.burnStart = Date.now();
      var wait = Number.isFinite(firstMs) && firstMs > 0 ? firstMs : burnMs;
      function tick() {
        if (!alive || p.dead || p.room !== 'smoke') { stopBurn(p); return; }
        p.cigs = Math.max(0, p.cigs - 1);
        p.burnStart = Date.now();          // remaining time always refers to this cig
        p.burnRemain = burnMs;
        sendRoom('smoke', { t: 'burn', id: p.id, left: p.cigs });
        wallet(p);
        if (p.cigs === 0) {
          stopBurn(p);
          joinRoom(p, 'floor');
          sendRoom('smoke', { t: 'left', id: p.id });
          sendRoom('floor', { t: 'join', id: p.id, color: p.color, x: p.pos.x, y: p.pos.y, f: p.pos.f }, p);
          roomed(p);
          return;
        }
        p.burnTimer = setTimeout(tick, burnMs);   // keep the pack burning
      }
      p.burnTimer = setTimeout(tick, wait);
    }

    function kill(p) {
      if (!p || p.dead) return;
      stopBurn(p);
      leaveRoom(p);
      sendRoom(p.room, { t: 'left', id: p.id });
      players.delete(p.id);
      p.dead = true;
      if (p.conn) p.conn.player = null;
    }

    function onHello(conn) {
      if (conn.player) return;
      var p = {
        id: nextId++,
        name: 'guest-' + nextId,           // logs only; never sent to clients
        color: COLORS[colorSeq++ % COLORS.length],
        chips: CONST.START_CHIPS,
        cigs: 0,
        room: 'floor',
        pos: { x: 120 + Math.floor(Math.random() * 760), y: 300 + Math.floor(Math.random() * 400), f: 1 },
        spot: null,
        seq: 0,
        burnTimer: null,
        burnRemain: burnMs,
        burnStart: 0,
        conn: conn,
        dead: false
      };
      conn.player = p;
      players.set(p.id, p);
      joinRoom(p, 'floor');
      send(conn, {
        t: 'welcome', you: p.id, color: p.color, room: 'floor',
        players: roster('floor', p), chips: p.chips, cigs: p.cigs
      });
      sendRoom('floor', { t: 'join', id: p.id, color: p.color, x: p.pos.x, y: p.pos.y, f: p.pos.f }, p);
    }

    function onPos(p, m) {
      if (p.room !== 'floor') return;            // the smoke room ignores walking
      var x = Number(m.x), y = Number(m.y);
      if (!isFinite(x) || !isFinite(y)) return;
      p.pos = { x: clamp(Math.round(x), 0, 1000), y: clamp(Math.round(y), 0, 1000), f: m.f === -1 ? -1 : 1 };
      sendRoom('floor', { t: 'moved', id: p.id, x: p.pos.x, y: p.pos.y, f: p.pos.f }, p);
    }

    function onSettle(p, m) {
      var seq = m.seq, delta = m.delta;
      if (!isInt(seq) || seq <= p.seq) return;
      if (!isInt(delta) || Math.abs(delta) > CONST.MAX_DELTA) return;
      p.seq = seq;
      // The floor never locks a player out: a bet that would go short is
      // silently restored to the starting stack before the bet is applied.
      if (m.topup === true && delta < 0 && p.chips + delta < 0) p.chips = CONST.START_CHIPS;
      if (delta < 0 && p.chips + delta < 0) p.chips = Math.max(0, CONST.START_CHIPS + delta);
      else p.chips = Math.max(0, p.chips + delta);
      wallet(p, seq);
    }

    function onCashout(p, m) {
      var seq = isInt(m.seq) ? m.seq : p.seq;
      var packs = Math.floor(p.chips / CONST.PACK_COST);
      if (packs > 0 && p.room === 'floor') {
        p.chips -= packs * CONST.PACK_COST;
        p.cigs += packs * CONST.CIGS_PER_PACK;
        sendRoom('floor', {
          t: 'dispense', id: p.id, packs: packs,
          cartons: Math.floor(packs / CONST.PACKS_PER_CARTON),
          loose: packs % CONST.PACKS_PER_CARTON
        });
      }
      wallet(p, seq);                            // nothing to convert is a calm no-op
    }

    function onRoom(p, m) {
      var want = m.room;
      if (want !== 'floor' && want !== 'smoke') return;
      if (want === p.room) { roomed(p); return; }
      if (want === 'smoke' && p.cigs <= 0) { refuse(p, m.seq, 'nocigs'); return; }
      var old = p.room;
      stopBurn(p);
      if (want === 'smoke') {
        p.spot = { x: 80 + Math.floor(Math.random() * 840), y: 80 + Math.floor(Math.random() * 840) };
      } else {
        p.burnRemain = p.burnStart ? clamp(burnMs - (Date.now() - p.burnStart), 1, burnMs) : burnMs;
        p.spot = null;
        p.pos.x = 40;                             // back in through the door
      }
      joinRoom(p, want);
      sendRoom(old, { t: 'left', id: p.id });
      sendRoom(want, {
        t: 'join', id: p.id, color: p.color,
        x: p.pos.x, y: p.pos.y, f: p.pos.f, spot: p.spot
      }, p);
      roomed(p);
      if (want === 'smoke') startBurn(p, p.burnRemain);
    }

    return {
      CONST: CONST,

      open: function (sendFn) {
        var conn = {
          send: sendFn,
          player: null,
          dead: false,
          recv: function (m) {
            if (conn.dead || !m || typeof m !== 'object') return;
            if (m.t === 'hello') { onHello(conn); return; }
            var p = conn.player;
            if (!p || p.dead) return;
            try {
              if (m.t === 'pos') return onPos(p, m);
              if (m.t === 'settle') return onSettle(p, m);
              if (m.t === 'cashout') return onCashout(p, m);
              if (m.t === 'room') return onRoom(p, m);
              if (m.t === 'bye') return conn.close();
            } catch (e) { /* one bad message never takes the floor down */ }
          },
          close: function () {
            if (conn.player) kill(conn.player);
            conn.dead = true;
          }
        };
        return conn;
      },

      snapshot: function () {
        return {
          version: 1,
          players: players.size,
          rooms: { floor: rooms.floor.size, smoke: rooms.smoke.size }
        };
      },

      destroy: function () {
        alive = false;
        players.forEach(function (p) { stopBurn(p); p.dead = true; });
        players.clear();
        rooms.floor.clear();
        rooms.smoke.clear();
      }
    };
  }

  root.Station = { CONST: CONST, create: create };
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ============================================================================
   casino.js — the deck.
   One canvas. Everything on it is fillRect pixel art from px.js. Nothing here
   is readable: quantities are inscriptions in the session numeral set, labels
   are wordmarks of 2-4 glyphs, feedback is color + motion, never text.

   Preserved from the previous build (unchanged contracts):
     · ?g= deep links + pushState/popstate + replaceState-on-close
     · shared session wallet (station-owned; nothing persisted)
     · postMessage bridge guarded by e.source === frame.contentWindow
     · window.Casino direct bridge for same-origin games
     · drag-to-rearrange machines (persisted)
   ============================================================================ */
(() => {
  'use strict';

  const PX = window.PX, PAL = PX.PAL;
  const LIST = (typeof GAMES !== 'undefined') ? GAMES : [];
  const CAS = (typeof CASINO !== 'undefined') ? CASINO : { startChips: 1000 };

  /* ------------------------------------------------------------ constants */
  // LW/LH/MY/FLOOR_Y/COLS/OFF are recomputed by fit() for the current viewport
  let LW = 320, LH = 180, MY = 66, OFF = 0, COLS = 7;
  const HUD_H = 16;
  const MW = 56, MH = 76, ROW_H = 90, GAP = 6;               // machine box, row pitch, min gap
  let FLOOR_Y = MY + MH;                                      // floor line
  const N = Math.max(1, LIST.length);
  // grid slot i: rows of COLS machines, each row centered
  function slotPos(i) {
    const r = Math.floor(i / COLS), c = i % COLS;
    const inRow = Math.min(COLS, N - r * COLS);
    const sp = Math.floor(LW / COLS);
    return { x: Math.round((LW - inRow * sp) / 2 + c * sp + (sp - MW) / 2), y: MY + r * ROW_H };
  }
  const ACCENT_KEYS = { teal: PAL.teal, violet: PAL.violet, gold: PAL.gold, rose: PAL.rose, blue: PAL.blue, ink: PAL.boneD };
  const DIM_KEYS = { teal: PAL.tealD, violet: '#3a3354', gold: '#4e4227', rose: '#4e2a37', blue: '#2a4258', ink: '#2a2e38' };
  const TITLES = {
    lobby: '\u2B2C \u25C8 \u27E0',
    slot: '\u25C7 \u27E0',
    table: '\u2B21 \u25C8',
    video: '\u25C8 \u2B2C',
  };

  /* ---------------------------------------------------------------- wallet */
  const Chips = {
    // The station owns the wallet. These are synchronous mirrors so the deck
    // and its same-origin machines never have to wait for a round trip.
    get() { return Net.get(); },
    set() {
      chipsFlashUntil = NOW() + 320;
      try { window.dispatchEvent(new CustomEvent('casino:chips', { detail: Net.get() })); } catch (e) { }
      return Net.get();                       // no-ops: only the station writes chips
    },
    add(n) {
      chipsFlashUntil = NOW() + 320;
      try { window.dispatchEvent(new CustomEvent('casino:chips', { detail: Net.get() })); } catch (e) { }
      return Net.add(n, 'deck');
    },
    reset() { return Net.get(); },            // no-ops: reload is the only reset
  };

  /* ------------------------------------------------------------ the floor */
  const scene = document.getElementById('scene');
  const ctx = scene.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  const pbar = document.getElementById('pbar');
  const pctx = pbar.getContext('2d');
  pctx.imageSmoothingEnabled = false;
  const player = document.getElementById('player');
  const stage = document.getElementById('stage');

  // Pick the largest pixel scale (a whole number of device pixels per art pixel)
  // at which every machine fits on the viewport, then size the room to match.
  // Wide screens get one row; phones get several columns/rows.
  let SCALE = 3;
  function fit() {
    const dpr = window.devicePixelRatio || 1;
    let pick = null;
    for (let k = Math.floor(6 * dpr); k >= 1 && !pick; k--) {
      const s = k / dpr, w = Math.floor(innerWidth / s), h = Math.floor(innerHeight / s);
      const cols = Math.max(1, Math.min(N, Math.floor((w - GAP) / (MW + GAP))));
      const need = 66 + (Math.ceil(N / cols) - 1) * ROW_H + MH + 16;
      if (w >= MW + 2 * GAP && need <= h) pick = { s, w, h, cols, need };
    }
    if (!pick) {          // tiny viewport: 1 css px per art pixel, may overflow
      const w = innerWidth, h = innerHeight;
      const cols = Math.max(1, Math.min(N, Math.floor((w - GAP) / (MW + GAP))));
      pick = { s: 1, w, h, cols, need: 66 + (Math.ceil(N / cols) - 1) * ROW_H + MH + 16 };
    }
    SCALE = pick.s; LW = pick.w; LH = pick.h; COLS = pick.cols;
    OFF = Math.max(0, Math.min(30, (LH - pick.need) >> 1));
    MY = 66 + OFF; FLOOR_Y = MY + MH;

    scene.width = LW; scene.height = LH;
    pbar.width = LW; pbar.height = HUD_H;
    ctx.imageSmoothingEnabled = false; pctx.imageSmoothingEnabled = false;
    scene.style.width = LW * SCALE + 'px';
    scene.style.height = LH * SCALE + 'px';
    pbar.style.width = LW * SCALE + 'px';
    pbar.style.height = HUD_H * SCALE + 'px';

    wall.cv.width = LW; wall.cv.height = LH;
    wall.ctx.imageSmoothingEnabled = false;
    paintWall(wall.ctx);
    eyeCarpet.x = (LW - 27) >> 1; eyeCarpet.y = LH - 32;
    PX.drawGlyph(wall.ctx, eyeNoPupil, eyeCarpet.x, eyeCarpet.y, 3, '#182620', '#1d3a30');
    makeWindows();
    hatch.x = LW - 36; hatch.y = 22 + (OFF >> 1);
    fixtures.cashier.x = LW - 40; fixtures.cashier.y = 20 + (OFF >> 1);
    fixtures.bouncer.x = 4; fixtures.bouncer.y = 18 + (OFF >> 1);
  }

  /* ------------------------------------------------------- session objects */
  const NOW = () => performance.now();
  const bootUntil = NOW() + 1500;
  const deckMark = PX.wordmark('deck', 3);
  const viewSigil = PX.glyphs[PX.hashStr('view') % PX.glyphCount];
  const wedgeSigil = PX.glyphs[PX.hashStr('wedge') % PX.glyphCount];
  const hatchSigil = PX.glyphs[PX.hashStr('hatch') % PX.glyphCount];
  const luckyIdx = PX.randInt(N);

  // machines, in the visitor's saved order if there is one
  let order = [];
  try {
    const saved = JSON.parse(localStorage.getItem('nebula-order') || '[]');
    if (Array.isArray(saved)) order = saved.filter((id) => LIST.some((g) => g.id === id));
  } catch (e) { order = []; }
  for (const g of LIST) if (!order.includes(g.id)) order.push(g.id);

  const MACHINES = order.map((id) => {
    const g = LIST.find((x) => x.id === id);
    return {
      g,
      accent: ACCENT_KEYS[g.color] || PAL.teal,
      dim: DIM_KEYS[g.color] || PAL.tealD,
      dormant: !g.file,
      mark: PX.wordmark(g.id, 3),
      gIdx: PX.randInt(PX.glyphCount),
      nextSwap: 0,
      showEye: false,
      flashUntil: 0,        // white power flash
      redUntil: 0,          // dormant: refusal sigil
      flickerUntil: 0,      // dormant: flicker
    };
  });

  /* --------------------------------------------------------- static layers */
  // wall + ceiling trim, drawn once per session
  const wall = PX.makeCanvas(LW, LH);
  function paintWall(c) {
    c.fillStyle = PAL.bg; c.fillRect(0, 0, LW, LH);
    c.fillStyle = '#0e1014'; c.fillRect(0, HUD_H, LW, MY - HUD_H);         // wall
    c.fillStyle = PAL.ink; c.fillRect(0, HUD_H, LW, 1);                    // seam
    c.fillStyle = PAL.panel; c.fillRect(0, MY - 4, LW, 4);                 // wainscot
    c.fillStyle = PAL.line; c.fillRect(0, MY - 4, LW, 1);
    c.fillStyle = PAL.bgDeep; c.fillRect(0, FLOOR_Y, LW, LH - FLOOR_Y);    // void below carpet
    c.fillStyle = PAL.panel2; c.fillRect(4, MY - 7, LW - 8, 1);            // conduit run
    // carpet
    for (let ty = 0; ty < LH - FLOOR_Y; ty++) for (let tx = 0; tx < Math.ceil(LW / 8); tx++) {
      const x = tx * 8, y = FLOOR_Y + ty;
      const even = ((tx >> 1) + (ty >> 1)) & 1;
      c.fillStyle = even ? '#170d18' : '#141020';
      c.fillRect(x, y, 8, 1);
    }
    // diamond lattice
    c.fillStyle = PAL.tealDD;
    for (let y = FLOOR_Y + 4; y < LH - 6; y += 10) {
      for (let x = 8; x < LW; x += 20) {
        const yy = y + ((x / 20 | 0) & 1) * 5;
        c.fillRect(x, yy, 1, 1); c.fillRect(x - 2, yy + 2, 1, 1); c.fillRect(x + 2, yy + 2, 1, 1); c.fillRect(x, yy + 4, 1, 1);
      }
    }
    // quiet sigils woven into the weave
    for (let i = 0; i < 9; i++) {
      const gx = 12 + PX.randInt(LW - 40), gy = FLOOR_Y + 6 + PX.randInt(24);
      PX.drawGlyph(c, PX.glyphs[PX.randInt(PX.glyphCount)], gx, gy, 1, '#221830', '#2b3f36');
    }
    // border dashes
    for (let x = 0; x < LW; x += 6) {
      c.fillStyle = (x / 6) & 1 ? PAL.boneD : PAL.ink;
      c.fillRect(x, FLOOR_Y, 4, 1);
      c.fillRect(x, LH - 2, 4, 1);
      c.fillStyle = PAL.bgDeep;
      c.fillRect(x, LH - 1, 4, 1);
    }
  }

  // the watching eye, woven into the carpet (pupil painted live so it can blink)
  const eyeCarpet = { x: 146, y: 148 };
  const eyeNoPupil = (() => {
    const g = { w: PX.eye.w, h: PX.eye.h, c: new Uint8Array(PX.eye.c) };
    g.c[4 * g.w + 4] = 0;
    return g;
  })();

  // portholes: spread over the wall, left of the hatch
  let WINDOWS = [];
  function makeWindows() {
    WINDOWS = [];
    const wn = Math.max(1, Math.floor((LW - 40) / 90));
    for (let n = 0; n < wn; n++) {
      const w = { cx: Math.round((LW - 40) * (n + 0.5) / wn), cy: 36 + (OFF >> 1), rx: 19, ry: 12, stars: [] };
      for (let i = 0; i < 9 + PX.randInt(5); i++)
        w.stars.push({ x: PX.randInt(38) - 19, y: PX.randInt(24) - 12, tw: PX.randInt(220) });
      w.shoot = null;
      w.nextShoot = NOW() + 14000 + PX.randInt(26000);
      WINDOWS.push(w);
    }
  }
  function inWindow(w, dx, dy) { return (dx * dx) / (w.rx * w.rx) + (dy * dy) / (w.ry * w.ry) <= 1; }

  /* ------------------------------------------------------------ live state */
  let chipsFlashUntil = 0;
  const toast = { glyph: null, color: PAL.teal, t0: 0, until: 0 };
  function showToast(color) {
    toast.glyph = PX.glyphs[PX.randInt(PX.glyphCount)];
    toast.color = color;
    toast.t0 = NOW(); toast.until = toast.t0 + 2300;
  }
  const parts = [];
  function spark(x, y, color, n, spread) {
    for (let i = 0; i < (n || 4); i++) {
      const a = PX.rand() * Math.PI * 2, v = 0.4 + PX.rand() * (spread || 1.2);
      parts.push({ type: 'spark', x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 0.4, g: 0.04, life: 26 + PX.randInt(16), max: 42, color });
    }
  }
  function chipBurst(x, y, n) {
    const denoms = [1, 5, 25, 100, 500];
    for (let i = 0; i < (n || 8); i++) {
      parts.push({
        type: 'chip', x, y,
        vx: (PX.rand() - 0.5) * 2.2, vy: -1.6 - PX.rand() * 1.6, g: 0.09,
        life: 60 + PX.randInt(30), max: 90,
        denom: denoms[PX.randInt(5)],
      });
    }
  }
  function ring(x, y, color) {
    parts.push({ type: 'ring', x, y, r: 2, life: 22, max: 22, color: color || PAL.teal });
  }

  // the custodian droid: crosses the carpet now and then, buffing it clean
  const droid = { active: false, x: 0, y: 0, dir: 1, bob: 0, chipGiven: false, cleaned: [], nextAt: NOW() + 16000 + PX.randInt(20000) };
  const cleanedTiles = [];   // {tx, ty, born}

  const hatch = { x: 284, y: 22, w: 30, h: 30, animT0: -1, cooldownUntil: 0 };
  // Service points live in the wall band above the machines, so fit()'s
  // machine-row math does not have to change.
  const fixtures = {
    cashier: { x: 280, y: 20, w: 36, h: 32 },
    bouncer: { x: 4, y: 18, w: 20, h: 34 }
  };
  const avatars = new Map();        // remote players, eased toward their target
  let myPos = { x: 160, y: 0, f: 1 };
  let walkTo = null;
  let lastPosSent = 0, lastPosAt = 0;
  const held = new Set();
  const sleep = { lastInput: NOW() };
  const mouse = { x: -99, y: -99, seen: false, down: false };
  let hoverKind = '', hoverIdx = -1;
  let drag = null;           // {mi, startX, startY, moved}
  let wordClicks = 0, wordClickAt = 0, eyeEventUntil = 0;

  /* ----------------------------------------------------------- hit testing */
  function machineAt(x, y) {
    for (let i = 0; i < MACHINES.length; i++) {
      const p = slotPos(i);
      if (x >= p.x && x <= p.x + MW && y >= p.y && y <= p.y + MH) return i;
    }
    return -1;
  }
  function inHatch(x, y) { return x >= hatch.x && x <= hatch.x + hatch.w && y >= hatch.y && y <= hatch.y + hatch.h; }
  function inDroid(x, y) { return droid.active && Math.abs(x - droid.x) <= 8 && Math.abs(y - droid.y) <= 7; }
  function inWordmark(x, y) { return x >= 2 && x <= 46 && y >= 0 && y <= HUD_H; }
  function inCarpetEye(x, y) { return x >= eyeCarpet.x && x <= eyeCarpet.x + 27 && y >= eyeCarpet.y && y <= eyeCarpet.y + 27; }
  function inCashier(x, y) { const f = fixtures.cashier; return x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h; }
  function inBouncer(x, y) { const f = fixtures.bouncer; return x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h; }
  function floorY(y) { const a = FLOOR_Y + 5, b = LH - 6; return Math.max(a, Math.min(b, y)); }
  function toNorm(x, y) {
    const span = Math.max(1, LH - FLOOR_Y - 11);
    return { x: Math.round(Math.max(0, Math.min(1000, x / LW * 1000))), y: Math.round(Math.max(0, Math.min(1000, (floorY(y) - FLOOR_Y - 5) / span * 1000))) };
  }
  function fromNorm(p) {
    const span = Math.max(1, LH - FLOOR_Y - 11);
    return { x: Math.max(0, Math.min(LW, p.x / 1000 * LW)), y: floorY(FLOOR_Y + 5 + p.y / 1000 * span) };
  }

  /* --------------------------------------------------------- machine paint */
  function drawMachine(c, m, i, t) {
    const { x: x0, y: y0 } = slotPos(i);
    const fy = y0 + MH;                                // this machine's floor line
    const hovered = hoverKind === 'machine' && hoverIdx === i && !drag;
    const acc = m.accent, dim = m.dim;

    // floor shadow
    c.fillStyle = PAL.bgDeep;
    c.fillRect(x0 + 3, fy, MW - 6, 2);

    // silhouette top rows (arch for cabinets, stepped podium for tables)
    const kind = m.g.kind || 'slot';
    c.fillStyle = PAL.panel;
    if (kind === 'table') {
      c.fillRect(x0 + 4, y0, MW - 8, 4);
      c.fillRect(x0 + 2, y0 + 4, MW - 4, 3);
      c.fillRect(x0, y0 + 7, MW, MH - 7);
    } else if (kind === 'video') {
      c.fillRect(x0 + 8, y0, MW - 16, 5);
      c.fillRect(x0 + 4, y0 + 5, MW - 8, 3);
      c.fillRect(x0, y0 + 8, MW, MH - 8);
    } else { // slot arch
      c.fillRect(x0 + 10, y0, MW - 20, 3);
      c.fillRect(x0 + 5, y0 + 3, MW - 10, 3);
      c.fillRect(x0 + 2, y0 + 6, MW - 4, 3);
      c.fillRect(x0, y0 + 9, MW, MH - 9);
    }
    // body edge
    const bodyTop = kind === 'slot' ? 9 : kind === 'table' ? 7 : 8;
    c.fillStyle = PAL.ink;
    c.fillRect(x0, y0 + bodyTop, 1, fy - y0 - bodyTop);
    c.fillRect(x0 + MW - 1, y0 + bodyTop, 1, fy - y0 - bodyTop);

    // accent spine, brighter when the visitor is near
    c.fillStyle = hovered ? acc : dim;
    c.fillRect(x0 + 1, y0 + 10, 1, MH - 14);

    /* marquee: the machine's name plate — a wordmark, never letters */
    const mqY = y0 + (kind === 'slot' ? 12 : 10);
    c.fillStyle = hovered ? PAL.panel2 : PAL.panel;
    c.fillRect(x0 + 4, mqY, MW - 8, 11);
    if (hovered) { c.fillStyle = acc; c.fillRect(x0 + 4, mqY + 10, MW - 8, 1); }
    const mkW = m.mark.length * 10 - 1;
    for (let k = 0; k < m.mark.length; k++)
      PX.drawGlyph(c, m.mark[k], x0 + (MW - mkW) / 2 + k * 10, mqY + 1, 1, hovered ? PAL.bone : PAL.boneD, acc);
    // the lucky machine carries one small living light
    if (i === luckyIdx && (t / 650 | 0) % 2 === 0) {
      c.fillStyle = acc;
      c.fillRect(x0 + MW - 8, mqY + 2, 2, 2);
    }

    /* screen */
    drawScreen(c, m, x0, y0, t);

    /* deck: two dead buttons and a coin tray */
    const dY = y0 + 51;
    c.fillStyle = PAL.ink;
    c.fillRect(x0 + 10, dY, 4, 4); c.fillRect(x0 + 16, dY, 4, 4);
    c.fillStyle = (t / 900 | 0) % 2 ? acc : dim;
    c.fillRect(x0 + 11, dY + 1, 1, 1);
    c.fillStyle = PAL.bgDeep;
    c.fillRect(x0 + 28, dY - 1, 8, 6);
    c.fillStyle = dim;
    c.fillRect(x0 + 28, dY - 1, 8, 1);

    /* base + vents */
    c.fillStyle = '#101218';
    c.fillRect(x0, fy - 10, MW, 10);
    c.fillStyle = PAL.ink;
    for (let v = 0; v < 3; v++) c.fillRect(x0 + 12 + v * 12, fy - 6, 6, 1);
  }

  function drawScreen(c, m, x0, y0, t) {
    const now = NOW();
    const sx = x0 + 9, sy = y0 + 24, sw = MW - 18, sh = 24;
    c.fillStyle = PAL.bgDeep;
    c.fillRect(sx, sy, sw, sh);
    c.fillStyle = PAL.ink;
    c.fillRect(sx, sy, sw, 1); c.fillRect(sx, sy + sh - 1, sw, 1);
    c.fillRect(sx, sy, 1, sh); c.fillRect(sx + sw - 1, sy, 1, sh);

    const cx = sx + sw / 2, cy = sy + sh / 2 - 9; // scale-2 glyph is 18px
    const acc = m.accent;

    if (now < bootUntil) {                         // boot: glyph stream pours in
      for (let r = 0; r < 2; r++) {
        const gi = (m.gIdx + r * 7 + ((t / 90) | 0)) % PX.glyphCount;
        const yOff = ((t / 90) | 0) % 9;
        PX.drawGlyph(c, PX.glyphs[gi], cx - 4, sy + r * 9 + yOff - 4, 1, '#2c313c', acc);
      }
      return;
    }
    if (m.flickerUntil > now) {                    // dormant refusal flicker
      c.fillStyle = ((now / 60) | 0) % 2 ? '#3d4350' : PAL.bgDeep;
      c.fillRect(sx + 1, sy + 1, sw - 2, sh - 2);
      return;
    }
    if (m.redUntil > now) {                        // refusal sigil
      PX.drawGlyph(c, wedgeSigil, cx - 4, cy, 2, PAL.red, PAL.boneD);
      return;
    }
    if (m.flashUntil > now) {                      // power-on flash
      c.fillStyle = '#39424a';
      c.fillRect(sx + 1, sy + 1, sw - 2, sh - 2);
      PX.drawGlyph(c, PX.glyphs[m.gIdx], cx - 4, cy, 2, PAL.white, acc);
      return;
    }

    // idle: slow glyph cycle, occasionally the eye
    if (m.dormant) {                               // no power, one dark sigil
      PX.drawGlyph(c, PX.glyphs[m.gIdx], cx - 4, cy, 2, '#31363f', '#3a3f4d');
      return;
    }
    if (t > m.nextSwap) {
      m.nextSwap = t + 2400 + PX.rand() * 1600;
      m.showEye = PX.chance(0.08);
      if (!m.showEye) m.gIdx = (m.gIdx + 1 + PX.randInt(3)) % PX.glyphCount;
    }
    const g = m.showEye ? PX.eye : PX.glyphs[m.gIdx];
    PX.drawGlyph(c, g, cx - 4, cy, 2, eyeEventUntil > now && m.showEye ? PAL.teal : '#565e6e', acc);
    // scanline drift
    const scan = sy + (((t / 55) | 0) % (sh - 2)) + 1;
    c.fillStyle = 'rgba(67,224,176,0.06)';
    c.fillRect(sx + 1, scan, sw - 2, 1);
    if (NOW() - sleep.lastInput > 45000) c.fillRect(sx + 1, sy + sh - 2, sw - 2, 1);
  }

  /* ------------------------------------------------------------- the hatch */
  function drawHatch(c, t) {
    const now = NOW(), x = hatch.x, y = hatch.y, w = hatch.w, h = hatch.h;
    // housing
    c.fillStyle = PAL.panel2; c.fillRect(x, y, w, h);
    c.fillStyle = PAL.line; c.fillRect(x, y, w, 1); c.fillRect(x, y + h - 1, w, 1);
    c.fillRect(x, y, 1, h); c.fillRect(x + w - 1, y, 1, h);
    // bolts
    c.fillStyle = PAL.ink;
    c.fillRect(x + 2, y + 2, 1, 1); c.fillRect(x + w - 3, y + 2, 1, 1);
    c.fillRect(x + 2, y + h - 3, 1, 1); c.fillRect(x + w - 3, y + h - 3, 1, 1);

    let f = 0;
    if (hatch.animT0 > 0) f = Math.min(1, (now - hatch.animT0) / 900);
    const doorH = Math.round((h - 6) * (1 - f));
    // reveal interior behind the door
    c.fillStyle = PAL.bgDeep; c.fillRect(x + 3, y + 3, w - 6, h - 6);
    if (f > 0.2) {
      // chip stack rising out of the slot
      const stackY = y + h - 8 - Math.round(f * 9);
      PX.drawChip(c, x + w / 2 - 4, stackY, 1, 25);
      PX.drawChip(c, x + w / 2 - 4, stackY - 5, 1, 5);
    }
    // sliding door
    c.fillStyle = PAL.panel; c.fillRect(x + 3, y + 3, w - 6, doorH);
    c.fillStyle = PAL.ink; c.fillRect(x + 3, y + 3 + doorH - 1, w - 6, 1);
    if (f <= 0) {
      // slot + dispenser sigil on the closed door
      c.fillStyle = PAL.bgDeep; c.fillRect(x + 8, y + h - 9, w - 16, 3);
      c.fillStyle = PAL.tealD; c.fillRect(x + 8, y + h - 9, w - 16, 1);
      PX.drawGlyph(c, hatchSigil, x + w / 2 - 4, y + 6, 1, PAL.boneD, PAL.teal);
    }
    // low-balance attention blink
    if (Chips.get() < 50 && (now / 800 | 0) % 2) {
      c.fillStyle = PAL.red;
      c.fillRect(x + w - 5, y + 3, 2, 2);
    }
    if (hatch.animT0 > 0 && f >= 1) hatch.animT0 = -1;
  }

  /* ------------------------------------------------------------ the droid */
  function drawDroid(c, t) {
    if (!droid.active) return;
    const x = droid.x, y = droid.y + droid.bob;
    // thruster flicker
    c.fillStyle = (t / 90 | 0) % 2 ? PAL.tealD : '#2c313c';
    c.fillRect(x - 3, y + 7, 2, 1); c.fillRect(x + 1, y + 7, 2, 1);
    // skirt
    c.fillStyle = PAL.line; c.fillRect(x - 6, y + 5, 12, 1);
    // body
    c.fillStyle = PAL.ink; c.fillRect(x - 5, y + 1, 10, 4);
    c.fillStyle = droid.chipGiven ? PAL.boneD : PAL.teal; c.fillRect(x - 5, y + 3, 10, 1);
    // head + eye
    c.fillStyle = PAL.panel2; c.fillRect(x - 3, y - 3, 6, 4);
    c.fillStyle = PAL.teal;
    c.fillRect(x - 3 + (droid.dir === 1 ? 4 : 1), y - 2, 1, 1);
    // antenna
    c.fillStyle = PAL.boneD; c.fillRect(x, y - 5, 1, 2);
    if ((t / 500 | 0) % 4 === 0) { c.fillStyle = PAL.teal; c.fillRect(x, y - 6, 1, 1); }
  }
  function droidTick(t) {
    const now = NOW();
    if (!droid.active) {
      if (now > droid.nextAt) {
        droid.active = true; droid.chipGiven = false;
        droid.dir = PX.chance(0.5) ? 1 : -1;
        droid.x = droid.dir === 1 ? -14 : LW + 14;
        droid.y = LH - 32 + PX.randInt(20);
        droid.bob = 0;
      }
      return;
    }
    droid.x += droid.dir * 0.22;
    droid.bob = ((t / 240 | 0) % 2) - 1;
    // buff the carpet
    if ((t / 120 | 0) % 3 === 0) {
      cleanedTiles.push({ tx: Math.floor(droid.x / 8) * 8, ty: Math.floor(droid.y / 8) * 8, born: now });
      if (cleanedTiles.length > 40) cleanedTiles.shift();
    }
    if (droid.x < -16 || droid.x > LW + 16) {
      droid.active = false;
      droid.nextAt = now + 55000 + PX.randInt(45000);
    }
  }

  /* ------------------------------------------------------------- the scene */
  function drawScene(t) {
    const now = NOW();
    ctx.fillStyle = PAL.bg; ctx.fillRect(0, 0, LW, LH);
    ctx.drawImage(wall.cv, 0, 0);

    /* portholes onto the void */
    for (const w of WINDOWS) {
      for (let dy = -w.ry; dy <= w.ry; dy++) {
        const half = Math.floor(w.rx * Math.sqrt(1 - (dy * dy) / (w.ry * w.ry)));
        if (half <= 0) continue;
        ctx.fillStyle = PAL.bgDeep;
        ctx.fillRect(w.cx - half, w.cy + dy, half * 2, 1);
      }
      for (const s of w.stars) {
        s.x -= 0.015; if (s.x < -w.rx) s.x = w.rx;
        if (!inWindow(w, s.x, s.y)) continue;
        const bright = ((t + s.tw) / 1900 | 0) % 5 !== 4;
        ctx.fillStyle = bright ? '#3d4350' : '#20242c';
        ctx.fillRect(w.cx + s.x | 0, w.cy + s.y | 0, 1, 1);
      }
      if (w.shoot) {
        const s = w.shoot;
        s.x += s.vx; s.y += s.vy; s.life--;
        for (let k = 0; k < 4; k++) {
          if (!inWindow(w, s.x - k * s.vx, s.y - k * s.vy)) continue;
          ctx.fillStyle = k === 0 ? PAL.bone : '#3a3f4d';
          ctx.fillRect(w.cx + s.x - k * s.vx | 0, w.cy + s.y - k * s.vy | 0, 1, 1);
        }
        if (s.life <= 0) w.shoot = null;
      } else if (now > w.nextShoot) {
        w.shoot = { x: -w.rx + PX.randInt(10), y: -w.ry + PX.randInt(6), vx: 1.4, vy: 0.6, life: 16 };
        w.nextShoot = now + 18000 + PX.randInt(30000);
      }
      // frame ring
      ctx.fillStyle = PAL.boneD;
      for (let a = 0; a < 40; a++) {
        const ang = a / 40 * Math.PI * 2;
        const px = Math.round(w.cx + Math.cos(ang) * (w.rx + 1));
        const py = Math.round(w.cy + Math.sin(ang) * (w.ry + 1));
        ctx.fillRect(px, py, 1, 1);
      }
      ctx.fillStyle = PAL.ink;
      ctx.fillRect(w.cx - w.rx - 1, w.cy, 1, 1); ctx.fillRect(w.cx + w.rx + 1, w.cy, 1, 1);
      ctx.fillRect(w.cx, w.cy - w.ry - 1, 1, 1); ctx.fillRect(w.cx, w.cy + w.ry + 1, 1, 1);
    }

    /* conduit nodes, quietly alive */
    ctx.fillStyle = PAL.tealDD;
    for (let i = 0; 20 + i * 56 < LW - 8; i++) {
      const nx = 20 + i * 56;
      if (((t / 1000 | 0) + i * 3) % 11 === 0) { ctx.fillStyle = PAL.teal; }
      ctx.fillRect(nx, MY - 7, 2, 1);
      ctx.fillStyle = PAL.tealDD;
    }

    drawHatch(ctx, t);

    /* carpet: cleaned tiles + living eye pupil */
    for (const ct of cleanedTiles) {
      const age = now - ct.born;
      if (age > 26000) continue;
      ctx.globalAlpha = Math.max(0, 0.09 - age / 26000 * 0.09);
      ctx.fillStyle = PAL.bone;
      ctx.fillRect(ct.tx, Math.max(FLOOR_Y, ct.ty), 8, 8);
      ctx.globalAlpha = 1;
    }
    const blinkPhase = t % 8000;
    ctx.fillStyle = blinkPhase < 260 ? '#2b6a56' : '#16302a';
    ctx.fillRect(eyeCarpet.x + 4 * 3, eyeCarpet.y + 4 * 3, 3, 3);

    /* machines */
    for (let i = 0; i < MACHINES.length; i++) drawMachine(ctx, MACHINES[i], i, t);

    /* drag ghost + target slot outline */
    if (drag && drag.moved) {
      const i = drag.mi, gx = mouse.x - MW / 2, gy = mouse.y - MH / 2;
      ctx.globalAlpha = 0.75;
      ctx.fillStyle = PAL.panel; ctx.fillRect(gx, gy, MW, MH);
      ctx.fillStyle = MACHINES[i].accent; ctx.fillRect(gx, gy, MW, 1); ctx.fillRect(gx, gy + MH - 1, MW, 1);
      for (let k = 0; k < MACHINES[i].mark.length; k++)
        PX.drawGlyph(ctx, MACHINES[i].mark[k], gx + 6 + k * 10, gy + 8, 1, PAL.bone, MACHINES[i].accent);
      PX.drawGlyph(ctx, PX.glyphs[MACHINES[i].gIdx], gx + MW / 2 - 4, gy + 30, 2, '#565e6e', MACHINES[i].accent);
      ctx.globalAlpha = 1;
      const sp = slotPos(nearestSlot(mouse.x, mouse.y));
      ctx.fillStyle = PAL.teal;
      ctx.fillRect(sp.x, sp.y, MW, 1);
      ctx.fillRect(sp.x, sp.y + MH - 1, MW, 1);
      ctx.fillRect(sp.x, sp.y, 1, MH);
      ctx.fillRect(sp.x + MW - 1, sp.y, 1, MH);
    }

    drawDroid(ctx, t);

    /* particles */
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      p.life--;
      if (p.life <= 0) { parts.splice(i, 1); continue; }
      ctx.globalAlpha = Math.max(0, Math.min(1, p.life / p.max));
      if (p.type === 'spark') {
        p.x += p.vx; p.y += p.vy; p.vy += p.g;
        ctx.fillStyle = p.color; ctx.fillRect(p.x | 0, p.y | 0, 1, 1);
      } else if (p.type === 'chip') {
        p.x += p.vx; p.y += p.vy; p.vy += p.g;
        if (p.y > LH - 6 && p.vy > 0) { p.vy *= -0.4; p.vx *= 0.6; }
        ctx.fillStyle = PAL.CHIP_COLORS[p.denom] || PAL.bone;
        ctx.fillRect(p.x | 0, p.y | 0, 3, 3);
        ctx.fillStyle = PAL.panel;
        ctx.fillRect((p.x | 0) + 1, (p.y | 0) + 1, 1, 1);
      } else if (p.type === 'ring') {
        p.r += 0.5;
        ctx.fillStyle = p.color;
        ctx.fillRect(p.x - p.r, p.y - p.r, p.r * 2, 1); ctx.fillRect(p.x - p.r, p.y + p.r, p.r * 2, 1);
        ctx.fillRect(p.x - p.r, p.y - p.r, 1, p.r * 2); ctx.fillRect(p.x + p.r, p.y - p.r, 1, p.r * 2);
      }
      ctx.globalAlpha = 1;
    }

    drawFixtures(ctx, t);
    drawAvatars(ctx, t);

    /* HUD */
    drawHUD(t);

    /* toast — a sigil and a color, never words */
    if (toast.until > now) {
      let ty = 18, alpha = 1;
      const age = now - toast.t0;
      if (age < 120) { ty = 18 - Math.round((1 - age / 120) * 12); }
      if (toast.until - now < 160) alpha = (toast.until - now) / 160;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = PAL.panel; ctx.fillRect(LW / 2 - 40, ty, 80, 14);
      ctx.fillStyle = toast.color;
      ctx.fillRect(LW / 2 - 40, ty, 80, 1); ctx.fillRect(LW / 2 - 40, ty + 13, 80, 1);
      PX.drawGlyph(ctx, toast.glyph, LW / 2 - 6, ty + 2, 1, PAL.bone, toast.color);
      ctx.globalAlpha = 1;
    }

    /* sleep veil */
    if (now - sleep.lastInput > 45000) {
      ctx.fillStyle = 'rgba(4,5,8,0.45)';
      ctx.fillRect(0, 0, LW, LH);
    }

    /* the drawn cursor */
    if (mouse.seen) drawCursor(ctx, mouse.x, mouse.y);
  }

  function drawHUD(t) {
    const now = NOW();
    ctx.fillStyle = PAL.panel; ctx.fillRect(0, 0, LW, HUD_H);
    ctx.fillStyle = PAL.ink; ctx.fillRect(0, HUD_H - 1, LW, 1);
    // vessel wordmark
    for (let i = 0; i < deckMark.length; i++)
      PX.drawGlyph(ctx, deckMark[i], 6 + i * 10, 3, 1,
        eyeEventUntil > now ? PAL.teal : PAL.bone,
        eyeEventUntil > now ? PAL.white : PAL.teal);
    // view sigil
    PX.drawGlyph(ctx, viewSigil, (LW >> 1) - 6, 3, 1, PAL.boneD, PAL.tealD);
    // balance inscription + the cigarette tally carried out of the cashier
    const bal = Chips.get();
    const flashing = chipsFlashUntil > now;
    const hot = flashing && (now / 60 | 0) % 2;
    drawPack(ctx, LW - 106, 3, 1);
    PX.drawNumC(ctx, Net.State.me.cigs || 0, LW - 82, 4, 1, PAL.boneD, PAL.tealD);
    PX.drawChip(ctx, LW - 68, 3, 1, 25);
    PX.drawNumC(ctx, bal, LW - 32, 4, 1,
      hot ? PAL.white : flashing ? PAL.teal : PAL.bone,
      flashing ? PAL.white : PAL.tealD);
    // the eye occasionally glances out from the trim
    if (eyeEventUntil > now) PX.drawGlyph(ctx, PX.eye, 100, 3, 1, '#2c313c', PAL.teal);
  }

  function drawCursor(c, x, y) {
    let col = PAL.bone;
    if (hoverKind === 'machine' && hoverIdx >= 0 && MACHINES[hoverIdx].dormant) col = PAL.red;
    else if (hoverKind === 'bouncer' && (Net.State.me.cigs || 0) <= 0) col = PAL.red;
    else if (hoverKind === 'hatch' || hoverKind === 'cashier') col = PAL.gold;
    else if (hoverKind === 'machine' || hoverKind === 'bouncer' || hoverKind === 'droid' || hoverKind === 'wordmark' || hoverKind === 'close') col = PAL.teal;
    c.fillStyle = col;
    c.fillRect(x - 3, y, 2, 1); c.fillRect(x + 2, y, 2, 1);
    c.fillRect(x, y - 3, 1, 2); c.fillRect(x, y + 2, 1, 2);
    c.fillStyle = hoverKind ? col : PAL.bgDeep;
    c.fillRect(x, y, 1, 1);
  }

  function drawPack(c, x, y, s) {
    // an unmarked rod bundle: no labels, no brand, no Earth iconography
    c.fillStyle = PAL.boneD; c.fillRect(x, y + 5 * s, 9 * s, 4 * s);
    c.fillStyle = '#8b8474';
    for (let i = 0; i < 3; i++) c.fillRect(x + (1 + i * 3) * s, y + 1 * s, 2 * s, 5 * s);
    c.fillStyle = PAL.gold; c.fillRect(x, y + 5 * s, 9 * s, 1 * s);
    c.fillStyle = PAL.ink; c.fillRect(x + 4 * s, y + 6 * s, 1 * s, 2 * s);
  }

  function drawFixtures(c, t) {
    const now = NOW();
    const cf = fixtures.cashier;
    const hotC = hoverKind === 'cashier';
    c.fillStyle = PAL.panel2; c.fillRect(cf.x, cf.y, cf.w, cf.h);
    c.fillStyle = hotC ? PAL.gold : PAL.line;
    c.fillRect(cf.x, cf.y, cf.w, 1); c.fillRect(cf.x, cf.y + cf.h - 1, cf.w, 1);
    c.fillRect(cf.x, cf.y, 1, cf.h); c.fillRect(cf.x + cf.w - 1, cf.y, 1, cf.h);
    c.fillStyle = PAL.bgDeep; c.fillRect(cf.x + 3, cf.y + 3, cf.w - 6, cf.h - 9);
    // robot behind the bars: its lens is the Watcher
    const cx = cf.x + cf.w / 2, cy = cf.y + 9;
    const lx = Math.max(-2, Math.min(2, Math.round((mouse.x - cx) / 9)));
    const ly = Math.max(-1, Math.min(1, Math.round((mouse.y - cy) / 12)));
    c.fillStyle = '#23252e'; c.fillRect(cx - 8, cy - 5, 16, 14);
    c.fillStyle = hotC ? PAL.teal : PAL.gold; c.fillRect(cx - 3 + lx, cy - 2 + ly, 6, 4);
    c.fillStyle = PAL.bg; c.fillRect(cx - 1 + lx, cy - 1 + ly, 2, 2);
    c.fillStyle = PAL.ink;
    for (let i = 0; i < 5; i++) c.fillRect(cf.x + 5 + i * 6, cf.y + 4, 1, cf.h - 11);
    c.fillStyle = hotC ? PAL.gold : PAL.boneD; c.fillRect(cf.x + 2, cf.y + cf.h - 6, cf.w - 5, 2);

    const bf = fixtures.bouncer;
    const noCigs = (Net.State.me.cigs || 0) <= 0;
    const hotB = hoverKind === 'bouncer';
    c.fillStyle = PAL.panel2; c.fillRect(bf.x, bf.y, bf.w, bf.h);
    c.fillStyle = PAL.bgDeep; c.fillRect(bf.x + 3, bf.y + 3, bf.w - 6, bf.h - 6);
    c.fillStyle = hotB ? (noCigs ? PAL.red : PAL.teal) : PAL.ink;
    c.fillRect(bf.x, bf.y, bf.w, 1); c.fillRect(bf.x, bf.y + bf.h - 1, bf.w, 1);
    c.fillRect(bf.x, bf.y, 1, bf.h); c.fillRect(bf.x + bf.w - 1, bf.y, 1, bf.h);
    PX.drawGlyph(c, PX.eye, bf.x + 6, bf.y + 7, 1, hotB && noCigs ? PAL.red : PAL.boneD, hotB ? PAL.teal : PAL.tealD);
    if (!noCigs && ((now / 700 | 0) % 2)) c.fillStyle = PAL.teal, c.fillRect(bf.x + bf.w - 5, bf.y + bf.h - 5, 2, 2);
  }

  function drawAvatar(c, x, y, color, id, f, t) {
    const mark = PX.glyphs[PX.hashStr(String(id)) % PX.glyphCount];
    const bob = ((t / 420 + PX.hashStr(String(id)) % 7) | 0) % 2;
    const yy = Math.round(y) - bob;
    PX.drawGlyph(c, mark, Math.round(x) - 4, yy - 9, 1, color, PAL.boneD);
    c.fillStyle = color; c.fillRect(Math.round(x) - 2, yy, 4, 4);
    c.fillStyle = PAL.boneD; c.fillRect(Math.round(x) + (f === -1 ? -3 : 2), yy + 1, 1, 1);
    c.fillStyle = PAL.bgDeep; c.fillRect(Math.round(x) - 2, yy + 4, 1, 2); c.fillRect(Math.round(x) + 1, yy + 4, 1, 2);
  }

  function drawAvatars(c, t) {
    const k = 1 - Math.exp(-16 / 90);
    avatars.forEach((a) => {
      a.x += (a.tx - a.x) * k;
      a.y += (a.ty - a.y) * k;
      drawAvatar(c, a.x, a.y, a.color, a.id, a.f, t);
    });
    const me = Net.State.me;
    if (me.id != null) drawAvatar(c, myPos.x, myPos.y, me.color || PAL.teal, me.id, myPos.f, t);
  }

  function walkTick(dt, now) {
    if (playing || !Net.State.me.id) return;
    if (!myPos.y) { myPos.x = LW / 2; myPos.y = floorY(FLOOR_Y + 8); }
    let dx = 0, dy = 0;
    if (held.has('left')) dx--;
    if (held.has('right')) dx++;
    if (held.has('up')) dy--;
    if (held.has('down')) dy++;
    if (dx || dy) walkTo = null;
    else if (walkTo) {
      const vx = walkTo.x - myPos.x, vy = walkTo.y - myPos.y;
      const d = Math.hypot(vx, vy);
      if (d < 2) walkTo = null;
      else { dx = vx / d; dy = vy / d; }
    }
    if (dx || dy) {
      const step = Math.min(3.2, 0.055 * dt);
      myPos.x = Math.max(4, Math.min(LW - 12, myPos.x + dx * step));
      myPos.y = floorY(myPos.y + dy * step);
      if (dx) myPos.f = dx > 0 ? 1 : -1;
      if (now - lastPosSent > 83) {
        const n = toNorm(myPos.x, myPos.y);
        Net.pos(n.x, n.y, myPos.f);
        lastPosSent = now; lastPosAt = now;
      }
    } else if (now - lastPosAt > 2000 && lastPosAt) {
      const n = toNorm(myPos.x, myPos.y);
      Net.pos(n.x, n.y, myPos.f);
      lastPosAt = now;
    }
  }

  function nearestSlot(x, y) {
    let best = 0, bd = Infinity;
    for (let i = 0; i < MACHINES.length; i++) {
      const p = slotPos(i), d = (x - p.x - MW / 2) ** 2 + (y - p.y - MH / 2) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  /* ------------------------------------------------------------ routing */
  let playing = null, frame = null, pendingBoot = null;

  const CASHIER_VIEW = { id: 'cashier', file: 'rooms/cashier.html', kind: 'cashier' };
  const SMOKE_VIEW = { id: 'smoke', file: 'rooms/smoke.html', kind: 'smoke' };
  function machineView(g) { return { id: g.id, file: g.file, kind: 'machine', g: g }; }

  function cleanUrl() {
    const q = new URLSearchParams(location.search);
    q.delete('g'); q.delete('r');
    const s = q.toString();
    return location.pathname + (s ? '?' + s : '');
  }
  function viewUrl(v) {
    const q = new URLSearchParams(location.search);
    q.delete('g'); q.delete('r');
    if (v.kind === 'machine') q.set('g', v.id);
    else if (v.kind === 'cashier') q.set('r', 'cashier');
    const s = q.toString();
    return location.pathname + (s ? '?' + s : '');
  }
  function postRoom(t, extra) {
    if (!frame || !playing || (playing.kind !== 'cashier' && playing.kind !== 'smoke')) return;
    const w = frame.contentWindow;
    if (!w) return;                               // the iframe has not navigated yet
    const msg = Object.assign({ __casinoRoom: true, t: t }, extra || {});
    try { w.postMessage(msg, '*'); } catch (e) { }
  }
  function sendRoster() {
    if (!playing || playing.kind !== 'smoke') return;
    const rows = [];
    const me = Net.State.me;
    if (me.id != null && me.room === 'smoke')
      rows.push({ id: me.id, color: me.color, spot: me.spot || { x: 500, y: 500 }, left: me.cigs });
    Net.State.players.forEach((p) => rows.push({
      id: p.id, color: p.color, spot: p.spot || { x: 500, y: 500 }, left: p.cigs
    }));
    postRoom('roster', { you: me.id, players: rows, cigs: me.cigs });
  }

  function clearFrame() {
    playing = null; frame = null;
    Net.setFrame(null);
    stage.replaceChildren();
    player.hidden = true;
    player.classList.remove('fading');
  }

  function openFrame(v, fromPop) {
    if (playing && playing.id === v.id) return;
    clearFrame();
    if (v.kind === 'machine') {
      const mi = MACHINES.findIndex((m) => m.g.id === v.id);
      if (mi >= 0) MACHINES[mi].flashUntil = NOW() + 260;
    }
    playing = v;
    player.hidden = false;
    frame = document.createElement('iframe');
    frame.allow = 'fullscreen; autoplay; gamepad *; clipboard-write';
    frame.src = v.file + (v.file.includes('?') ? '&' : '?') + 'casino=1';
    stage.replaceChildren(frame);
    Net.setFrame(frame);
    document.title = v.kind === 'machine' ? (TITLES[v.g.kind] || TITLES.lobby) : TITLES.lobby;
    history[fromPop ? 'replaceState' : 'pushState']({ view: v.id }, '', viewUrl(v));
    let introduced = false;
    const introduce = () => {
      if (introduced || !frame || frame.contentWindow === null) return;
      introduced = true;
      Net.setFrame(frame);
      if (v.kind === 'cashier') postRoom('wallet', { chips: Net.get(), cigs: Net.State.me.cigs });
      if (v.kind === 'smoke') { sendRoster(); postRoom('wallet', { chips: Net.get(), cigs: Net.State.me.cigs }); }
    };
    frame.addEventListener('load', introduce);
    setTimeout(introduce, 700);
  }

  function closeGame(fromRoom) {
    if (!playing && player.hidden) return;
    const was = playing;
    clearFrame();
    history.replaceState(null, '', cleanUrl());
    document.title = TITLES.lobby;
    if (was && was.kind === 'smoke' && !fromRoom) Net.room('floor');
  }

  function refuseMachine(g) {
    const mi = MACHINES.findIndex((m) => m.g.id === g.id);
    if (mi < 0) return;
    const m = MACHINES[mi];
    m.flickerUntil = NOW() + 420;
    m.redUntil = NOW() + 1500;
    showToast(PAL.red);
  }

  addEventListener('popstate', () => {
    const id = history.state && history.state.view;
    let v = null;
    if (id === 'cashier') v = CASHIER_VIEW;
    else if (id) { const g = LIST.find((x) => x.id === id); if (g && g.file) v = machineView(g); }
    if (v) openFrame(v, true);                    // ?r=smoke is never deep-linked
    else closeGame();
  });

  const DIRS = { arrowleft: 'left', a: 'left', arrowright: 'right', d: 'right', arrowup: 'up', w: 'up', arrowdown: 'down', s: 'down' };
  document.addEventListener('keydown', (e) => {
    sleep.lastInput = NOW();
    if (e.key === 'Escape' && playing) { e.preventDefault(); closeGame(); return; }
    const dir = DIRS[e.key.toLowerCase()];
    if (dir && !playing) { held.add(dir); e.preventDefault(); }
  });
  document.addEventListener('keyup', (e) => {
    const dir = DIRS[e.key.toLowerCase()];
    if (dir) held.delete(dir);
  });
  addEventListener('blur', () => held.clear());

  /* -------------------------------------------------------- the wallet API */
  addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.__casino !== true) return;
    if (!frame || e.source !== frame.contentWindow) return;   // only the active frame talks
    let bal = null;
    switch (d.t) {
      case 'hello': case 'get': bal = Chips.get(); break;
      case 'add': bal = Chips.add(d.n); break;
      case 'set': bal = Chips.set(d.value); break;
      case 'reset': bal = Chips.reset(); break;
      case 'cashout': Net.cashout(); return;
      case 'exitSmoke': if (playing && playing.kind === 'smoke') closeGame(); return;
      case 'esc': closeGame(); return;
      default: return;
    }
    try { e.source.postMessage({ __casinoBalance: true, balance: bal }, '*'); } catch (err) { }
  });

  // same-origin games can call these directly
  window.Casino = {
    version: 2,
    getChips: () => Chips.get(),
    addChips: (n) => Chips.add(n),
    setChips: (v) => Chips.set(v),
    resetChips: () => Chips.reset(),
    get gameId() { return playing && playing.g ? playing.id : null; },
  };

  /* -------------------------------------------------------- station events */
  Net.on('welcome', () => {
    if (playing && playing.kind !== 'machine') clearFrame();
    if (pendingBoot) { const v = pendingBoot; pendingBoot = null; openFrame(v, true); }
    chipsFlashUntil = NOW() + 320;
  });
  Net.on('wallet', (m) => {
    chipsFlashUntil = NOW() + 320;
    postRoom('wallet', { chips: m.chips, cigs: m.cigs });
  });
  Net.on('refuse', (m) => {
    showToast(PAL.red);
    postRoom('refuse', m);
  });
  Net.on('roomed', (m) => {
    avatars.clear();
    Net.State.players.forEach((p) => {
      const q = fromNorm(p);
      avatars.set(p.id, { id: p.id, color: p.color, x: q.x, y: q.y, tx: q.x, ty: q.y, f: p.f || 1 });
    });
    if (m.room === 'smoke') {
      if (!playing || playing.kind !== 'smoke') openFrame(SMOKE_VIEW);
      sendRoster();
      postRoom('wallet', { chips: Net.get(), cigs: Net.State.me.cigs });
    } else if (playing && playing.kind === 'smoke') {
      closeGame(true);                           // the station already moved us
    }
  });
  Net.on('join', (m) => {
    if (m.id === Net.State.me.id) return;
    const q = fromNorm(m);
    avatars.set(m.id, { id: m.id, color: m.color, x: q.x, y: q.y, tx: q.x, ty: q.y, f: m.f || 1 });
    if (playing && playing.kind === 'smoke') sendRoster();
  });
  Net.on('left', (m) => {
    avatars.delete(m.id);
    if (playing && playing.kind === 'smoke') sendRoster();
  });
  Net.on('moved', (m) => {
    const a = avatars.get(m.id);
    if (!a) return;
    const q = fromNorm(m);
    a.tx = q.x; a.ty = q.y; a.f = m.f || 1;
  });
  Net.on('dispense', (m) => {
    if (m.id !== Net.State.me.id) return;   // another player's goods stay off our counter
    showToast(PAL.teal); chipBurst(LW - 70, 22, 10);
    postRoom('dispense', m);
  });
  Net.on('burn', (m) => {
    postRoom('burn', m);
    if (m.id === Net.State.me.id && m.left === 0) showToast(PAL.red);
  });

  Net.join();

  /* -------------------------------------------------------- interactions */
  function scenePoint(e) {
    const r = scene.getBoundingClientRect();
    return { x: (e.clientX - r.left) / SCALE, y: (e.clientY - r.top) / SCALE };
  }

  function setHover() {
    hoverKind = ''; hoverIdx = -1;
    if (mouse.x < 0 || mouse.y < 0) return;
    if (inWordmark(mouse.x, mouse.y)) { hoverKind = 'wordmark'; return; }
    if (inCashier(mouse.x, mouse.y)) { hoverKind = 'cashier'; return; }
    if (inBouncer(mouse.x, mouse.y)) { hoverKind = 'bouncer'; return; }
    if (inHatch(mouse.x, mouse.y)) { hoverKind = 'hatch'; return; }
    if (inDroid(mouse.x, mouse.y)) { hoverKind = 'droid'; return; }
    const mi = machineAt(mouse.x, mouse.y);
    if (mi >= 0) { hoverKind = 'machine'; hoverIdx = mi; return; }
    if (inCarpetEye(mouse.x, mouse.y)) { hoverKind = 'eye'; return; }
  }

  scene.addEventListener('pointermove', (e) => {
    const p = scenePoint(e);
    mouse.x = Math.round(p.x); mouse.y = Math.round(p.y);
    mouse.seen = e.pointerType !== 'touch';
    sleep.lastInput = NOW();
    if (drag) {
      if (Math.abs(p.x - drag.sx) > 7 || Math.abs(p.y - drag.sy) > 7) drag.moved = true;
    } else {
      setHover();
    }
  });
  scene.addEventListener('pointerleave', () => { mouse.seen = false; mouse.x = mouse.y = -99; setHover(); });

  scene.addEventListener('pointerdown', (e) => {
    const p = scenePoint(e);
    mouse.x = Math.round(p.x); mouse.y = Math.round(p.y);
    mouse.seen = e.pointerType !== 'touch';
    sleep.lastInput = NOW();
    if (playing) return;
    const mi = machineAt(mouse.x, mouse.y);
    drag = mi >= 0 ? { mi, sx: p.x, sy: p.y, moved: false } : null;
    setHover();
    scene.setPointerCapture && scene.setPointerCapture(e.pointerId);
  });

  scene.addEventListener('pointerup', (e) => {
    const p = scenePoint(e);
    mouse.x = Math.round(p.x); mouse.y = Math.round(p.y);
    const wasDrag = drag && drag.moved;
    if (wasDrag) {
      const from = drag.mi, to = nearestSlot(mouse.x, mouse.y);
      drag = null;
      if (from !== to) {
        const [m] = MACHINES.splice(from, 1);
        MACHINES.splice(to, 0, m);
        try { localStorage.setItem('nebula-order', JSON.stringify(MACHINES.map((m2) => m2.g.id))); } catch (err) { }
        const sp = slotPos(to);
        spark(sp.x + MW / 2, sp.y + MH - 2, PAL.boneD, 8, 1);
      }
      setHover();
      return;
    }
    drag = null;
    if (playing) return;
    setHover();
    act();
    if (e.pointerType === 'touch') { mouse.x = mouse.y = -99; setHover(); }   // no hover on touch
  });
  scene.addEventListener('pointercancel', () => { drag = null; mouse.x = mouse.y = -99; setHover(); });

  function act() {
    const now = NOW();
    if (hoverKind === 'machine') {
      const m = MACHINES[hoverIdx];
      if (!m) return;
      if (m.dormant) { refuseMachine(m.g); return; }
      openFrame(machineView(m.g));
      return;
    }
    if (hoverKind === 'cashier') { openFrame(CASHIER_VIEW); return; }
    if (hoverKind === 'bouncer') {
      if ((Net.State.me.cigs || 0) <= 0) { showToast(PAL.red); return; }
      Net.room('smoke');
      return;
    }
    if (hoverKind === 'hatch') {                 // inert prop: no free chips
      hatch.animT0 = now;
      ring(hatch.x + hatch.w / 2, hatch.y + hatch.h, PAL.gold);
      return;
    }
    if (hoverKind === 'droid') {                 // inert prop: no free chips
      ring(droid.x, droid.y, PAL.teal);
      ring(droid.x, droid.y, PAL.boneD);
      return;
    }
    if (hoverKind === 'wordmark') {
      if (now - wordClickAt > 1100) wordClicks = 0;
      wordClickAt = now; wordClicks++;
      if (wordClicks >= 3) {
        wordClicks = 0;
        eyeEventUntil = now + 1800;
        showToast(PAL.teal);
        for (const m of MACHINES) { m.showEye = true; m.nextSwap = now + 2400; }
      }
      return;
    }
    if (hoverKind === 'eye') {
      spark(eyeCarpet.x + 13, eyeCarpet.y + 13, PAL.teal, 6, 1);
      return;
    }
    if (mouse.y > FLOOR_Y && myPos.y) {           // click-to-walk on the carpet
      walkTo = { x: Math.max(4, Math.min(LW - 12, mouse.x)), y: floorY(mouse.y) };
      return;
    }
    spark(mouse.x, mouse.y, '#2c313c', 2, 0.6);   // the floor acknowledges you
  }

  /* ------------------------------------------------------- player top bar */
  let pbarMouse = { x: -1, y: -1, seen: false };
  function pbarPoint(e) {
    const r = pbar.getBoundingClientRect();
    return { x: (e.clientX - r.left) / SCALE, y: (e.clientY - r.top) / SCALE };
  }
  const closeHit = (x, y) => x >= LW - 30 && y >= 0 && y <= HUD_H;

  pbar.addEventListener('pointermove', (e) => {
    const p = pbarPoint(e);
    pbarMouse.x = Math.round(p.x); pbarMouse.y = Math.round(p.y);
    pbarMouse.seen = e.pointerType !== 'touch';
  });
  pbar.addEventListener('pointerleave', () => { pbarMouse.seen = false; });
  pbar.addEventListener('pointerdown', (e) => {
    const p = pbarPoint(e);
    if (closeHit(p.x, p.y)) { closeGame(); }
  });

  function drawPbar(t) {
    const now = NOW();
    pctx.fillStyle = PAL.panel; pctx.fillRect(0, 0, LW, HUD_H);
    pctx.fillStyle = PAL.ink; pctx.fillRect(0, HUD_H - 1, LW, 1);
    if (playing) {
      const mark = PX.wordmark(playing.id, 3);
      for (let i = 0; i < mark.length; i++)
        PX.drawGlyph(pctx, mark[i], 6 + i * 10, 3, 1, PAL.bone, PAL.teal);
      drawPack(pctx, LW - 106, 3, 1);
      PX.drawNumC(pctx, Net.State.me.cigs || 0, LW - 82, 4, 1, PAL.boneD, PAL.tealD);
      PX.drawNumC(pctx, Chips.get(), LW - 32, 4, 1,
        chipsFlashUntil > now && (now / 60 | 0) % 2 ? PAL.white : PAL.bone,
        chipsFlashUntil > now ? PAL.white : PAL.tealD);
      PX.drawChip(pctx, LW - 68, 3, 1, 25);
      // the way out: a broken seal
      const hot = pbarMouse.seen && closeHit(pbarMouse.x, pbarMouse.y);
      pctx.fillStyle = hot ? PAL.teal : PAL.boneD;
      const bx = LW - 15, by = 4;
      for (let k = 0; k < 6; k++) { pctx.fillRect(bx + k, by + k, 2, 1); pctx.fillRect(bx + 6 - k, by + k, 2, 1); }
      if (pbarMouse.seen) drawCursor(pctx, pbarMouse.x, pbarMouse.y);
    }
  }

  /* ----------------------------------------------------------------- boot */
  PX.setFavicon(PX.glyphs[PX.hashStr('favicon') % PX.glyphCount], PAL.teal, PAL.bone);
  document.title = TITLES.lobby;

  let lastT = 0;
  function loop(t) {
    if (document.hidden) { lastT = t; requestAnimationFrame(loop); return; }
    const dt = Math.min(50, t - lastT || 16);
    lastT = t;
    if (playing) drawPbar(t);
    else {
      droidTick(t);
      walkTick(dt, t);
      drawScene(t);
    }
    requestAnimationFrame(loop);
  }

  // deep links: ?g=slots and ?r=cashier (?r=smoke needs a live session)
  {
    const q = new URLSearchParams(location.search);
    const gid = q.get('g'), rid = q.get('r');
    let v = null;
    if (gid) { const g = LIST.find((x) => x.id === gid); if (g && g.file) v = machineView(g); }
    else if (rid === 'cashier') v = CASHIER_VIEW;
    if (v) {
      if (Net.State.connected) openFrame(v, true);
      else pendingBoot = v;                      // wait for the first wallet
    } else if (q.has('g') || q.has('r')) {
      history.replaceState(null, '', cleanUrl());
    }
  }

  addEventListener('resize', fit);
  fit();
  requestAnimationFrame(loop);
})();

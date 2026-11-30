/* ============================================================================
   px.js — the glyph engine.
   Everything visible in this project is drawn from here, with fillRect only.
   There is not one human-readable mark in the render path: no letters, no
   numerals, no suits, no arrows. Markings are procedural "glyphs" forged from
   architectural species and are regenerated on every load, so no two sessions
   share a symbol set.

   Exports (window.PX):
     PAL            shared palette
     glyphs         session pool of 9x9 species glyphs
     digits         session set of ten 5x7 alien numerals
     eye            the one glyph that watches back
     wordmark(str,k) 2-4 glyphs, stable per session for a given key
     drawGlyph / drawNumC / numWidth / drawChip / makeCanvas
     hashStr / setFavicon
   ============================================================================ */
(function () {
  'use strict';
  if (window.PX) return;

  /* ------------------------------------------------------------ seeded rng */
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  var SEED = (Date.now() ^ Math.floor(Math.random() * 4294967296)) >>> 0;
  var rng = mulberry32(SEED);
  function RF() { return rng(); }
  function RI(n) { return Math.floor(rng() * n); }
  function chance(p) { return rng() < p; }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function shuffle(arr) {
    for (var i = arr.length - 1; i > 0; i--) {
      var j = RI(i + 1), t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }
  function hashStr(s) {
    var h = 2166136261 >>> 0;
    s = String(s || '');
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h >>> 0;
  }

  /* --------------------------------------------------------------- palette */
  var PAL = {
    bg: '#0b0c10',        // near-black base
    bgDeep: '#060709',
    panel: '#12141a',
    panel2: '#171a21',
    ink: '#23262e',
    line: '#3a3f4d',
    bone: '#cfc7b8',      // bone neutral
    boneD: '#8a8577',
    teal: '#43e0b0',      // the one luminous accent
    tealD: '#1d5f4e',
    tealDD: '#14352c',
    red: '#b04038',       // danger, dull
    redD: '#5e2422',
    white: '#e8e4da',
    // muted, desaturated jewel tones (machine accents)
    violet: '#6f5f9e', gold: '#a88f4e', rose: '#a4586e', blue: '#4f7fb5',
  };
  var ACCENT_KEYS = { teal: PAL.teal, violet: PAL.violet, gold: PAL.gold, rose: PAL.rose, blue: PAL.blue, ink: PAL.boneD };

  /* --------------------------------------------------- grid glyph plumbing */
  // grid values: 0 empty · 1 stroke · 2 accent
  function gNew(w, h) { return { w: w, h: h, c: new Uint8Array(w * h) }; }
  function gPx(g, x, y, v) {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= g.w || y >= g.h) return;
    g.c[y * g.w + x] = v || 1;
  }
  function gLine(g, x0, y0, x1, y1) {
    var dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0),
      sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1, err = dx - dy;
    for (; ;) {
      gPx(g, x0, y0);
      if (x0 === x1 && y0 === y1) break;
      var e2 = 2 * err;
      if (e2 > -dy) { err -= dy; x0 += sx; }
      if (e2 < dx) { err += dx; y0 += sy; }
    }
  }
  function gCount(g) { var n = 0; for (var i = 0; i < g.c.length; i++) if (g.c[i]) n++; return n; }
  function gBlob(g) { // largest 4-connected component
    var seen = new Uint8Array(g.w * g.h), best = 0, stack = [];
    for (var i = 0; i < g.c.length; i++) {
      if (!g.c[i] || seen[i]) continue;
      stack.length = 0; stack.push(i); seen[i] = 1; var sz = 0;
      while (stack.length) {
        var j = stack.pop(); sz++;
        var x = j % g.w, y = (j / g.w) | 0, d = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        for (var k = 0; k < 4; k++) {
          var nx = x + d[k][0], ny = y + d[k][1];
          if (nx < 0 || ny < 0 || nx >= g.w || ny >= g.h) continue;
          var m = ny * g.w + nx;
          if (g.c[m] && !seen[m]) { seen[m] = 1; stack.push(m); }
        }
      }
      if (sz > best) best = sz;
    }
    return best;
  }
  function gTips(g) { // stroke endpoints — accent pixels go here
    var out = [];
    for (var y = 0; y < g.h; y++) for (var x = 0; x < g.w; x++) {
      if (g.c[y * g.w + x] !== 1) continue;
      var n = 0;
      if (x > 0 && g.c[y * g.w + x - 1]) n++;
      if (x < g.w - 1 && g.c[y * g.w + x + 1]) n++;
      if (y > 0 && g.c[(y - 1) * g.w + x]) n++;
      if (y < g.h - 1 && g.c[(y + 1) * g.w + x]) n++;
      if (n <= 1) out.push([x, y]);
    }
    return out;
  }
  function addAccents(g, max) {
    var tips = shuffle(gTips(g));
    var k = Math.min(tips.length, max === 2 && chance(0.5) ? 2 : Math.min(1, tips.length));
    if (!tips.length) { // fallback: any stroke pixel
      for (var i = 0; i < g.c.length; i++) if (g.c[i] === 1) { g.c[i] = 2; break; }
      return;
    }
    for (var j = 0; j < k; j++) g.c[tips[j][1] * g.w + tips[j][0]] = 2;
  }

  /* --------------------------------------------- 9x9 species: broken rings */
  function arc(g, cx, cy, rx, ry, startFrac, skipFrac) {
    var STEPS = 30, s0 = Math.floor(startFrac * STEPS), skip = Math.floor(skipFrac * STEPS);
    for (var i = 0; i < STEPS; i++) {
      if (skip > 0 && ((i >= s0 && i < s0 + skip) || (s0 + skip > STEPS && i < (s0 + skip) % STEPS))) continue;
      var a = i / STEPS * Math.PI * 2;
      gPx(g, cx + Math.cos(a) * rx, cy + Math.sin(a) * ry);
    }
  }

  /* -------------------------------------------------------- the 8 species */
  var SPECIES = {
    ring: function () { // broken orbital rings
      var g = gNew(9, 9), cx = 4, cy = 4;
      arc(g, cx, cy, 4, 3 + RI(2), RF(), 0.12 + RF() * 0.2);
      if (chance(0.55)) arc(g, cx, cy, 2, 2, RF(), 0.15 + RF() * 0.25);
      if (chance(0.4)) gPx(g, cx, cy);
      return g;
    },
    branch: function () { // rune-branch: trunk with offshoots
      var g = gNew(9, 9), tx = 2 + RI(5), top = 1 + RI(2), bot = 6 + RI(2);
      gLine(g, tx, top, tx, bot);
      var n = 1 + RI(3);
      for (var i = 0; i < n; i++) {
        var y = top + RI(Math.max(1, bot - top)), dir = chance(0.5) ? 1 : -1, len = 1 + RI(3);
        gLine(g, tx, y, tx + dir * len, y - RI(2) + 1);
      }
      if (chance(0.5)) gPx(g, tx, top - 1);
      return g;
    },
    fork: function () { // lightning fork
      var g = gNew(9, 9), x = 2 + RI(5), path = [];
      for (var y = 0; y < 9; y++) {
        gPx(g, x, y); path.push([x, y]);
        if (chance(0.6)) x += chance(0.5) ? 1 : -1;
        x = clamp(x, 0, 8);
      }
      var n = 1 + RI(2);
      for (var i = 0; i < n; i++) {
        var p = path[2 + RI(5)], dir = chance(0.5) ? 1 : -1;
        gLine(g, p[0], p[1], clamp(p[0] + dir * (2 + RI(2)), 0, 8), clamp(p[1] + 1 + RI(3), 0, 8));
      }
      return g;
    },
    chain: function () { // constellation chain
      var g = gNew(9, 9), pts = [], n = 3 + RI(2), guard = 0;
      while (pts.length < n && guard++ < 80) {
        var x = 1 + RI(7), y = 1 + RI(7);
        var ok = true;
        for (var i = 0; i < pts.length; i++) if (Math.abs(pts[i][0] - x) + Math.abs(pts[i][1] - y) < 3) { ok = false; break; }
        if (ok) pts.push([x, y]);
      }
      for (var j = 0; j + 1 < pts.length; j++) gLine(g, pts[j][0], pts[j][1], pts[j + 1][0], pts[j + 1][1]);
      for (var k = 0; k < pts.length; k++) { gPx(g, pts[k][0], pts[k][1]); gPx(g, pts[k][0] + 1, pts[k][1]); }
      return g;
    },
    spiral: function () { // descending spiral
      var g = gNew(9, 9), ph = RF() * 6.28, maxT = Math.PI * 2 * (1.6 + RF() * 1.2);
      for (var t = 0; t < maxT; t += 0.11) {
        var r = t * 0.26;
        gPx(g, 4 + Math.cos(t + ph) * r, 4 + Math.sin(t + ph) * r);
      }
      return g;
    },
    wedge: function () { // wedge cluster
      var g = gNew(9, 9), n = 1 + RI(2);
      for (var k = 0; k < n; k++) {
        var ax = 2 + RI(5), ay = chance(0.5) ? 0 : 1 + RI(3), dir = chance(0.65) ? 1 : -1, h = 3 + RI(2);
        for (var i = 0; i < h; i++) {
          var y = ay + dir * i; if (y < 0 || y > 8) break;
          var w = 1 + i * 2;
          for (var j = 0; j < w; j++) if (chance(0.85)) gPx(g, ax - ((w / 2) | 0) + j, y);
        }
      }
      return g;
    },
    burst: function () { // starburst
      var g = gNew(9, 9), cx = 4, cy = 4;
      var dirs = shuffle([[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]);
      var k = 4 + RI(4);
      for (var i = 0; i < k; i++) {
        var len = 2 + RI(3);
        for (var s = 1; s <= len; s++) gPx(g, cx + dirs[i][0] * s, cy + dirs[i][1] * s);
      }
      gPx(g, cx, cy);
      if (chance(0.4)) gPx(g, cx + 1, cy);
      return g;
    },
    wave: function () { // waveform
      var g = gNew(9, 9), amp = 0.6 + RF() * 1.4, ph = RF() * 6.28, fq = 1 + RI(2), y0 = 2 + RI(3);
      for (var x = 0; x < 9; x++) gPx(g, x, y0 + amp * Math.sin(x / 9 * Math.PI * 2 * fq + ph));
      if (chance(0.5)) for (var x2 = 0; x2 < 9; x2++) gPx(g, x2, y0 + 2 + amp * Math.sin(x2 / 9 * Math.PI * 2 * fq + ph));
      return g;
    },
  };

  // forge: generate candidates, score by pixel density + coherence, keep well-formed
  function forge() {
    var names = Object.keys(SPECIES);
    for (var t = 0; t < 50; t++) {
      var g = SPECIES[names[RI(names.length)]]();
      var n = gCount(g);
      if (n < 10 || n > 34) continue;
      if (gBlob(g) < Math.max(7, n * 0.7)) continue;
      addAccents(g, 2);
      return g;
    }
    var fb = SPECIES.burst(); addAccents(fb, 2); return fb;
  }

  /* --------------------------------------------- 5x7 alien numeral species */
  var DIGSPECIES = {
    zig: function () {
      var g = gNew(5, 7), x = 1 + RI(3);
      for (var y = 0; y < 7; y++) { gPx(g, x, y); if (chance(0.6)) x += chance(0.5) ? 1 : -1; x = clamp(x, 0, 4); }
      return g;
    },
    trunk: function () {
      var g = gNew(5, 7), tx = 1 + RI(3);
      gLine(g, tx, 0, tx, 6);
      for (var i = 0; i < 1 + RI(2); i++) {
        var y = 1 + RI(5), dir = chance(0.5) ? 1 : -1;
        gLine(g, tx, y, clamp(tx + dir * (1 + RI(2)), 0, 4), clamp(y + (chance(0.5) ? 1 : -1), 0, 6));
      }
      return g;
    },
    burst: function () {
      var g = gNew(5, 7), dirs = shuffle([[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]);
      for (var i = 0; i < 4 + RI(2); i++) {
        var len = 1 + RI(2);
        for (var s = 1; s <= len; s++) gPx(g, 2 + dirs[i][0] * s, 3 + dirs[i][1] * s);
      }
      gPx(g, 2, 3);
      return g;
    },
    chain: function () {
      var g = gNew(5, 7), pts = [], guard = 0;
      while (pts.length < 3 && guard++ < 40) {
        var x = RI(5), y = RI(7), ok = true;
        for (var i = 0; i < pts.length; i++) if (Math.abs(pts[i][0] - x) + Math.abs(pts[i][1] - y) < 2) { ok = false; break; }
        if (ok) pts.push([x, y]);
      }
      for (var j = 0; j + 1 < pts.length; j++) gLine(g, pts[j][0], pts[j][1], pts[j + 1][0], pts[j + 1][1]);
      for (var k = 0; k < pts.length; k++) gPx(g, pts[k][0], pts[k][1]);
      return g;
    },
    wave: function () {
      var g = gNew(5, 7), ph = RF() * 6.28;
      for (var x = 0; x < 5; x++) gPx(g, x, 3 + 1.4 * Math.sin(x * 1.25 + ph));
      if (chance(0.5)) for (var x2 = 0; x2 < 5; x2++) gPx(g, x2, 1 + 1.2 * Math.sin(x2 * 1.25 + ph + 1));
      return g;
    },
    wedge: function () {
      var g = gNew(5, 7), ax = 1 + RI(3), y0 = chance(0.5) ? 0 : 3, dir = chance(0.6) ? 1 : -1;
      for (var i = 0; i < 4; i++) {
        var y = y0 + dir * i; if (y < 0 || y > 6) break;
        var w = 1 + i;
        for (var j = 0; j < w; j++) gPx(g, ax - ((w - 1) / 2 | 0) + j, y);
      }
      return g;
    },
    ring: function () {
      var g = gNew(5, 7), start = RF(), skip = 0.14 + RF() * 0.2;
      for (var i = 0; i < 24; i++) {
        if (skip > 0 && i >= Math.floor(start * 24) && i < Math.floor(start * 24) + Math.floor(skip * 24)) continue;
        var a = i / 24 * Math.PI * 2;
        gPx(g, 2 + Math.cos(a) * 2, 3 + Math.sin(a) * 3);
      }
      if (chance(0.5)) gPx(g, 2, 3);
      return g;
    },
    ladder: function () {
      var g = gNew(5, 7), a = RI(2), b = a + 2 + RI(2); if (b > 4) { a = 4 - b + a; b = 4; }
      gLine(g, a, 0, a, 6); gLine(g, b, 0, b, 6);
      for (var y = 1 + RI(2); y < 6; y += 2 + RI(2)) gLine(g, a, y, b, y);
      return g;
    },
    hook: function () {
      var g = gNew(5, 7), x = 1 + RI(3), dir = chance(0.5) ? 1 : -1;
      gLine(g, x, 2, x, 6);
      gLine(g, x, 2, clamp(x + dir * 2, 0, 4), 2);
      gPx(g, clamp(x + dir * 2, 0, 4), 3);
      if (chance(0.4)) gPx(g, x + (dir === 1 ? -1 : 1), 6);
      return g;
    },
    spark: function () {
      var g = gNew(5, 7), cy = 3 + RI(2), cx = 1 + RI(3);
      gPx(g, cx, cy);
      var d = shuffle([[1, 0], [-1, 0], [0, 1], [0, -1]]);
      for (var i = 0; i < 3 + RI(2); i++) {
        var len = 1 + RI(2);
        for (var s = 1; s <= len; s++) gPx(g, cx + d[i][0] * s, cy + d[i][1] * s);
      }
      return g;
    },
  };
  function forgeDigit() {
    var names = Object.keys(DIGSPECIES);
    for (var t = 0; t < 60; t++) {
      var g = DIGSPECIES[names[RI(names.length)]]();
      var n = gCount(g);
      if (n < 5 || n > 15) continue;
      if (gBlob(g) < 4) continue;
      addAccents(g, 1);
      return g;
    }
    var fb = DIGSPECIES.zig(); addAccents(fb, 1); return fb;
  }
  function hamming(a, b) {
    if (a.w !== b.w || a.h !== b.h) return 99;
    var d = 0;
    for (var i = 0; i < a.c.length; i++) if (!!a.c[i] !== !!b.c[i]) d++;
    return d;
  }
  function forgeDigitSet() {
    var out = [], need = 10, minDist = 6;
    for (var round = 0; round < 3 && out.length < need; round++) {
      var guard = 0;
      while (out.length < need && guard++ < 300) {
        var g = forgeDigit(), ok = true;
        for (var i = 0; i < out.length; i++) if (hamming(g, out[i]) < minDist) { ok = false; break; }
        if (ok) out.push(g);
      }
      minDist = Math.max(2, minDist - 2); // relax if the space is crowded
    }
    while (out.length < need) out.push(forgeDigit()); // absolute fallback
    return out;
  }

  /* ------------------------------------------ the one glyph that watches back */
  function forgeEye() {
    var g = gNew(9, 9);
    arc(g, 4, 4, 3, 3, 0.0, 0.18);          // orbital lid, broken at the top
    gPx(g, 4, 4, 2);                        // pupil = accent
    gLine(g, 1, 7, 2, 7); gLine(g, 6, 7, 7, 7); // two quiet ticks
    return g;
  }

  /* ----------------------------------------------------------- session set */
  var GLYPH_COUNT = 40;
  var glyphs = [];
  {
    var names = Object.keys(SPECIES), per = GLYPH_COUNT / names.length;
    for (var s = 0; s < names.length; s++)
      for (var i = 0; i < per; i++) glyphs.push(forgeOf(names[s]));
  }
  function forgeOf(name) {
    for (var t = 0; t < 50; t++) {
      var g = SPECIES[name]();
      var n = gCount(g);
      if (n < 10 || n > 34) continue;
      if (gBlob(g) < Math.max(7, n * 0.7)) continue;
      addAccents(g, 2);
      return g;
    }
    var fb = SPECIES.burst(); addAccents(fb, 2); return fb;
  }
  var digits = forgeDigitSet();
  var eye = forgeEye();

  function wordmark(key, k) {
    k = k || (2 + RI(3));
    var h = hashStr(key) ^ SEED, local = mulberry32(h), out = [], used = {};
    var guard = 0;
    while (out.length < k && guard++ < 60) {
      var i = Math.floor(local() * GLYPH_COUNT) % GLYPH_COUNT;
      if (used[i]) continue;
      used[i] = 1; out.push(glyphs[i]);
    }
    while (out.length < k) out.push(glyphs[out.length % GLYPH_COUNT]);
    return out;
  }

  /* ------------------------------------------------------- draw primitives */
  function drawGlyph(ctx, g, ox, oy, s, main, acc) {
    for (var y = 0; y < g.h; y++) for (var x = 0; x < g.w; x++) {
      var v = g.c[y * g.w + x]; if (!v) continue;
      ctx.fillStyle = v === 2 ? acc : main;
      ctx.fillRect((ox | 0) + x * s, (oy | 0) + y * s, s, s);
    }
  }
  function numWidth(n, s) {
    var str = String(Math.max(0, Math.floor(n)));
    return str.length === 0 ? 0 : str.length * 6 * s - s;
  }
  function drawNumC(ctx, value, cx, oy, s, main, acc) {
    var str = String(Math.max(0, Math.floor(value)));
    var ox = Math.round(cx - numWidth(value, s) / 2);
    for (var i = 0; i < str.length; i++)
      drawGlyph(ctx, digits[+str[i]], ox + i * 6 * s, oy, s, main, acc);
  }

  // chip: 9x9 octagon token; denom colours are part of the casino's language
  var CHIP_COLORS = { 1: PAL.bone, 5: PAL.red, 25: PAL.teal, 100: PAL.violet, 500: PAL.gold };
  PAL.CHIP_COLORS = CHIP_COLORS;   // also reachable as PAL.CHIP_COLORS
  var CHIP_ROWS = [5, 7, 9, 9, 9, 9, 9, 7, 5];
  function drawChip(ctx, x, y, s, denom) {
    var col = CHIP_COLORS[denom] || PAL.bone;
    for (var i = 0; i < 9; i++) {
      var w = CHIP_ROWS[i];
      ctx.fillStyle = col;
      ctx.fillRect((x | 0) + (((9 - w) / 2) | 0) * s, (y | 0) + i * s, w * s, s);
    }
    // inner disc
    for (var j = 2; j < 7; j++) {
      var w2 = CHIP_ROWS[j] - 4;
      ctx.fillStyle = PAL.panel;
      ctx.fillRect((x | 0) + (((9 - w2) / 2) | 0) * s, (y | 0) + j * s, w2 * s, s);
    }
    // four edge notches (bone)
    ctx.fillStyle = PAL.boneD;
    ctx.fillRect((x | 0) + 4 * s, y | 0, s, s);
    ctx.fillRect((x | 0) + 4 * s, (y | 0) + 8 * s, s, s);
    ctx.fillRect(x | 0, (y | 0) + 4 * s, s, s);
    ctx.fillRect((x | 0) + 8 * s, (y | 0) + 4 * s, s, s);
    // denom inscription
    if (s >= 2 && CHIP_COLORS[denom]) drawNumC(ctx, denom, (x | 0) + 4.5 * s, (y | 0) + 1 * s, 1, PAL.bg, col);
  }

  function makeCanvas(w, h) {
    var cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    var ctx = cv.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    return { cv: cv, ctx: ctx };
  }

  // favicon generated from a session glyph — pixel art, no files
  function setFavicon(g, main, acc) {
    try {
      var t = makeCanvas(16, 16);
      t.ctx.fillStyle = PAL.bg; t.ctx.fillRect(0, 0, 16, 16);
      drawGlyph(t.ctx, g || glyphs[0], 4, 4, 1, main || PAL.teal, acc || PAL.bone);
      var link = document.querySelector('link[rel="icon"]') || document.createElement('link');
      link.rel = 'icon';
      link.href = t.cv.toDataURL('image/png');
      document.head.appendChild(link);
    } catch (e) { /* nothing to see */ }
  }

  window.PX = {
    PAL: PAL,
    ACCENT_KEYS: ACCENT_KEYS,
    SEED: SEED,
    glyphs: glyphs,
    glyphCount: GLYPH_COUNT,
    digits: digits,
    eye: eye,
    wordmark: wordmark,
    drawGlyph: drawGlyph,
    drawNumC: drawNumC,
    numWidth: numWidth,
    drawChip: drawChip,
    CHIP_COLORS: CHIP_COLORS,
    makeCanvas: makeCanvas,
    setFavicon: setFavicon,
    hashStr: hashStr,
    rand: RF,
    randInt: RI,
    chance: chance,
    clamp: clamp,
    shuffle: shuffle,
  };
})();

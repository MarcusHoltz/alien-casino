/* ============================================================================
   YOUR CASINO REGISTRY — the only file you edit to add machines.
   ----------------------------------------------------------------------------
   One entry = one machine on the deck. Copy your game HTML into games/ and add
   an entry. No build step, no server code, works on any host.

   IMPORTANT — the vessel's one law: nothing human-readable is ever rendered.
   No text from this registry reaches the screen. Machines are identified on
   the floor by a procedural wordmark (2-4 glyphs, regenerated every load) and
   by their accent color. Fields here are developer metadata only:

     id     unique machine id, used in URLs like index.html?g=slots   (required)
     file   path to your game HTML: 'games/mygame.html' or a folder
            'games/mygame/index.html'. Leave '' for a DORMANT machine that
            flickers but has no power yet.                           (required)
     kind   cabinet silhouette: 'slot' (arched), 'video' (upright),
            'table' (podium)                                         (required)
     color  accent of the machine — one of: teal · violet · gold · rose ·
            blue · ink                                               (optional)
   ============================================================================ */

const CASINO = {
  startChips: 1000,   // shared session wallet; no localStorage, no persistence
};

const GAMES = [
  {
    id: 'slots',
    file: 'games/slots.html',
    kind: 'slot',
    color: 'teal',
  },
  {
    id: 'roulette',
    file: 'games/roulette.html',
    kind: 'table',
    color: 'gold',
  },
  {
    id: 'paigow',
    file: 'games/paigow.html',
    kind: 'table',
    color: 'violet',
  },
  {
    id: 'pachinko',
    file: 'games/pachinko.html',
    kind: 'video',
    color: 'rose',
  },
  {
    id: 'scratchoff',
    file: 'games/scratchoff.html',
    kind: 'video',
    color: 'blue',
  },
  {
    id: 'flipacoin',
    file: 'games/flipacoin.html',
    kind: 'video',
    color: 'teal',
  },
  {
    id: 'wheelrotate',
    file: 'games/wheelrotate.html',
    kind: 'slot',
    color: 'violet',
  },
];

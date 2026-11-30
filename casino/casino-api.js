/* ============================================================================
   NEBULA QUEEN CREDIT BRIDGE  -  put this ONE line in every game HTML file:
     <script src="../casino-api.js"></script>
   (that path is correct for games stored as games/<name>.html — the file sits
    one level up. For a folder game games/<name>/index.html use ../../)

   Then your game can do:
     Casino.get()            current credit balance (number)
     Casino.add(50)          add/remove credits -> returns new balance
     Casino.set(500)         overwrite balance -> returns new balance
     Casino.reset()          back to the ship's starting stack
     Casino.onChange(fn)     called whenever the balance changes (also when the
                             cashier tops up on the deck)
     Casino.insideCasino     true when running inside the casino deck

   No include? Inside the deck your game can also call parent.Casino.*
   directly (same origin), and games hosted on ANOTHER domain can integrate
   purely with postMessage (see README.html -> "Credits wallet").
   Standalone (opened alone), it falls back to a session-only in-memory stack.
   ============================================================================ */
(function () {
  if (window.Casino) return;

  var parentWin = null;
  var inside = false;
  try { parentWin = window.parent; if (parentWin && parentWin !== window) inside = true; } catch (e) { inside = false; }

  var direct = null;               // same-origin: parent exposes window.Casino
  try { if (inside && parentWin.Casino && parentWin.Casino.getChips) direct = parentWin.Casino; } catch (e) { direct = null; }

  var START = 1000;                // standalone fallback starting stack
  var localBalance = START;        // session-only, like the deck wallet
  var listeners = [];

  function localGet() { return localBalance; }
  function localSet(v) {
    v = Math.max(0, Math.round(v));
    localBalance = v;
    api.balance = v; fire();
    return v;
  }
  function send(msg) { try { parentWin.postMessage(Object.assign({ __casino: true }, msg), '*'); } catch (e) {} }
  function fire() {
    for (var i = 0; i < listeners.length; i++) { try { listeners[i](api.balance); } catch (e) {} }
    try { window.dispatchEvent(new CustomEvent('casino:balance', { detail: api.balance })); } catch (e) {}
  }

  var api = {
    version: 1,
    insideCasino: inside,
    balance: null,

    get: function () {
      if (direct) return direct.getChips();
      if (inside) { send({ t: 'get' }); return api.balance != null ? api.balance : localGet(); }
      return localGet();
    },
    add: function (n) {
      n = Math.round(n || 0);
      if (direct) { api.balance = direct.addChips(n); fire(); return api.balance; }
      if (inside) {
        send({ t: 'add', n: n });
        api.balance = (api.balance == null ? localGet() : api.balance) + n;
        fire(); return api.balance;
      }
      return localSet(localGet() + n);
    },
    set: function (v) {
      v = Math.round(v || 0);
      if (direct) { api.balance = direct.setChips(v); fire(); return api.balance; }
      if (inside) { send({ t: 'set', value: v }); api.balance = v; fire(); return api.balance; }
      return localSet(v);
    },
    reset: function () {
      if (direct) { api.balance = direct.resetChips(); fire(); return api.balance; }
      if (inside) { send({ t: 'reset' }); return api.balance != null ? api.balance : localGet(); }
      return localSet(START);
    },
    onChange: function (fn) { if (typeof fn === 'function') listeners.push(fn); },
  };

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (d && d.__casinoBalance && typeof d.balance === 'number') { api.balance = d.balance; fire(); }
  });

  // while a game owns the keyboard, hand Esc back to the casino deck (closes the machine)
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && inside) send({ t: 'esc' });
  });

  if (inside && !direct) send({ t: 'hello' });   // ask the floor for the current stack

  window.Casino = api;
})();

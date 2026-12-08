/* Delta Share phone page. Everything that comes from the network is put on screen with textContent only. */
(function () {
  'use strict';

  const CHUNK = 1024 * 1024;
  const POLL_MS = 1000;
  const POLL_HIDDEN_MS = 4000;
  const SLOW_POLL_MS = 3000;
  const REQUEST_TIMEOUT_MS = 8000;
  const FORGOTTEN_MS = 25000;       // the PC drops a silent phone after 30 s
  const STALL_MS = 20000;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /* ---------- key and device id ---------- */

  const memory = {};
  const store = {
    get(name) {
      try { return sessionStorage.getItem(name) || memory[name] || ''; } catch (e) { return memory[name] || ''; }
    },
    set(name, value) {
      memory[name] = value;
      try { sessionStorage.setItem(name, value); } catch (e) { /* private mode: memory only */ }
    },
  };

  function takeKeyFromAddress() {
    const match = /(?:^#|&)k=([^&]*)/.exec(location.hash);
    if (!match) return false;
    store.set('delta-key', /^[0-9a-fA-F]{32}$/.test(match[1]) ? match[1] : '');
    history.replaceState(null, '', location.pathname + location.search);
    return true;
  }

  function deviceId() {
    let id = store.get('delta-device');
    if (!/^[0-9a-f]{32}$/.test(id)) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      store.set('delta-device', id);
    }
    return id;
  }

  const ua = navigator.userAgent;
  const isIos = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);

  function deviceName() {
    if (/iPhone/.test(ua)) return 'iPhone';
    if (isIos) return 'iPad';
    if (/Android/.test(ua)) {
      const model = /Android [\d.]+; ([^;)]+?)(?: Build|\))/.exec(ua);
      return model && model[1].trim().length > 1 ? model[1].trim() : 'Android phone';
    }
    return 'Browser';
  }

  /* ---------- requests ---------- */

  function headers(json) {
    const h = { 'X-Delta-Key': store.get('delta-key'), 'X-Delta-Device': deviceId() };
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }

  /* Resolves with {status, body}; rejects only when the PC could not be reached. */
  async function api(method, path, data) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    try {
      const options = { method, headers: headers(data !== undefined), signal: abort.signal, cache: 'no-store' };
      if (data !== undefined) options.body = JSON.stringify(data);
      const response = await fetch(path, options);
      let body = {};
      try { body = await response.json(); } catch (e) { if (response.ok) throw e; }
      return { status: response.status, body: body || {} };
    } finally {
      clearTimeout(timer);
    }
  }

  /* ---------- formatting ---------- */

  function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return bytes + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1000 && unit < units.length - 1) { value /= 1024; unit++; }
    return (value < 10 ? value.toFixed(1) : String(Math.round(value))) + ' ' + units[unit];
  }

  function formatLeft(seconds) {
    if (seconds < 60) return Math.max(1, Math.round(seconds)) + ' s left';
    if (seconds < 3600) return Math.round(seconds / 60) + ' min left';
    return Math.floor(seconds / 3600) + ' h ' + Math.round((seconds % 3600) / 60) + ' min left';
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function icon(paths, className) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    if (className) svg.setAttribute('class', className);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', paths);
    path.setAttribute('pathLength', '1');
    svg.appendChild(path);
    return svg;
  }

  /* A file row: type badge, name that keeps its extension when shortened, one line of detail. */
  function fileRow(name) {
    const row = el('li', 'row');
    const dot = name.lastIndexOf('.');
    const hasExt = dot > 0 && name.length - dot <= 9;
    const stem = hasExt ? name.slice(0, dot) : name;
    const ext = hasExt ? name.slice(dot) : '';
    const type = el('span', 'type', ext ? ext.slice(1, 5) : 'file');
    type.setAttribute('aria-hidden', 'true');
    const body = el('div', 'row-body');
    const title = el('p', 'name');
    title.title = name;
    const stemNode = el('span', 'stem', stem);
    stemNode.dir = 'auto';                       // an Arabic name is cut at its own end
    title.append(stemNode, el('span', 'ext', ext));
    const meta = el('p', 'meta');
    body.append(title, meta);
    row.append(type, body);
    return { row, body, meta };
  }

  /* ---------- toast ---------- */

  const toastNode = $('toast');
  let toastTimer = 0;
  let toastAction = null;

  function toast(text, action) {
    toastNode.textContent = text;
    toastAction = action || null;
    toastNode.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastNode.classList.remove('show'), 3200);
  }
  toastNode.addEventListener('click', () => {
    toastNode.classList.remove('show');
    if (toastAction) toastAction();
  });

  /* ---------- themes ---------- */

  // caption colour of the family theme, and whether the browser should draw light or dark controls
  const THEMES = {
    midnight: ['#071426', 'dark'],
    caramella: ['#ffe2f7', 'light'],
    grid: ['#ffffff', 'light'],
    ocean: ['#18111d', 'dark'],
  };
  let theme = '';

  function applyTheme(name) {
    if (name === theme || !Object.prototype.hasOwnProperty.call(THEMES, name)) return;
    theme = name;
    document.documentElement.dataset.theme = name;
    document.querySelector('meta[name="theme-color"]').content = THEMES[name][0];
    document.querySelector('meta[name="color-scheme"]').content = THEMES[name][1];
    store.set('delta-theme', name);
    bridge.restyle();
  }

  /* ---------- the bridge: PC and phone face each other and every running transfer travels across ---------- */

  // Where a file is on the bridge is its real progress. Frames are drawn only while something moves:
  // a position catching up with new data, data still arriving, or the one-off moment of an arrival or a drop.
  const bridge = (() => {
    const box = $('bridge');
    const canvas = $('bridgeCanvas');
    const g = canvas.getContext('2d');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    const H = 118;
    const LANES = 4;
    const FRESH = 1.6;             // seconds after the last new byte that data still counts as moving
    const ARRIVE = 1.5;
    const DROP = 0.9;
    const HANDOFF = 1.5;
    const LINGER_MS = 1500;
    const SCALE = [1, .84, .72, .62];     // of a traveller, by number of lanes
    const TAU = Math.PI * 2;

    const travellers = new Map();
    const lit = {};                // side -> when something arrived there
    const sad = {};                // side -> when something was lost on the way there
    let waiting = 0;
    let ended = null;              // what the stage says once nothing travels any more
    let open = false;
    let closeTimer = 0;
    let frame = 0;
    let last = 0;
    let W = 0;
    let ratio = 1;
    let backdrop = null;

    const now = () => performance.now() / 1000;
    const still = () => reduced.matches;
    const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
    const easeOut = (t) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
    const noise = (n) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };

    /* ---- state ---- */

    function extension(name) {
      const dot = name.lastIndexOf('.');
      const ext = dot > 0 ? name.slice(dot + 1) : '';
      return ext && ext.length <= 5 ? ext.slice(0, 4).toUpperCase() : 'FILE';
    }

    function freeLane() {
      const taken = new Set();
      for (const t of travellers.values()) if (t.lane >= 0) taken.add(t.lane);
      for (let i = 0; i < LANES; i++) if (!taken.has(i)) return i;
      return -1;
    }

    const laneCount = () => {
      let n = 1;
      for (const t of travellers.values()) n = Math.max(n, t.lane + 1);
      return n;
    };

    const receiver = (dir) => (dir === 'up' ? 'pc' : 'phone');

    function make(key, dir, name) {
      clearTimeout(closeTimer);
      if (!travellers.size) { delete lit.pc; delete lit.phone; delete sad.pc; delete sad.phone; }
      const t = { key, dir, name, ext: extension(name), target: 0, shown: 0, rate: 0, status: 'active', finishing: false,
        cancelled: false, lane: freeLane(), y: null, changed: now(), since: 0, flow: 0, amp: 0, timer: 0 };
      travellers.set(key, t);
      if (!open) {
        open = true;
        box.classList.add('open');
        measure();
      }
      return t;
    }

    /* info: {dir: 'up'|'down', name, progress 0..1, rate bytes/s, status: 'active'|'paused'|'done'|'failed'} */
    function put(key, info) {
      const known = travellers.get(key);
      const t = known || make(key, info.dir, info.name);
      if (t.status === 'arrived' || t.status === 'out') return;
      const progress = info.status === 'done' ? 1 : clamp(Number(info.progress) || 0, 0, 1);
      t.rate = info.rate || 0;
      if (info.status === 'failed') { leave(t, false); return; }
      const moved = Math.abs(progress - t.target) > 1e-6;
      // the page renders often; the stage is redrawn only for news
      if (known && !moved && t.status === (info.status === 'paused' ? 'paused' : 'active') && t.finishing === (info.status === 'done')) return;
      if (moved) { t.changed = now(); t.target = progress; }
      t.status = info.status === 'paused' ? 'paused' : 'active';
      t.finishing = info.status === 'done';
      if (t.finishing && (still() || document.hidden)) arrive(t);
      refresh();
    }

    /* The browser took a download and will not say how far it gets: one send-off, and no claim of arrival. */
    function handoff(key, name) {
      const t = make(key, 'down', name);
      t.status = 'handoff';
      t.since = now();
      t.timer = setTimeout(() => remove(t), HANDOFF * 1000);
      ended = { tag: 'Handed over', name, pct: 'see browser' };
      refresh();
    }

    function arrive(t) {
      t.status = 'arrived';
      t.finishing = false;
      t.shown = t.target = 1;
      t.since = now();
      lit[receiver(t.dir)] = t.since;
      ended = { tag: t.dir === 'up' ? 'Sent' : 'Received', name: t.name, pct: '100%', good: true };
      t.timer = setTimeout(() => remove(t), ARRIVE * 1000);
    }

    /* Failed or cancelled: the traveller drops out, once. */
    function leave(t, cancelled) {
      if (t.status === 'arrived' || t.status === 'out') return;
      t.status = 'out';
      t.cancelled = cancelled;
      t.since = now();
      sad[receiver(t.dir)] = t.since;
      ended = { tag: cancelled ? 'Cancelled' : 'Not sent', name: t.name, pct: '', bad: true };
      t.timer = setTimeout(() => remove(t), DROP * 1000);
      refresh();
    }

    function cancel(key) {
      const t = travellers.get(key);
      if (t) leave(t, true);
    }

    function remove(t) {
      clearTimeout(t.timer);
      if (travellers.get(t.key) !== t) return;
      travellers.delete(t.key);
      for (const other of travellers.values()) if (other.lane < 0) { other.lane = freeLane(); other.y = null; break; }
      if (!travellers.size) {
        clearTimeout(closeTimer);
        closeTimer = setTimeout(close, ended ? LINGER_MS : 0);
      }
      refresh();
    }

    function close() {
      open = false;
      box.classList.remove('open');
      cancelAnimationFrame(frame);
      frame = 0;
    }

    function reset() {
      for (const t of travellers.values()) clearTimeout(t.timer);
      travellers.clear();
      clearTimeout(closeTimer);
      waiting = 0;
      ended = null;
      close();
    }

    /* Without the PC nothing is known to be moving: everything stays where it was last seen. */
    function hold() {
      for (const t of travellers.values()) if (t.status === 'active' && !t.finishing) t.status = 'paused';
      refresh();
    }

    function setWaiting(count) {
      if (count === waiting) return;
      waiting = count;
      refresh();
    }

    /* ---- words under the stage ---- */

    function caption() {
      const list = Array.from(travellers.values());
      const lead = list.find((t) => t.status === 'active' && t.dir === 'up') || list.find((t) => t.status === 'active')
        || list.find((t) => t.status === 'paused') || list.find((t) => t.status === 'arrived');
      let text = ended || { tag: '', name: '', pct: '' };
      let extra = 0;
      if (lead) {
        const done = lead.status === 'arrived';
        text = {
          tag: done ? (lead.dir === 'up' ? 'Sent' : 'Received') : lead.status === 'paused' ? 'Paused' : lead.dir === 'up' ? 'To PC' : 'To phone',
          name: lead.name,
          pct: Math.floor(lead.target * 100) + '%',
          good: done,
        };
        extra = list.filter((t) => t.lane < 0 && t !== lead).length;     // running, but all four lanes are taken
      }
      const set = (id, value) => { const node = $(id); if (node.textContent !== value) node.textContent = value; };
      set('bridgeTag', text.tag);
      set('bridgeName', text.name);
      set('bridgePct', text.pct);
      const more = extra + waiting;
      set('bridgeMore', more ? '+' + more + (extra ? '' : ' waiting') : '');
      $('bridgeMore').hidden = !more;
      box.dataset.tone = text.good ? 'good' : text.bad ? 'bad' : '';
    }

    /* ---- clock ---- */

    const catching = (t) => Math.abs(t.target - t.shown) > .0004;
    const flowing = (t, at) => t.status === 'active' && at - t.changed < FRESH;

    function geometry() {
      const narrow = W < 330;
      const px = narrow ? 30 : 36;
      const cx = W - (narrow ? 40 : 46);
      return { px, cx, x0: px + (narrow ? 22 : 28), x1: cx - (narrow ? 32 : 38) };
    }

    const laneY = (lane, n) => PAINT[theme].lanes[n - 1][Math.min(lane, n - 1)];

    function step(dt, at) {
      const n = laneCount();
      for (const t of travellers.values()) {
        if (t.lane < 0) { t.shown = t.target; continue; }
        const y = laneY(t.lane, n);
        t.y = t.y === null ? y : t.y + (y - t.y) * Math.min(1, dt * 10);
        if (t.status === 'handoff') continue;
        if (catching(t)) {
          const move = (t.target - t.shown) * Math.min(1, dt * 7);
          t.shown += clamp(move, -dt * 1.5, dt * 1.5);
          if (!catching(t)) t.shown = t.target;
        }
        const moving = flowing(t, at) || (t.status === 'active' && catching(t));
        if (moving) t.flow += dt * clamp(26 + 24 * Math.log2(1 + t.rate / 131072), 26, 190);
        t.amp += ((moving ? 1 : 0) - t.amp) * Math.min(1, dt * 8);
        if (t.amp < .02 && !moving) t.amp = 0;
        if (t.finishing && t.shown > .999) arrive(t);
      }
    }

    function busy(at) {
      const n = laneCount();
      for (const t of travellers.values()) {
        if (t.lane < 0) continue;
        if (t.status === 'arrived' || t.status === 'out' || t.status === 'handoff') return true;
        if (catching(t) || flowing(t, at) || t.amp > 0 || t.y === null || Math.abs(t.y - laneY(t.lane, n)) > .3) return true;
      }
      return ['pc', 'phone'].some((side) => at - lit[side] < ARRIVE + .1 || at - sad[side] < DROP + .1);
    }

    function loop() {
      frame = 0;
      const at = now();
      const dt = last ? Math.min(.05, at - last) : .016;
      last = at;
      step(dt, at);
      draw(at);
      caption();
      if (open && !document.hidden && !still() && busy(at)) frame = requestAnimationFrame(loop);
      else last = 0;
    }

    /* Something changed. Draw it: moving when motion is wanted, otherwise as one still picture. */
    function refresh() {
      caption();
      if (!open) return;
      if (still() || document.hidden) {
        cancelAnimationFrame(frame);
        frame = 0;
        last = 0;
        if (still()) for (const t of travellers.values()) if (t.finishing) arrive(t);
        const n = laneCount();
        for (const t of travellers.values()) {
          if (t.status !== 'handoff') t.shown = t.target;
          if (t.lane >= 0) t.y = laneY(t.lane, n);
          t.amp = 0;
        }
        draw(now());
      } else if (!frame) {
        frame = requestAnimationFrame(loop);
      }
    }

    /* ---- drawing ---- */

    function measure() {
      const width = Math.round(canvas.clientWidth);
      if (!width) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (width === W && dpr === ratio) return;
      W = width;
      ratio = dpr;
      canvas.width = Math.round(W * ratio);
      canvas.height = Math.round(H * ratio);
      backdrop = null;
    }

    function draw(at) {
      measure();
      if (!W) return;
      const paint = PAINT[theme];
      if (!backdrop) {
        backdrop = document.createElement('canvas');
        backdrop.width = canvas.width;
        backdrop.height = canvas.height;
        const b = backdrop.getContext('2d');
        b.setTransform(ratio, 0, 0, ratio, 0, 0);
        paint.back(b, geometry());
      }
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalAlpha = 1;
      g.clearRect(0, 0, canvas.width, canvas.height);
      g.drawImage(backdrop, 0, 0);
      g.setTransform(ratio, 0, 0, ratio, 0, 0);

      const geo = geometry();
      const n = laneCount();
      const list = [];
      for (const t of travellers.values()) {
        if (t.lane < 0) continue;
        const sign = t.dir === 'up' ? 1 : -1;                      // the phone is on the left, the PC on the right
        let u = t.shown;
        let alpha = 1;
        const age = Math.max(0, at - t.since);
        if (t.status === 'handoff') {
          u = still() ? .2 : .46 * easeOut(age / HANDOFF);
          alpha = still() ? .8 : 1 - clamp((age - .8) / (HANDOFF - .8), 0, 1);
        }
        list.push({
          t, sign, u, alpha, age: still() ? 9 : age,
          y: t.y === null ? laneY(t.lane, n) : t.y,
          from: sign > 0 ? geo.x0 : geo.x1,
          to: sign > 0 ? geo.x1 : geo.x0,
          x: (sign > 0 ? geo.x0 : geo.x1) + sign * u * (geo.x1 - geo.x0),
          moving: t.amp,
        });
      }
      const since = (map, side) => (map[side] === undefined ? -1 : still() ? 9 : Math.max(0, at - map[side]));
      paint.draw(g, {
        geo, n, list,
        s: SCALE[n - 1],
        lit: { pc: since(lit, 'pc'), phone: since(lit, 'phone') },
        sad: { pc: since(sad, 'pc'), phone: since(sad, 'phone') },
        ended,
        still: still(),
      });
      g.globalAlpha = 1;
    }

    /* ---- shared strokes ---- */

    function rounded(c, x, y, w, h, r) {
      const k = Math.min(r, w / 2, h / 2);
      c.beginPath();
      c.moveTo(x + k, y);
      c.arcTo(x + w, y, x + w, y + h, k);
      c.arcTo(x + w, y + h, x, y + h, k);
      c.arcTo(x, y + h, x, y, k);
      c.arcTo(x, y, x + w, y, k);
      c.closePath();
    }
    const box2 = (c, x, y, w, h, r, fill, stroke, line) => {
      rounded(c, x, y, w, h, r);
      if (fill) { c.fillStyle = fill; c.fill(); }
      if (stroke) { c.strokeStyle = stroke; c.lineWidth = line || 1; c.stroke(); }
    };
    const down = (c, x0, y0, x1, y1, stops) => {
      const gr = c.createLinearGradient(x0, y0, x1, y1);
      stops.forEach((s, i) => gr.addColorStop(i / (stops.length - 1), s));
      return gr;
    };
    const glow = (c, x, y, r, rgb, a) => {
      if (a <= 0 || r <= 0) return;
      const gr = c.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, 'rgba(' + rgb + ',' + a + ')');
      gr.addColorStop(1, 'rgba(' + rgb + ',0)');
      c.fillStyle = gr;
      c.fillRect(x - r, y - r, r * 2, r * 2);
    };
    const label = (c, text, x, y, size, color, family, weight) => {
      c.font = (weight || 700) + ' ' + size + 'px ' + (family || '"Segoe UI", Roboto, system-ui, sans-serif');
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillStyle = color;
      c.fillText(text, x, y);
    };

    const PAINT = {};

    /* Midnight: ink navy, fine ice lines, champagne data. */
    PAINT.midnight = (() => {
      const ICE = '188,216,255';
      const GOLD = '242,217,166';
      const FLOOR = 100;
      const ARC = [42, 19, 13, 10];

      function back(c, geo) {
        c.fillStyle = down(c, 0, 0, 0, H, ['#102a4b', '#0b1d36', '#081528']);
        c.fillRect(0, 0, W, H);
        glow(c, W * .82, -10, W * .6, ICE, .13);
        glow(c, W * .12, H, W * .42, '70,120,200', .16);
        // a floor in perspective, fading into the dark
        c.lineWidth = 1;
        for (let i = -7; i <= 7; i++) {
          c.strokeStyle = down(c, 0, 78, 0, H, ['rgba(' + ICE + ',0)', 'rgba(' + ICE + ',.11)']);
          c.beginPath();
          c.moveTo(W / 2 + i * 16, 78);
          c.lineTo(W / 2 + i * 44, H);
          c.stroke();
        }
        [82, 89, 99, 113].forEach((y, i) => {
          c.fillStyle = 'rgba(' + ICE + ',' + (.035 + i * .018) + ')';
          c.fillRect(0, y, W, 1);
        });
        for (let i = 0; i < 22; i++) {
          c.fillStyle = 'rgba(' + ICE + ',' + (.1 + noise(i) * .28) + ')';
          c.fillRect(noise(i + 40) * W, noise(i + 80) * 62 + 4, 1, 1);
        }
        for (const [x, r] of [[geo.px, 24], [geo.cx, 33]]) {
          glow(c, x, FLOOR, r * 1.4, ICE, .12);
          c.strokeStyle = 'rgba(' + ICE + ',.3)';
          c.beginPath(); c.ellipse(x, FLOOR, r, r * .26, 0, 0, TAU); c.stroke();
          c.strokeStyle = 'rgba(' + ICE + ',.1)';
          c.beginPath(); c.ellipse(x, FLOOR, r * 1.28, r * .34, 0, 0, TAU); c.stroke();
        }
      }

      function delta(c, x, y, r, on) {
        c.beginPath();
        c.moveTo(x, y - r);
        c.lineTo(x + r * 1.1, y + r * .75);
        c.lineTo(x - r * 1.1, y + r * .75);
        c.closePath();
        c.lineJoin = 'miter';
        if (on) { c.fillStyle = '#f2d9a6'; c.fill(); }
        c.strokeStyle = '#f2d9a6';
        c.lineWidth = 1.3;
        c.stroke();
      }

      function phone(c, x, on) {
        box2(c, x - 9, 46, 24, 46, 7, '#0a1b33', 'rgba(' + ICE + ',.35)');            // its depth
        box2(c, x - 13, 48, 24, 46, 7, down(c, x - 13, 48, x + 11, 94, ['#25497a', '#10294a']), 'rgba(' + ICE + ',.9)', 1.3);
        box2(c, x - 10, 54, 18, 33, 3, down(c, 0, 54, 0, 87, ['#0c2342', '#081a32']), 'rgba(' + ICE + ',.25)');
        c.fillStyle = 'rgba(' + ICE + ',.6)';
        c.fillRect(x - 5, 50.5, 8, 1.4);
        c.fillRect(x - 6, 90, 10, 1.4);
        delta(c, x - 1, 70, 5, on);
      }

      function pc(c, x, on) {
        box2(c, x - 24, 47, 52, 37, 5, '#0a1b33', 'rgba(' + ICE + ',.35)');
        c.fillStyle = '#10294a';
        c.fillRect(x - 5, 85, 7, 8);
        box2(c, x - 17, 92, 30, 4, 2, '#25497a', 'rgba(' + ICE + ',.7)');
        box2(c, x - 28, 49, 52, 37, 5, down(c, x - 28, 49, x + 24, 86, ['#25497a', '#10294a']), 'rgba(' + ICE + ',.9)', 1.3);
        box2(c, x - 24, 53, 44, 28, 2, down(c, 0, 53, 0, 81, ['#0c2342', '#081a32']), 'rgba(' + ICE + ',.25)');
        delta(c, x - 2, 68, 6.5, on);
      }

      // a point on the arc of one lane, u from the sender (0) to the receiver (1)
      const at = (item, u, h) => [item.from + (item.to - item.from) * u, item.y - Math.sin(Math.PI * u) * h + (1 - Math.sin(Math.PI * u)) * 2];

      function arc(c, item, a, b, h) {
        c.beginPath();
        const steps = Math.max(2, Math.ceil((b - a) * 48));
        for (let i = 0; i <= steps; i++) {
          const p = at(item, a + (b - a) * i / steps, h);
          if (i) c.lineTo(p[0], p[1]); else c.moveTo(p[0], p[1]);
        }
        c.stroke();
      }

      function chip(c, x, y, s, angle, ext, alpha, tone) {
        c.save();
        c.globalAlpha = alpha;
        c.translate(x, y);
        c.rotate(angle);
        c.scale(s, s);
        glow(c, 0, 0, 30, tone || GOLD, .42);
        c.beginPath();
        c.moveTo(-12, -12); c.quadraticCurveTo(-12, -15, -9, -15);
        c.lineTo(4, -15); c.lineTo(12, -7);
        c.lineTo(12, 12); c.quadraticCurveTo(12, 15, 9, 15);
        c.lineTo(-9, 15); c.quadraticCurveTo(-12, 15, -12, 12);
        c.closePath();
        c.fillStyle = down(c, -12, -15, 12, 15, tone ? ['#ffd5d2', '#ff9f99'] : ['#f2f8ff', '#bcd8ff', '#93b9ee']);
        c.fill();
        c.strokeStyle = 'rgba(255,255,255,.75)';
        c.lineWidth = .8;
        c.stroke();
        c.beginPath(); c.moveTo(4, -15); c.lineTo(4, -7); c.lineTo(12, -7); c.closePath();
        c.fillStyle = '#7fa6e0'; c.fill();
        c.fillStyle = '#f2d9a6';
        c.fillRect(-8, -9, 8, 2);
        label(c, ext, 0, 5, ext.length > 3 ? 7.6 : 8.6, '#071426');
        c.restore();
      }

      function draw(c, sc) {
        const h = ARC[sc.n - 1];
        // light around a device that just received something
        for (const [side, x, r] of [['phone', sc.geo.px, 22], ['pc', sc.geo.cx, 29]]) {
          const e = sc.lit[side];
          if (e < 0) continue;
          glow(c, x, 70, r * 1.5, GOLD, .22 + .3 * (1 - easeOut(e / ARRIVE)));
          if (e < ARRIVE) {
            for (const lag of [0, .22]) {
              const k = clamp((e - lag) / 1.05, 0, 1);
              if (!k || k >= 1) continue;
              c.strokeStyle = 'rgba(' + GOLD + ',' + (.9 * (1 - k)) + ')';
              c.lineWidth = 2.2 * (1 - k) + .6;
              c.beginPath(); c.arc(x, 71, 14 + r * easeOut(k), 0, TAU); c.stroke();
            }
            for (let i = 0; i < 12; i++) {
              const a = i / 12 * TAU + noise(i) * .5;
              const d = 18 + (r - 2) * easeOut(e / 1.2) * (.7 + noise(i + 3) * .6);
              c.fillStyle = 'rgba(255,238,204,' + clamp(1 - e / 1.2, 0, 1) + ')';
              c.beginPath(); c.arc(x + Math.cos(a) * d, 71 + Math.sin(a) * d * .8, 1.3, 0, TAU); c.fill();
            }
          } else {
            c.strokeStyle = 'rgba(' + GOLD + ',.55)';
            c.lineWidth = 1;
            c.beginPath(); c.arc(x, 71, r + 9, 0, TAU); c.stroke();
          }
        }
        phone(c, sc.geo.px, sc.lit.phone >= 0);
        pc(c, sc.geo.cx, sc.lit.pc >= 0);

        c.lineCap = 'round';
        if (!sc.list.length) {
          const done = sc.ended && sc.ended.good;
          const rest = { from: sc.geo.x0, to: sc.geo.x1, y: 72 };
          c.lineWidth = done ? 1.4 : 1;
          c.strokeStyle = done ? 'rgba(' + GOLD + ',.55)' : 'rgba(' + ICE + ',.2)';
          if (!done) c.setLineDash([2, 5]);
          arc(c, rest, 0, 1, h);
          c.setLineDash([]);
          return;
        }

        for (const item of sc.list) {
          const t = item.t;
          const gone = t.status === 'out' ? clamp(item.age / DROP, 0, 1) : 0;
          c.globalAlpha = t.status === 'out' ? 1 - gone : item.alpha;
          // the way still to go
          c.setLineDash([1.5, 5]);
          c.strokeStyle = 'rgba(' + ICE + ',.42)';
          c.lineWidth = 1.2;
          arc(c, item, item.u, 1, h);
          c.setLineDash([]);
          // the way already covered, brighter toward the file
          if (item.u > .005 && t.status !== 'handoff') {
            const paused = t.status === 'paused';
            c.strokeStyle = down(c, item.from, 0, item.x + .01, 0, paused
              ? ['rgba(205,176,132,.15)', 'rgba(205,176,132,.8)'] : ['rgba(' + ICE + ',.18)', 'rgba(' + GOLD + ',.95)']);
            c.lineWidth = 1.7;
            arc(c, item, 0, item.u, h);
          }
          // champagne packets streaming along the covered arc, only as fast as the data
          const covered = item.u * (item.to - item.from) * item.sign;
          if (covered > 14 && t.status !== 'handoff' && t.status !== 'arrived') {
            const count = Math.max(2, Math.round(covered / 17));
            for (let i = 0; i < count; i++) {
              const d = (i * covered / count + t.flow) % covered;
              const u = d / covered * item.u;
              const near = d / covered;
              const lift = (noise(i * 3.7 + t.lane) - .5) * 9 * sc.s * (1 - near * .6);
              const p = at(item, u, h);
              const q = at(item, Math.max(0, u - .035 - .03 * item.moving), h);
              const a = (.25 + .75 * near) * (.35 + .65 * item.moving);
              c.strokeStyle = 'rgba(' + GOLD + ',' + a * .6 + ')';
              c.lineWidth = 1.6 * sc.s;
              c.beginPath(); c.moveTo(q[0], q[1] + lift); c.lineTo(p[0], p[1] + lift); c.stroke();
              c.fillStyle = 'rgba(255,238,204,' + a + ')';
              c.beginPath(); c.arc(p[0], p[1] + lift, 1.7 * sc.s, 0, TAU); c.fill();
            }
          }
          c.globalAlpha = 1;
          if (t.status === 'arrived') continue;
          const p = at(item, item.u, h);
          const q = at(item, Math.min(1, item.u + .02), h);
          const o = at(item, Math.max(0, item.u - .02), h);
          const slope = clamp(Math.atan((q[1] - o[1]) / (q[0] - o[0] || 1)), -.5, .5) * .45;
          if (t.status === 'out') {
            chip(c, p[0] - item.sign * 6 * gone, p[1] + 46 * gone * gone, sc.s * (1 - .25 * gone), slope + gone * 1.3 * item.sign, t.ext, 1 - gone, '255,163,163');
          } else {
            chip(c, p[0], p[1], sc.s * (sc.n === 1 ? 1.12 : 1), slope, t.ext, item.alpha * (t.status === 'paused' ? .72 : 1));
          }
        }
        c.globalAlpha = 1;
      }

      return { lanes: [[74], [55, 87], [44, 68, 92], [34, 56, 78, 100]], back, draw };
    })();

    /* Caramella: candy characters, a lavender ribbon and a capsule that hops as far as the file has got. */
    PAINT.caramella = (() => {
      const PLUM = '#351149';
      const PINK = '#ff4fc2';
      const MINT = '#62d9b4';
      const CANDY = ['#ff4fc2', '#62d9b4', '#9c52f6', '#ffd34f', '#ff8fdc'];
      const HOP = [27, 15, 11, 9];

      function star(c, x, y, r, fill, stroke) {
        c.beginPath();
        c.moveTo(x, y - r);
        c.quadraticCurveTo(x + r * .18, y - r * .18, x + r, y);
        c.quadraticCurveTo(x + r * .18, y + r * .18, x, y + r);
        c.quadraticCurveTo(x - r * .18, y + r * .18, x - r, y);
        c.quadraticCurveTo(x - r * .18, y - r * .18, x, y - r);
        c.closePath();
        c.fillStyle = fill;
        c.fill();
        if (stroke) { c.strokeStyle = stroke; c.lineWidth = 1.1; c.stroke(); }
      }

      function heart(c, x, y, r, fill) {
        c.beginPath();
        c.moveTo(x, y + r * .8);
        c.bezierCurveTo(x - r * 1.5, y - r * .2, x - r * .7, y - r * 1.2, x, y - r * .35);
        c.bezierCurveTo(x + r * .7, y - r * 1.2, x + r * 1.5, y - r * .2, x, y + r * .8);
        c.closePath();
        c.fillStyle = fill;
        c.fill();
        c.strokeStyle = PLUM;
        c.lineWidth = 1;
        c.stroke();
      }

      function back(c, geo) {
        c.fillStyle = down(c, 0, 0, 0, H, ['#fff6fd', '#ffe6f8', '#f4d6ff']);
        c.fillRect(0, 0, W, H);
        glow(c, W * .5, 40, W * .5, '255,255,255', .8);
        for (let y = 8, row = 0; y < 96; y += 15, row++) {
          for (let x = row % 2 ? 7 : 16; x < W; x += 18) {
            c.fillStyle = 'rgba(224,24,154,.09)';
            c.beginPath(); c.arc(x, y, 2.2, 0, TAU); c.fill();
          }
        }
        // a plum dance floor with a scalloped edge
        c.fillStyle = '#45195e';
        c.fillRect(0, 106, W, H - 106);
        for (let x = 0; x < W + 12; x += 14) { c.beginPath(); c.arc(x, 106.5, 7.4, Math.PI, TAU); c.fill(); }
        for (let x = 10; x < W; x += 22) star(c, x, 113, 2.6, x % 44 > 22 ? '#ff8fdc' : '#98f0d3');
        for (const [x, y, r] of [[W * .27, 16, 4], [W * .68, 11, 5], [W * .5, 29, 2.6], [geo.px + 8, 18, 3], [geo.cx - 12, 27, 3.2]]) star(c, x, y, r, '#ffffff', 'rgba(224,24,154,.55)');
      }

      function face(c, x, y, w, mood, look) {
        c.strokeStyle = PLUM;
        c.fillStyle = PLUM;
        c.lineWidth = 1.5;
        c.lineCap = 'round';
        for (const side of [-1, 1]) {
          const ex = x + side * w * .27;
          if (mood === 'happy') {
            c.beginPath(); c.arc(ex, y + 1, 2.6, Math.PI * 1.12, Math.PI * 1.88); c.stroke();
          } else if (mood === 'sad') {
            c.beginPath(); c.moveTo(ex - 2, y - 2); c.lineTo(ex + 2, y + 2); c.moveTo(ex + 2, y - 2); c.lineTo(ex - 2, y + 2); c.stroke();
          } else {
            c.beginPath(); c.ellipse(ex + look, y, 1.8, 2.4, 0, 0, TAU); c.fill();
            c.fillStyle = '#fff';
            c.beginPath(); c.arc(ex + look + .6, y - .9, .7, 0, TAU); c.fill();
            c.fillStyle = PLUM;
          }
          c.fillStyle = 'rgba(255,79,194,.42)';
          c.beginPath(); c.ellipse(x + side * w * .39, y + 4.4, 2.8, 1.7, 0, 0, TAU); c.fill();
          c.fillStyle = PLUM;
        }
        c.beginPath();
        if (mood === 'happy') { c.arc(x, y + 3.6, 3.6, 0, Math.PI); c.closePath(); c.fill(); }
        else if (mood === 'sad') { c.arc(x, y + 7.5, 2.6, Math.PI * 1.15, Math.PI * 1.85); c.stroke(); }
        else if (mood === 'busy') { c.arc(x + look * .5, y + 5, 1.8, 0, TAU); c.fill(); }
        else { c.arc(x, y + 3.2, 2.6, Math.PI * .18, Math.PI * .82); c.stroke(); }
      }

      // one little dance after something arrives: two bounces and a wiggle that die away
      function dance(c, x, e, body) {
        let lift = 0, turn = 0, sx = 1, sy = 1;
        if (e >= 0 && e < 1.3) {
          const fade = 1 - e / 1.3;
          const beat = Math.abs(Math.sin(e * Math.PI / .325));
          lift = beat * 11 * fade;
          turn = Math.sin(e * Math.PI / .325) * .2 * fade;
          sx = 1 + (1 - beat) * .12 * fade;
          sy = 1 - (1 - beat) * .12 * fade;
        }
        c.save();
        c.translate(x, 103 - lift);
        c.rotate(turn);
        c.scale(sx, sy);
        body();
        c.restore();
      }

      function phone(c, x, e, mood, look) {
        c.fillStyle = 'rgba(53,17,73,.18)';
        c.beginPath(); c.ellipse(x, 104, 17, 3.6, 0, 0, TAU); c.fill();
        dance(c, x, e, () => {
          box2(c, -14, -52, 28, 52, 10, PLUM);
          box2(c, -14, -55, 28, 52, 10, down(c, 0, -55, 0, -3, ['#ffb0e6', '#ff4fc2']), PLUM, 2);
          box2(c, -10, -47, 20, 33, 5, '#fff', PLUM, 1.5);
          face(c, 0, -33, 20, mood, look);
          c.fillStyle = PLUM;
          box2(c, -4, -52, 8, 2.4, 1.2, PLUM);
          c.beginPath(); c.arc(0, -8.5, 2.8, 0, TAU); c.fillStyle = '#fff'; c.fill(); c.strokeStyle = PLUM; c.lineWidth = 1.3; c.stroke();
          c.strokeStyle = 'rgba(255,255,255,.85)'; c.lineWidth = 2.2; c.lineCap = 'round';
          c.beginPath(); c.moveTo(-11, -44); c.lineTo(-11, -30); c.stroke();
        });
      }

      function pc(c, x, e, mood, look) {
        c.fillStyle = 'rgba(53,17,73,.18)';
        c.beginPath(); c.ellipse(x, 104, 29, 4, 0, 0, TAU); c.fill();
        dance(c, x, e, () => {
          box2(c, -6, -17, 12, 14, 3, '#43b996', PLUM, 2);
          box2(c, -19, -7, 38, 7, 3.5, down(c, 0, -7, 0, 0, ['#98f0d3', MINT]), PLUM, 2);
          box2(c, -29, -52, 58, 41, 11, PLUM);
          box2(c, -29, -55, 58, 41, 11, down(c, 0, -55, 0, -14, ['#c4fbe8', '#62d9b4']), PLUM, 2);
          box2(c, -23, -49, 46, 29, 6, '#fff', PLUM, 1.5);
          face(c, 0, -38, 34, mood, look);
          c.strokeStyle = 'rgba(255,255,255,.85)'; c.lineWidth = 2.2; c.lineCap = 'round';
          c.beginPath(); c.moveTo(-26, -46); c.lineTo(-26, -34); c.stroke();
        });
      }

      const wave = (item, u) => [item.from + (item.to - item.from) * u, item.y + Math.sin(u * Math.PI * 3) * 3.2];

      function ribbon(c, item, a, b) {
        c.beginPath();
        const steps = Math.max(2, Math.ceil((b - a) * 40));
        for (let i = 0; i <= steps; i++) {
          const p = wave(item, a + (b - a) * i / steps);
          if (i) c.lineTo(p[0], p[1]); else c.moveTo(p[0], p[1]);
        }
        c.stroke();
      }

      function track(c, item, u, s, tone) {
        c.lineCap = 'round';
        c.strokeStyle = PLUM; c.lineWidth = 9 * s + 2; ribbon(c, item, 0, 1);
        c.strokeStyle = '#e6c5ff'; c.lineWidth = 9 * s - 1.4; ribbon(c, item, 0, 1);
        if (u > .004) {
          c.strokeStyle = tone || down(c, item.from, 0, wave(item, u)[0] + .01, 0, ['#9c52f6', '#e0189a', '#ff8fdc']);
          c.lineWidth = 9 * s - 1.4;
          ribbon(c, item, 0, u);
        }
        c.strokeStyle = 'rgba(255,255,255,.8)';
        c.lineWidth = 1.2;
        c.setLineDash([2, 8]);
        ribbon(c, item, 0, 1);
        c.setLineDash([]);
      }

      function capsule(c, x, y, s, ext, turn, sx, sy, alpha, dim) {
        c.save();
        c.globalAlpha = alpha;
        c.translate(x, y);
        c.rotate(turn);
        c.scale(s * sx, s * sy);
        box2(c, -18, -9, 36, 22, 11, PLUM);
        c.save();
        rounded(c, -18, -11, 36, 22, 11);
        c.clip();
        c.fillStyle = down(c, 0, -11, 0, 11, dim ? ['#d9b8e8', '#b58fd0'] : ['#ff9fe0', PINK]);
        c.fillRect(-18, -11, 18, 22);
        c.fillStyle = down(c, 0, -11, 0, 11, dim ? ['#e8dcef', '#c5b2d3'] : ['#c4fbe8', MINT]);
        c.fillRect(0, -11, 18, 22);
        c.restore();
        box2(c, -18, -11, 36, 22, 11, null, PLUM, 2);
        box2(c, -11.5, -5.5, 23, 12, 6, '#fff', PLUM, 1.2);
        label(c, ext, 0, .8, ext.length > 3 ? 7 : 8, PLUM, '"Arial Rounded MT Bold", ui-rounded, "Segoe UI", system-ui, sans-serif', 700);
        c.strokeStyle = 'rgba(255,255,255,.9)'; c.lineWidth = 1.8; c.lineCap = 'round';
        c.beginPath(); c.moveTo(-12, -7.5); c.quadraticCurveTo(-5, -9.6, 3, -8.4); c.stroke();
        c.restore();
      }

      function burst(c, x, y, e) {
        if (e < 0) return;
        if (e >= ARRIVE) {
          star(c, x - 27, y - 30, 5, '#ffd34f', PLUM);
          star(c, x + 25, y - 36, 3.6, '#fff', PLUM);
          heart(c, x + 4, y - 42, 4.6, PINK);
          return;
        }
        const k = e / ARRIVE;
        for (let i = 0; i < 22; i++) {
          const a = -Math.PI * (.04 + .92 * noise(i + 7)) ;
          const v = 22 + 28 * noise(i + 19);
          const d = v * easeOut(e / .8);
          const px = x + Math.cos(a) * d * .82;
          const py = y - 4 + Math.sin(a) * d + 30 * e * e;
          const r = (2.4 + 3.6 * noise(i)) * clamp((1 - k) * 2.2, 0, 1) * clamp(e * 12, 0, 1);
          if (r < .6) continue;
          if (i % 4 === 0) heart(c, px, py, r, CANDY[i % 5]);
          else if (i % 4 === 1) { c.fillStyle = CANDY[i % 5]; c.beginPath(); c.arc(px, py, r * .55, 0, TAU); c.fill(); c.strokeStyle = PLUM; c.lineWidth = .9; c.stroke(); }
          else star(c, px, py, r * 1.25, CANDY[i % 5], PLUM);
        }
      }

      function draw(c, sc) {
        const mid = (sc.geo.x0 + sc.geo.x1) / 2;
        const busyList = sc.list.filter((i) => i.t.status === 'active' || i.t.status === 'paused');
        const moodOf = (side) => {
          if (sc.lit[side] >= 0 && sc.lit[side] < 9.5) return 'happy';
          if (sc.sad[side] >= 0) return 'sad';
          return busyList.some((i) => i.moving > .3) ? 'busy' : 'idle';
        };
        // both watch the capsule that is on its way
        const lookAt = (x) => (busyList.length ? clamp((busyList[0].x - x) / (sc.geo.x1 - sc.geo.x0) * 3.4, -2, 2) : x < mid ? .8 : -.8);

        if (!sc.list.length) track(c, { from: sc.geo.x0, to: sc.geo.x1, y: 78 }, sc.ended && sc.ended.good ? 1 : 0, 1);
        for (const item of sc.list) {
          c.globalAlpha = item.t.status === 'handoff' ? item.alpha : 1;
          track(c, item, item.t.status === 'handoff' ? 0 : item.u, sc.s, item.t.status === 'paused' ? '#a77fcf' : null);
          c.globalAlpha = 1;
        }
        phone(c, sc.geo.px, sc.lit.phone, moodOf('phone'), lookAt(sc.geo.px));
        pc(c, sc.geo.cx, sc.lit.pc, moodOf('pc'), lookAt(sc.geo.cx));

        for (const item of sc.list) {
          const t = item.t;
          if (t.status === 'arrived') continue;
          const s = sc.s * (sc.n === 1 ? 1.16 : 1);
          const hops = 6;
          // the hop comes from the position itself, so the capsule advances only when the file does
          const phase = (item.u * hops) % 1;
          const air = 4 * phase * (1 - phase);
          const live = t.status === 'handoff' ? 1 : item.moving;
          const ground = clamp(1 - air * 2.6, 0, 1) * live;
          const up = clamp(air * 1.4 - .4, 0, 1) * live;
          const p = wave(item, item.u);
          const y = p[1] - 13 * s - air * HOP[sc.n - 1] * live;
          const gone = t.status === 'out' ? clamp(item.age / DROP, 0, 1) : 0;
          // trail: candy crumbs left behind, drifting faster when the data is faster
          const covered = item.u * (item.to - item.from) * item.sign;
          if (covered > 24 && t.status !== 'out' && t.status !== 'handoff') {
            for (let i = 0; i < 5; i++) {
              const d = (i * 13 + t.flow * .8) % 65;
              if (d > covered - 6) continue;
              const px = item.x - item.sign * (14 + d);
              const py = p[1] - 14 * s - Math.sin(d / 7 + i * 2) * 5 * s - noise(i) * 4;
              const r = (3.8 - d / 22) * s * (.45 + .55 * item.moving);
              if (i % 2) star(c, px, py, r * 1.3, CANDY[(i + t.lane) % 5], PLUM);
              else { c.fillStyle = CANDY[(i + t.lane) % 5]; c.beginPath(); c.arc(px, py, r * .6, 0, TAU); c.fill(); }
            }
          }
          if (!gone) {
            c.fillStyle = 'rgba(53,17,73,' + .24 * item.alpha * (1 - air * .6 * live) + ')';
            c.beginPath(); c.ellipse(p[0], p[1] - 1, 13 * s * (1 - air * .35 * live), 2.4 * s, 0, 0, TAU); c.fill();
            capsule(c, p[0], y, s, t.ext, (phase - .5) * .42 * item.sign * live, 1 + .22 * ground - .08 * up, 1 - .2 * ground + .13 * up,
              item.alpha, t.status === 'paused');
          } else {
            capsule(c, p[0] - item.sign * 10 * gone, y - 20 * gone + 70 * gone * gone, s, t.ext, -item.sign * gone * 4, 1, 1, 1 - gone * gone, true);
          }
        }
        burst(c, sc.geo.px, 62, sc.lit.phone);
        burst(c, sc.geo.cx, 62, sc.lit.pc);
      }

      return { lanes: [[86], [61, 97], [47, 74, 101], [34, 57, 80, 103]], back, draw };
    })();

    /* Grid: a blueprint sheet. The file is a block that steps square by square and inks its track. */
    PAINT.grid = (() => {
      const INK = '#0b0b0c';
      const BLUE = '#1f4bff';
      const ORANGE = '#ff4a1c';
      const FONT = 'Bahnschrift, "DIN Alternate", "Roboto Condensed", "Arial Narrow", sans-serif';
      const PHONE = ['#######', '#.###.#', '#.....#', '#.....#', '#.....#', '#.....#', '#.....#', '#.....#', '#.....#', '#.....#', '#..#..#', '#######'];
      const PC = ['##############', '#............#', '#............#', '#............#', '#............#', '#............#',
        '#............#', '##############', '......##......', '......##......', '...########...'];
      const CELL = 4;

      function back(c) {
        c.fillStyle = '#fff';
        c.fillRect(0, 0, W, H);
        for (let x = 0; x <= W; x += 8) { c.fillStyle = 'rgba(31,75,255,' + (x % 32 ? .1 : .22) + ')'; c.fillRect(x, 0, 1, H); }
        for (let y = 0; y <= H; y += 8) { c.fillStyle = 'rgba(31,75,255,' + (y % 32 ? .1 : .22) + ')'; c.fillRect(0, y, W, 1); }
        // registration marks
        c.strokeStyle = INK;
        c.lineWidth = 1;
        for (const [x, y] of [[8.5, 8.5], [W - 8.5, 8.5]]) {
          c.beginPath(); c.moveTo(x - 4, y); c.lineTo(x + 4, y); c.moveTo(x, y - 4); c.lineTo(x, y + 4); c.stroke();
          c.strokeRect(x - 2, y - 2, 4, 4);
        }
      }

      function bitmap(c, rows, x, y) {
        rows.forEach((row, j) => {
          for (let i = 0; i < row.length; i++) {
            if (row[i] !== '#') continue;
            c.fillStyle = INK;
            c.fillRect(x + i * CELL, y + j * CELL, CELL, CELL);
          }
        });
      }

      // a device built from cells; on arrival its screen prints a solid block with an orange diagonal
      function device(c, rows, x, y, screen, e, name) {
        const left = Math.round(x - rows[0].length * CELL / 2);
        c.fillStyle = '#fff';
        c.fillRect(left, y, rows[0].length * CELL, (screen.bottom + 1) * CELL);
        bitmap(c, rows, left, y);
        const sx = left + screen.x * CELL, sy = y + screen.y * CELL;
        if (e >= 0) {
          const total = screen.w * screen.h;
          const printed = Math.min(total, Math.ceil(e / .5 * total));
          for (let k = 0; k < printed; k++) {
            c.fillStyle = INK;
            c.fillRect(sx + (k % screen.w) * CELL, sy + Math.floor(k / screen.w) * CELL, CELL - .6, CELL - .6);
          }
          const line = clamp((e - .5) / .22, 0, 1);
          if (line) {
            c.strokeStyle = ORANGE;
            c.lineWidth = 3.4;
            c.lineCap = 'butt';
            c.beginPath();
            c.moveTo(sx - 2, sy + screen.h * CELL + 2);
            c.lineTo(sx - 2 + (screen.w * CELL + 4) * line, sy + screen.h * CELL + 2 - (screen.h * CELL + 4) * line);
            c.stroke();
          }
        } else {
          const mx = sx + screen.w * CELL / 2, my = sy + screen.h * CELL / 2;
          c.fillStyle = INK;
          [[0, -1], [-1, 0], [0, 0], [1, 0]].forEach(([i, j]) => c.fillRect(mx + i * 4 - 2, my + j * 4, 3.4, 3.4));
        }
        c.fillStyle = '#fff';
        c.fillRect(x - 16, 103, 32, 11);
        label(c, name, x, 109, 9, INK, FONT, 700);
        c.fillStyle = ORANGE;
        c.fillRect(left + rows[0].length * CELL + 1, y, 3, 3);
      }

      function layout(item, s) {
        const cell = s > .9 ? 10 : 8;
        const span = Math.abs(item.to - item.from);
        const count = Math.max(4, Math.floor(span / cell));
        const start = item.from + item.sign * (span - count * cell) / 2;
        const left = (i) => (item.sign > 0 ? start + i * cell : start - (i + 1) * cell);
        return { cell, count, left };
      }

      function track(c, item, filled, s, tone) {
        const { cell, count, left } = layout(item, s);
        const h = cell - 1;
        const y = Math.round(item.y - h / 2);
        for (let i = 0; i < count; i++) {
          c.fillStyle = '#fff';
          c.fillRect(left(i), y, cell - 1, h);
          if (i < filled) {
            c.fillStyle = tone || INK;
            c.fillRect(left(i), y, cell - 2, h);
          } else {
            c.strokeStyle = 'rgba(31,75,255,.75)';
            c.lineWidth = 1;
            c.strokeRect(left(i) + .5, y + .5, cell - 3, h - 1);
          }
        }
        return { cell, count, left, y, h };
      }

      function block(c, x, y, size, ext, tone) {
        c.fillStyle = 'rgba(11,11,12,.18)';
        c.fillRect(x + 3, y + 3, size, size);
        c.fillStyle = '#fff';
        c.fillRect(x, y, size, size);
        c.strokeStyle = tone || INK;
        c.lineWidth = 2;
        c.strokeRect(x + 1, y + 1, size - 2, size - 2);
        c.fillStyle = tone || ORANGE;
        c.fillRect(x + size - 8, y + 2, 6, 6);
        c.fillStyle = tone || INK;
        c.fillRect(x + 4, y + 4, 4, 4);
        label(c, ext, x + size / 2, y + size * .66, size > 24 ? (ext.length > 3 ? 9 : 10.5) : (ext.length > 3 ? 6.8 : 8), INK, FONT, 700);
      }

      function draw(c, sc) {
        device(c, PHONE, sc.geo.px, 52, { x: 1, y: 3, w: 5, h: 6, bottom: 11 }, sc.lit.phone, 'PHONE');
        device(c, PC, sc.geo.cx, 56, { x: 2, y: 2, w: 10, h: 4, bottom: 6 }, sc.lit.pc, 'PC');

        if (!sc.list.length) track(c, { from: sc.geo.x0, to: sc.geo.x1, y: 70, sign: 1 }, sc.ended && sc.ended.good ? 999 : 0, 1);

        for (const item of sc.list) {
          const t = item.t;
          const gone = t.status === 'out' ? clamp(item.age / DROP, 0, 1) : 0;
          c.globalAlpha = t.status === 'handoff' ? item.alpha : 1;
          const count = layout(item, sc.s).count;
          const size = sc.n === 1 ? 30 : sc.n === 2 ? 24 : 18;
          const wide = Math.round(size / layout(item, sc.s).cell);
          const head = Math.round(item.u * (count - wide));             // whole squares only
          const filled = t.status === 'arrived' ? count : t.status === 'handoff' ? 0 : head;
          const tr = track(c, item, gone ? Math.floor(filled * (1 - clamp(gone * 1.6, 0, 1))) : filled, sc.s,
            t.status === 'paused' ? '#b0894a' : t.status === 'out' ? '#c41a1a' : null);
          // an orange pulse runs along the inked squares at the pace of the data
          if (filled > 3 && t.status === 'active') {
            const run = Math.floor(t.flow / tr.cell) % filled;
            for (let k = 0; k < 3; k++) {
              const i = run - k;
              if (i < 0) continue;
              const inset = k * 1.1;
              c.fillStyle = 'rgba(255,74,28,' + (item.moving * (1 - k * .22)) + ')';
              c.fillRect(tr.left(i) + inset, tr.y + inset, tr.cell - 2 - inset * 2, tr.h - inset * 2);
            }
          }
          const bx = item.sign > 0 ? tr.left(head) : tr.left(head) - (wide - 1) * tr.cell;
          const by = Math.round(item.y - size / 2);
          if (t.status === 'out') {
            // the block breaks into its cells and they fall, once
            const piece = size / 3;
            for (let k = 0; k < 9; k++) {
              const vx = (k % 3 - 1) * 14 + (noise(k) - .5) * 10;
              const vy = -26 - noise(k + 9) * 22;
              c.globalAlpha = 1 - gone * gone;
              c.fillStyle = k % 4 === 0 ? '#c41a1a' : INK;
              c.fillRect(bx + (k % 3) * piece + vx * item.age, by + Math.floor(k / 3) * piece + vy * item.age + 130 * item.age * item.age, piece - 1.4, piece - 1.4);
            }
          } else if (t.status !== 'arrived') {
            block(c, bx, by, size, t.ext, t.status === 'paused' ? '#8a5a00' : null);
          }
          // a dimension line, as on a drawing, from the sender to the file
          if (sc.n === 1 && t.status !== 'handoff' && t.status !== 'out') {
            const y = Math.round(item.y - size / 2 - 13) + .5;
            const a = Math.round(item.from) + .5;
            const b = Math.round(t.status === 'arrived' ? item.to : item.sign > 0 ? bx + size : bx) + .5;
            c.strokeStyle = BLUE;
            c.lineWidth = 1;
            c.beginPath();
            c.moveTo(a, y); c.lineTo(b, y);
            c.moveTo(a, y - 5); c.lineTo(a, y + 5);
            c.moveTo(b, y - 5); c.lineTo(b, y + 5);
            c.moveTo(a - 3, y + 3); c.lineTo(a + 3, y - 3);
            c.moveTo(b - 3, y + 3); c.lineTo(b + 3, y - 3);
            c.stroke();
            const text = Math.floor(t.target * 100) + '%';
            const mid = clamp((a + b) / 2, sc.geo.x0 + 18, sc.geo.x1 - 18);
            c.fillStyle = '#fff';
            c.fillRect(mid - 17, y - 17, 34, 14);
            label(c, text, mid, y - 10, 13, INK, FONT, 700);
          }
          c.globalAlpha = 1;
        }
      }

      return { lanes: [[72], [46, 88], [36, 66, 96], [26, 50, 74, 98]], back, draw };
    })();

    /* Ocean Drive: two deco buildings at dusk and a car on a wet neon road. */
    PAINT.ocean = (() => {
      const HORIZON = 76;
      const FLAMINGO = '255,95,168';
      const AQUA = '94,242,228';
      const GLYPH = {
        P: ['M0 10V0H3.2C5.4 0 6 1.6 6 2.8C6 4.2 5.2 5.6 3.2 5.6H0', 6],
        H: ['M0 0V10M6 0V10M0 5H6', 6],
        O: ['M3 0C.8 0 0 2.2 0 5C0 7.8 .8 10 3 10C5.2 10 6 7.8 6 5C6 2.2 5.2 0 3 0Z', 6],
        N: ['M0 10V0L6 10V0', 6],
        E: ['M5.8 0H0V10H5.8M0 5H4.6', 6],
        C: ['M5.8 2.2C5.1 .8 4.1 0 3 0C1.1 0 0 2 0 5C0 8 1.1 10 3 10C4.1 10 5.1 9.2 5.8 7.8', 6],
      };
      const paths = {};
      const glyph = (ch) => paths[ch] || (paths[ch] = new Path2D(GLYPH[ch][0]));

      function back(c, geo) {
        c.fillStyle = down(c, 0, 0, 0, HORIZON, ['#1c0f2c', '#4a1f5c', '#a83a72', '#ff8f6b']);
        c.fillRect(0, 0, W, HORIZON);
        for (let i = 0; i < 26; i++) {
          c.fillStyle = 'rgba(255,236,246,' + (.18 + noise(i) * .5) + ')';
          c.fillRect(noise(i + 11) * W, noise(i + 31) * 30 + 2, 1, 1);
        }
        // a deco sun cut into stripes
        const sx = W / 2;
        glow(c, sx, HORIZON, 70, '255,170,120', .4);
        c.save();
        c.beginPath();
        let y = HORIZON - 34;
        [10, 6, 5, 4, 3, 2].forEach((band, i) => { c.rect(sx - 40, y, 80, band); y += band + 1 + i * .5; });
        c.clip();
        c.fillStyle = down(c, 0, HORIZON - 34, 0, HORIZON, ['#ffe2a8', '#ffb06b', '#ff5fa8']);
        c.beginPath(); c.arc(sx, HORIZON, 34, Math.PI, TAU); c.fill();
        c.restore();
        // a far skyline and two palms
        c.fillStyle = 'rgba(58,22,68,.78)';
        for (let x = 52, i = 0; x < W - 64; x += 13 + (i % 3) * 3, i++) {
          const h = 4 + noise(i + 5) * (Math.abs(x - sx) < 42 ? 5 : 17);
          c.fillRect(x, HORIZON - h, 11, h);
        }
        palm(c, geo.x0 + 22, HORIZON, 40, 1);
        palm(c, geo.x1 - 14, HORIZON, 32, -1);
        // wet asphalt
        c.fillStyle = down(c, 0, HORIZON, 0, H, ['#33183c', '#1b0f24', '#100917']);
        c.fillRect(0, HORIZON, W, H - HORIZON);
        c.fillStyle = down(c, 0, HORIZON, 0, H, ['rgba(255,140,120,.34)', 'rgba(216,85,124,.06)', 'rgba(216,85,124,0)']);
        c.fillRect(0, HORIZON, W, H - HORIZON);
        glow(c, sx, HORIZON + 4, 50, '255,170,130', .2);
        for (let i = 0; i < 34; i++) {
          const x = noise(i + 61) * W, wy = HORIZON + 4 + noise(i + 91) * (H - HORIZON - 5), w = 12 + noise(i) * 46;
          c.fillStyle = 'rgba(255,176,205,' + (.04 + noise(i + 7) * .1) + ')';
          c.fillRect(x, Math.round(wy), w, 1);
        }
        c.fillStyle = 'rgba(255,196,214,.5)';
        c.fillRect(0, HORIZON, W, 1);
        // what the buildings leave in the water on the road
        for (const [x, col, w] of [[geo.px, AQUA, 26], [geo.cx, FLAMINGO, 44]]) {
          c.fillStyle = down(c, 0, HORIZON + 3, 0, H, ['rgba(' + col + ',.26)', 'rgba(' + col + ',0)']);
          for (let k = 0; k < 7; k++) c.fillRect(x - w / 2 + (noise(k + w) - .5) * 8, HORIZON + 4 + k * 5.6, w, 2.4);
        }
      }

      function palm(c, x, y, h, lean) {
        c.strokeStyle = '#1d0c25';
        c.lineCap = 'round';
        c.lineWidth = 2.6;
        const tx = x + lean * h * .22, ty = y - h;
        c.beginPath(); c.moveTo(x, y); c.quadraticCurveTo(x - lean * 2, y - h * .6, tx, ty); c.stroke();
        c.lineWidth = 1.6;
        for (const [dx, dy] of [[-17, 6], [-14, -4], [-4, -10], [8, -8], [17, -1], [14, 9]]) {
          c.beginPath(); c.moveTo(tx, ty); c.quadraticCurveTo(tx + dx * .55, ty + dy - 6, tx + dx * h / 36, ty + dy * h / 36 + 3); c.stroke();
        }
      }

      function tube(c, ch, x, y, h, color, on) {
        const k = h / 10;
        c.save();
        c.translate(x - GLYPH[ch][1] * k / 2, y);
        c.scale(k, k);
        c.lineCap = 'round';
        c.lineJoin = 'round';
        if (on > .05) {
          c.shadowColor = 'rgb(' + color + ')';
          c.shadowBlur = 9 * ratio * on;
          c.strokeStyle = 'rgba(' + color + ',' + on + ')';
          c.lineWidth = 2.1 / k;
          c.stroke(glyph(ch));
          c.shadowBlur = 0;
          c.strokeStyle = 'rgba(255,255,255,' + on * on * .85 + ')';
          c.lineWidth = .8 / k;
          c.stroke(glyph(ch));
        } else {
          c.strokeStyle = 'rgba(255,214,240,.34)';
          c.lineWidth = 1.2 / k;
          c.stroke(glyph(ch));
        }
        c.restore();
      }

      // how bright a sign is: a faint glow while sending, one flicker and then full after an arrival
      function sign(e, sending) {
        if (e < 0) return sending ? .42 : 0;
        if (e < .1) return 1;
        if (e < .24) return .08;
        return 1;
      }

      // windows light up on the receiving building as far as the file has got
      function windows(c, cells, share, warm) {
        const on = Math.round(cells.length * share);
        cells.forEach(([x, y, w, h], i) => {
          const lit = i < on;
          c.fillStyle = lit ? warm : 'rgba(140,90,170,.34)';
          c.fillRect(x, y, w, h);
          if (lit) { c.fillStyle = 'rgba(255,255,255,.45)'; c.fillRect(x, y, w, 1); }
        });
      }

      function phone(c, x, share, bright) {
        const body = (y, w, h, col) => { c.fillStyle = col; c.fillRect(x - w / 2, y, w, h); };
        glow(c, x, 56, 40, AQUA, .06 + bright * .22);
        body(7, 2, 8, '#8ee8dd');
        body(14, 12, 5, '#6bbfba');
        body(18, 22, 6, '#bfe8dc');
        box2(c, x - 16, 23, 32, 60, 6, down(c, x - 16, 0, x + 16, 0, ['#5d3c70', '#432a56']), 'rgba(' + AQUA + ',.75)', 1);
        box2(c, x - 12, 28, 24, 49, 3, '#1b0d27', 'rgba(255,214,240,.18)');
        'PHONE'.split('').forEach((ch, i) => tube(c, ch, x - 4.5, 31.5 + i * 8.8, 7, AQUA, bright));
        const cells = [];
        for (let row = 5; row >= 0; row--) cells.push([x + 3, 32 + row * 7.4, 6, 4.6]);
        windows(c, cells, share, '#ffd79a');
        body(80, 40, 3, '#2a1535');
      }

      function pc(c, x, share, bright) {
        const slab = (dx, y, w, h, col) => { c.fillStyle = col; c.fillRect(x + dx, y, w, h); };
        glow(c, x, 46, 52, FLAMINGO, .06 + bright * .22);
        slab(-20, 28, 40, 22, '#3d2250');
        slab(-15, 23, 30, 6, '#f6c3d4');
        slab(-34, 46, 68, 37, down(c, x - 34, 0, x + 34, 0, ['#5d3c70', '#43285a']));
        slab(-36, 45, 72, 3, '#f6c3d4');
        slab(-34, 50, 68, 1, 'rgba(' + FLAMINGO + ',.8)');
        box2(c, x - 15, 29.5, 30, 15, 3, '#1b0d27', 'rgba(255,214,240,.22)');
        tube(c, 'P', x - 5.5, 32.5, 9, FLAMINGO, bright);
        tube(c, 'C', x + 5.5, 32.5, 9, FLAMINGO, bright);
        const cells = [];
        for (let row = 1; row >= 0; row--) for (let col = 0; col < 6; col++) cells.push([x - 29 + col * 10.2, 55 + row * 11, 6.6, 7]);
        windows(c, cells, share, '#ffd79a');
        slab(-6, 75, 12, 8, '#1b0d27');
        slab(-10, 73, 20, 2, '#bfe8dc');
        slab(-38, 80, 76, 3, '#2a1535');
      }

      function car(c, item, x, y, s, braking, alpha) {
        const t = item.t;
        const col = t.dir === 'up' ? FLAMINGO : AQUA;
        c.save();
        c.globalAlpha = alpha;
        c.translate(x, y);
        c.scale(item.sign * s, s);
        c.globalCompositeOperation = 'lighter';
        // headlight beam and the lights smeared down the wet road
        const beam = c.createLinearGradient(20, 0, 66, 0);
        beam.addColorStop(0, 'rgba(255,236,200,.6)');
        beam.addColorStop(1, 'rgba(255,236,200,0)');
        c.fillStyle = beam;
        c.beginPath(); c.moveTo(20, -8); c.lineTo(66, -15); c.lineTo(66, 5); c.lineTo(20, -4); c.fill();
        for (const [lx, rgb] of [[19, '255,236,210'], [-20, '255,60,96']]) {
          c.fillStyle = down(c, 0, 1, 0, 18, ['rgba(' + rgb + ',.5)', 'rgba(' + rgb + ',0)']);
          c.fillRect(lx - 1.6, 1, 3.2, 17);
        }
        glow(c, 0, -4, 28, col, .26);
        c.globalCompositeOperation = 'source-over';
        // a long, low deco coupe
        c.beginPath();
        c.moveTo(-22, -1);
        c.lineTo(-22, -7);
        c.quadraticCurveTo(-20, -10.5, -13, -10);
        c.quadraticCurveTo(-8, -18, 1, -17.5);
        c.quadraticCurveTo(7, -17, 10, -10.5);
        c.quadraticCurveTo(20, -10, 22, -5);
        c.lineTo(22, -1);
        c.closePath();
        c.fillStyle = down(c, 0, -17, 0, -1, t.status === 'paused' ? ['#c9a9c0', '#6d4f6a'] : t.dir === 'up' ? ['#ffc2dd', '#ff5fa8', '#a12a68'] : ['#d2fffa', '#5ef2e4', '#1d8f90']);
        c.fill();
        c.strokeStyle = 'rgba(255,255,255,.55)';
        c.lineWidth = .8;
        c.stroke();
        c.fillStyle = '#2a1238';
        c.beginPath(); c.moveTo(-9, -11); c.quadraticCurveTo(-6, -15.6, -1, -15.5); c.lineTo(-1, -11); c.closePath(); c.fill();
        c.beginPath(); c.moveTo(1.2, -11); c.lineTo(1.2, -15.4); c.quadraticCurveTo(5.5, -15, 7.5, -11); c.closePath(); c.fill();
        c.fillStyle = 'rgba(255,255,255,.7)';
        c.fillRect(-19, -6.4, 38, .9);
        // wheels turn with the distance driven
        const turn = item.u * 46;
        for (const wx of [-13, 13]) {
          c.fillStyle = '#0c0610';
          c.beginPath(); c.arc(wx, -1, 4.2, 0, TAU); c.fill();
          c.strokeStyle = '#f8ead8';
          c.lineWidth = .9;
          c.beginPath();
          c.arc(wx, -1, 2, 0, TAU);
          c.moveTo(wx - Math.cos(turn) * 2, -1 - Math.sin(turn) * 2);
          c.lineTo(wx + Math.cos(turn) * 2, -1 + Math.sin(turn) * 2);
          c.stroke();
        }
        c.globalCompositeOperation = 'lighter';
        glow(c, 21, -5.5, 7, '255,244,220', 1);
        glow(c, -21.5, -5.5, braking ? 13 : 7, '255,40,80', 1);
        c.restore();
        if (s > .7) {
          // the roof sign says what is on board
          c.globalAlpha = alpha;
          box2(c, x - 13, y - 18 * s - 12, 26, 10.5, 3, '#1b0d27', 'rgba(' + col + ',.95)', 1);
          label(c, t.ext, x, y - 18 * s - 6.5, 7.6, '#fbeef6', 'Bahnschrift, "Roboto Condensed", "Arial Narrow", sans-serif', 700);
          c.globalAlpha = 1;
        }
      }

      function draw(c, sc) {
        const size = sc.s * (sc.n === 1 ? 1.34 : sc.n === 2 ? 1.1 : 1);
        const toward = { pc: 0, phone: 0 };
        const sending = { pc: false, phone: false };
        for (const item of sc.list) {
          if (item.t.status === 'out' || item.t.status === 'handoff') continue;
          toward[receiver(item.t.dir)] = Math.max(toward[receiver(item.t.dir)], item.u);
          sending[item.t.dir === 'up' ? 'phone' : 'pc'] = true;
        }
        if (sc.lit.pc >= 0) toward.pc = 1;
        if (sc.lit.phone >= 0) toward.phone = 1;
        phone(c, sc.geo.px, toward.phone, sign(sc.lit.phone, sending.phone));
        pc(c, sc.geo.cx, toward.pc, sign(sc.lit.pc, sending.pc));

        const ordered = sc.list.slice().sort((a, b) => a.y - b.y);
        for (const item of ordered) {
          const t = item.t;
          const col = t.dir === 'up' ? FLAMINGO : AQUA;
          const other = t.dir === 'up' ? AQUA : FLAMINGO;
          const y = item.y;
          const gone = t.status === 'out' ? clamp(item.age / DROP, 0, 1) : 0;
          c.lineCap = 'round';
          c.globalAlpha = (t.status === 'handoff' ? item.alpha : 1) * (1 - gone);
          // the lane ahead
          c.strokeStyle = 'rgba(255,214,240,.34)';
          c.lineWidth = 1;
          c.setLineDash([7, 8]);
          c.beginPath(); c.moveTo(item.x, y + 3); c.lineTo(item.to, y + 3); c.stroke();
          // the neon streak it leaves, with light running along it at the pace of the data
          const covered = item.u * (item.to - item.from) * item.sign;
          if (covered > 2 && t.status !== 'handoff') {
            c.setLineDash([]);
            c.strokeStyle = down(c, item.from, 0, item.x + .01, 0, ['rgba(' + other + ',.75)', 'rgba(' + col + ',1)']);
            c.shadowColor = 'rgb(' + col + ')';
            c.shadowBlur = 11 * ratio;
            c.lineWidth = 3.2 * sc.s;
            c.beginPath(); c.moveTo(item.from, y + 3); c.lineTo(item.x - item.sign * 20 * size, y + 3); c.stroke();
            c.shadowBlur = 0;
            if (t.status === 'active' && covered > 30) {
              c.strokeStyle = 'rgba(255,255,255,' + .85 * item.moving + ')';
              c.lineWidth = 1.4 * sc.s;
              c.setLineDash([5, 17]);
              c.lineDashOffset = -t.flow;
              c.beginPath(); c.moveTo(item.from, y + 3); c.lineTo(item.x - item.sign * 24 * size, y + 3); c.stroke();
              c.lineDashOffset = 0;
            }
          }
          c.setLineDash([]);
          c.globalAlpha = 1;
          if (t.status === 'arrived') continue;
          if (t.status === 'out') {
            // a skid: brake lights flare, a few sparks, and it is gone
            car(c, item, item.x + item.sign * 12 * easeOut(gone), y + 3 + 8 * gone * gone, size, true, 1 - gone * gone);
            c.fillStyle = '#ffd79a';
            for (let k = 0; k < 9; k++) {
              c.globalAlpha = clamp(1 - item.age / .6, 0, 1);
              c.fillRect(item.x - item.sign * (8 + noise(k) * 34 * item.age * 2), y - noise(k + 4) * 22 * item.age * 2 + 40 * item.age * item.age, 1.8, 1.8);
            }
            c.globalAlpha = 1;
          } else {
            car(c, item, item.x, y + 3, size, t.status === 'paused', t.status === 'handoff' ? item.alpha : 1);
          }
        }
      }

      return { lanes: [[102], [93, 110], [88, 100, 112], [85, 94, 103, 112]], back, draw };
    })();


    reduced.addEventListener && reduced.addEventListener('change', refresh);
    document.addEventListener('visibilitychange', refresh);
    if (window.ResizeObserver) new ResizeObserver(() => { if (open) refresh(); }).observe(canvas);

    return {
      put, handoff, cancel, hold, setWaiting, reset,
      has: (key) => travellers.has(key),
      drop: (key) => { const t = travellers.get(key); if (t) { ended = null; remove(t); } },
      restyle: () => {
        backdrop = null;
        for (const t of travellers.values()) t.y = null;
        refresh();
      },
    };
  })();

  /* ---------- session ---------- */

  const session = {
    phase: 'connecting',   // connecting pending denied busy key locked connected lost ended
    pc: '',
    everConnected: false,
    needHello: true,
    failures: 0,
    lastOk: 0,
    generation: 0,
    timer: 0,
    inFlight: false,
    again: false,
    waiters: [],
  };

  const STAGES = {
    connecting: ['Connecting', 'Looking for your PC on this network.'],
    pending: ['Allow this phone on your PC', 'Delta Share on the PC is asking. Click Allow there and this page continues by itself.'],
    denied: ['The PC said no', 'This phone was not allowed. Nothing was sent.', 'Ask again'],
    busy: ['Another phone is connected', 'The PC takes one phone at a time. This page connects when the other one has left.'],
    key: ['Scan the code again', 'This page does not have the current key. Point the camera at the code in Delta Share on your PC.'],
    locked: ['Too many wrong tries', 'The PC has paused this phone for 10 minutes. After that, scan the code again.'],
    lost: ['Cannot reach the PC', 'Retrying by itself. Keep Delta Share open on the PC and use the same Wi-Fi.'],
    ended: ['Disconnected', 'The PC ended this session.', 'Reconnect'],
  };

  const stage = $('stage');
  const app = $('app');
  const stageMark = $('stageMark');
  let leaveTimer = 0;

  function replay(node, className) {
    node.classList.remove(className);
    void node.getBoundingClientRect();
    node.classList.add(className);
  }

  function showPhase(previous) {
    const phase = session.phase;
    document.body.dataset.phase = phase;
    const inApp = phase === 'connected' || (phase === 'lost' && session.everConnected);

    if (inApp) {
      app.classList.toggle('offline', phase === 'lost');
      if (phase === 'lost') bridge.hold();
      if (app.hidden) {
        app.hidden = false;
        replay(app, 'enter');
        // the stage stays a moment so the mark can fill before it fades
        stage.classList.add('leaving');
        $('stageTitle').textContent = 'Connected';
        $('stageText').textContent = session.pc;
        $('stagePc').hidden = true;
        $('stageButton').hidden = true;
        clearTimeout(leaveTimer);
        leaveTimer = setTimeout(() => { stage.hidden = true; stage.classList.remove('leaving'); }, 730);
        markSeen();
      }
    } else {
      clearTimeout(leaveTimer);
      bridge.reset();
      const [title, text, button] = STAGES[phase];
      app.hidden = true;
      document.body.classList.remove('typing');
      toastNode.classList.remove('show');
      stage.hidden = false;
      stage.classList.remove('leaving');
      $('stageTitle').textContent = title;
      $('stageText').textContent = text;
      $('stageButton').hidden = !button;
      $('stageButton').textContent = button || '';
      const chip = $('stagePc');
      chip.hidden = !session.pc || phase === 'key' || phase === 'locked' || phase === 'connecting';
      chip.textContent = session.pc;
      if (previous !== phase) {
        replay(stage, 'enter');
        replay(stageMark, 'draw');
      }
    }

    $('statusText').textContent = phase === 'lost' ? 'Reconnecting' : session.pc ? 'Connected to ' + session.pc : 'Connected';
    renderUploads();
  }

  function setPhase(phase) {
    const previous = session.phase;
    if (previous === phase) return;
    session.phase = phase;
    if (phase === 'connected') {
      session.everConnected = true;
      session.waiters.splice(0).forEach((resolve) => resolve());
    } else if (phase !== 'lost') {
      session.everConnected = false;
    }
    if (phase !== 'connected' && current && current.xhr) current.xhr.abort();
    showPhase(previous);
  }

  const online = () => session.phase === 'connected'
    ? Promise.resolve()
    : new Promise((resolve) => session.waiters.push(resolve));

  function stopped() {
    return ['key', 'locked', 'denied', 'ended'].includes(session.phase);
  }

  function schedule(ms) {
    clearTimeout(session.timer);
    if (!stopped()) session.timer = setTimeout(tick, ms);
  }

  function pollNow() {
    if (stopped()) return;
    if (session.inFlight) session.again = true;
    else schedule(0);
  }

  function keyProblem(status) {
    clearTimeout(session.timer);
    setPhase(status === 429 ? 'locked' : 'key');
  }

  async function tick() {
    if (session.inFlight || stopped()) return;
    const generation = session.generation;
    const hello = session.needHello || session.phase === 'busy';
    session.inFlight = true;
    let result = null;
    try {
      result = hello ? await api('POST', '/api/hello', { name: deviceName() }) : await api('GET', '/api/state');
    } catch (e) { /* unreachable */ }
    session.inFlight = false;
    if (generation !== session.generation) { schedule(0); return; }

    let next = session.phase === 'busy' || session.phase === 'pending' ? SLOW_POLL_MS : POLL_MS;
    if (result && (result.status === 401 || result.status === 403 || result.status === 429)) {
      keyProblem(result.status);
      return;
    }
    if (!result || result.status !== 200 || typeof result.body.state !== 'string') {
      // a busy uplink can starve the poll: bytes still moving means the PC is there
      if (!(current && current.xhr && Date.now() - current.progressAt < 4000)) session.failures++;
      if (session.failures >= 2) {
        session.needHello = true;
        setPhase('lost');
      }
    } else {
      const body = result.body;
      const gap = Date.now() - session.lastOk;
      session.failures = 0;
      session.lastOk = Date.now();
      session.needHello = false;
      if (typeof body.pc === 'string') session.pc = body.pc;
      if (typeof body.theme === 'string') applyTheme(body.theme);

      if (body.state === 'allowed') {
        setPhase('connected');
        flushCancels();                  // any cancel that did not get through
        if (Array.isArray(body.offers)) applyState(body);
        else next = 0;
        // after a reload the status line may still hold an old name
        $('statusText').textContent = session.pc ? 'Connected to ' + session.pc : 'Connected';
      } else if (session.phase === 'connected') {
        if (gap > FORGOTTEN_MS) {        // locked screen or long pause: simply join again
          session.needHello = true;
          setPhase('connecting');
          next = 0;
        } else {
          forget();
          setPhase('ended');
        }
      } else if (body.state === 'pending' || body.state === 'denied' || body.state === 'busy') {
        setPhase(body.state);
        next = body.state === 'busy' ? SLOW_POLL_MS : POLL_MS;
        // The PC forgets a phone that stayed silent (a locked screen, say) and then waits for a new hello. Only after
        // such a gap: saying hello on every poll would override a "no".
        if (body.state === 'pending' && !hello && gap > FORGOTTEN_MS) { session.needHello = true; next = 0; }
      }
    }

    if (session.again) { session.again = false; next = 0; }
    if (document.hidden && next) next = POLL_HIDDEN_MS;
    if (session.phase === 'lost') next = document.hidden ? POLL_HIDDEN_MS : 1500;
    schedule(next);
  }

  function restart() {
    session.generation++;
    // upload numbers from before may mean something else to a restarted PC
    cancels.clear();
    for (const item of uploads) item.resync = true;
    session.needHello = true;
    session.failures = 0;
    session.lastOk = Date.now();
    if (!store.get('delta-key')) { keyProblem(401); return; }
    setPhase('connecting');
    schedule(0);
  }

  /* The PC no longer shows us anything: drop what it had offered. */
  function forget() {
    seenOffers.clear();
    seenMessages.clear();
    bridge.reset();
    fetching.clear();
    applyState({ offers: [], messages: [] });
    firstState = true;
  }

  $('stageButton').addEventListener('click', restart);

  /* ---------- tabs ---------- */

  const TABS = ['send', 'from', 'text'];
  let activeTab = 'send';

  function selectTab(name) {
    if (name === activeTab) return;
    activeTab = name;
    toastNode.classList.remove('show');
    for (const tab of TABS) {
      const on = tab === name;
      $('tab-' + tab).setAttribute('aria-selected', String(on));
      $('view-' + tab).hidden = !on;
    }
    replay($('view-' + name), 'enter');
    $('composer').hidden = name !== 'text';
    if (name === 'text') scrollMessages();
    markSeen();
  }
  for (const tab of TABS) $('tab-' + tab).addEventListener('click', () => selectTab(tab));

  /* ---------- offers and messages ---------- */

  const offerRows = new Map();
  const messageRows = new Map();
  const seenOffers = new Set();
  const seenMessages = new Set();
  let firstState = true;

  function badge(name, count) {
    const node = $('badge-' + name);
    node.hidden = count === 0;
    node.textContent = count > 9 ? '9+' : String(count);
  }

  function markSeen() {
    const visible = !app.hidden && !document.hidden;
    if (visible && activeTab === 'from') for (const key of offerRows.keys()) seenOffers.add(key);
    if (visible && activeTab === 'text') for (const key of messageRows.keys()) seenMessages.add(key);
    let offers = 0;
    let messages = 0;
    for (const key of offerRows.keys()) if (!seenOffers.has(key)) offers++;
    for (const [key, row] of messageRows) if (!row.mine && !seenMessages.has(key)) messages++;
    badge('from', offers);
    badge('text', messages);
  }

  function applyState(state) {
    const arrivedFiles = [];
    const arrivedTexts = [];

    const offers = Array.isArray(state.offers) ? state.offers : [];
    const wanted = new Set();
    for (const offer of offers) {
      const key = offer.id + '|' + offer.size + '|' + offer.name;
      wanted.add(key);
      if (offerRows.has(key)) continue;
      const row = offerRow(offer);
      offerRows.set(key, row);
      $('offers').appendChild(row);
      if (!firstState) { row.classList.add('arrive'); arrivedFiles.push(String(offer.name)); }
    }
    for (const [key, row] of offerRows) {
      if (!wanted.has(key)) { row.remove(); offerRows.delete(key); seenOffers.delete(key); }
    }
    $('offersEmpty').hidden = offerRows.size > 0;
    $('iosHint').hidden = !(isIos && offerRows.size > 0);

    const messages = Array.isArray(state.messages) ? state.messages : [];
    const kept = new Set();
    const follow = nearBottom();
    let added = false;
    for (const message of messages) {
      const key = message.id + '|' + message.time;
      kept.add(key);
      if (messageRows.has(key)) continue;
      const row = messageRow(message);
      messageRows.set(key, row);
      $('messages').appendChild(row);
      clampLong(row);
      added = true;
      if (!firstState) {
        row.classList.add('arrive');
        if (!row.mine) arrivedTexts.push(String(message.text));
      } else {
        seenMessages.add(key);
      }
    }
    for (const [key, row] of messageRows) {
      if (!kept.has(key)) { row.remove(); messageRows.delete(key); seenMessages.delete(key); }
    }
    $('messagesEmpty').hidden = messageRows.size > 0;
    if (added && (follow || firstState)) scrollMessages();

    if (Array.isArray(state.downloads)) applyDownloads(state.downloads);

    firstState = false;
    markSeen();

    if (arrivedFiles.length && activeTab !== 'from') {
      toast(arrivedFiles.length === 1 ? 'From PC: ' + arrivedFiles[0] : arrivedFiles.length + ' files from your PC', () => selectTab('from'));
    } else if (arrivedTexts.length && activeTab !== 'text') {
      toast('PC: ' + arrivedTexts[arrivedTexts.length - 1].slice(0, 80), () => selectTab('text'));
    }
  }

  function offerRow(offer) {
    const name = String(offer.name);
    const { row, meta } = fileRow(name);
    meta.textContent = formatSize(Number(offer.size));
    const button = el('button', 'save', 'Save');
    button.type = 'button';
    button.setAttribute('aria-label', 'Save ' + name);
    button.addEventListener('click', () => save(offer, button, meta));
    row.appendChild(button);
    return row;
  }

  async function save(offer, button, meta) {
    if (session.phase !== 'connected') { toast('Not connected to the PC yet'); return; }
    button.disabled = true;
    try {
      const { status, body } = await api('POST', '/api/ticket/' + encodeURIComponent(offer.id), {});
      if (status === 401 || status === 429) { keyProblem(status); return; }
      // only ever follow a ticket on this PC
      if (status !== 200 || !/^\/d\/[0-9a-fA-F]{32}$/.test(body.url)) {
        toast(typeof body.error === 'string' ? body.error : 'The PC could not offer that file');
        pollNow();
        return;
      }
      const link = el('a');
      link.href = body.url;
      link.download = String(offer.name);
      document.body.appendChild(link);
      link.click();
      link.remove();
      startDownload(offer);
      button.textContent = 'Again';
      button.classList.add('saved');
      // the browser owns the download from here, so claim only that it started
      meta.textContent = formatSize(Number(offer.size)) + ' · download started';
    } catch (e) {
      toast('Could not reach the PC');
      pollNow();
    } finally {
      button.disabled = false;
    }
  }

  /* ---------- downloads on the bridge ---------- */

  // The browser owns a download, so only the PC can say how far it is. When the state carries
  // "downloads": [{offer, done, size, state}], the file travels with it; otherwise it only gets a send-off.
  const fetching = new Map();      // offer id -> {key, name, size, seen, since, samples}
  let downloadsReported = false;
  let downloadSerial = 0;

  function tracked(id, name, size) {
    const record = { key: 'd' + (++downloadSerial), name, size, seen: false, since: Date.now(), samples: [] };
    fetching.set(id, record);
    return record;
  }

  function startDownload(offer) {
    const name = String(offer.name);
    if (!downloadsReported) { bridge.handoff('d' + (++downloadSerial), name); return; }
    if (fetching.has(offer.id)) return;
    const record = tracked(offer.id, name, Number(offer.size));
    bridge.put(record.key, { dir: 'down', name, progress: 0, status: 'active' });
  }

  function applyDownloads(list) {
    downloadsReported = true;
    const listed = new Set();
    for (const entry of list) {
      const id = entry && entry.offer;
      let record = fetching.get(id);
      if (!record) {
        // one that finished before we ever saw it moving is old news
        if (!entry || entry.state !== 'active') continue;
        const offer = Array.from(offerRows.keys()).find((key) => key.startsWith(id + '|'));
        record = tracked(id, offer ? offer.slice(offer.indexOf('|', offer.indexOf('|') + 1) + 1) : 'file', Number(entry.size));
      }
      listed.add(id);
      record.seen = true;
      const size = Number(entry.size) || record.size;
      const done = Number(entry.done) || 0;
      const now = Date.now();
      record.samples.push([now, done]);
      while (record.samples.length > 2 && now - record.samples[0][0] > 3000) record.samples.shift();
      const state = entry.state === 'done' ? 'done' : entry.state === 'active' ? 'active' : 'failed';
      bridge.put(record.key, { dir: 'down', name: record.name, progress: size ? done / size : 0, rate: speedOf(record), status: state });
      if (state !== 'active') fetching.delete(id);
    }
    for (const [id, record] of fetching) {
      // gone without a word, or never started: take it off the stage without claiming anything
      if (!listed.has(id) && (record.seen || Date.now() - record.since > 10000)) {
        bridge.drop(record.key);
        fetching.delete(id);
      }
    }
  }

  const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;

  function linkify(target, text) {
    let from = 0;
    let match;
    LINK.lastIndex = 0;
    while ((match = LINK.exec(text))) {
      let shown = match[0].replace(/[.,;:!?\]}]+$/, '');
      while (shown.endsWith(')') && shown.split('(').length < shown.split(')').length) shown = shown.slice(0, -1);
      let url = null;
      try { url = new URL(/^www\./i.test(shown) ? 'https://' + shown : shown); } catch (e) { /* not a link */ }
      if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) continue;
      target.append(text.slice(from, match.index));
      const anchor = el('a', '', shown);
      anchor.href = url.href;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      target.appendChild(anchor);
      from = match.index + shown.length;
    }
    target.append(text.slice(from));
  }

  function copyText(text) {
    const area = el('textarea', 'offscreen');
    area.value = text;
    area.readOnly = true;
    document.body.appendChild(area);
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    area.remove();
    return ok;
  }

  function messageRow(message) {
    const text = String(message.text);
    const mine = message.from === 'phone';
    const row = el('li', mine ? 'msg mine' : 'msg');
    row.mine = mine;
    const bubble = el('div', 'bubble');
    const body = el('p', 'body');
    body.dir = 'auto';
    linkify(body, text);
    bubble.appendChild(body);

    const foot = el('div', 'msg-foot');
    const time = new Date(Number(message.time));
    const stamp = Number.isNaN(time.getTime()) ? '' : time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    foot.appendChild(el('span', '', (mine ? 'You' : 'PC') + (stamp ? ' · ' + stamp : '')));
    const copy = el('button', '', 'Copy');
    copy.type = 'button';
    copy.addEventListener('click', () => {
      if (copyText(text)) {
        copy.textContent = 'Copied';
        setTimeout(() => { copy.textContent = 'Copy'; }, 1600);
      } else {
        const range = document.createRange();
        range.selectNodeContents(body);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        toast('Selected. Use your phone’s Copy');
      }
    });
    foot.appendChild(copy);
    row.append(bubble, foot);
    return row;
  }

  function clampLong(row) {
    const body = row.querySelector('.body');
    const text = body.textContent;
    if (text.length < 500 && text.split('\n').length <= 10) return;
    body.classList.add('clamped');
    const more = el('button', '', 'More');
    more.type = 'button';
    more.addEventListener('click', () => {
      const clamped = body.classList.toggle('clamped');
      more.textContent = clamped ? 'More' : 'Less';
    });
    row.querySelector('.msg-foot').appendChild(more);
  }

  const textView = $('view-text');
  const nearBottom = () => textView.scrollHeight - textView.scrollTop - textView.clientHeight < 80;
  function scrollMessages() { textView.scrollTop = textView.scrollHeight; }

  /* ---------- composer ---------- */

  const draft = $('draft');
  const sendButton = $('send');
  let sendingText = false;

  function growDraft() {
    draft.style.height = 'auto';
    if (draft.value) draft.style.height = Math.min(draft.scrollHeight + 2, 132) + 'px';
    sendButton.disabled = sendingText || !draft.value.trim();
  }

  async function sendText() {
    const text = draft.value;
    if (!text.trim() || sendingText) return;
    // the PC limits the whole JSON body to 64 KiB, escapes included
    if (new TextEncoder().encode(JSON.stringify({ text })).length > 65536) { toast('Too long to send. Save it as a file instead'); return; }
    if (session.phase !== 'connected') { toast('Not connected to the PC yet'); return; }
    sendingText = true;
    growDraft();
    try {
      const { status, body } = await api('POST', '/api/message', { text });
      if (status === 200) {
        if (draft.value === text) draft.value = '';
        scrollMessages();
      } else if (status === 401 || status === 429) {
        keyProblem(status);
      } else {
        toast(typeof body.error === 'string' ? body.error : 'The PC did not take that message');
      }
    } catch (e) {
      toast('Not sent. Your text is still here');
    }
    sendingText = false;
    growDraft();
    pollNow();
  }

  draft.addEventListener('input', growDraft);
  draft.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); sendText(); }
  });
  sendButton.addEventListener('pointerdown', (event) => event.preventDefault());   // keep the keyboard up
  sendButton.addEventListener('click', sendText);

  const touch = matchMedia('(pointer: coarse)');
  function fitViewport() {
    const view = window.visualViewport;
    const typing = document.body.classList.contains('typing');
    app.style.height = typing && view ? view.height + 'px' : '';
    app.style.transform = typing && view && view.offsetTop ? 'translateY(' + view.offsetTop + 'px)' : '';
  }
  draft.addEventListener('focus', () => {
    if (!touch.matches) return;
    const follow = nearBottom();
    document.body.classList.add('typing');
    fitViewport();
    if (follow) setTimeout(scrollMessages, 250);
  });
  draft.addEventListener('blur', () => { document.body.classList.remove('typing'); fitViewport(); });
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', fitViewport);
    visualViewport.addEventListener('scroll', fitViewport);
  }

  /* ---------- uploads ---------- */

  const uploads = [];
  const cancels = new Set();
  let current = null;
  let pumping = false;

  const unfinished = (item) => item.state === 'queued' || item.state === 'sending' || item.state === 'paused';

  function addFiles(list) {
    const files = Array.from(list || []);
    if (!files.length) return;
    for (const file of files) {
      const item = {
        file,
        name: file.name || 'file',
        size: file.size,
        stamp: file.lastModified || 0,   // tells two same-named, same-sized files apart when resuming
        state: 'queued',
        id: null,
        offset: 0,       // confirmed by the PC
        loaded: 0,       // bytes of the chunk now on its way
        samples: [],
        progressAt: 0,
        resync: false,
        cancelled: false,
        savedAs: '',
        error: '',
        xhr: null,
        ui: null,
        travel: '',      // its name on the bridge while it is under way
      };
      item.ui = uploadRow(item);
      uploads.push(item);
      $('uploads').appendChild(item.ui.row);
    }
    renderUploads();
    pump();
  }

  function uploadRow(item) {
    const { row, body, meta } = fileRow(item.name);
    row.classList.add('added');
    const bar = el('div', 'bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', item.name);
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    const fill = el('span');
    bar.appendChild(fill);
    body.appendChild(bar);
    const side = el('div', 'side');
    const percent = el('span', 'percent');
    const retry = el('button', 'icon-btn retry');
    retry.type = 'button';
    retry.setAttribute('aria-label', 'Try ' + item.name + ' again');
    retry.appendChild(icon('M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 3.5V8H15'));
    retry.addEventListener('click', () => {
      item.state = 'queued';
      item.error = '';
      item.resync = true;
      renderUploads();
      pump();
    });
    const cancel = el('button', 'icon-btn cancel');
    cancel.type = 'button';
    cancel.setAttribute('aria-label', 'Cancel ' + item.name);
    cancel.appendChild(icon('M6.5 6.5l11 11M17.5 6.5l-11 11'));
    cancel.addEventListener('click', () => cancelUpload(item));
    side.append(percent, retry, cancel, icon('M4.5 12.8 9.6 18 19.5 7', 'check'));
    row.appendChild(side);
    return { row, meta, fill, bar, percent };
  }

  function sentBytes(item) {
    return item.state === 'done' ? item.size : Math.min(item.size, item.offset + item.loaded);
  }

  function speedOf(item) {
    const samples = item.samples;
    if (samples.length < 2) return 0;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const seconds = (Math.max(Date.now(), last[0]) - first[0]) / 1000;
    return seconds > 0.4 ? Math.max(0, last[1] - first[1]) / seconds : 0;
  }

  function sample(item) {
    const now = Date.now();
    item.samples.push([now, sentBytes(item)]);
    while (item.samples.length > 2 && now - item.samples[0][0] > 3000) item.samples.shift();
  }

  function renderRow(item) {
    const ui = item.ui;
    const fraction = item.size ? sentBytes(item) / item.size : item.state === 'done' ? 1 : 0;
    const percent = Math.floor(fraction * 100);
    if (ui.row.dataset.state !== item.state) ui.row.dataset.state = item.state;
    ui.fill.style.transform = 'scaleX(' + fraction + ')';
    ui.percent.textContent = percent + '%';
    ui.bar.setAttribute('aria-valuenow', String(percent));

    let text;
    if (item.state === 'queued') {
      text = formatSize(item.size) + ' · next in line';
    } else if (item.state === 'paused') {
      text = session.phase === 'connected' ? 'Dropped. Resuming' : 'Paused for now';
    } else if (item.state === 'sending') {
      const speed = speedOf(item);
      const left = item.size - sentBytes(item);
      if (speed > 0) {
        text = formatSize(Math.round(speed)) + '/s';
        if (left > 0) text += ' · ' + formatLeft(left / speed);
      } else {
        text = formatSize(item.size) + ' · sending';
      }
    } else if (item.state === 'done') {
      text = item.savedAs && item.savedAs !== item.name
        ? 'Saved as ' + item.savedAs
        : 'Saved on the PC · ' + formatSize(item.size);
    } else {
      text = item.error || 'Could not send';
    }
    if (ui.meta.textContent !== text) ui.meta.textContent = text;
  }

  function renderUploads() {
    for (const item of uploads) renderRow(item);
    const total = uploads.length;
    const done = uploads.filter((i) => i.state === 'done').length;
    const failed = uploads.filter((i) => i.state === 'error').length;
    const active = uploads.some(unfinished);
    $('view-send').classList.toggle('has-queue', total > 0);
  $('queueHead').hidden = total === 0;
    $('uploadsEmpty').hidden = total > 0;
    $('clearDone').hidden = done === 0;
    $('keepOn').hidden = !active;

    let title = '';
    if (active) title = total === 1 ? 'Sending' : 'Sending ' + Math.min(total, done + failed + 1) + ' of ' + total;
    else if (failed) title = failed === 1 ? '1 file not sent' : failed + ' files not sent';
    else if (done) title = done === 1 ? '1 file sent' : done + ' files sent';
    $('queueTitle').textContent = title;

    let all = 0;
    let sent = 0;
    for (const item of uploads) {
      if (item.state === 'error') continue;
      all += item.size;
      sent += sentBytes(item);
    }
    $('tab-send').classList.toggle('busy', active);
    $('tabFill').style.transform = 'scaleX(' + (all ? sent / all : 0) + ')';
    placeUploads();
  }

  let travelSerial = 0;

  function placeUploads() {
    let waiting = 0;
    for (const item of uploads) {
      if (item.state === 'queued') {
        waiting++;
      } else if (item.state === 'sending' || item.state === 'paused') {
        if (!item.travel) item.travel = 'u' + (++travelSerial);
        bridge.put(item.travel, { dir: 'up', name: item.name, progress: item.size ? sentBytes(item) / item.size : 0,
          rate: item.state === 'sending' ? speedOf(item) : 0, status: item.state === 'paused' ? 'paused' : 'active' });
      } else if (item.travel) {
        bridge.put(item.travel, { dir: 'up', name: item.name, progress: 1, status: item.state === 'done' ? 'done' : 'failed' });
        item.travel = '';
      }
    }
    bridge.setWaiting(waiting);
  }

  function removeItem(item) {
    const index = uploads.indexOf(item);
    if (index >= 0) uploads.splice(index, 1);
    item.ui.row.remove();
    renderUploads();
  }

  function flushCancels() {
    for (const id of cancels) {
      cancels.delete(id);
      api('POST', '/api/upload/' + encodeURIComponent(id) + '/cancel', {}).catch(() => cancels.add(id));
    }
  }

  function cancelUpload(item) {
    item.cancelled = true;
    if (item.travel) bridge.cancel(item.travel);
    item.travel = '';
    if (item.xhr) item.xhr.abort();
    if (item.id !== null) {
      cancels.add(item.id);
      if (session.phase === 'connected') flushCancels();
    }
    removeItem(item);
  }

  $('clearDone').addEventListener('click', () => {
    for (const item of uploads.filter((i) => i.state === 'done')) removeItem(item);
  });

  async function pump() {
    if (pumping) return;
    pumping = true;
    let item;
    while ((item = uploads.find(unfinished))) {
      current = item;
      try {
        await sendFile(item);
      } catch (e) {
        fail(item, 'Something went wrong with this file');
      }
      current = null;
    }
    pumping = false;
    renderUploads();
  }

  function fail(item, message) {
    item.state = 'error';
    item.error = message;
    item.loaded = 0;
    renderUploads();
  }

  function putChunk(item, data) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let watch = 0;
      const finish = () => { clearInterval(watch); item.xhr = null; };
      xhr.open('PUT', '/api/upload/' + encodeURIComponent(item.id) + '?offset=' + item.offset);
      const h = headers(false);
      for (const name of Object.keys(h)) xhr.setRequestHeader(name, h[name]);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (event) => {
        item.loaded = Math.min(event.loaded, data.byteLength);
        item.progressAt = Date.now();
        sample(item);
        renderUploads();
      };
      xhr.onload = () => {
        finish();
        let body = {};
        try { body = JSON.parse(xhr.responseText) || {}; } catch (e) { /* keep empty */ }
        resolve({ status: xhr.status, body });
      };
      xhr.onerror = xhr.onabort = () => { finish(); reject(new Error('dropped')); };
      item.progressAt = Date.now();
      item.xhr = xhr;
      watch = setInterval(() => {
        if (Date.now() - item.progressAt > STALL_MS) xhr.abort();
        else renderRow(item);
      }, 1000);
      xhr.send(data);
    });
  }

  /* Returns when the item is done, failed or cancelled. Everything else is retried. */
  async function sendFile(item) {
    let drops = 0;
    let complaints = 0;
    let full = 0;
    while (!item.cancelled) {
      if (session.phase !== 'connected') {
        item.state = 'paused';
        item.loaded = 0;
        renderUploads();
        await online();
        continue;
      }
      let result;
      let finalChunk = false;
      try {
        if (item.id === null || item.resync) {
          const begin = await api('POST', '/api/upload', { name: item.name, size: item.size, stamp: item.stamp });
          if (item.cancelled) {
            if (begin.status === 200) { cancels.add(begin.body.id); flushCancels(); }
            return;
          }
          if (begin.status === 200) {
            item.id = begin.body.id;
            item.offset = Number(begin.body.offset) || 0;
            item.resync = false;
            item.samples = [];
            continue;
          }
          result = begin;
        } else {
          item.state = 'sending';
          renderUploads();
          const slice = item.file.slice(item.offset, item.offset + CHUNK);
          let data;
          try {
            data = await slice.arrayBuffer();
          } catch (e) {
            fail(item, 'The phone can no longer read this file. Pick it again');
            return;
          }
          if (item.cancelled) return;
          if (session.phase !== 'connected') continue;
          finalChunk = item.offset + data.byteLength >= item.size;
          if (!item.samples.length) sample(item);
          result = await putChunk(item, data);
        }
      } catch (e) {
        if (item.cancelled) return;
        // Ask the PC how far it got. Not after the last piece: if it did finish and only the
        // answer was lost, starting over would save a second copy, so repeat the piece instead.
        if (item.id !== null && !finalChunk) item.resync = true;
        item.state = 'paused';
        item.loaded = 0;
        item.samples = [];
        renderUploads();
        pollNow();
        await sleep(Math.min(++drops, 5) * 700);
        continue;
      }

      item.loaded = 0;
      const { status, body } = result;
      const have = Number(body.offset);
      if (status === 200 && Number.isFinite(have)) {
        item.offset = have;
        drops = 0;
        complaints = 0;
        if (body.done) { complete(item, body); return; }
        sample(item);
        renderUploads();
      } else if (status === 409 && Number.isFinite(have)) {
        item.offset = have;
        item.samples = [];
        if (body.done || (have >= item.size && ++full > 1)) { complete(item, body); return; }
        if (++complaints > 6) { fail(item, 'The PC and phone disagree about this file'); return; }
      } else if (status === 401 || status === 429) {
        item.state = 'paused';
        keyProblem(status);
      } else if (status === 403) {
        item.state = 'paused';
        renderUploads();
        pollNow();
        await sleep(1000);
      } else if (status === 404 && ++complaints <= 3) {
        item.id = null;
        item.offset = 0;
      } else if (status >= 500 && status !== 507 && ++complaints <= 4) {
        await sleep(complaints * 1000);
      } else {
        fail(item, status === 507 ? 'Not enough free space on the PC' : typeof body.error === 'string' ? body.error : 'The PC refused this file');
        return;
      }
    }
  }

  function complete(item, body) {
    item.state = 'done';
    item.ui.row.classList.add('fresh');
    item.offset = item.size;
    item.savedAs = typeof body.savedAs === 'string' ? body.savedAs.split(/[\\/]/).pop() : '';
    item.file = null;
    renderUploads();
  }

  function pick(input) {
    input.value = '';
    input.click();
  }
  $('pickPhotos').addEventListener('click', () => pick($('photoInput')));
  $('pickFiles').addEventListener('click', () => pick($('fileInput')));
  for (const id of ['photoInput', 'fileInput']) {
    $(id).addEventListener('change', (event) => {
      addFiles(event.target.files);
      pollNow();
    });
  }

  /* ---------- page life ---------- */

  // one-shot animations are dropped once seen, so switching tabs does not replay them
  document.addEventListener('animationend', (event) => {
    const done = { glow: 'arrive', tick: 'fresh' }[event.animationName];
    const row = done && event.target.closest('.' + done);
    if (row) row.classList.remove(done, 'added');
    else if (event.animationName === 'rise') event.target.classList.remove('added', 'enter');
  });

  function wake() {
    // a socket that slept with the phone is usually dead: do not wait for it to time out
    if (current && current.xhr && Date.now() - current.progressAt > 5000) current.xhr.abort();
    pollNow();
    markSeen();
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
  window.addEventListener('pageshow', wake);
  window.addEventListener('online', wake);
  window.addEventListener('hashchange', () => { if (takeKeyFromAddress()) restart(); });
  window.addEventListener('beforeunload', (event) => {
    if (uploads.some(unfinished)) { event.preventDefault(); event.returnValue = ''; }
  });

  document.addEventListener('touchstart', () => {}, { passive: true });   // Safari shows :active only with this
  takeKeyFromAddress();
  applyTheme(store.get('delta-theme'));
  applyTheme(theme || 'midnight');
  session.lastOk = Date.now();
  replay(stage, 'enter');
  replay(stageMark, 'draw');
  if (store.get('delta-key')) schedule(0);
  else keyProblem(401);
})();

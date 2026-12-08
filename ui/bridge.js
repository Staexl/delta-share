/* The bridge: the PC (top) and the phone (bottom) face each other and every running transfer travels between them.
   This file holds what is true in every theme: which files are on the way, how far each one really is, how fast its
   bytes arrive, and when anything is allowed to move. The scene-*.js files only draw it.

   Motion comes from real state. Where a traveller is equals its progress (eased between two reports, never ahead of
   the last one). Its trail runs on the measured rate and dies when bytes stop. Arrival and drop play once. When
   nothing of that is happening there is no animation frame at all. */
(() => {
  'use strict';

  const LANES = 4;
  const BORN = 0.35, ABSORB = 0.34, DROP = 1.0, ARRIVE = 1.6, LINK = 0.9;   // seconds
  const STALE_MS = 1200;     // no report for this long: the bytes are not moving
  const FORGET_MS = 60000;   // a half-sent file nobody has mentioned for a minute leaves the stage

  const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeOut = (t) => 1 - (1 - t) ** 3;
  const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
  const smooth = (t) => t * t * (3 - 2 * t);
  /* 0..1 on a log scale: 256 KB/s is a stroll, 4 MB/s is brisk, 64 MB/s is flat out. */
  const rateLevel = (rate) => (rate > 0 ? clamp(Math.log2(1 + rate / 65536) / 10, 0.14, 1) : 0);

  function seeded(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* A polyline with arc length, so that half way along the road is half of the file. */
  function curve(points) {
    const acc = [0];
    for (let i = 1; i < points.length; i++) acc.push(acc[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
    const length = acc[acc.length - 1];
    function at(distance) {
      const d = clamp(distance, 0, length);
      let lo = 0, hi = acc.length - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (acc[mid] <= d) lo = mid; else hi = mid; }
      const span = acc[hi] - acc[lo] || 1, f = (d - acc[lo]) / span;
      const a = points[lo], b = points[hi];
      return { x: lerp(a[0], b[0], f), y: lerp(a[1], b[1], f), angle: Math.atan2(b[1] - a[1], b[0] - a[0]) };
    }
    function trace(g, from = 0, to = length) {
      if (to <= from) return;
      const start = at(from), end = at(to);
      g.beginPath();
      g.moveTo(start.x, start.y);
      for (let i = 0; i < points.length; i++) if (acc[i] > from && acc[i] < to) g.lineTo(points[i][0], points[i][1]);
      g.lineTo(end.x, end.y);
    }
    return { length, at, trace };
  }
  function bezier(a, b, c, d, steps = 72) {
    const points = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, u = 1 - t;
      points.push([u * u * u * a[0] + 3 * u * u * t * b[0] + 3 * u * t * t * c[0] + t * t * t * d[0],
        u * u * u * a[1] + 3 * u * u * t * b[1] + 3 * u * t * t * c[1] + t * t * t * d[1]]);
    }
    return curve(points);
  }

  function box(g, x, y, w, h, r) {
    g.beginPath();
    if (r) g.roundRect(x, y, w, h, r); else g.rect(x, y, w, h);
  }

  const percent = (at) => `${Math.floor(clamp(at) * 100 + 1e-6)}%`;
  /* The file type for a traveller's label. The name came from the phone: letters and digits only, drawn as text. */
  function extension(name) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1) : '';
    return /^[\p{L}\p{N}]{1,4}$/u.test(ext) ? ext.toUpperCase() : 'FILE';
  }

  const scenes = {};
  const spreadDefault = [[0], [-0.19, 0.19], [-0.27, 0, 0.27], [-0.33, -0.11, 0.11, 0.33]];

  function create(canvas, onStatus) {
    const g = canvas.getContext('2d');
    const still = window.matchMedia('(prefers-reduced-motion: reduce)');
    const travellers = new Map();   // key -> traveller
    const device = () => ({ arrive: -1, drop: -1, landed: false, just: false, incoming: 0, outgoing: 0, progress: 0, name: '' });
    const fx = { pc: device(), phone: device() };
    let theme = 'midnight', scene = null, geo = null, back = null;
    let W = 0, H = 0, ratio = 1;
    let frame = 0, last = 0, link = 1, order = 0, overflow = 0, shown = false, statusKey = '', forget = 0;

    const reduced = () => still.matches;
    const receiver = (t) => (t.dir === 'up' ? 'pc' : 'phone');
    const sender = (t) => (t.dir === 'up' ? 'phone' : 'pc');

    /* ---------- lanes ---------- */
    function arrange() {
      const used = new Set();
      for (const t of travellers.values()) if (t.lane >= 0) used.add(t.lane);
      overflow = 0;
      for (const t of travellers.values()) {
        if (t.lane >= 0) continue;
        let free = 0;
        while (used.has(free)) free++;
        if (free < LANES && !t.end) { t.lane = free; used.add(free); t.fresh = true; } else if (!t.end) overflow++;
      }
      const placed = [...travellers.values()].filter((t) => t.lane >= 0)
        .sort((a, b) => (a.dir === b.dir ? a.order - b.order : a.dir === 'down' ? -1 : 1));
      const spread = (scene && scene.spread) || spreadDefault;
      const slots = placed.length ? spread[Math.min(LANES, placed.length) - 1] : [];
      placed.forEach((t, i) => {
        t.tx = slots[Math.min(i, slots.length - 1)];
        if (t.fresh || reduced() || !shown) { t.x = t.tx; t.fresh = false; }
      });
      for (const side of ['pc', 'phone']) {
        const d = fx[side];
        d.incoming = 0; d.outgoing = 0; d.progress = 0;
        for (const t of travellers.values()) {
          if (t.end) continue;
          if (receiver(t) === side) { d.incoming++; d.progress = Math.max(d.progress, t.at); }
          if (sender(t) === side) d.outgoing++;
        }
      }
    }

    /* ---------- reports from the engine ---------- */
    function begin(t, kind) {
      t.end = kind;
      t.endT = 0;
      t.pending = false;
      const d = fx[receiver(t)];
      if (kind === 'arrive') { d.arrive = 0; d.landed = true; d.name = t.name; d.drop = -1; }
      else d.drop = 0;
    }

    function update({ key, dir, name, size, done, state }) {
      const now = performance.now();
      let t = travellers.get(key);
      if (state === 'cancelled' || state === 'error') {
        if (t && !t.end) { begin(t, 'drop'); settle(); }
        return;
      }
      const p = size > 0 ? clamp(done / size) : state === 'done' ? 1 : 0;
      if (t && t.end) {   // it left the stage a moment ago and is back: let the old one finish on its own
        travellers.delete(key);
        travellers.set(`${key}~${t.order}`, t);
        t = null;
      }
      if (!t) {
        // a file that finished before any progress report still crosses once, quickly: it did arrive
        const at = state === 'done' ? 0 : p;
        t = { key, dir, order: ++order, lane: -1, x: 0, tx: 0, at, from: at, to: p, segT: 0, segDur: 0.55, born: 0,
          flow: 0, run: 0, hop: 0, rate: 0, samples: [], end: '', endT: 0, pending: false, seed: order * 2654435761 };
        travellers.set(key, t);
        fx[receiver(t)].landed = false;
        fx[receiver(t)].drop = -1;
      } else {
        const gap = (now - t.last) / 1000;
        t.from = t.at;
        t.to = p;
        t.segT = 0;
        t.segDur = state === 'done' ? clamp(gap, 0.2, 0.45) : clamp(gap * 1.1, 0.12, 0.6);
      }
      t.name = name;
      t.ext = extension(name);
      t.size = size;
      t.done = done;
      t.last = now;
      t.samples = t.samples.filter((s) => now - s[0] < 2500 && s[1] <= done);
      t.samples.push([now, done]);
      const first = t.samples[0];
      if (now > first[0]) t.rate = ((done - first[1]) * 1000) / (now - first[0]);
      if (state === 'done') t.pending = true;
      settle();
    }

    /* ---------- time ---------- */
    function step(dt) {
      const now = performance.now();
      let changed = false;
      for (const [key, t] of travellers) {
        t.born = Math.min(1, t.born + dt / BORN);
        if (t.segT < t.segDur) {
          t.segT = Math.min(t.segDur, t.segT + dt);
          t.at = lerp(t.from, t.to, t.segDur ? t.segT / t.segDur : 1);
        } else t.at = t.to;
        const fresh = !t.end && now - t.last < STALE_MS;
        const target = fresh ? rateLevel(t.rate) : 0;
        t.flow += (target - t.flow) * Math.min(1, dt * 5);
        if (Math.abs(target - t.flow) < 0.02) t.flow = target;
        if (t.flow > 0) {
          t.run += dt * (24 + 170 * t.flow);
          t.hop += dt * (0.9 + 2.1 * t.flow);
        } else if (t.hop % 1 > 0.001) t.hop = Math.min(Math.ceil(t.hop), t.hop + dt * 2.4);   // land, then rest
        t.x += (t.tx - t.x) * Math.min(1, dt * 8);
        if (Math.abs(t.tx - t.x) < 0.002) t.x = t.tx;
        if (t.pending && t.segT >= t.segDur) { begin(t, 'arrive'); changed = true; }
        if (t.end) {
          t.endT += dt;
          if (t.endT >= (t.end === 'arrive' ? ABSORB : DROP)) { travellers.delete(key); changed = true; }
        }
      }
      for (const d of Object.values(fx)) {
        if (d.arrive >= 0) { d.arrive += dt; if (d.arrive >= ARRIVE) { d.arrive = -1; changed = true; } }
        if (d.drop >= 0) { d.drop += dt; if (d.drop >= DROP) { d.drop = -1; changed = true; } }
      }
      link = Math.min(1, link + dt / LINK);
      if (changed) arrange();
    }

    function moving() {
      if (link < 1) return true;
      if (fx.pc.arrive >= 0 || fx.phone.arrive >= 0 || fx.pc.drop >= 0 || fx.phone.drop >= 0) return true;
      const now = performance.now();
      for (const t of travellers.values()) {
        if (t.end || t.pending || t.born < 1 || t.segT < t.segDur || t.flow > 0 || t.x !== t.tx) return true;
        if (now - t.last < STALE_MS && t.rate > 0) return true;
        if (t.hop % 1 > 0.001) return true;
      }
      return false;
    }

    /* Reduced motion, or nobody looking (minimised): no travel. Every file stands at its progress and one that
       finished is simply there, landed; nothing is saved up to be replayed later. */
    function freeze() {
      for (const [key, t] of travellers) {
        t.born = 1; t.at = t.to; t.segT = t.segDur; t.flow = 0; t.hop = 0; t.run = 0;
        if (t.pending) {
          const d = fx[receiver(t)];
          d.landed = true; d.name = t.name; d.just = true;
          travellers.delete(key);
          setTimeout(() => { d.just = false; report(); }, 2400);
        } else if (t.end) travellers.delete(key);
      }
      for (const d of Object.values(fx)) { d.arrive = -1; d.drop = -1; }
      link = 1;
    }

    function settle() {
      if (reduced() || document.hidden) freeze();
      arrange();
      clearTimeout(forget);
      if (travellers.size) forget = setTimeout(expire, FORGET_MS);
      report();
      wake();
    }
    function expire() {
      const now = performance.now();
      let gone = false;
      for (const [key, t] of travellers) if (now - t.last >= FORGET_MS) { travellers.delete(key); gone = true; }
      if (gone) settle();
      else if (travellers.size) forget = setTimeout(expire, FORGET_MS / 4);
    }

    /* ---------- drawing ---------- */
    function ready() { return scene && W > 0 && H > 0; }

    function paint() {
      g.setTransform(ratio, 0, 0, ratio, 0, 0);
      g.drawImage(back, 0, 0, W, H);
      const list = [...travellers.values()].filter((t) => t.lane >= 0)
        .sort((a, b) => (a.end === 'drop') - (b.end === 'drop') || a.order - b.order);
      const S = { W, H, geo, travellers: list, fx, link, overflow, reduced: reduced(), count: list.length };
      g.save();
      scene.draw(g, S);
      g.restore();
      if (overflow > 0) scene.badge(g, S, `+${overflow}`);
    }
    function draw() { if (ready()) paint(); }

    function tick(time) {
      frame = 0;
      const dt = last ? Math.min(0.05, (time - last) / 1000) : 1 / 60;
      last = time;
      step(dt);
      draw();
      report();
      if (moving() && !document.hidden && ready()) frame = requestAnimationFrame(tick);
      else last = 0;
    }
    function wake() {
      if (reduced() || document.hidden || !ready()) { draw(); return; }
      if (!frame) frame = requestAnimationFrame(tick);
    }
    function rest() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      last = 0;
    }

    /* ---------- the line of words under the stage (written by the page, never as markup) ---------- */
    function report() {
      if (!onStatus) return;
      const live = [...travellers.values()].filter((t) => !t.end);
      const now = performance.now();
      const rate = live.reduce((sum, t) => sum + (now - t.last < 3000 ? t.rate : 0), 0);
      const side = ['pc', 'phone'].find((name) => fx[name].arrive >= 0 || fx[name].just);
      const arrived = side ? { to: side, name: fx[side].name } : null;
      const status = {
        count: live.length, up: live.filter((t) => t.dir === 'up').length, rate: Math.round(rate), overflow,
        name: live.length === 1 ? live[0].name : '', arrived,
      };
      const key = JSON.stringify(status);
      if (key !== statusKey) { statusKey = key; onStatus(status); }
    }

    /* ---------- size and theme ---------- */
    function rebuild() {
      if (!scene || W <= 0 || H <= 0) return;
      geo = scene.layout(W, H);
      canvas.width = Math.round(W * ratio);
      canvas.height = Math.round(H * ratio);
      back = document.createElement('canvas');
      back.width = canvas.width;
      back.height = canvas.height;
      const b = back.getContext('2d');
      b.setTransform(ratio, 0, 0, ratio, 0, 0);
      scene.background(b, W, H, geo);
      arrange();
      draw();
      wake();
    }
    function measure() {
      const rect = canvas.getBoundingClientRect();
      const w = Math.round(rect.width), h = Math.round(rect.height), r = Math.min(window.devicePixelRatio || 1, 2);
      if (w === W && h === H && r === ratio) return;
      W = w; H = h; ratio = r;
      if (W <= 0 || H <= 0) rest(); else rebuild();
    }
    new ResizeObserver(measure).observe(canvas);
    window.addEventListener('resize', measure);   // also when the window moves to a screen with another scale

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { rest(); return; }
      for (const t of travellers.values()) { t.at = t.to; t.segT = t.segDur; }
      wake();
    });
    still.addEventListener('change', () => { rest(); settle(); draw(); });

    return {
      setTheme(name) {
        if (!scenes[name] || (name === theme && scene)) return;
        theme = name;
        scene = scenes[name];
        rebuild();
      },
      update,
      /* A phone connected (the stage appears: one moment of the two finding each other) or went away. */
      show(on) {
        if (on === shown) { if (on) measure(); return; }
        shown = on;
        if (!on) { this.reset(); rest(); return; }
        link = reduced() ? 1 : 0;
        measure();
        wake();
      },
      reset() {
        travellers.clear();
        Object.assign(fx.pc, device());
        Object.assign(fx.phone, device());
        clearTimeout(forget);
        arrange();
        report();
        draw();
      },
      /* A still portrait of this theme's phone, for the "Allow this phone?" card. */
      portrait(target) {
        if (!scene) return;
        const rect = target.getBoundingClientRect();
        const w = Math.round(rect.width), h = Math.round(rect.height), r = Math.min(window.devicePixelRatio || 1, 2);
        if (!w || !h) return;
        target.width = Math.round(w * r);
        target.height = Math.round(h * r);
        const p = target.getContext('2d');
        p.setTransform(r, 0, 0, r, 0, 0);
        scene.portrait(p, w, h);
      },
      /* For screenshots and tests: what is on the stage, and whether a frame loop is running. */
      inspect() {
        return {
          theme, running: !!frame, overflow, width: W, height: H,
          travellers: [...travellers.values()].map((t) => ({ key: t.key, dir: t.dir, lane: t.lane, at: t.at, flow: t.flow, run: t.run, end: t.end })),
        };
      },
    };
  }

  window.DeltaBridge = {
    create, scenes, curve, bezier, box, clamp, lerp, easeOut, easeInOut, smooth, seeded, percent,
    ARRIVE, ABSORB, DROP,
  };
})();

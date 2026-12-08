/* Caramella: candy pop. A chunky pink computer and a mint phone, both with faces, joined by candy ribbon. Files are
   glossy capsules that hop along it (squash on landing, stretch in the air) as long as bytes arrive. The receiver
   watches them come, bursts into sparkles when one lands and does a little dance. */
(() => {
  'use strict';
  const B = window.DeltaBridge;
  const { clamp, easeOut, box, curve, percent, seeded } = B;
  const TAU = Math.PI * 2;
  const INK = '#351149', PINK = '#e0189a', ROSE = '#ff5fc4', MINT = '#62d9b4', LILAC = '#b58cf5', LEMON = '#ffe36e';
  const SWEETS = [ROSE, MINT, LILAC, LEMON];
  const ROUND = '"Arial Rounded MT Bold", "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';

  function layout(W, H) {
    const u = clamp(Math.min(W / 296, H / 520), 0.76, 1.2);
    const awning = 11 * u;
    const top = awning + clamp(H * 0.055, 21, 36), bottom = clamp(H * 0.055, 20, 38);
    const pc = { cx: W / 2, top, w: 118 * u, h: 98 * u };
    const phone = { cx: W / 2, w: 62 * u, h: 100 * u };
    phone.top = H - bottom - phone.h;
    const capsule = { w: 52 * u, h: 33 * u };
    return { u, awning, pc, phone, capsule, ya: pc.top + pc.h - 6 * u, yb: phone.top + 3 * u };
  }

  function star(g, x, y, r, colour, outline) {
    g.beginPath();
    g.moveTo(x, y - r);
    g.quadraticCurveTo(x + r * 0.18, y - r * 0.18, x + r, y);
    g.quadraticCurveTo(x + r * 0.18, y + r * 0.18, x, y + r);
    g.quadraticCurveTo(x - r * 0.18, y + r * 0.18, x - r, y);
    g.quadraticCurveTo(x - r * 0.18, y - r * 0.18, x, y - r);
    g.closePath();
    g.fillStyle = colour;
    g.fill();
    if (outline) { g.lineWidth = 1.4; g.strokeStyle = INK; g.lineJoin = 'round'; g.stroke(); }
  }

  function background(g, W, H, geo) {
    const sky = g.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, '#fff3fc');
    sky.addColorStop(0.55, '#ffdcf5');
    sky.addColorStop(1, '#ecd6ff');
    g.fillStyle = sky;
    g.fillRect(0, 0, W, H);
    g.fillStyle = 'rgba(224, 24, 154, .075)';
    for (let row = 0, y = geo.awning + 18; y < H; row++, y += 26) {
      for (let x = (row % 2) * 16 + 6; x < W; x += 32) { g.beginPath(); g.arc(x, y, 3.4, 0, TAU); g.fill(); }
    }
    // soft spotlights behind the two friends
    for (const d of [geo.pc, geo.phone]) {
      const y = d.top + d.h * 0.45;
      const halo = g.createRadialGradient(d.cx, y, 0, d.cx, y, d.w * 1.05);
      halo.addColorStop(0, 'rgba(255, 255, 255, .95)');
      halo.addColorStop(1, 'rgba(255, 255, 255, 0)');
      g.fillStyle = halo;
      g.fillRect(0, y - d.w * 1.1, W, d.w * 2.2);
    }
    // confetti, thrown once
    const random = seeded(23);
    for (let i = 0; i < 38; i++) {
      const side = i % 2 ? random() * W * 0.18 : W - random() * W * 0.18;
      const y = geo.awning + 20 + random() * (H - geo.awning - 40);
      g.save();
      g.translate(side, y);
      g.rotate(random() * TAU);
      g.globalAlpha = 0.75;
      g.fillStyle = SWEETS[i % 4];
      if (i % 3) { box(g, -4, -1.6, 8, 3.2, 1.6); g.fill(); } else star(g, 0, 0, 4.5, SWEETS[i % 4]);
      g.restore();
    }
    // the sweet shop's awning
    const scallops = Math.max(9, Math.round(W / 28)), step = W / scallops, h = geo.awning;
    g.save();
    g.shadowColor = 'rgba(53, 17, 73, .22)';
    g.shadowOffsetY = 4;
    for (let i = 0; i < scallops; i++) {
      g.fillStyle = i % 2 ? '#fff8fe' : '#ff7fd2';
      g.beginPath();
      g.moveTo(i * step, -2);
      g.lineTo((i + 1) * step, -2);
      g.lineTo((i + 1) * step, h);
      g.arc((i + 0.5) * step, h, step / 2, 0, Math.PI);
      g.closePath();
      g.fill();
    }
    g.restore();
    g.strokeStyle = INK;
    g.lineWidth = 2;
    for (let i = 0; i < scallops; i++) { g.beginPath(); g.arc((i + 0.5) * step, h, step / 2, 0, Math.PI); g.stroke(); }
    // a mint hill for the phone to stand on
    const ground = geo.phone.top + geo.phone.h + 2;
    g.fillStyle = '#b4f2dc';
    g.beginPath();
    g.moveTo(-4, ground + 12);
    g.quadraticCurveTo(W * 0.5, ground - 18, W + 4, ground + 12);
    g.lineTo(W + 4, H + 4);
    g.lineTo(-4, H + 4);
    g.closePath();
    g.fill();
    g.strokeStyle = INK;
    g.lineWidth = 2.2;
    g.stroke();
  }

  function face(g, y, u, mood, look) {
    const gap = 15 * u;
    g.lineCap = 'round';
    g.strokeStyle = INK;
    g.fillStyle = INK;
    for (const side of [-1, 1]) {
      const x = side * gap;
      if (mood === 'happy') {
        g.lineWidth = 2.6 * u;
        g.beginPath(); g.arc(x, y + 2 * u, 5 * u, Math.PI * 1.12, Math.PI * 1.88); g.stroke();
      } else {
        const px = x + look.x * 2.6 * u, py = y + look.y * 2.6 * u;
        g.beginPath(); g.ellipse(px, py, 4 * u, 5.4 * u, 0, 0, TAU); g.fill();
        g.fillStyle = '#fff';
        g.beginPath(); g.arc(px + 1.3 * u, py - 2 * u, 1.6 * u, 0, TAU); g.fill();
        g.fillStyle = INK;
      }
    }
    g.fillStyle = 'rgba(255, 95, 170, .45)';
    for (const side of [-1, 1]) { g.beginPath(); g.ellipse(side * (gap + 6 * u), y + 9 * u, 5 * u, 3 * u, 0, 0, TAU); g.fill(); }
    g.lineWidth = 2.2 * u;
    const my = y + 10 * u;
    if (mood === 'happy') {
      g.fillStyle = INK;
      g.beginPath(); g.arc(0, my - 2 * u, 7 * u, 0, Math.PI); g.closePath(); g.fill();
      g.fillStyle = '#ff7fb8';
      g.beginPath(); g.ellipse(0, my + 2.6 * u, 3.6 * u, 2 * u, 0, 0, TAU); g.fill();
    } else if (mood === 'watch') {
      g.fillStyle = INK;
      g.beginPath(); g.ellipse(0, my + 1 * u, 2.8 * u, 3.6 * u, 0, 0, TAU); g.fill();
    } else if (mood === 'oh') {
      g.beginPath(); g.arc(0, my + 5 * u, 4.5 * u, Math.PI * 1.15, Math.PI * 1.85); g.stroke();
    } else {
      g.beginPath(); g.arc(0, my - 4 * u, 6 * u, Math.PI * 0.18, Math.PI * 0.82); g.stroke();
    }
  }

  function candy(g, x, y, w, h, r, light, dark, line) {
    g.fillStyle = INK;
    box(g, x, y + 5, w, h, r); g.fill();
    const paint = g.createLinearGradient(0, y, 0, y + h);
    paint.addColorStop(0, light);
    paint.addColorStop(1, dark);
    g.fillStyle = paint;
    box(g, x, y, w, h, r); g.fill();
    g.strokeStyle = INK;
    g.lineWidth = line;
    box(g, x, y, w, h, r); g.stroke();
    g.fillStyle = 'rgba(255, 255, 255, .62)';
    box(g, x + w * 0.1, y + 3.2, w * 0.36, 3.6, 1.8); g.fill();
    g.beginPath(); g.arc(x + w * 0.52, y + 5, 1.8, 0, TAU); g.fill();
  }

  function device(g, which, d, f, look = { x: 0, y: 0 }) {
    const u = which === 'pc' ? d.w / 118 : d.w / 62;
    const mood = f.arrive >= 0 || f.landed ? 'happy' : f.drop >= 0 ? 'oh' : f.incoming ? 'watch' : 'smile';
    g.save();
    // one little dance: wiggle and two hops, from the feet
    g.translate(d.cx, d.top + d.h);
    if (f.arrive >= 0) {
      const k = clamp(f.arrive / B.ARRIVE), calm = 1 - k;
      const hop = Math.abs(Math.sin(k * Math.PI * 3));
      g.translate(0, -hop * 11 * u * calm);
      g.rotate(Math.sin(k * Math.PI * 6) * 0.14 * calm);
      g.scale(1 + (1 - hop) * 0.07 * calm, 1 - (1 - hop) * 0.07 * calm);
    }
    g.translate(0, -d.h);
    if (which === 'pc') {
      const h = d.h * 0.76, x = -d.w / 2;
      candy(g, -12 * u, h - 4 * u, 24 * u, d.h - h - 6 * u, 4 * u, '#a5f5da', '#62d9b4', 2.2);
      candy(g, -34 * u, d.h - 14 * u, 68 * u, 11 * u, 5.5 * u, '#a5f5da', '#62d9b4', 2.2);
      candy(g, x, 0, d.w, h, 19 * u, '#ffa9e4', '#ff5fc4', 2.8);
      g.fillStyle = '#f2fffa';
      box(g, x + 10 * u, 10 * u, d.w - 20 * u, h - 20 * u, 11 * u); g.fill();
      g.strokeStyle = INK;
      g.lineWidth = 2.2;
      g.stroke();
      face(g, h * 0.45, u * 1.05, mood, look);
    } else {
      const x = -d.w / 2;
      candy(g, x, 0, d.w, d.h - 5, 18 * u, '#b9f9e4', '#52d0a9', 2.8);
      g.fillStyle = '#fff4fc';
      box(g, x + 7 * u, 13 * u, d.w - 14 * u, d.h - 32 * u, 10 * u); g.fill();
      g.strokeStyle = INK;
      g.lineWidth = 2.2;
      g.stroke();
      g.fillStyle = INK;
      box(g, -9 * u, 6 * u, 18 * u, 3.6 * u, 1.8 * u); g.fill();
      g.fillStyle = '#ff5fc4';
      g.beginPath(); g.arc(0, d.h - 12 * u, 4.2 * u, 0, TAU); g.fill();
      g.stroke();
      face(g, 13 * u + (d.h - 32 * u) * 0.42, u * 0.82, mood, look);
    }
    g.restore();
  }

  function ribbon(geo, x, W) {
    const { ya, yb, pc, u } = geo, points = [];
    const side = x >= 0 ? 1 : -1;
    for (let i = 0; i <= 80; i++) {
      const q = i / 80, bulge = B.smooth(clamp(Math.min(q, 1 - q) / 0.34));
      points.push([pc.cx + x * W * (0.24 + 0.76 * bulge) + Math.sin(q * Math.PI * 4) * 6.5 * u * bulge * side, ya + (yb - ya) * q]);
    }
    return curve(points);
  }

  function strand(g, path, from, to, { fill, stripes, offset }) {
    if (to - from < 1) return;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    path.trace(g, from, to);
    g.strokeStyle = INK; g.lineWidth = 12; g.stroke();
    g.strokeStyle = fill; g.lineWidth = 8; g.stroke();
    g.save();
    g.setLineDash([5, 9]);
    g.lineDashOffset = offset;
    g.lineCap = 'butt';
    g.strokeStyle = stripes; g.lineWidth = 8; g.stroke();
    g.restore();
  }

  function pill(g, t, w, h, sad) {
    const x = -w / 2, y = -h / 2, r = h / 2;
    g.save();
    box(g, x, y, w, h, r); g.clip();
    g.fillStyle = sad ? '#ffe0e6' : '#ffffff';
    g.fillRect(x, y, w, h);
    const colour = SWEETS[t.lane % 3];
    g.fillStyle = sad ? '#f2506c' : colour;
    g.fillRect(x, y, w * 0.17, h);
    g.fillRect(x + w * 0.83, y, w * 0.17, h);
    g.fillStyle = 'rgba(53, 17, 73, .12)';
    g.fillRect(x, y + h * 0.68, w, h * 0.32);
    g.restore();
    g.strokeStyle = INK;
    g.lineWidth = 2.4;
    box(g, x, y, w, h, r); g.stroke();
    g.beginPath(); g.moveTo(x + w * 0.17, y + 1); g.lineTo(x + w * 0.17, y + h - 1); g.moveTo(x + w * 0.83, y + 1); g.lineTo(x + w * 0.83, y + h - 1);
    g.lineWidth = 1.6; g.stroke();
    g.fillStyle = 'rgba(255, 255, 255, .85)';
    box(g, x + w * 0.06, y + 3.2, w * 0.2, 3.6, 1.8); g.fill();
    const u = w / 52;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = INK;
    g.font = `700 ${12.5 * u}px ${ROUND}`;
    g.fillText(percent(t.at), 0, -3.4 * u, w * 0.62);
    g.font = `700 ${8 * u}px ${ROUND}`;
    g.fillText(t.ext, 0, 8.2 * u, w * 0.6);
  }

  function traveller(g, S, t) {
    const { geo, W } = S, { capsule, u } = geo;
    const path = ribbon(geo, t.x, W);
    const inset = capsule.h / 2 + 12 * u, run = Math.max(1, path.length - inset * 2);
    const d = inset + run * t.at;
    const along = (distance) => path.at(t.dir === 'down' ? distance : path.length - distance);
    const span = (from, to) => (t.dir === 'down' ? [from, to] : [path.length - to, path.length - from]);
    const dropping = t.end === 'drop', arriving = t.end === 'arrive';
    const side = t.x >= 0 ? 1 : -1;
    g.save();
    g.globalAlpha = (dropping ? 1 - clamp(t.endT / B.DROP) ** 2 : 1) * (0.4 + 0.6 * t.born);
    // ahead plain, behind striped like a candy cane; the stripes slide while bytes flow
    const dir = t.dir === 'down' ? -1 : 1;
    strand(g, path, ...span(d, path.length), { fill: '#ffffff', stripes: 'rgba(181, 140, 245, .28)', offset: 0 });
    strand(g, path, ...span(0, d), { fill: '#ff9be0', stripes: PINK, offset: dir * t.run });
    if (t.flow > 0) {
      const gap = 27, end = d - capsule.h * 0.7;
      for (let p = t.run % gap, k = 0; p < end; p += gap, k++) {
        const at = along(p), n = (((k - Math.floor(t.run / gap)) % 4) + 4) % 4;     // each star keeps its own look
        const off = (n % 2 ? 1 : -1) * (10 + (n > 1 ? 4 : 0)) * u;
        g.save();
        g.globalAlpha *= clamp(t.flow * 5) * clamp(p / 24);
        star(g, at.x + off, at.y, (3.6 + 2.6 * (p / Math.max(1, end))) * u, SWEETS[(n + t.lane) % 4], true);
        g.restore();
      }
    }
    const at = along(d);
    const frac = t.hop - Math.floor(t.hop);
    const air = Math.sin(Math.PI * frac);                                 // 0 on the ribbon, 1 at the top of a hop
    const resting = frac < 0.001 || frac > 0.999;
    const squash = resting ? 0 : clamp(1 - Math.min(frac, 1 - frac) / 0.16);
    let x = at.x + side * air * 22 * u, y = at.y;
    let sx = 1 - 0.2 * squash + 0.1 * air, sy = 1 + 0.2 * squash - 0.09 * air;
    let turn = side * Math.sin(TAU * frac) * 0.16;
    const lanes = S.count;
    let scale = (lanes <= 1 ? 1.34 : lanes === 2 ? 1.18 : 1) * (0.6 + 0.4 * easeOut(t.born));
    // its shadow stays on the ribbon
    if (!dropping && !arriving) {
      g.fillStyle = `rgba(53, 17, 73, ${0.3 - air * 0.16})`;
      g.beginPath(); g.ellipse(at.x + side * 2, at.y + capsule.h * 0.46, capsule.w * 0.34 * (1 - air * 0.3), 4 * u, 0, 0, TAU); g.fill();
    }
    if (arriving) {
      const a = clamp(t.endT / B.ABSORB);
      const goal = t.dir === 'up' ? { x: geo.pc.cx, y: geo.pc.top + geo.pc.h * 0.4 } : { x: geo.phone.cx, y: geo.phone.top + geo.phone.h * 0.42 };
      x += (goal.x - x) * easeOut(a);
      y += (goal.y - y) * easeOut(a) - Math.sin(a * Math.PI) * 16 * u;
      scale *= 1 - 0.7 * a;
      g.globalAlpha = 1 - a ** 3;
    }
    if (dropping) {   // it pops open and both halves tumble away
      const k = clamp(t.endT / B.DROP);
      for (const half of [-1, 1]) {
        g.save();
        g.translate(at.x + half * (6 + 30 * k) * u, at.y + (90 * k * k - 34 * k) * u);
        g.rotate(half * k * 2.4);
        g.scale(scale, scale);
        g.beginPath(); g.rect(half < 0 ? -capsule.w : 0, -capsule.h, capsule.w, capsule.h * 2); g.clip();
        pill(g, t, capsule.w, capsule.h, true);
        g.restore();
      }
    } else {
      g.translate(x, y);
      g.rotate(turn);
      g.scale(scale * sx, scale * sy);
      pill(g, t, capsule.w, capsule.h, false);
    }
    g.restore();
    return { x, y };
  }

  function burst(g, d, which, seconds, u) {
    const k = clamp(seconds / B.ARRIVE);
    const x = d.cx, y = d.top + d.h * 0.42;
    const random = seeded(which === 'pc' ? 5 : 9);
    const out = easeOut(clamp(k * 1.35));
    g.save();
    for (let i = 0; i < 22; i++) {
      const angle = (i / 22) * TAU + random() * 0.5;
      const reach = (d.w * 0.52 + random() * d.w * 0.5);
      const px = x + Math.cos(angle) * reach * out * 1.05;
      const py = y + Math.sin(angle) * reach * out * 0.9 + k * k * 26 * u;
      const size = (4 + random() * 6) * u * (1 - k * 0.45);
      g.globalAlpha = 1 - k ** 3;
      if (i % 4 === 3) {
        g.fillStyle = SWEETS[i % 3];
        g.strokeStyle = INK;
        g.lineWidth = 1.3;
        g.beginPath(); g.arc(px, py, size * 0.42, 0, TAU); g.fill(); g.stroke();
      } else star(g, px, py, size, SWEETS[(i + (i >> 2)) % 4], true);
    }
    g.restore();
  }

  function draw(g, S) {
    const { geo, fx, W } = S;
    if (!S.travellers.length) {
      for (const x of [-0.19, 0.19]) {
        const path = ribbon(geo, x, W);
        const from = path.length * (1 - easeOut(S.link));          // unrolls from the phone when it connects
        strand(g, path, from, path.length, { fill: '#ffffff', stripes: 'rgba(255, 95, 196, .45)', offset: 0 });
      }
    }
    const spots = [];
    for (const t of S.travellers) if (t.end !== 'arrive') spots.push({ t, at: traveller(g, S, t) });
    const gaze = (which, d) => {
      const target = spots.find((s) => !s.t.end && (s.t.dir === 'up') === (which === 'pc'));
      if (!target) return { x: 0, y: 0 };
      const dx = target.at.x - d.cx, dy = target.at.y - (d.top + d.h * 0.4), n = Math.hypot(dx, dy) || 1;
      return { x: dx / n, y: dy / n };
    };
    device(g, 'pc', geo.pc, fx.pc, gaze('pc', geo.pc));
    device(g, 'phone', geo.phone, fx.phone, gaze('phone', geo.phone));
    for (const t of S.travellers) if (t.end === 'arrive') traveller(g, S, t);
    if (fx.pc.arrive >= 0) burst(g, geo.pc, 'pc', fx.pc.arrive, geo.u);
    if (fx.phone.arrive >= 0) burst(g, geo.phone, 'phone', fx.phone.arrive, geo.u);
  }

  function badge(g, S, text) {
    const x = S.W - 25, y = (S.geo.ya + S.geo.yb) / 2;
    g.fillStyle = INK;
    box(g, x - 18, y - 10, 36, 25, 12.5); g.fill();
    g.fillStyle = LEMON;
    g.strokeStyle = INK;
    g.lineWidth = 2;
    box(g, x - 18, y - 13, 36, 25, 12.5); g.fill(); g.stroke();
    g.fillStyle = INK;
    g.font = `700 13px ${ROUND}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, x, y);
  }

  function portrait(g, W, H) {
    const random = seeded(4);
    for (let i = 0; i < 9; i++) {
      const angle = (i / 9) * TAU;
      star(g, W / 2 + Math.cos(angle) * W * 0.36, H / 2 + Math.sin(angle) * H * 0.38, 4 + random() * 4, SWEETS[i % 4], true);
    }
    const phone = { cx: W / 2, w: H * 0.52, h: H * 0.84, top: H * 0.07 };
    device(g, 'phone', phone, { incoming: 1, outgoing: 0, landed: false, arrive: -1, drop: -1 });
  }

  B.scenes.caramella = {
    spread: [[0.001], [-0.22, 0.22], [-0.3, 0.001, 0.3], [-0.33, -0.11, 0.11, 0.33]],
    layout, background, draw, badge, portrait,
  };
})();

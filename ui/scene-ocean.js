/* Ocean Drive: neon art deco at dusk. The PC is the picture house at the top of a wet road, the phone the slim
   hotel at its foot. Files are cars with headlights and tail lights; their light trails run as fast as the bytes,
   and an arrival strikes the receiver's neon sign with one flicker. */
(() => {
  'use strict';
  const B = window.DeltaBridge;
  const { clamp, lerp, easeOut, box, percent, seeded } = B;
  const TAU = Math.PI * 2;
  const FLAMINGO = '#ff5fa8', AQUA = '#5ef2e4', CREAM = '#f8ead8', AMBER = '#ffc46b';
  const PAINT = [[FLAMINGO, '#a8225f'], [AQUA, '#157f78'], [CREAM, '#a88f74'], [AMBER, '#a85f1d']];
  const DECO = '"Bahnschrift", "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';

  function layout(W, H) {
    const u = clamp(Math.min(W / 296, H / 520), 0.76, 1.2);
    const top = clamp(H * 0.045, 14, 30), bottom = clamp(H * 0.035, 12, 24);
    const pc = { cx: W / 2, top, w: 156 * u, h: 100 * u };
    const phone = { cx: W / 2, w: 70 * u, h: 108 * u };
    phone.top = H - bottom - phone.h;
    const car = { w: 29 * u, h: 54 * u };
    return { u, pc, phone, car, horizon: pc.top + pc.h, ya: pc.top + pc.h + 3, yb: phone.top - 3 };
  }

  /* Perspective: the road narrows toward the picture house. */
  const depth = (geo, y) => lerp(0.84, 1, clamp((y - geo.horizon) / Math.max(1, geo.phone.top - geo.horizon)));
  const roadHalf = (W, geo, y) => W * 0.47 * depth(geo, y);

  function glow(g, colour, blur, paint) {
    g.save();
    g.shadowColor = colour;
    g.shadowBlur = blur;
    paint();
    g.restore();
  }

  function palm(g, x, y, s, lean) {
    g.strokeStyle = '#160a1f';
    g.fillStyle = '#160a1f';
    g.lineCap = 'round';
    g.lineWidth = 3.4 * s;
    const tipX = x + lean * 12 * s, tipY = y - 52 * s;
    g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + lean * 1 * s, y - 28 * s, tipX, tipY); g.stroke();
    for (const [dx, dy] of [[-23, 8], [-19, -6], [-7, -15], [9, -14], [20, -5], [23, 9]]) {
      g.beginPath();
      g.moveTo(tipX, tipY);
      g.quadraticCurveTo(tipX + dx * 0.55 * s, tipY + (dy - 11) * s, tipX + dx * s, tipY + dy * s);
      g.quadraticCurveTo(tipX + dx * 0.48 * s, tipY + (dy - 3) * s, tipX, tipY + 3 * s);
      g.fill();
    }
  }

  function background(g, W, H, geo) {
    const { horizon, u } = geo;
    const sky = g.createLinearGradient(0, 0, 0, horizon);
    sky.addColorStop(0, '#1c0f30');
    sky.addColorStop(0.42, '#4d1f5e');
    sky.addColorStop(0.8, '#c0486f');
    sky.addColorStop(1, '#ff9f6b');
    g.fillStyle = sky;
    g.fillRect(0, 0, W, horizon);
    const random = seeded(7);
    for (let i = 0; i < 34; i++) {
      g.fillStyle = `rgba(255, 236, 250, ${0.2 + random() * 0.55})`;
      g.fillRect(random() * W, random() * horizon * 0.45, 1.3, 1.3);
    }
    // the sun going down behind the picture house, cut by the usual stripes
    const r = geo.pc.w * 0.66, sy = horizon - r * 0.36;
    const sun = g.createLinearGradient(0, sy - r, 0, sy + r * 0.4);
    sun.addColorStop(0, '#ffe08a');
    sun.addColorStop(0.55, '#ff9a66');
    sun.addColorStop(1, '#ff5fa8');
    g.save();
    g.beginPath(); g.rect(0, 0, W, horizon); g.clip();
    g.fillStyle = sun;
    g.shadowColor = 'rgba(255, 150, 110, .8)';
    g.shadowBlur = 30;
    g.beginPath(); g.arc(W / 2, sy, r, 0, TAU); g.fill();
    g.shadowBlur = 0;
    g.fillStyle = sky;
    for (let i = 0, y = sy - r * 0.3; y < horizon; i++, y += 8 * u) g.fillRect(0, y, W, 1 + i * 0.7);
    g.restore();
    // the ground
    const ground = g.createLinearGradient(0, horizon, 0, H);
    ground.addColorStop(0, '#2a1736');
    ground.addColorStop(0.25, '#1c1225');
    ground.addColorStop(1, '#140e19');
    g.fillStyle = ground;
    g.fillRect(0, horizon, W, H - horizon);
    palm(g, W * 0.09, horizon + 2, 1.05 * u, -1);
    palm(g, W * 0.91, horizon + 2, 0.92 * u, 1);
    // the wet road
    const topHalf = roadHalf(W, geo, horizon), botHalf = roadHalf(W, geo, H);
    const road = g.createLinearGradient(0, horizon, 0, H);
    road.addColorStop(0, '#2b1c38');
    road.addColorStop(0.35, '#17101f');
    road.addColorStop(1, '#201529');
    g.fillStyle = road;
    g.beginPath();
    g.moveTo(W / 2 - topHalf, horizon);
    g.lineTo(W / 2 + topHalf, horizon);
    g.lineTo(W / 2 + botHalf, H);
    g.lineTo(W / 2 - botHalf, H);
    g.closePath();
    g.fill();
    // reflections: broken streaks of the signs and the sunset lying on the wet asphalt
    g.save();
    g.clip();
    g.globalCompositeOperation = 'lighter';
    const streak = (x, colour, from, to, width, strength) => {
      const dir = to > from ? 1 : -1;
      for (let y = from, i = 0; dir > 0 ? y < to : y > to; y += dir * (3 + (i % 3)), i++) {
        const fade = 1 - Math.abs(y - from) / Math.abs(to - from);
        const w = width * (0.45 + random() * 0.85);
        g.fillStyle = colour.replace('A', (strength * fade * (0.5 + random() * 0.5)).toFixed(3));
        g.fillRect(x - w / 2 + (random() - 0.5) * 5, y, w, 1.6);
      }
    };
    const span = (geo.phone.top - horizon) * 0.55;
    streak(W / 2, 'rgba(255, 160, 100, A)', horizon + 2, horizon + span * 1.15, geo.pc.w * 0.34, 0.42);
    streak(W / 2 - geo.pc.w * 0.34, 'rgba(94, 242, 228, A)', horizon + 2, horizon + span * 0.85, 16 * u, 0.5);
    streak(W / 2 + geo.pc.w * 0.34, 'rgba(94, 242, 228, A)', horizon + 2, horizon + span * 0.85, 16 * u, 0.5);
    streak(W / 2 - geo.phone.w * 0.7, 'rgba(255, 95, 168, A)', H, geo.phone.top - span * 0.5, 15 * u, 0.4);
    streak(W / 2 + geo.phone.w * 0.7, 'rgba(255, 95, 168, A)', H, geo.phone.top - span * 0.5, 15 * u, 0.4);
    // the curbs' own colour lying along each side, and rain-dark ripples across the middle
    for (const [side, colour] of [[-1, '255, 95, 168'], [1, '94, 242, 228']]) {
      const edge = W / 2 + side * botHalf;
      const sheen = g.createLinearGradient(edge, 0, edge - side * W * 0.24, 0);
      sheen.addColorStop(0, `rgba(${colour}, .17)`);
      sheen.addColorStop(1, `rgba(${colour}, 0)`);
      g.fillStyle = sheen;
      g.fillRect(Math.min(edge, edge - side * W * 0.24), horizon, W * 0.24, H - horizon);
    }
    for (let i = 0; i < 46; i++) {
      const y = horizon + 8 + random() * (H - horizon - 16), x = W * (0.12 + random() * 0.76), w = 8 + random() * 26;
      const colour = x < W / 2 ? '255, 120, 190' : '120, 240, 232';
      const ripple = g.createLinearGradient(x - w / 2, 0, x + w / 2, 0);
      ripple.addColorStop(0, `rgba(${colour}, 0)`);
      ripple.addColorStop(0.5, `rgba(${colour}, ${(0.07 + random() * 0.13).toFixed(3)})`);
      ripple.addColorStop(1, `rgba(${colour}, 0)`);
      g.fillStyle = ripple;
      g.fillRect(x - w / 2, y, w, 1.4);
    }
    g.restore();
    // lane marks and neon curbs
    g.strokeStyle = 'rgba(248, 234, 216, .2)';
    g.lineWidth = 1.5;
    g.setLineDash([9, 13]);
    for (const x of [-0.22, 0, 0.22]) {
      g.beginPath(); g.moveTo(W / 2 + x * W * depth(geo, horizon), horizon + 6); g.lineTo(W / 2 + x * W * depth(geo, H), H); g.stroke();
    }
    g.setLineDash([]);
    for (const [side, colour] of [[-1, FLAMINGO], [1, AQUA]]) {
      glow(g, colour, 12, () => {
        g.strokeStyle = colour;
        g.lineWidth = 2;
        g.beginPath(); g.moveTo(W / 2 + side * topHalf, horizon); g.lineTo(W / 2 + side * botHalf, H); g.stroke();
      });
    }
    // street lamps
    for (const q of [0.3, 0.72]) {
      const y = lerp(horizon, geo.phone.top + 30, q);
      for (const side of [-1, 1]) {
        const x = W / 2 + side * (roadHalf(W, geo, y) + 5);
        const light = g.createRadialGradient(x, y, 0, x, y, 15 * u);
        light.addColorStop(0, 'rgba(255, 214, 140, .85)');
        light.addColorStop(0.18, 'rgba(255, 196, 107, .4)');
        light.addColorStop(1, 'rgba(255, 196, 107, 0)');
        g.fillStyle = light;
        g.fillRect(x - 15 * u, y - 15 * u, 30 * u, 30 * u);
      }
    }
    // the horizon line
    glow(g, FLAMINGO, 8, () => { g.fillStyle = 'rgba(255, 95, 168, .8)'; g.fillRect(0, horizon - 0.5, W, 1); });
  }

  /* A neon word: unlit it is a dim tube, lit it burns. */
  function sign(g, text, x, y, size, colour, power) {
    g.save();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = `600 ${size}px ${DECO}`;
    g.letterSpacing = `${size * 0.16}px`;
    const cx = x + size * 0.08;
    if (power > 0.5) {
      g.shadowColor = colour;
      g.shadowBlur = 16;
      g.fillStyle = colour;
      g.fillText(text, cx, y);
      g.fillText(text, cx, y);
      g.shadowBlur = 4;
      g.fillStyle = '#fff6fb';
      g.fillText(text, cx, y);
    } else {
      g.globalAlpha = 0.5;
      g.fillStyle = colour;
      g.fillText(text, cx, y);
    }
    g.restore();
  }

  /* One flicker, then steady: on, off, on. */
  function power(f) {
    if (f.arrive >= 0) return f.arrive < 0.1 ? 1 : f.arrive < 0.24 ? 0 : f.arrive < 0.31 ? 1 : f.arrive < 0.42 ? 0 : 1;
    return f.landed ? 1 : 0;
  }

  function tube(g, colour, width, path, strong) {
    glow(g, colour, strong ? 18 : 8, () => {
      g.strokeStyle = colour;
      g.lineWidth = width;
      g.lineJoin = 'round';
      path();
      g.stroke();
      if (strong) g.stroke();
    });
  }

  function windows(g, x, y, cols, rows, w, h, gapX, gapY, seed, on) {
    const random = seeded(seed);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const lit = random() < 0.66 || on;
        g.fillStyle = lit ? (random() < 0.5 ? '#ffd18a' : '#ffb98f') : '#3a2848';
        g.fillRect(x + c * (w + gapX), y + r * (h + gapY), w, h);
      }
    }
  }

  function device(g, which, d, f) {
    const on = power(f) > 0.5;
    const busy = f.incoming > 0;
    const x = d.cx - d.w / 2, bottom = d.top + d.h;
    g.save();
    if (which === 'pc') {
      const u = d.w / 156;
      const top = d.top + 24 * u;
      // stepped parapet and tower
      const body = g.createLinearGradient(0, d.top, 0, bottom);
      body.addColorStop(0, '#3a2150');
      body.addColorStop(1, '#241634');
      g.fillStyle = body;
      g.beginPath();
      g.moveTo(x, bottom);
      for (const [px, py] of [[0, 34], [14, 34], [14, 24], [46, 24], [46, 12], [58, 12], [58, 0], [98, 0], [98, 12], [110, 12], [110, 24], [142, 24], [142, 34], [156, 34]]) {
        g.lineTo(x + px * u, d.top + py * u);
      }
      g.lineTo(x + d.w, bottom);
      g.closePath();
      g.fill();
      tube(g, AQUA, 1.6, () => {
        g.beginPath();
        g.moveTo(x + 0.5, bottom);
        for (const [px, py] of [[0, 34], [14, 34], [14, 24], [46, 24], [46, 12], [58, 12], [58, 0], [98, 0], [98, 12], [110, 12], [110, 24], [142, 24], [142, 34], [156, 34]]) {
          g.lineTo(x + px * u, d.top + py * u);
        }
        g.lineTo(x + d.w, bottom);
      }, busy || on);
      sign(g, 'PC', d.cx, d.top + 13 * u, 15 * u, FLAMINGO, power(f));
      // the great window, shaped like a screen
      const glass = g.createLinearGradient(0, top + 6 * u, 0, bottom - 18 * u);
      glass.addColorStop(0, on ? '#7a3f74' : '#150d20');
      glass.addColorStop(1, on ? '#ff8f7d' : '#2c1c3c');
      g.fillStyle = glass;
      box(g, x + 30 * u, top + 8 * u, d.w - 60 * u, bottom - top - 28 * u, 5 * u); g.fill();
      tube(g, FLAMINGO, 1.6, () => box(g, x + 30 * u, top + 8 * u, d.w - 60 * u, bottom - top - 28 * u, 5 * u), busy || on);
      // delta mark on the screen
      const mx = d.cx, my = top + 8 * u + (bottom - top - 28 * u) * 0.52, m = 10 * u;
      tube(g, AQUA, 1.8, () => { g.beginPath(); g.moveTo(mx, my - m); g.lineTo(mx + m * 1.15, my + m * 0.8); g.lineTo(mx - m * 1.15, my + m * 0.8); g.closePath(); }, on);
      // side fins and windows
      for (const side of [0, 1]) {
        const wx = side ? x + d.w - 24 * u : x + 6 * u;
        windows(g, wx, top + 18 * u, 2, 4, 6 * u, 7 * u, 6 * u, 5 * u, 3 + side, on);
      }
      // marquee canopy and doors
      g.fillStyle = '#ffd9a0';
      for (let i = 0; i < 5; i++) g.fillRect(d.cx - 28 * u + i * 12 * u, bottom - 11 * u, 8 * u, 11 * u);
      g.fillStyle = '#4b2c63';
      box(g, d.cx - 38 * u, bottom - 17 * u, 76 * u, 6 * u, 2 * u); g.fill();
      tube(g, AQUA, 1.2, () => { g.beginPath(); g.moveTo(d.cx - 38 * u, bottom - 11 * u); g.lineTo(d.cx + 38 * u, bottom - 11 * u); }, on);
    } else {
      const u = d.w / 70;
      // the slim hotel with a rounded crown, shaped like a phone
      const body = g.createLinearGradient(x, 0, x + d.w, 0);
      body.addColorStop(0, '#2d1b40');
      body.addColorStop(0.5, '#422659');
      body.addColorStop(1, '#2a1a3c');
      g.fillStyle = body;
      box(g, x, d.top, d.w, d.h, [16 * u, 16 * u, 8 * u, 8 * u]); g.fill();
      tube(g, FLAMINGO, 1.8, () => box(g, x, d.top, d.w, d.h, [16 * u, 16 * u, 8 * u, 8 * u]), busy || on);
      g.fillStyle = '#12091b';
      box(g, d.cx - 12 * u, d.top + 6 * u, 24 * u, 6.5 * u, 3.2 * u); g.fill();
      tube(g, AQUA, 1.2, () => box(g, d.cx - 12 * u, d.top + 6 * u, 24 * u, 6.5 * u, 3.2 * u), on);
      windows(g, x + 11 * u, d.top + 19 * u, 4, 3, 8 * u, 9 * u, 5.3 * u, 5 * u, 21, on);
      g.fillStyle = '#1a0f26';
      box(g, x + 5 * u, d.top + 62 * u, d.w - 10 * u, 22 * u, 4 * u); g.fill();
      tube(g, AQUA, 1.2, () => box(g, x + 5 * u, d.top + 62 * u, d.w - 10 * u, 22 * u, 4 * u), on);
      sign(g, 'PHONE', d.cx, d.top + 73.5 * u, 12.5 * u, FLAMINGO, power(f));
      g.fillStyle = '#ffd9a0';
      box(g, d.cx - 9 * u, bottom - 17 * u, 18 * u, 17 * u, [9 * u, 9 * u, 0, 0]); g.fill();
      g.fillStyle = '#4b2c63';
      g.fillRect(d.cx - 0.7 * u, bottom - 17 * u, 1.4 * u, 17 * u);
    }
    g.restore();
  }

  /* Seen from above, nose up. */
  function car(g, w, h, paint, lights) {
    const x = -w / 2, y = -h / 2;
    const body = () => {
      g.beginPath();
      g.moveTo(x + w * 0.5, y);
      g.bezierCurveTo(x + w * 0.9, y, x + w, y + h * 0.09, x + w, y + h * 0.26);
      g.lineTo(x + w * 0.95, y + h * 0.5);
      g.lineTo(x + w, y + h * 0.74);
      g.lineTo(x + w * 1.02, y + h);
      g.lineTo(x + w * 0.74, y + h * 0.93);
      g.lineTo(x + w * 0.26, y + h * 0.93);
      g.lineTo(x - w * 0.02, y + h);
      g.lineTo(x, y + h * 0.74);
      g.lineTo(x + w * 0.05, y + h * 0.5);
      g.lineTo(x, y + h * 0.26);
      g.bezierCurveTo(x, y + h * 0.09, x + w * 0.1, y, x + w * 0.5, y);
      g.closePath();
    };
    // wheels
    g.fillStyle = '#0c0710';
    for (const wy of [y + h * 0.17, y + h * 0.66]) {
      box(g, x - 2.4, wy, 4.5, h * 0.17, 2); g.fill();
      box(g, x + w - 2.1, wy, 4.5, h * 0.17, 2); g.fill();
    }
    const shine = g.createLinearGradient(x, 0, x + w, 0);
    shine.addColorStop(0, paint[1]);
    shine.addColorStop(0.35, paint[0]);
    shine.addColorStop(0.55, paint[0]);
    shine.addColorStop(1, paint[1]);
    g.fillStyle = shine;
    body(); g.fill();
    g.strokeStyle = 'rgba(255, 255, 255, .55)';
    g.lineWidth = 1;
    body(); g.stroke();
    // glass and roof
    g.fillStyle = '#190f28';
    g.beginPath();
    g.moveTo(x + w * 0.2, y + h * 0.3); g.quadraticCurveTo(0, y + h * 0.24, x + w * 0.8, y + h * 0.3);
    g.lineTo(x + w * 0.85, y + h * 0.74); g.quadraticCurveTo(0, y + h * 0.8, x + w * 0.15, y + h * 0.74);
    g.closePath(); g.fill();
    g.fillStyle = paint[0];
    box(g, x + w * 0.19, y + h * 0.43, w * 0.62, h * 0.22, 4); g.fill();
    g.fillStyle = 'rgba(255, 255, 255, .45)';
    box(g, x + w * 0.27, y + h * 0.45, w * 0.1, h * 0.17, 2); g.fill();
    // chrome spine
    g.fillStyle = 'rgba(255, 255, 255, .5)';
    g.fillRect(-0.6, y + h * 0.04, 1.2, h * 0.19);
    if (lights) {
      glow(g, '#fff2c4', 11, () => {
        g.fillStyle = '#fffbe8';
        for (const lx of [x + w * 0.22, x + w * 0.78]) { g.beginPath(); g.ellipse(lx, y + h * 0.07, w * 0.09, h * 0.035, 0, 0, TAU); g.fill(); }
      });
      glow(g, '#ff2446', 12, () => {
        g.fillStyle = '#ff3b58';
        g.fillRect(x + 0.5, y + h * 0.91, w * 0.2, 3);
        g.fillRect(x + w * 0.8 - 0.5, y + h * 0.91, w * 0.2, 3);
      });
    }
  }

  function tag(g, x, y, text, colour, u) {
    g.font = `600 ${12 * u}px ${DECO}`;
    const w = g.measureText(text).width + 12 * u, h = 18 * u;
    g.fillStyle = 'rgba(24, 17, 29, .94)';
    box(g, x - w / 2, y - h / 2, w, h, 5 * u); g.fill();
    g.strokeStyle = colour;
    g.lineWidth = 1.2;
    g.stroke();
    g.fillStyle = '#fbeef6';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, x, y + 0.8 * u);
  }

  function traveller(g, S, t) {
    const { geo, W } = S, u = geo.u;
    const down = t.dir === 'down';
    const dir = down ? 1 : -1;
    const lanes = S.count;
    const base = (lanes <= 1 ? 1.34 : lanes === 2 ? 1.18 : 1) * (0.85 + 0.15 * easeOut(t.born));
    const inset = geo.car.h * 0.62 + 2;
    const start = down ? geo.ya + inset : geo.yb - inset, end = down ? geo.yb - inset : geo.ya + inset;
    let y = lerp(start, end, t.at);
    const p = depth(geo, y);
    let x = W / 2 + t.x * W * p;
    const w = geo.car.w * p * base, h = geo.car.h * p * base;
    const paint = PAINT[t.lane % 4];
    const dropping = t.end === 'drop', arriving = t.end === 'arrive';
    const k = dropping ? clamp(t.endT / B.DROP) : 0;
    g.save();
    g.globalAlpha = (0.2 + 0.8 * t.born) * (dropping ? 1 - k * k : 1);
    let turn = down ? Math.PI : 0, scale = 1;
    if (dropping) {   // lights out, it spins off the road
      x += (t.x >= 0 ? 1 : -1) * 38 * u * easeOut(k);
      y += dir * 22 * u * easeOut(k);
      turn += (t.x >= 0 ? 1 : -1) * easeOut(k) * 2.6;
    }
    if (arriving) {
      const a = clamp(t.endT / B.ABSORB);
      const goal = down ? geo.phone.top + 20 * u : geo.horizon - 8 * u;
      x += (W / 2 - x) * easeOut(a);
      y += (goal - y) * easeOut(a);
      scale = 1 - 0.55 * a;
      g.globalAlpha = 1 - a * a;
    }
    // light lying on the wet road
    if (!dropping) {
      const pool = g.createRadialGradient(x, y + 8, 0, x, y + 8, h * 0.95);
      pool.addColorStop(0, `${paint[0]}55`);
      pool.addColorStop(1, `${paint[0]}00`);
      g.save();
      g.translate(x, y + 8); g.scale(0.62, 1); g.translate(-x, -(y + 8));
      g.fillStyle = pool;
      g.beginPath(); g.arc(x, y + 8, h * 0.95, 0, TAU); g.fill();
      g.restore();
    }
    g.translate(x, y);
    g.scale(scale, scale);
    g.rotate(turn);
    // tail-light trails: longer and quicker with the rate, gone when the bytes stop
    if (t.flow > 0 && !dropping) {
      const sender = down ? y - geo.ya : geo.yb - y;
      const length = clamp((26 + 120 * t.flow) * u, 0, Math.max(0, sender - h * 0.45));
      if (length > 4) {
        g.save();
        g.lineCap = 'round';
        for (const side of [-1, 1]) {
          const tx = side * w * 0.38;
          const fade = g.createLinearGradient(0, h / 2, 0, h / 2 + length);
          fade.addColorStop(0, 'rgba(255, 45, 80, .9)');
          fade.addColorStop(1, 'rgba(255, 45, 80, 0)');
          g.strokeStyle = fade;
          g.lineWidth = 2;
          g.beginPath(); g.moveTo(tx, h / 2 - 2); g.lineTo(tx, h / 2 + length); g.stroke();
          const dashes = g.createLinearGradient(0, h / 2, 0, h / 2 + length);
          dashes.addColorStop(0, 'rgba(255, 190, 200, .95)');
          dashes.addColorStop(1, 'rgba(255, 95, 168, 0)');
          g.strokeStyle = dashes;
          g.lineWidth = 4;
          g.setLineDash([7, 15]);
          g.lineDashOffset = -t.run - (side > 0 ? 9 : 0);
          g.beginPath(); g.moveTo(tx, h / 2); g.lineTo(tx, h / 2 + length); g.stroke();
          g.setLineDash([]);
        }
        g.restore();
      }
    }
    // headlight beams on the road ahead
    if (!dropping) {
      const reach = Math.min(h * 1.25, Math.max(0, (down ? geo.yb - y : y - geo.ya) - h * 0.3));
      if (reach > h * 0.5) {
        g.save();
        g.globalCompositeOperation = 'lighter';
        for (const side of [-1, 1]) {
          const lx = side * w * 0.28;
          const beam = g.createLinearGradient(0, -h * 0.45, 0, -reach);
          beam.addColorStop(0, 'rgba(255, 240, 196, .42)');
          beam.addColorStop(1, 'rgba(255, 240, 196, 0)');
          g.fillStyle = beam;
          g.beginPath();
          g.moveTo(lx - 2, -h * 0.45);
          g.lineTo(lx + 2, -h * 0.45);
          g.lineTo(lx + w * 0.36 + side * 4, -reach);
          g.lineTo(lx - w * 0.36 + side * 4, -reach);
          g.closePath();
          g.fill();
        }
        g.restore();
      }
    }
    car(g, w, h, paint, !dropping);
    g.restore();
    if (!t.end) {
      g.save();
      g.globalAlpha = t.born;
      if (lanes <= 2) {
        const side = lanes === 1 ? 1 : t.x >= 0 ? 1 : -1;
        tag(g, clamp(x + side * (w / 2 + 28 * u), 24, W - 24), y, percent(t.at), paint[0], u * 1.05);
        tag(g, clamp(x + side * (w / 2 + 28 * u), 24, W - 24), y + 20 * u, t.ext, 'rgba(255, 214, 240, .35)', u * 0.8);
      } else tag(g, x, clamp(y - dir * (h / 2 + 12 * u), geo.ya + 10, geo.yb - 10), percent(t.at), paint[0], u * 0.95);
      g.restore();
    }
  }

  function draw(g, S) {
    const { geo, fx, W, link } = S;
    if (link < 1) {   // the street lights come up the road when the phone connects
      const y = lerp(geo.yb, geo.ya, easeOut(link));
      for (const side of [-1, 1]) {
        glow(g, side < 0 ? FLAMINGO : AQUA, 18, () => {
          g.fillStyle = '#fff';
          g.beginPath(); g.arc(W / 2 + side * roadHalf(W, geo, y), y, 3.4, 0, TAU); g.fill();
        });
      }
    }
    for (const t of S.travellers) if (t.end !== 'arrive') traveller(g, S, t);
    device(g, 'pc', geo.pc, fx.pc);
    device(g, 'phone', geo.phone, fx.phone);
    for (const t of S.travellers) if (t.end === 'arrive') traveller(g, S, t);
    for (const [which, d, colour] of [['pc', geo.pc, AQUA], ['phone', geo.phone, FLAMINGO]]) {
      const seconds = fx[which].arrive;
      if (seconds < 0) continue;
      const k = clamp(seconds / B.ARRIVE);
      const lit = power(fx[which]);
      const x = d.cx, y = which === 'pc' ? d.top + d.h * 0.25 : d.top + d.h * 0.68;
      g.save();
      g.globalCompositeOperation = 'lighter';
      const wash = g.createRadialGradient(x, y, 0, x, y, d.w * 1.2);
      wash.addColorStop(0, which === 'pc' ? `rgba(94, 242, 228, ${0.3 * lit * (1 - k)})` : `rgba(255, 95, 168, ${0.38 * lit * (1 - k)})`);
      wash.addColorStop(1, 'rgba(0, 0, 0, 0)');
      g.fillStyle = wash;
      g.fillRect(x - d.w * 1.2, y - d.w * 1.2, d.w * 2.4, d.w * 2.4);
      // deco sunburst from the sign
      g.strokeStyle = colour;
      g.lineCap = 'round';
      g.globalAlpha = (1 - k) * lit;
      g.lineWidth = 2;
      for (let i = 0; i < 9; i++) {
        const angle = Math.PI * (1.04 + (i / 8) * 0.92);
        const r0 = d.w * 0.56 + easeOut(k) * 24, r1 = r0 + 10 + (i % 2) * 8;
        const base = which === 'pc' ? d.top + d.h * 0.62 : d.top + d.h * 0.4;
        g.beginPath();
        g.moveTo(x + Math.cos(angle) * r0, base + Math.sin(angle) * r0);
        g.lineTo(x + Math.cos(angle) * r1, base + Math.sin(angle) * r1);
        g.stroke();
      }
      g.restore();
    }
  }

  function badge(g, S, text) {
    tag(g, S.W - 24, (S.geo.ya + S.geo.yb) / 2, text, AMBER, 1.1);
  }

  function portrait(g, W, H) {
    const phone = { cx: W / 2, w: H * 0.58, h: H * 0.9, top: H * 0.05 };
    for (let i = 0; i < 9; i++) {
      const angle = Math.PI * (1 + i / 8);
      tube(g, i % 2 ? AQUA : AMBER, 1.6, () => {
        g.beginPath();
        g.moveTo(W / 2 + Math.cos(angle) * H * 0.4, H * 0.55 + Math.sin(angle) * H * 0.4);
        g.lineTo(W / 2 + Math.cos(angle) * H * 0.52, H * 0.55 + Math.sin(angle) * H * 0.52);
      }, false);
    }
    device(g, 'phone', phone, { incoming: 1, outgoing: 0, landed: true, arrive: -1, drop: -1 });
  }

  B.scenes.ocean = { layout, background, draw, badge, portrait };
})();

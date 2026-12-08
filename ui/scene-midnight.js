/* Midnight: ink navy and champagne. Two glass devices on rings of light, a fine arc between them, a file card
   riding it with champagne packets streaming behind, and a soft ring of light where it lands. */
(() => {
  'use strict';
  const B = window.DeltaBridge;
  const { clamp, easeOut, box, bezier, percent } = B;
  const TAU = Math.PI * 2;
  const ice = (a) => `rgba(188, 216, 255, ${a})`;
  const champ = (a) => `rgba(242, 217, 166, ${a})`;
  const UI = '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif';

  function layout(W, H) {
    const u = clamp(Math.min(W / 296, H / 520), 0.76, 1.22);
    const top = clamp(H * 0.055, 18, 40), bottom = clamp(H * 0.055, 20, 40);
    const pc = { cx: W / 2, top, w: 128 * u, h: 96 * u };
    const phone = { cx: W / 2, w: 56 * u, h: 102 * u };
    phone.top = H - bottom - phone.h;
    const chip = { w: 40 * u, h: 52 * u };
    return { u, pc, phone, chip, ya: pc.top + pc.h + 4, yb: phone.top - 4 };
  }

  function background(g, W, H, geo) {
    const sky = g.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, '#0d2446');
    sky.addColorStop(0.5, '#081932');
    sky.addColorStop(1, '#0a1c36');
    g.fillStyle = sky;
    g.fillRect(0, 0, W, H);
    const glow = (x, y, r, colour) => {
      const light = g.createRadialGradient(x, y, 0, x, y, r);
      light.addColorStop(0, colour);
      light.addColorStop(1, 'rgba(0, 0, 0, 0)');
      g.fillStyle = light;
      g.fillRect(x - r, y - r, r * 2, r * 2);
    };
    glow(W / 2, geo.pc.top + geo.pc.h * 0.4, W * 0.72, 'rgba(86, 140, 230, .24)');
    glow(W / 2, geo.phone.top + geo.phone.h * 0.6, W * 0.62, 'rgba(242, 217, 166, .10)');
    const random = B.seeded(11);
    for (let i = 0; i < 90; i++) {
      const x = random() * W, y = random() * H, r = random() < 0.9 ? 0.6 : 1.1;
      g.fillStyle = ice(0.07 + random() * 0.22);
      g.beginPath(); g.arc(x, y, r, 0, TAU); g.fill();
    }
    // floors: concentric rings of light under each device
    for (const [d, strength] of [[geo.pc, 1], [geo.phone, 0.85]]) {
      const y = d.top + d.h + 1;
      const base = d === geo.pc ? d.w * 0.5 : d.w * 0.85;
      const pool = g.createRadialGradient(d.cx, y, 0, d.cx, y, base * 1.4);
      pool.addColorStop(0, ice(0.17 * strength));
      pool.addColorStop(1, ice(0));
      g.save();
      g.translate(d.cx, y); g.scale(1, 0.22); g.translate(-d.cx, -y);
      g.fillStyle = pool;
      g.beginPath(); g.arc(d.cx, y, base * 1.4, 0, TAU); g.fill();
      g.restore();
      [1.05, 1.5, 2.05].forEach((k, i) => {
        g.strokeStyle = ice((0.2 - i * 0.055) * strength);
        g.lineWidth = 1;
        g.beginPath(); g.ellipse(d.cx, y, base * k, base * k * 0.2, 0, 0, TAU); g.stroke();
      });
    }
  }

  function mark(g, x, y, s, lit) {
    g.lineJoin = 'round';
    g.lineWidth = Math.max(1.2, s * 0.13);
    g.strokeStyle = lit ? '#f9e6bd' : ice(0.85);
    g.beginPath(); g.moveTo(x, y - s); g.lineTo(x + s * 1.1, y + s * 0.8); g.lineTo(x - s * 1.1, y + s * 0.8); g.closePath(); g.stroke();
    g.fillStyle = lit ? '#f2d9a6' : champ(0.62);
    g.beginPath(); g.moveTo(x, y - s * 0.18); g.lineTo(x + s * 0.48, y + s * 0.52); g.lineTo(x - s * 0.48, y + s * 0.52); g.closePath(); g.fill();
  }

  function glass(g, x, y, w, h, r, lit) {
    const body = g.createLinearGradient(x, y, x + w * 0.4, y + h);
    body.addColorStop(0, '#244a7c');
    body.addColorStop(1, '#0f2748');
    g.save();
    g.shadowColor = lit ? champ(0.55) : 'rgba(0, 4, 14, .6)';
    g.shadowBlur = lit ? 22 : 18;
    g.shadowOffsetY = lit ? 0 : 8;
    g.fillStyle = body;
    box(g, x, y, w, h, r); g.fill();
    g.restore();
    g.strokeStyle = lit ? champ(0.9) : ice(0.5);
    g.lineWidth = 1.2;
    box(g, x + 0.5, y + 0.5, w - 1, h - 1, r); g.stroke();
  }

  function screen(g, x, y, w, h, r) {
    const face = g.createLinearGradient(x, y, x, y + h);
    face.addColorStop(0, '#07152c');
    face.addColorStop(1, '#14335e');
    g.fillStyle = face;
    box(g, x, y, w, h, r); g.fill();
    g.save();
    box(g, x, y, w, h, r); g.clip();
    g.fillStyle = 'rgba(255, 255, 255, .055)';
    g.beginPath(); g.moveTo(x + w * 0.48, y); g.lineTo(x + w, y); g.lineTo(x + w, y + h * 0.42); g.lineTo(x + w * 0.12, y + h); g.lineTo(x - w * 0.1, y + h); g.closePath(); g.fill();
    g.restore();
  }

  function device(g, which, d, f) {
    const lit = f.incoming > 0 || f.landed || f.arrive >= 0;
    const x = d.cx - d.w / 2, u = which === 'pc' ? d.w / 128 : d.w / 56;
    if (which === 'pc') {
      const h = d.h * 0.78;
      // neck and foot
      const neck = g.createLinearGradient(d.cx - 12 * u, 0, d.cx + 12 * u, 0);
      neck.addColorStop(0, '#2c5084'); neck.addColorStop(0.45, '#7fa3d8'); neck.addColorStop(1, '#24446f');
      g.fillStyle = neck;
      g.beginPath(); g.moveTo(d.cx - 8 * u, d.top + h); g.lineTo(d.cx + 8 * u, d.top + h); g.lineTo(d.cx + 12 * u, d.top + d.h - 3 * u); g.lineTo(d.cx - 12 * u, d.top + d.h - 3 * u); g.closePath(); g.fill();
      const foot = g.createLinearGradient(0, d.top + d.h - 5 * u, 0, d.top + d.h);
      foot.addColorStop(0, '#8fb2e4'); foot.addColorStop(1, '#28497a');
      g.fillStyle = foot;
      box(g, d.cx - 30 * u, d.top + d.h - 4.5 * u, 60 * u, 4.5 * u, 2.2 * u); g.fill();
      glass(g, x, d.top, d.w, h, 10 * u, lit);
      screen(g, x + 6 * u, d.top + 6 * u, d.w - 12 * u, h - 12 * u, 5 * u);
      mark(g, d.cx, d.top + h * 0.5, 10 * u, lit);
    } else {
      glass(g, x, d.top, d.w, d.h, 13 * u, lit);
      screen(g, x + 4.5 * u, d.top + 4.5 * u, d.w - 9 * u, d.h - 9 * u, 9 * u);
      g.fillStyle = '#040d1c';
      box(g, d.cx - 9 * u, d.top + 8.5 * u, 18 * u, 5 * u, 2.5 * u); g.fill();
      g.fillStyle = ice(0.5);
      box(g, d.cx - 10 * u, d.top + d.h - 11 * u, 20 * u, 2 * u, u); g.fill();
      mark(g, d.cx, d.top + d.h * 0.5, 8.5 * u, lit);
    }
  }

  function arc(geo, x, W) {
    const { ya, yb, pc } = geo, b = x * W, L = yb - ya;
    return bezier([pc.cx + b * 0.22, ya], [pc.cx + b * 1.34, ya + L * 0.2], [pc.cx + b * 1.34, yb - L * 0.2], [pc.cx + b * 0.14, yb]);
  }

  function idle(g, S) {
    const { geo, link, W } = S;
    for (const x of [-0.2, 0.2]) {
      const path = arc(geo, x, W);
      g.strokeStyle = ice(0.2);
      g.lineWidth = 1;
      // the two find each other once: the arcs draw from the phone up to the PC
      path.trace(g, path.length * (1 - easeOut(link)), path.length); g.stroke();
      if (link < 1) {
        const head = path.at(path.length * (1 - easeOut(link)));
        g.fillStyle = '#fff4da';
        g.shadowColor = champ(0.9); g.shadowBlur = 14;
        g.beginPath(); g.arc(head.x, head.y, 2.6, 0, TAU); g.fill();
        g.shadowBlur = 0;
      }
    }
  }

  function card(g, t, w, h, rose) {
    const u = w / 40, fold = 11 * u, x = -w / 2, y = -h / 2;
    const paint = g.createLinearGradient(x, y, x + w, y + h);
    paint.addColorStop(0, rose ? '#ffe3e1' : '#fbfdff');
    paint.addColorStop(1, rose ? '#ff9d9d' : '#b4cff7');
    const outline = () => {
      g.beginPath();
      g.moveTo(x + 6 * u, y);
      g.lineTo(x + w - fold, y);
      g.lineTo(x + w, y + fold);
      g.lineTo(x + w, y + h - 6 * u);
      g.arcTo(x + w, y + h, x + w - 6 * u, y + h, 6 * u);
      g.lineTo(x + 6 * u, y + h);
      g.arcTo(x, y + h, x, y + h - 6 * u, 6 * u);
      g.lineTo(x, y + 6 * u);
      g.arcTo(x, y, x + 6 * u, y, 6 * u);
      g.closePath();
    };
    g.save();
    g.shadowColor = rose ? 'rgba(255, 120, 120, .6)' : champ(0.65);
    g.shadowBlur = 20;
    g.fillStyle = paint;
    outline(); g.fill();
    g.restore();
    g.strokeStyle = rose ? '#ffc2bd' : '#f2d9a6';
    g.lineWidth = 1.4;
    outline(); g.stroke();
    g.fillStyle = rose ? '#ffb7b3' : '#f2d9a6';
    g.beginPath(); g.moveTo(x + w - fold, y); g.lineTo(x + w - fold, y + fold); g.lineTo(x + w, y + fold); g.closePath(); g.fill();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = '#25457a';
    g.font = `700 ${9.5 * u}px ${UI}`;
    g.fillText(t.ext, 0, -8 * u, w - 8 * u);
    g.fillStyle = '#071426';
    g.font = `700 ${13.5 * u}px ${UI}`;
    g.fillText(percent(t.at), 0, 9 * u, w - 4 * u);
  }

  function traveller(g, S, t) {
    const { geo, W } = S, { chip } = geo;
    const path = arc(geo, t.x, W);
    const inset = chip.h / 2 + 3, run = Math.max(1, path.length - inset * 2);
    const d = inset + run * t.at;                                       // distance from the sender
    const along = (distance) => path.at(t.dir === 'down' ? distance : path.length - distance);
    const trace = (from, to) => (t.dir === 'down' ? path.trace(g, from, to) : path.trace(g, path.length - to, path.length - from));
    const dropping = t.end === 'drop';
    const k = dropping ? clamp(t.endT / B.DROP) : 0;
    const fade = dropping ? 1 - k : t.end === 'arrive' ? 1 : 1;
    g.save();
    g.globalAlpha = fade * (0.35 + 0.65 * t.born);
    // ahead: a quiet hairline. behind: warm.
    g.lineCap = 'round';
    g.strokeStyle = ice(0.2);
    g.lineWidth = 1;
    trace(d, path.length); g.stroke();
    g.strokeStyle = dropping ? 'rgba(255, 157, 157, .55)' : champ(0.5);
    g.lineWidth = 1.5;
    trace(0, d); g.stroke();
    // packets stream from the sender into the card, as fast as the bytes: a bright strand with sparks beside it
    if (t.flow > 0) {
      const end = d - chip.h / 2 - 1, shown = clamp(t.flow * 5);
      const width = g.lineWidth;
      g.strokeStyle = champ(0.13 * shown);
      g.lineWidth = 9;
      trace(0, Math.max(0, end)); g.stroke();
      g.lineWidth = width;
      const packet = (p, side, size, strength) => {
        const near = clamp(p / Math.max(1, end));
        const alpha = shown * (0.35 + 0.65 * near) * clamp(p / 12) * strength;
        const head = along(p), tail = along(Math.max(0, p - 9 - 22 * t.flow));
        const nx = side * Math.sin(head.angle), ny = -side * Math.cos(head.angle);
        const stroke = g.createLinearGradient(tail.x + nx, tail.y + ny, head.x + nx, head.y + ny);
        stroke.addColorStop(0, champ(0));
        stroke.addColorStop(1, champ(alpha));
        g.strokeStyle = stroke;
        g.lineWidth = size * 1.5;
        g.beginPath(); g.moveTo(tail.x + nx, tail.y + ny); g.lineTo(head.x + nx, head.y + ny); g.stroke();
        g.fillStyle = `rgba(255, 246, 224, ${alpha})`;
        g.beginPath(); g.arc(head.x + nx, head.y + ny, size * (0.75 + 0.35 * near), 0, TAU); g.fill();
      };
      for (let p = t.run % 24; p < end; p += 24) packet(p, 0, 2.4, 1);
      for (let p = (t.run * 0.72) % 38; p < end; p += 38) packet(p, 6.5, 1.1, 0.62);
      for (let p = (t.run * 1.28 + 17) % 46; p < end; p += 46) packet(p, -6, 1, 0.55);
    }
    // the card
    const at = along(d);
    const lanes = S.count;
    let scale = (lanes <= 1 ? 1.18 : lanes === 2 ? 1.08 : 0.98) * (0.8 + 0.2 * easeOut(t.born));
    let x = at.x, y = at.y, turn = Math.sin(at.angle - Math.PI / 2) * 0.12;
    if (dropping) {
      x += (t.x >= 0 ? 1 : -1) * 22 * k;
      y += 54 * k * k - 8 * Math.sin(k * Math.PI);
      turn += (t.x >= 0 ? 1 : -1) * k * 1.1;
      scale *= 1 - 0.25 * k;
    }
    if (t.end === 'arrive') {   // into the receiver
      const a = clamp(t.endT / B.ABSORB);
      const goal = t.dir === 'up' ? { x: geo.pc.cx, y: geo.pc.top + geo.pc.h * 0.4 } : { x: geo.phone.cx, y: geo.phone.top + geo.phone.h * 0.5 };
      x += (goal.x - x) * easeOut(a);
      y += (goal.y - y) * easeOut(a);
      scale *= 1 - 0.75 * a;
      g.globalAlpha = 1 - a * a;
    }
    g.translate(x, y);
    g.rotate(turn);
    g.scale(scale, scale);
    card(g, t, chip.w, chip.h, dropping);
    g.restore();
  }

  function arrival(g, d, which, seconds) {
    const k = clamp(seconds / B.ARRIVE);
    const x = d.cx, y = d.top + d.h * (which === 'pc' ? 0.4 : 0.5);
    const R = Math.max(d.w, d.h) * 0.56;
    g.save();
    g.globalCompositeOperation = 'lighter';
    const light = g.createRadialGradient(x, y, R * 0.2, x, y, R * 2);
    const strength = Math.sin(Math.PI * clamp(k * 1.15)) * 0.34;
    light.addColorStop(0, champ(strength));
    light.addColorStop(1, champ(0));
    g.fillStyle = light;
    g.beginPath(); g.arc(x, y, R * 2, 0, TAU); g.fill();
    for (let i = 0; i < 3; i++) {
      const ring = clamp((k - i * 0.14) / 0.72);
      if (ring <= 0 || ring >= 1) continue;
      const radius = R * (0.85 + 1.15 * easeOut(ring));
      g.strokeStyle = champ((1 - ring) ** 1.4 * (0.9 - i * 0.22));
      g.lineWidth = 0.6 + 2.2 * (1 - ring);
      g.beginPath(); g.arc(x, y, radius, 0, TAU); g.stroke();
    }
    g.restore();
  }

  function draw(g, S) {
    const { geo, fx } = S;
    if (!S.travellers.length) idle(g, S);
    for (const t of S.travellers) if (t.end !== 'arrive') traveller(g, S, t);
    device(g, 'pc', geo.pc, fx.pc);
    device(g, 'phone', geo.phone, fx.phone);
    for (const t of S.travellers) if (t.end === 'arrive') traveller(g, S, t);
    if (fx.pc.arrive >= 0) arrival(g, geo.pc, 'pc', fx.pc.arrive);
    if (fx.phone.arrive >= 0) arrival(g, geo.phone, 'phone', fx.phone.arrive);
  }

  function badge(g, S, text) {
    const x = S.W - 24, y = (S.geo.ya + S.geo.yb) / 2;
    g.fillStyle = '#12294a';
    g.strokeStyle = champ(0.7);
    g.lineWidth = 1;
    box(g, x - 17, y - 11, 34, 22, 11); g.fill(); g.stroke();
    g.fillStyle = '#f9e6bd';
    g.font = `700 12px ${UI}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, x, y + 0.5);
  }

  function portrait(g, W, H) {
    const phone = { cx: W / 2, w: H * 0.5, h: H * 0.86, top: H * 0.07 };
    [0.4, 0.49].forEach((k, i) => {
      g.strokeStyle = champ(0.32 - i * 0.18);
      g.beginPath(); g.arc(W / 2, H / 2, H * k, 0, TAU); g.stroke();
    });
    device(g, 'phone', phone, { incoming: 1, outgoing: 0, landed: false, arrive: -1, drop: -1 });
  }

  B.scenes.midnight = {
    spread: [[0.17], [-0.23, 0.23], [-0.3, 0, 0.3], [-0.34, -0.115, 0.115, 0.34]],
    layout, background, draw, badge, portrait,
  };
})();

/* Grid: a construction sheet. Devices ruled in cells, blueprint tracks with a measure, a block of cells that steps
   square by square while the track fills black behind it, and on arrival a printed block with one orange diagonal. */
(() => {
  'use strict';
  const B = window.DeltaBridge;
  const { clamp, easeOut, smooth, percent, seeded } = B;
  const INK = '#0b0b0c', BLUE = '#1f4bff', ORANGE = '#ff4a1c', RED = '#c41a1a', MUTED = '#3c3f46';
  const FONT = '"Bahnschrift", "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';
  const CELL = 8;
  const snap = (v) => Math.round(v / CELL) * CELL;

  function layout(W, H) {
    const c = H >= 540 && W >= 300 ? 10 : 8;      // the devices' own cell
    const cx = snap(W / 2);
    const top = snap(clamp(H * 0.05, 16, 32)), bottom = snap(clamp(H * 0.05, 16, 32));
    const pc = { cx, top, cols: 14, rows: 9, c, w: 14 * c, h: 9 * c + 2 * c };
    const phone = { cx, cols: 7, rows: 12, c, w: 7 * c, h: 12 * c };
    phone.top = snap(H - bottom - phone.h);
    const block = 5 * CELL;
    return { c, pc, phone, block, ya: pc.top + pc.h, yb: phone.top };
  }

  function background(g, W, H, geo) {
    g.fillStyle = '#fff';
    g.fillRect(0, 0, W, H);
    const ox = geo.pc.cx % 32;
    for (let x = ox % CELL; x <= W; x += CELL) {
      g.fillStyle = (x - ox) % 32 === 0 ? 'rgba(31, 75, 255, .17)' : 'rgba(31, 75, 255, .075)';
      g.fillRect(x, 0, 1, H);
    }
    for (let y = 0; y <= H; y += CELL) {
      g.fillStyle = y % 32 === 0 ? 'rgba(31, 75, 255, .17)' : 'rgba(31, 75, 255, .075)';
      g.fillRect(0, y, W, 1);
    }
    // registration marks
    g.strokeStyle = INK;
    g.lineWidth = 1;
    for (const [x, y] of [[16, 16], [W - 16, 16], [16, H - 16], [W - 16, H - 16]]) {
      g.beginPath(); g.moveTo(x - 7, y + 0.5); g.lineTo(x + 8, y + 0.5); g.moveTo(x + 0.5, y - 7); g.lineTo(x + 0.5, y + 8); g.stroke();
      g.beginPath(); g.arc(x + 0.5, y + 0.5, 3.5, 0, Math.PI * 2); g.stroke();
    }
    // dimension lines name the two ends
    const dimension = (d, height, label) => {
      const x = snap(Math.max(30, d.cx - d.w / 2 - 28));
      g.fillStyle = INK;
      g.fillRect(x, d.top, 1, height);
      g.fillRect(x - 4, d.top, 9, 1);
      g.fillRect(x - 4, d.top + height - 1, 9, 1);
      g.save();
      g.translate(x, d.top + height / 2);
      g.rotate(-Math.PI / 2);
      g.font = `600 10px ${FONT}`;
      g.letterSpacing = '2.5px';
      const w = g.measureText(label).width + 8;
      g.fillStyle = '#fff';
      g.fillRect(-w / 2, -7, w, 14);
      g.fillStyle = INK;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(label, 1, 0.5);
      g.restore();
    };
    dimension(geo.pc, geo.pc.h, 'PC');
    dimension(geo.phone, geo.phone.h, 'PHONE');
  }

  const DELTA = ['..#..', '.#.#.', '.#.#.', '#.o.#', '#ooo#', '#####'];

  /* The receiver's screen: the mark at rest; incoming bytes ink it faintly; an arrival prints it solid. */
  function screen(g, x, y, cols, rows, c, f) {
    g.fillStyle = '#fff';
    g.fillRect(x, y, cols * c, rows * c);
    g.fillStyle = 'rgba(11, 11, 12, .13)';
    for (let i = 1; i < cols; i++) g.fillRect(x + i * c, y, 1, rows * c);
    for (let i = 1; i < rows; i++) g.fillRect(x, y + i * c, cols * c, 1);
    const total = cols * rows;
    const printing = f.arrive >= 0 ? clamp(f.arrive / (B.ARRIVE * 0.42)) : f.landed ? 1 : -1;
    if (printing >= 0) {
      const n = Math.ceil(total * printing);
      g.fillStyle = INK;
      for (let i = 0; i < n; i++) g.fillRect(x + (i % cols) * c + 0.5, y + Math.floor(i / cols) * c + 0.5, c - 1, c - 1);
      const cut = f.arrive >= 0 ? easeOut(clamp((f.arrive / B.ARRIVE - 0.34) / 0.3)) : 1;
      if (cut > 0) {
        g.save();
        g.beginPath(); g.rect(x, y, cols * c, rows * c); g.clip();
        g.strokeStyle = ORANGE;
        g.lineWidth = c * 0.85;
        g.lineCap = 'butt';
        g.beginPath();
        g.moveTo(x - c, y + rows * c + c);
        g.lineTo(x - c + (cols * c + 2 * c) * cut, y + rows * c + c - (rows * c + 2 * c) * cut);
        g.stroke();
        g.restore();
      }
      return;
    }
    if (f.incoming) {
      const n = Math.floor(total * f.progress);
      g.fillStyle = BLUE;
      for (let i = 0; i < n; i++) {
        const row = rows - 1 - Math.floor(i / cols);
        g.fillRect(x + (i % cols) * c + 1, y + row * c + 1, c - 2, c - 2);
      }
      return;
    }
    const left = x + Math.floor((cols - 5) / 2) * c, topRow = y + Math.floor((rows - DELTA.length) / 2) * c;
    DELTA.forEach((line, r) => [...line].forEach((ch, i) => {
      if (ch === '.') return;
      g.fillStyle = ch === 'o' ? ORANGE : f.drop >= 0 ? RED : INK;
      g.fillRect(left + i * c + 0.5, topRow + r * c + 0.5, c - 1, c - 1);
    }));
  }

  function frame(g, x, y, w, h) {
    g.fillStyle = 'rgba(11, 11, 12, .13)';
    g.fillRect(x + 6, y + 6, w, h);
    g.fillStyle = '#fff';
    g.fillRect(x, y, w, h);
    g.strokeStyle = INK;
    g.lineWidth = 2;
    g.strokeRect(x + 1, y + 1, w - 2, h - 2);
  }

  function device(g, which, d, f) {
    const c = d.c;
    if (which === 'pc') {
      const x = d.cx - d.w / 2, body = d.rows * c;
      g.fillStyle = INK;
      g.fillRect(d.cx - 1.5 * c, d.top + body, 3 * c, c);
      g.fillRect(d.cx - 4 * c, d.top + body + c, 8 * c, c);
      frame(g, x, d.top, d.w, body);
      screen(g, x + c, d.top + c, d.cols - 2, d.rows - 2, c, f);
      g.fillStyle = ORANGE;
      g.fillRect(x + d.w - c - c / 2, d.top + body - c * 0.75, c / 2, c / 2);
    } else {
      const x = d.cx - d.w / 2;
      frame(g, x, d.top, d.w, d.h);
      g.fillStyle = INK;
      g.fillRect(d.cx - c, d.top + c * 0.4, 2 * c, c * 0.3);
      screen(g, x + c, d.top + c, d.cols - 2, d.rows - 2, c, f);
      g.fillStyle = ORANGE;
      g.fillRect(d.cx - c / 4, d.top + d.h - c * 0.75, c / 2, c / 2);
    }
  }

  function track(geo, x, W) {
    const lane = snap(geo.pc.cx + x * W);
    const length = Math.floor((geo.yb - geo.ya - 2 * CELL) / CELL) * CELL;
    const start = geo.ya + snap((geo.yb - geo.ya - length) / 2 + 0.1);
    return { lane, start: Math.min(start, geo.yb - length - 4), length };
  }

  /* Orthogonal leads from the lane to a port on each device. */
  function leads(g, geo, t, x, top, bottom, colour) {
    const portTop = Math.round(geo.pc.cx + clamp(x * 130, -3.5 * geo.c, 3.5 * geo.c));
    const portBottom = Math.round(geo.phone.cx + clamp(x * 70, -2 * geo.c, 2 * geo.c));
    g.fillStyle = colour;
    const line = (x0, y0, x1, y1) => g.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.max(2, Math.abs(x1 - x0) + 2), Math.max(2, Math.abs(y1 - y0) + 2));
    line(t.lane - 1, top - 2, portTop - 1, top - 2);
    line(portTop - 1, geo.ya, portTop - 1, top - 2);
    line(t.lane - 1, bottom, portBottom - 1, bottom);
    line(portBottom - 1, bottom, portBottom - 1, geo.yb - 2);
  }

  function rails(g, t, upto) {
    g.fillStyle = '#fff';
    g.fillRect(t.lane - 10, t.start, 20, upto);
    g.fillStyle = BLUE;
    g.fillRect(t.lane - 11, t.start, 1, upto);
    g.fillRect(t.lane + 10, t.start, 1, upto);
    for (let y = 0; y <= upto; y += CELL) {
      const major = y % 32 === 0;
      g.fillRect(t.lane - 11 - (major ? 5 : 2), t.start + y, major ? 5 : 2, 1);
      g.fillStyle = 'rgba(31, 75, 255, .28)';
      g.fillRect(t.lane - 10, t.start + y, 20, 1);
      g.fillStyle = BLUE;
    }
  }

  function face(g, t, size, colour) {
    const half = size / 2;
    g.fillStyle = 'rgba(11, 11, 12, .18)';
    g.fillRect(-half + 5, -half + 5, size, size);
    g.fillStyle = colour;
    g.fillRect(-half, -half, size, size);
    g.fillStyle = 'rgba(255, 255, 255, .16)';
    for (let i = 1; i < 5; i++) {
      g.fillRect(-half + (i * size) / 5, -half, 1, size);
      g.fillRect(-half, -half + (i * size) / 5, size, 1);
    }
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = colour;
    g.fillRect(-half + 3, -half + 9, size - 6, size - 15);
    g.fillStyle = '#fff';
    const u = size / 40;
    g.font = `600 ${8.5 * u}px ${FONT}`;
    g.letterSpacing = '1.5px';
    g.fillText(t.ext, 0.7, -8 * u, size - 4);
    g.letterSpacing = '0px';
    g.font = `700 ${15 * u}px ${FONT}`;
    g.fillText(percent(t.at), 0, 6 * u, size - 3);
  }

  function traveller(g, S, t) {
    const { geo, W } = S;
    const size = geo.block + CELL * (S.count <= 1 ? 2 : S.count === 2 ? 1 : 0);     // whole cells, never scaled
    const line = track(geo, t.x, W);
    const travel = line.length - size;
    const cells = (t.at * travel) / CELL;
    const whole = Math.floor(cells + 1e-6);
    // it rests on a square, then snaps to the next one: the step is earned by bytes, not by a clock
    const stepped = t.at >= 1 ? travel : (whole + smooth(clamp((cells - whole - 0.5) / 0.5))) * CELL;
    const down = t.dir === 'down';
    const y = down ? line.start + stepped : line.start + line.length - size - stepped;     // top of the block
    const dropping = t.end === 'drop';
    g.save();
    g.globalAlpha = t.born < 1 ? 0.3 + 0.7 * t.born : 1;
    if (dropping) g.globalAlpha = 1 - clamp(t.endT / B.DROP) ** 2;
    leads(g, geo, line, t.x, line.start, line.start + line.length, INK);
    rails(g, line, line.length);
    // the track fills black behind the block; a blue row marches toward it as fast as the bytes
    const filled = Math.floor((stepped + 2) / CELL);
    const march = Math.floor(t.run / CELL);
    for (let i = 0; i < filled; i++) {
      const rowY = down ? line.start + i * CELL : line.start + line.length - (i + 1) * CELL;
      const pulse = t.flow > 0 && (((i - march) % 5) + 5) % 5 === 0;
      g.fillStyle = dropping ? RED : pulse ? BLUE : INK;
      g.fillRect(line.lane - 8, rowY + 1, 7, 7);
      g.fillRect(line.lane + 1, rowY + 1, 7, 7);
    }
    if (dropping) {   // the block falls apart, cell by cell, once
      const random = seeded(t.seed);
      const piece = size / 5;
      for (let r = 0; r < 5; r++) {
        for (let c = 0; c < 5; c++) {
          const delay = random() * 0.3, drift = (random() - 0.5) * 40;
          const k = clamp((t.endT / B.DROP - delay) / (1 - delay));
          g.fillStyle = RED;
          g.fillRect(line.lane - size / 2 + c * piece + drift * k, y + r * piece + 130 * k * k, piece - 1, piece - 1);
        }
      }
    } else {
      let cx = line.lane, cy = y + size / 2, scale = 1;
      if (t.end === 'arrive') {
        const a = clamp(t.endT / B.ABSORB);
        const goal = down ? { x: geo.phone.cx, y: geo.phone.top + geo.phone.h / 2 } : { x: geo.pc.cx, y: geo.pc.top + (geo.pc.rows * geo.c) / 2 };
        const stepsX = Math.round((easeOut(a) * (goal.x - cx)) / CELL) * CELL, stepsY = Math.round((easeOut(a) * (goal.y - cy)) / CELL) * CELL;
        cx += stepsX; cy += stepsY; scale *= 1 - 0.6 * a;
        g.globalAlpha = 1 - a ** 3;
      }
      g.translate(cx, cy);
      g.scale(scale, scale);
      face(g, t, size, INK);
      // the one orange diagonal rides the leading corner while data really arrives
      if (t.flow > 0) {
        const lead = down ? size / 2 : -size / 2, in_ = down ? -11 : 11;
        g.fillStyle = ORANGE;
        g.beginPath(); g.moveTo(size / 2, lead); g.lineTo(size / 2 - 11, lead); g.lineTo(size / 2, lead + in_); g.closePath(); g.fill();
      }
    }
    g.restore();
  }

  function draw(g, S) {
    const { geo, fx, W } = S;
    if (!S.travellers.length) {
      for (const x of [-0.17, 0.17]) {
        const line = track(geo, x, W);
        const grown = Math.floor((line.length * easeOut(S.link)) / CELL) * CELL;    // ruled upward on connection
        if (grown <= 0) continue;
        const from = { lane: line.lane, start: line.start + line.length - grown, length: grown };
        rails(g, from, grown);
        if (S.link >= 1) leads(g, geo, line, x, line.start, line.start + line.length, BLUE);
      }
    }
    for (const t of S.travellers) if (t.end !== 'arrive') traveller(g, S, t);
    device(g, 'pc', geo.pc, fx.pc);
    device(g, 'phone', geo.phone, fx.phone);
    for (const t of S.travellers) if (t.end === 'arrive') traveller(g, S, t);
    // the registration frame snaps outward around the receiver, once
    for (const [which, d, height] of [['pc', geo.pc, geo.pc.rows * geo.c], ['phone', geo.phone, geo.phone.h]]) {
      const seconds = fx[which].arrive;
      if (seconds < 0) continue;
      const k = clamp(seconds / B.ARRIVE);
      const out = Math.round(easeOut(clamp(k * 1.7)) * 2) * CELL + 6;
      g.globalAlpha = 1 - clamp((k - 0.6) / 0.4);
      g.fillStyle = ORANGE;
      const x0 = d.cx - d.w / 2 - out, x1 = d.cx + d.w / 2 + out, y0 = d.top - out, y1 = d.top + height + out;
      for (const [x, y, sx, sy] of [[x0, y0, 1, 1], [x1, y0, -1, 1], [x0, y1, 1, -1], [x1, y1, -1, -1]]) {
        g.fillRect(x, y, 14 * sx, 3 * sy);
        g.fillRect(x, y, 3 * sx, 14 * sy);
      }
      g.globalAlpha = 1;
    }
  }

  function badge(g, S, text) {
    const x = snap(S.W - 40), y = snap((S.geo.ya + S.geo.yb) / 2 - 12);
    g.fillStyle = INK;
    g.fillRect(x, y, 32, 24);
    g.fillStyle = '#fff';
    g.font = `700 13px ${FONT}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, x + 16, y + 13);
  }

  function portrait(g, W, H) {
    const c = Math.floor(H / 13);
    const phone = { cx: Math.round(W / 2), cols: 7, rows: 12, c, w: 7 * c, h: 12 * c, top: Math.round((H - 12 * c) / 2) };
    g.fillStyle = MUTED;
    for (const side of [-1, 1]) {
      const x = phone.cx + side * (phone.w / 2 + 2 * c);
      g.fillRect(x, phone.top, 1, phone.h);
      g.fillRect(x - 4, phone.top, 9, 1);
      g.fillRect(x - 4, phone.top + phone.h - 1, 9, 1);
    }
    device(g, 'phone', phone, { incoming: 0, outgoing: 0, landed: false, arrive: -1, drop: -1 });
  }

  B.scenes.grid = {
    spread: [[0], [-0.17, 0.17], [-0.26, 0, 0.26], [-0.33, -0.11, 0.11, 0.33]],
    layout, background, draw, badge, portrait,
  };
})();

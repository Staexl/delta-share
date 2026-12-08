/* QR Code encoder for Delta Share: byte mode, error correction level M, versions 1 to 10 (up to 213 bytes).
   Written from ISO/IEC 18004. tests\test_qr.mjs reads the matrix back with a separate decoder. */
(function (root) {
  'use strict';

  // Per version (level M): EC codewords per block, then pairs of [block count, data codewords per block].
  const BLOCKS = [null,
    [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]],
    [16, [4, 27]], [18, [4, 31]], [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]], [26, [4, 43], [1, 44]]];
  const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

  // GF(256) with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1.
  const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) {
    EXP[i] = EXP[i + 255] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 256) x ^= 0x11d;
  }
  const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

  /* Reed-Solomon remainder of `data` for `length` check codewords. */
  function reedSolomon(data, length) {
    let generator = [1];
    for (let i = 0; i < length; i++) {
      const next = new Array(generator.length + 1).fill(0);
      generator.forEach((c, j) => { next[j] ^= c; next[j + 1] ^= mul(c, EXP[i]); });
      generator = next;
    }
    const remainder = new Array(length).fill(0);
    for (const byte of data) {
      const factor = byte ^ remainder.shift();
      remainder.push(0);
      for (let i = 0; i < length; i++) remainder[i] ^= mul(generator[i + 1], factor);
    }
    return remainder;
  }

  const dataCapacity = (version) => BLOCKS[version].slice(1).reduce((n, [count, size]) => n + count * size, 0);

  function codewords(bytes, version) {
    const bits = [];
    const put = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
    put(4, 4);                                   // byte mode
    put(bytes.length, version < 10 ? 8 : 16);
    for (const b of bytes) put(b, 8);
    const room = dataCapacity(version) * 8;
    put(0, Math.min(4, room - bits.length));     // terminator
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((v, bit) => (v << 1) | bit, 0));
    for (let pad = 0xec; data.length < room / 8; pad ^= 0xec ^ 0x11) data.push(pad);

    const [ecLength, ...groups] = BLOCKS[version];
    const blocks = [];
    let at = 0;
    for (const [count, size] of groups) {
      for (let i = 0; i < count; i++, at += size) {
        const part = data.slice(at, at + size);
        blocks.push({ data: part, ec: reedSolomon(part, ecLength) });
      }
    }
    const out = [];
    const longest = Math.max(...blocks.map((b) => b.data.length));
    for (let i = 0; i < longest; i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]);
    for (let i = 0; i < ecLength; i++) for (const b of blocks) out.push(b.ec[i]);
    return out;
  }

  const MASKS = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];

  function bch(value, generator, checkBits) {
    let r = value;
    for (let i = 0; i < checkBits; i++) r = (r << 1) ^ ((r >>> (checkBits - 1)) * generator);
    return (value << checkBits) | r;
  }
  const formatBits = (mask) => bch(mask /* level M is 00 */, 0x537, 10) ^ 0x5412;
  const versionBits = (version) => bch(version, 0x1f25, 12);

  function penalty(m) {
    const n = m.length;
    let score = 0, dark = 0;
    const line = (get) => {
      let run = 0, previous = -1, history = '';
      for (let i = 0; i < n; i++) {
        const v = get(i);
        history += v;
        if (v === previous) run++; else { run = 1; previous = v; }
        if (run === 5) score += 3; else if (run > 5) score += 1;
      }
      const padded = '0000' + history + '0000';
      for (let i = 0; i + 11 <= padded.length; i++) {
        const window = padded.substr(i, 11);
        if (window === '10111010000' || window === '00001011101') score += 40;
      }
    };
    for (let i = 0; i < n; i++) { line((x) => m[i][x]); line((y) => m[y][i]); }
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        dark += m[y][x];
        if (x + 1 < n && y + 1 < n && m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) score += 3;
      }
    }
    return score + Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
  }

  /* Returns {version, mask, size, modules}: modules[y][x] is 1 for dark. No quiet zone. */
  function encode(text, forcedMask) {
    const bytes = new TextEncoder().encode(text);
    let version = 1;
    while (version <= 10 && 4 + (version < 10 ? 8 : 16) + bytes.length * 8 > dataCapacity(version) * 8) version++;
    if (version > 10) throw new Error('Text is too long for the QR code');

    const size = 17 + version * 4;
    const grid = () => Array.from({ length: size }, () => new Uint8Array(size));
    const modules = grid(), fixed = grid();
    const set = (x, y, dark) => { modules[y][x] = dark ? 1 : 0; fixed[y][x] = 1; };

    for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const x = cx + dx, y = cy + dy, ring = Math.max(Math.abs(dx), Math.abs(dy));
          if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, ring !== 2 && ring !== 4);
        }
      }
    }
    const centres = ALIGN[version], last = centres.length - 1;
    centres.forEach((cy, i) => centres.forEach((cx, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));

    const drawFormat = (mask) => {
      const bits = formatBits(mask), bit = (i) => (bits >>> i) & 1;
      for (let i = 0; i <= 5; i++) set(8, i, bit(i));
      set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
      for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
      for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
      for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
      set(8, size - 8, 1);
    };
    drawFormat(0);   // reserves the area
    if (version >= 7) {
      const bits = versionBits(version);
      for (let i = 0; i < 18; i++) {
        const a = size - 11 + (i % 3), b = Math.floor(i / 3), v = (bits >>> i) & 1;
        set(a, b, v); set(b, a, v);
      }
    }

    const data = codewords(bytes, version);
    let index = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < size; step++) {
        for (let side = 0; side < 2; side++) {
          const x = right - side, y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
          if (fixed[y][x] || index >= data.length * 8) continue;
          modules[y][x] = (data[index >>> 3] >>> (7 - (index & 7))) & 1;
          index++;
        }
      }
    }

    const applyMask = (mask) => {
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y][x] && MASKS[mask](x, y)) modules[y][x] ^= 1;
    };
    let best = forcedMask;
    if (best === undefined) {
      let lowest = Infinity;
      for (let mask = 0; mask < 8; mask++) {
        applyMask(mask); drawFormat(mask);
        const score = penalty(modules);
        if (score < lowest) { lowest = score; best = mask; }
        applyMask(mask);   // XOR again undoes it
      }
    }
    applyMask(best);
    drawFormat(best);
    return { version, mask: best, size, modules };
  }

  root.DeltaQR = { encode, reedSolomon, formatBits, versionBits };
})(typeof globalThis !== 'undefined' ? globalThis : this);

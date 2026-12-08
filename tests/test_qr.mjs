// Reads the module matrix made by ui\qr.js back with a decoder written separately from the encoder:
// own function-pattern map, own GF(256) arithmetic, own tables checked against the module count.
//   node tests/test_qr.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const context = { TextEncoder };
context.globalThis = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(here, '..', 'ui', 'qr.js'), 'utf8'), context);
const QR = context.DeltaQR;

let checks = 0;
function check(condition, what) {
  checks++;
  if (!condition) throw new Error(`FAILED: ${what}`);
}

// ---- constants straight from the standard's tables ----
const FORMAT_M = ['101010000010010', '101000100100101', '101111001111100', '101101101001011',
  '100010111111001', '100000011001110', '100111110010111', '100101010100000'];
const VERSION_INFO = { 7: 0x07c94, 8: 0x085bc, 9: 0x09a99, 10: 0x0a4d3 };
const TOTAL_CODEWORDS = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const EC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCK_COUNT = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const CAPACITY_BYTES = [0, 14, 26, 42, 62, 84, 106, 122, 152, 180, 213];

// ---- GF(256) by shift-and-add, no log tables ----
function gfMultiply(a, b) {
  let product = 0;
  while (b) {
    if (b & 1) product ^= a;
    a = a & 0x80 ? ((a << 1) ^ 0x11d) & 0xff : a << 1;
    b >>= 1;
  }
  return product;
}
function syndromesZero(block, ecLength) {
  let root = 1;
  for (let i = 0; i < ecLength; i++) {
    let value = 0;
    for (const byte of block) value = gfMultiply(value, root) ^ byte;   // Horner
    if (value !== 0) return false;
    root = gfMultiply(root, 2);
  }
  return true;
}

function reserved(version, size) {
  const map = Array.from({ length: size }, () => new Array(size).fill(false));
  const block = (x0, y0, w, h) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) map[y][x] = true; };
  block(0, 0, 9, 9); block(size - 8, 0, 8, 9); block(0, size - 8, 9, 8);   // finders, separators, format
  block(6, 0, 1, size); block(0, 6, size, 1);                              // timing
  if (version >= 2) {
    const count = Math.floor(version / 7) + 2;
    const stepSize = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
    const centres = [6];
    for (let p = size - 7; centres.length < count; p -= stepSize) centres.splice(1, 0, p);
    for (const cy of centres) for (const cx of centres) {
      const corner = (cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cy === 6 && cx === size - 7);
      if (!corner) block(cx - 2, cy - 2, 5, 5);
    }
  }
  if (version >= 7) { block(size - 11, 0, 3, 6); block(0, size - 11, 6, 3); }
  return map;
}

function decode(modules) {
  const size = modules.length, version = (size - 17) / 4;
  check(Number.isInteger(version) && version >= 1 && version <= 10, 'size is a version size');
  const at = (x, y) => modules[y][x];

  // finder patterns and separators
  const finder = ['11111110', '10000010', '10111010', '10111010', '10111010', '10000010', '11111110', '00000000'];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    check(at(x, y) === +finder[y][x], 'finder top left');
    check(at(size - 1 - x, y) === +finder[y][x], 'finder top right');
    check(at(x, size - 1 - y) === +finder[y][x], 'finder bottom left');
  }
  for (let i = 8; i < size - 8; i++) check(at(i, 6) === +(i % 2 === 0) && at(6, i) === +(i % 2 === 0), 'timing pattern');
  check(at(8, size - 8) === 1, 'dark module');

  // format information, both copies, listed most significant bit first
  const first = [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]];
  const second = [];
  for (let y = size - 1; y >= size - 7; y--) second.push([8, y]);
  for (let x = size - 8; x < size; x++) second.push([x, 8]);
  const read = (list) => list.map(([x, y]) => at(x, y)).join('');
  check(read(first) === read(second), 'format copies agree');
  const mask = FORMAT_M.indexOf(read(first));
  check(mask >= 0, `format is a valid level M word (${read(first)})`);

  if (version >= 7) {
    let a = 0, b = 0;
    for (let i = 17; i >= 0; i--) {
      const minor = size - 11 + (i % 3), major = Math.floor(i / 3);
      a = a * 2 + at(minor, major);
      b = b * 2 + at(major, minor);
    }
    check(a === VERSION_INFO[version] && b === VERSION_INFO[version], 'version information');
  }

  const flips = (x, y) => {
    const i = y, j = x;   // the standard's row, column
    switch (mask) {
      case 0: return (i + j) % 2 === 0;
      case 1: return i % 2 === 0;
      case 2: return j % 3 === 0;
      case 3: return (i + j) % 3 === 0;
      case 4: return ((i >> 1) + ((j / 3) | 0)) % 2 === 0;
      case 5: return ((i * j) % 2) + ((i * j) % 3) === 0;
      case 6: return (((i * j) % 2) + ((i * j) % 3)) % 2 === 0;
      default: return (((i + j) % 2) + ((i * j) % 3)) % 2 === 0;
    }
  };

  const used = reserved(version, size);
  const bits = [];
  let upward = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let k = 0; k < size; k++) {
      const y = upward ? size - 1 - k : k;
      for (const x of [right, right - 1]) if (!used[y][x]) bits.push(at(x, y) ^ +flips(x, y));
    }
    upward = !upward;
  }
  const total = Math.floor(bits.length / 8);
  check(total === TOTAL_CODEWORDS[version], `codeword count for version ${version}`);
  const stream = [];
  for (let i = 0; i < total; i++) stream.push(parseInt(bits.slice(i * 8, i * 8 + 8).join(''), 2));

  const blocks = BLOCK_COUNT[version], ec = EC_PER_BLOCK[version];
  const dataTotal = total - blocks * ec;
  const shortLength = Math.floor(dataTotal / blocks), longBlocks = dataTotal % blocks;
  const parts = Array.from({ length: blocks }, () => []);
  const lengths = parts.map((_, b) => shortLength + (b >= blocks - longBlocks ? 1 : 0));
  let p = 0;
  for (let i = 0; i <= shortLength; i++) for (let b = 0; b < blocks; b++) if (i < lengths[b]) parts[b].push(stream[p++]);
  const checkwords = parts.map(() => []);
  for (let i = 0; i < ec; i++) for (let b = 0; b < blocks; b++) checkwords[b].push(stream[p++]);
  parts.forEach((data, b) => check(syndromesZero(data.concat(checkwords[b]), ec), `Reed-Solomon syndromes of block ${b}`));

  const payload = parts.flat().map((v) => v.toString(2).padStart(8, '0')).join('');
  check(payload.slice(0, 4) === '0100', 'byte mode');
  const countBits = version < 10 ? 8 : 16;
  const length = parseInt(payload.slice(4, 4 + countBits), 2);
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = parseInt(payload.substr(4 + countBits + i * 8, 8), 2);
  return { text: new TextDecoder().decode(out), version, mask };
}

// ---- known vectors ----
const hello = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
check(Array.from(QR.reedSolomon(hello, 10)).join() === '196,35,39,119,235,215,231,226,93,23', 'published Reed-Solomon example (1-M)');
for (let m = 0; m < 8; m++) check(QR.formatBits(m).toString(2).padStart(15, '0') === FORMAT_M[m], `format word for mask ${m}`);
for (const v of [7, 8, 9, 10]) check(QR.versionBits(v) === VERSION_INFO[v], `version word ${v}`);

// ---- round trips ----
const key = '0123456789abcdef0123456789abcdef';
const texts = [
  `http://127.0.0.1:5000/#k=${key}`,
  `http://192.168.1.20:51234/#k=${key}`,
  `http://10.0.0.2:80/#k=ffffffffffffffffffffffffffffffff`,
  `http://172.31.255.254:65535/#k=${key}`,
  `http://192.168.100.100:65535/#k=9f86d081884c7d659a2feaa0c55ad015`,
  'https://example.com/%D9%85?q=1&r=2', 'Delta: مرحبا', 'a',
];
for (let v = 1; v <= 10; v++) { texts.push('x'.repeat(CAPACITY_BYTES[v])); texts.push('y'.repeat(CAPACITY_BYTES[v - 1] + 1)); }
for (const text of texts) {
  const code = QR.encode(text);
  const result = decode(code.modules);
  check(result.text === text, `round trip of ${text.slice(0, 40)}`);
  check(result.mask === code.mask && result.version === code.version, 'reported mask and version');
}
for (let m = 0; m < 8; m++) {
  const result = decode(QR.encode(texts[1], m).modules);
  check(result.mask === m && result.text === texts[1], `forced mask ${m}`);
}
for (let v = 1; v <= 10; v++) check(QR.encode('z'.repeat(CAPACITY_BYTES[v])).version === v, `capacity picks version ${v}`);
let refused = false;
try { QR.encode('z'.repeat(214)); } catch { refused = true; }
check(refused, 'too long text is refused');

{
  const damaged = QR.encode(texts[1]).modules.map((row) => Array.from(row));
  damaged[damaged.length - 1][damaged.length - 1] ^= 1;   // first data module
  let caught = false;
  try { decode(damaged); } catch (error) { caught = /syndromes/.test(error.message); }
  check(caught, 'the decoder notices one wrong module');
}

console.log(`ok: ${texts.length} texts, 8 masks, versions 1-10, ${checks} checks`);

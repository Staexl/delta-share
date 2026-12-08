// The real server with the real phone page, driven in headless Edge (no window). Loopback only.
//   node tests\e2e.mjs
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = path.join(root, 'tests', 'runs', 'e2e');
fs.rmSync(run, { recursive: true, force: true });
const save = path.join(run, 'save'), mine = path.join(run, 'mine'), got = path.join(run, 'downloads');
for (const d of [save, mine, got]) fs.mkdirSync(d, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) failures += 1; };
const until = async (test, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await test(); if (v) return v; await sleep(150); } return null; };

// ---- the server
const server = spawn(path.join(root, 'build', 'share-cli.exe'), ['--dir', save, '--web', path.join(root, 'phone'), '--bind', '127.0.0.1', '--auto-allow'], { windowsHide: true });
const lines = [];
let rest = '';
server.stdout.setEncoding('utf8');
server.stdout.on('data', (d) => { rest += d; const parts = rest.split(/\r?\n/); rest = parts.pop(); lines.push(...parts); });
const url = await until(() => lines.find((l) => l.startsWith('URL '))?.slice(4));
check(!!url, 'server started');

// ---- the browser
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const profile = path.join(run, 'edge');
const edge = spawn(EDGE, ['--headless=new', '--disable-gpu', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore', windowsHide: true });
const wsUrl = await until(async () => {
  try {
    const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
    return (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl;
  } catch { return null; }
}, 20000);
const ws = new WebSocket(wsUrl);
await new Promise((r) => { ws.onopen = r; });
let next = 0;
const waiting = new Map(), problems = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); return; }
  if (d.method === 'Runtime.exceptionThrown') problems.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
  if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error' && !/favicon/.test(d.params.entry.url || '')) problems.push(`${d.params.entry.text} ${d.params.entry.url || ''}`);
};
const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const id = ++next;
  waiting.set(id, (d) => (d.error ? rej(new Error(`${method}: ${d.error.message}`)) : res(d.result)));
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);
await S('Page.enable'); await S('Runtime.enable'); await S('Log.enable'); await S('DOM.enable');
await S('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await S('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Mobile Safari/537.36' });
await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: got });
const js = async (expression) => (await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })).result.value;
const shot = async (name) => fs.writeFileSync(path.join(run, name + '.png'), Buffer.from((await S('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

// ---- connect
await S('Page.navigate', { url });
check(await until(() => js(`/Connected to/.test(document.getElementById('statusText')?.textContent || '')`)), 'the phone page connects with the scanned key');
check(await js(`!location.hash.includes('k=')`), 'the key leaves the address bar');

// ---- the page follows the PC's theme
const wears = (theme, caption) => js(`document.documentElement.dataset.theme === '${theme}' && document.querySelector('meta[name="theme-color"]').content === '${caption}' && sessionStorage.getItem('delta-theme') === '${theme}'`);
check(await until(() => wears('midnight', '#071426'), 4000), 'theme: midnight by default');
for (const [theme, caption] of [['grid', '#ffffff'], ['ocean', '#18111d'], ['caramella', '#ffe2f7']]) {
  server.stdin.write(`theme ${theme}
`);
  check(await until(() => wears(theme, caption), 6000), `theme: the page follows the PC to ${theme}, with its caption colour`);
}
// what the stage said, however briefly (a loopback transfer is over in a moment)
await js(`(() => { window.__stage = []; const box = document.getElementById('bridge'); const note = () => { const line = (box.classList.contains('open') ? 'open ' : 'shut ') + document.getElementById('bridgeTag').textContent + ' ' + document.getElementById('bridgeName').textContent; if (window.__stage.at(-1) !== line) window.__stage.push(line); }; new MutationObserver(note).observe(box, { subtree: true, childList: true, characterData: true, attributes: true }); })()`);
const stageSaid = (pattern) => js(`window.__stage.some((line) => ${pattern}.test(line))`);
check(await js(`!document.getElementById('bridge').classList.contains('open')`), 'the bridge is folded away while nothing travels');

// ---- phone to PC
const files = [['photo big.bin', 3 * 1024 * 1024 + 7], ['ملف تجربة Δ.txt', 1234], ['empty.log', 0]].map(([name, size]) => {
  const file = path.join(mine, name);
  fs.writeFileSync(file, crypto.randomBytes(size));
  return { name, file };
});
const { root: doc } = await S('DOM.getDocument');
const { nodeId } = await S('DOM.querySelector', { nodeId: doc.nodeId, selector: '#fileInput' });
await S('DOM.setFileInputFiles', { nodeId, files: files.map((f) => f.file) });
for (const f of files) {
  const arrived = await until(() => { const p = path.join(save, f.name); return fs.existsSync(p) && sha(p) === sha(f.file); }, 30000);
  check(!!arrived, `phone to PC: ${f.name} arrives byte-exact`);
}
check(await until(() => stageSaid('/^open To PC /'), 4000), 'the bridge opens for an upload');
check(await until(() => stageSaid('/^open Sent /'), 8000), 'the bridge shows the arrival');
await shot('sent');
check(await until(() => js(`!document.getElementById('bridge').classList.contains('open')`), 12000), 'the bridge folds away afterwards');

// ---- PC to phone
const offered = path.join(mine, 'from the pc.bin');
fs.writeFileSync(offered, crypto.randomBytes(2 * 1024 * 1024 + 3));
server.stdin.write(`offer ${offered}\n`);
await js(`document.getElementById('tab-from').click()`);
check(await until(() => js(`!!document.querySelector('#offers button.save')`)), 'an offered file shows up on the phone');
await js(`document.querySelector('#offers button.save').click()`);
const saved = await until(() => { const p = path.join(got, 'from the pc.bin'); return fs.existsSync(p) && sha(p) === sha(offered); }, 30000);
check(!!saved, 'PC to phone: Save downloads it byte-exact');
check(await until(() => stageSaid('/^open To phone from the pc/'), 4000), 'a download travels across the bridge');
check(await until(() => stageSaid('/^open Received from the pc/'), 8000), 'and is shown arriving once the PC reports it fully sent');
await shot('from-pc');

// ---- text both ways
await js(`document.getElementById('tab-text').click()`);
server.stdin.write('say hello from the PC https://example.com/page <b>not bold</b>\n');
check(await until(() => js(`document.getElementById('messages').textContent.includes('hello from the PC')`)), 'a message from the PC arrives');
check(await js(`!!document.querySelector('#messages a[href="https://example.com/page"]') && !document.querySelector('#messages b')`), 'the link is tappable and markup stays text');
await js(`(() => { const d = document.getElementById('draft'); d.value = 'hello from the phone'; d.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('send').click(); })()`);
check(await until(() => lines.some((l) => l.includes('"event":"message"') && l.includes('hello from the phone'))), 'a message from the phone reaches the PC');
await shot('text');

// ---- the PC hangs up
server.stdin.write('disconnect\n');
check(await until(() => js(`!/Connected to/.test(document.body.innerText)`)), 'disconnect on the PC is seen by the phone');
await shot('disconnected');

check(problems.length === 0, `no page errors ${problems.length ? JSON.stringify(problems.slice(0, 4)) : ''}`);
server.stdin.write('quit\n');
await sleep(400);
server.kill();
edge.kill();
console.log(failures ? `FAILED ${failures}` : 'all passed');
process.exit(failures ? 1 : 0);

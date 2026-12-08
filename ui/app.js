/* The PC window. The host (src\host.c) owns the engine; this page only shows its state and sends requests.
   Everything that came from the phone (names, file names, text) is set with textContent, never as markup. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  let bridge = window.chrome && window.chrome.webview;
  let info = { ready: false, error: '', delta: false };
  let share = null;
  let primed = false;
  const THEMES = [['midnight', 'Midnight'], ['caramella', 'Caramella'], ['grid', 'Grid'], ['ocean', 'Ocean Drive']];
  let theme = document.documentElement.dataset.theme;
  let stage = null;              // the bridge in the left column (bridge.js)
  const uploads = new Map();     // id -> live facts the snapshot does not carry (interrupted, speed)
  const downloads = new Map();   // offer id -> {state, done, size, samples}
  const rows = { received: new Map(), offered: new Map(), messages: new Map() };

  const post = (cmd, extra) => bridge.postMessage(Object.assign({ cmd }, extra));

  /* ---------- formatting ---------- */
  function bytes(n) {
    if (n < 1000) return `${n} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 999.5 && i < units.length - 1);
    return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
  }
  function track(live, done) {
    const now = performance.now();
    live.samples = (live.samples || []).filter((s) => now - s[0] < 2500 && s[1] <= done);
    live.samples.push([now, done]);
  }
  function speed(live) {
    const s = live && live.samples;
    if (!s || s.length < 2) return '';
    const last = s[s.length - 1];
    if (performance.now() - last[0] > 3000) return '';   // nothing arrived lately: claim no speed
    const rate = ((last[1] - s[0][1]) * 1000) / (last[0] - s[0][0] || 1);
    return rate > 0 ? `${bytes(Math.round(rate))}/s` : '';
  }
  const percent = (done, size) => (size ? Math.min(100, (done * 100) / size) : 100);
  const extension = (name) => {
    const dot = name.lastIndexOf('.');
    return dot > 0 && name.length - dot <= 5 ? name.slice(dot + 1) : 'file';
  };

  /* The same rule as the host: exactly one http or https address in the message. */
  function linkIn(text) {
    const found = text.split(/\s+/).filter((t) => /^https?:\/\/./i.test(t));
    if (found.length !== 1) return '';
    // eslint-disable-next-line no-control-regex
    return found[0].length <= 8000 && !/["\u0000- \u007f-\u009f]/.test(found[0]) ? found[0] : '';
  }

  /* ---------- theme ---------- */
  const themeIndex = (id) => THEMES.findIndex(([name]) => name === id);
  function applyTheme(id) {
    const index = themeIndex(id);
    if (index < 0) return;
    theme = id;
    document.documentElement.dataset.theme = id;
    const label = THEMES[index][1], next = THEMES[(index + 1) % THEMES.length][1];
    $('themeName').textContent = label;
    $('themeButton').title = `Theme: ${label}. Next: ${next}`;
    $('themeButton').setAttribute('aria-label', `Theme: ${label}. Change to ${next}`);
    stage.setTheme(id);
    stage.portrait($('askArt'));
  }

  /* ---------- the line under the bridge. File names come from the phone: text only, never markup. ---------- */
  function stageLine(status) {
    const node = $('stageLine');
    const speedText = status.rate > 0 ? ` · ${bytes(status.rate)}/s` : '';
    let text, tone = '';
    if (status.count) {
      const way = status.up === status.count ? 'to this PC' : status.up === 0 ? 'to the phone' : 'on the way';
      text = status.count === 1 ? `One file ${way}${speedText}` : `${status.count} files ${way}${speedText}`;
      if (status.overflow) text += ` · ${status.overflow} queued`;
    } else if (status.arrived) {
      text = status.arrived.to === 'pc' ? 'Landed on this PC' : 'Landed on the phone';
      tone = 'good';
    } else text = 'Send from the phone, or drop files here';
    node.textContent = text;
    node.title = status.name;
    node.dataset.tone = tone;
  }

  /* ---------- keyed lists: keep rows between renders so only new ones animate ---------- */
  function sync(list, cache, items, key, make, update) {
    const wanted = new Set(items.map(key));
    for (const [id, node] of cache) if (!wanted.has(id)) { node.remove(); cache.delete(id); }
    items.forEach((item, index) => {
      const id = key(item);
      let node = cache.get(id);
      if (!node) {
        node = make(item);
        cache.set(id, node);
        if (primed) node.classList.add('enter');
      }
      update(node, item);
      if (list.children[index] !== node) list.insertBefore(node, list.children[index] || null);
    });
  }

  const ICONS = {
    folder: 'M3 7.5A2 2 0 0 1 5 5.5h4l2 2.2h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
    remove: 'M7 7l10 10M17 7 7 17',
  };
  function iconButton(icon, label, onClick) {
    const button = el('button', 'btn act');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[icon]);
    svg.append(path);
    button.append(svg);
    button.addEventListener('click', onClick);
    return button;
  }

  function fileRow(name, action) {
    const row = el('li', 'row');
    const body = el('div');
    const title = el('p', 'name', name);
    const meta = el('p', 'meta');
    const bar = el('div', 'bar');
    bar.append(el('i'));
    body.append(title, meta, bar);
    row.append(el('span', 'kind', extension(name)), body, action);
    row.parts = { title, meta, bar, fill: bar.firstChild, action };
    return row;
  }

  function fill(row, { meta, progress, tone }) {
    const p = row.parts;
    p.meta.textContent = meta;
    p.bar.hidden = progress === undefined;
    if (progress !== undefined) p.fill.style.width = `${progress}%`;
    row.dataset.tone = tone || '';
  }

  /* ---------- rendering ---------- */
  const connected = () => !!(share && share.device && share.device.state === 'allowed');

  function renderReceived() {
    const items = (share.uploads || []).slice().sort((a, b) => b.id - a.id);
    sync($('received'), rows.received, items, (u) => u.id, (u) => {
      const button = iconButton('folder', 'Show in folder', () => post('reveal', { id: u.id }));
      return fileRow(u.name, button);
    }, (row, u) => {
      const live = uploads.get(u.id) || {};
      const done = u.state === 'done';
      const name = done && u.savedAs ? u.savedAs.split('\\').pop() : u.name;
      row.parts.title.textContent = name;
      row.parts.title.title = name;
      row.parts.action.hidden = !done;
      if (done) return fill(row, { meta: `${bytes(u.size)} · Saved`, tone: 'good' });
      const amount = `${bytes(u.done)} of ${bytes(u.size)}`;
      if (!connected() || live.interrupted) {
        return fill(row, { meta: `Paused at ${amount}`, progress: percent(u.done, u.size), tone: 'warn' });
      }
      const rate = speed(live);
      fill(row, { meta: rate ? `${amount} · ${rate}` : amount, progress: percent(u.done, u.size) });
    });
    $('receivedEmpty').hidden = items.length > 0;
    $('received').hidden = !items.length;
  }

  function renderOffered() {
    const items = share.offers || [];
    sync($('offered'), rows.offered, items, (o) => o.id, (o) => {
      const row = fileRow(o.name, iconButton('remove', 'Stop offering this file', () => post('remove', { id: o.id })));
      row.parts.title.title = o.path || o.name;
      return row;
    }, (row, o) => {
      const live = downloads.get(o.id);
      if (live && live.state === 'done') return fill(row, { meta: `${bytes(o.size)} · Sent`, tone: 'good' });
      if (live && live.state === 'active' && connected()) {
        const rate = speed(live);
        const amount = `${Math.floor(percent(live.done, live.size))}% of ${bytes(live.size)}`;
        return fill(row, { meta: rate ? `${amount} · ${rate}` : amount, progress: percent(live.done, live.size) });
      }
      if (live && live.state !== 'done') return fill(row, { meta: `${bytes(o.size)} · Stopped, the phone can save it again`, tone: 'warn' });
      fill(row, { meta: bytes(o.size) });
    });
    $('offeredEmpty').hidden = items.length > 0;
    $('offered').hidden = !items.length;
  }

  function renderMessages() {
    const items = share.messages || [];
    const scroller = $('chatScroll');
    const known = rows.messages.size;
    const last = items.length ? items[items.length - 1].id : 0;
    const arrived = items.length && !rows.messages.has(`${last}:${items[items.length - 1].time}`);
    sync($('messages'), rows.messages, items, (m) => `${m.id}:${m.time}`, (m) => {
      const node = el('li', 'msg');
      node.dataset.from = m.from;
      const bubble = el('p', 'bubble', m.text);
      bubble.dir = 'auto';
      const foot = el('div', 'msg-foot');
      const time = el('time', '', new Date(m.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      const copy = el('button', 'btn btn-quiet', 'Copy');
      copy.type = 'button';
      copy.addEventListener('click', () => {
        post('copy', { text: m.text });
        copy.textContent = 'Copied';
        setTimeout(() => { copy.textContent = 'Copy'; }, 1400);
      });
      foot.append(time, copy);
      if (m.from === 'phone' && linkIn(m.text)) {
        const get = el('button', 'btn btn-quiet get', 'Download with Delta');
        get.type = 'button';
        get.title = linkIn(m.text);
        get.addEventListener('click', () => post('download', { id: m.id }));
        foot.append(get);
        node.get = get;
      }
      node.append(bubble, foot);
      return node;
    }, (node) => { if (node.get) node.get.hidden = !info.delta; });
    $('messagesEmpty').hidden = items.length > 0;
    if (arrived || !known) scroller.scrollTop = scroller.scrollHeight;
  }

  let qrFor = '';
  function drawQr(url) {
    if (url === qrFor) return;
    qrFor = url;
    const code = window.DeltaQR.encode(url);
    const quiet = 4;
    let d = '';
    for (let y = 0; y < code.size; y++) {
      for (let x = 0; x < code.size; x++) {
        if (!code.modules[y][x]) continue;
        let run = 1;
        while (x + run < code.size && code.modules[y][x + run]) run++;
        d += `M${x + quiet} ${y + quiet}h${run}v1h-${run}z`;
        x += run - 1;
      }
    }
    const svg = $('qr');
    svg.setAttribute('viewBox', `0 0 ${code.size + quiet * 2} ${code.size + quiet * 2}`);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.replaceChildren(path);
    const [page, key] = url.split('#');
    $('address').replaceChildren(el('span', '', page), el('span', '', key ? `#${key}` : ''));
  }

  function render() {
    const ready = info.ready && share;
    const device = ready ? share.device : null;
    const phase = !ready ? (info.error ? 'offline' : 'starting') : !device ? 'waiting' : device.state === 'allowed' ? 'connected' : 'pending';
    document.body.dataset.phase = phase;
    if (info.theme && info.theme !== theme) applyTheme(info.theme);
    $('main').hidden = !ready;
    $('offline').hidden = phase !== 'offline';
    $('pcName').hidden = !ready;
    $('statusText').textContent = {
      starting: 'Starting', offline: 'Not sharing', waiting: 'Waiting for a phone', pending: 'A phone is asking', connected: 'Phone connected',
    }[phase];
    if (phase === 'offline') {
      const network = info.error === 'network';
      $('offlineTitle').textContent = network ? 'Connect this PC to Wi-Fi' : 'Sharing could not start';
      $('offlineText').textContent = network
        ? 'Your phone needs to reach this PC over a local network. A phone’s own hotspot works too.'
        : info.error;
    }
    if (!ready) { stage.show(false); return; }

    $('pcName').textContent = share.pc;
    drawQr(share.url);
    $('railQr').hidden = phase !== 'waiting';
    $('railAsk').hidden = phase !== 'pending';
    $('railPhone').hidden = phase !== 'connected';
    if (device) {
      const name = device.name || 'A phone';
      $('askName').textContent = name;
      $('phoneName').textContent = name;
      $('phoneName').title = name;
    }
    stage.show(phase === 'connected');
    if (phase === 'pending') stage.portrait($('askArt'));
    renderReceived();
    renderOffered();
    renderMessages();
    composer();
    tick();
    primed = true;
  }

  /* While something is moving, refresh once a second so a stalled transfer stops showing a speed. */
  let timer = 0;
  function tick() {
    const moving = connected() && ((share.uploads || []).some((u) => u.state === 'active' && !(uploads.get(u.id) || {}).interrupted)
      || [...downloads.values()].some((d) => d.state === 'active'));
    if (moving && !timer) timer = setInterval(() => { renderReceived(); renderOffered(); tick(); }, 1000);
    else if (!moving && timer) { clearInterval(timer); timer = 0; }
  }

  /* ---------- from the host ---------- */
  function onEvent(event) {
    if (!share) return;
    if (event.event === 'upload') {
      const list = share.uploads || (share.uploads = []);
      const index = list.findIndex((u) => u.id === event.id);
      if (event.state === 'cancelled' && !connected()) {
        // disconnected mid-file: the engine keeps the record, the next snapshot says what remains
        uploads.set(event.id, { interrupted: true });
      } else if (event.state === 'cancelled') {
        if (index >= 0) list.splice(index, 1);
        uploads.delete(event.id);
      } else {
        const state = event.state === 'done' ? 'done' : 'active';
        const item = { id: event.id, name: event.name, size: event.size, done: event.done, state, savedAs: event.savedAs };
        if (index >= 0) list[index] = item; else list.push(item);
        const live = uploads.get(event.id) || {};
        live.interrupted = event.state === 'error';
        if (event.state === 'active') track(live, event.done);
        uploads.set(event.id, live);
      }
      renderReceived();
      if (connected()) {
        stage.update({ key: `u${event.id}`, dir: 'up', name: String(event.name || ''), size: event.size, done: event.done, state: event.state });
      }
    } else if (event.event === 'download') {
      const offer = (share.offers || []).find((o) => o.id === event.offer);
      if (connected()) {
        stage.update({ key: `d${event.offer}`, dir: 'down', name: offer ? String(offer.name) : '', size: event.size, done: event.done, state: event.state });
      }
      const live = downloads.get(event.offer) || {};
      Object.assign(live, { state: event.state, done: event.done, size: event.size });
      if (event.state === 'active') track(live, event.done);
      downloads.set(event.offer, live);
      renderOffered();
    } else if (event.event === 'left' || event.event === 'denied') {
      downloads.clear();
      for (const live of uploads.values()) live.samples = [];
      stage.reset();
    }
    tick();
  }

  let toastTimer = 0;
  function toast(text) {
    const node = $('toast');
    node.textContent = text;
    node.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('show'), 4200);
  }

  function onMessage(message) {
    if (!message) return;
    if (message.type === 'state') {
      info = message.info;
      share = message.share;
      render();
    } else if (message.type === 'event') onEvent(message.event);
    else if (message.type === 'notice') toast(message.text);
    else if (message.type === 'sent') {
      const draft = $('draft');
      if (message.ok && draft.value === message.text) { draft.value = ''; grow(); composer(); }
    }
  }

  /* ---------- controls ---------- */
  function composer() {
    const on = connected();
    const draft = $('draft');
    draft.disabled = !on;
    draft.placeholder = on ? 'Text or link for the phone' : 'Connect a phone to send text';
    $('send').disabled = !on || !draft.value.trim();
  }
  function grow() {
    const draft = $('draft');
    draft.style.height = 'auto';
    if (draft.value) draft.style.height = `${Math.min(88, draft.scrollHeight + 2)}px`;
    else draft.style.height = '';
  }
  function send() {
    const text = $('draft').value;
    if (!connected() || !text.trim()) return;
    if (new TextEncoder().encode(text).length > 65536) { toast('That text is too long. The limit is 64 KB.'); return; }
    post('send', { text });
  }

  function wire() {
    $('themeButton').addEventListener('click', () => {
      const next = THEMES[(themeIndex(theme) + 1) % THEMES.length][0];
      applyTheme(next);                 // at once; the host stores it and answers with the same
      post('theme', { theme: next });
    });
    $('allow').addEventListener('click', () => share && share.device && post('allow', { device: share.device.id, allow: true }));
    $('deny').addEventListener('click', () => share && share.device && post('allow', { device: share.device.id, allow: false }));
    $('disconnect').addEventListener('click', () => post('disconnect'));
    $('addFiles').addEventListener('click', () => post('addFiles'));
    $('openFolder').addEventListener('click', () => post('openFolder'));
    $('retry').addEventListener('click', () => post('retry'));
    $('copyAddress').addEventListener('click', () => {
      if (!share) return;
      post('copy', { text: share.url });
      $('copyAddress').textContent = 'Copied';
      setTimeout(() => { $('copyAddress').textContent = 'Copy address'; }, 1400);
    });
    $('composer').addEventListener('submit', (e) => { e.preventDefault(); send(); });
    $('draft').addEventListener('input', () => { grow(); composer(); });
    $('draft').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
    });

    let depth = 0;
    const files = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    const end = () => { depth = 0; document.body.classList.remove('dragging'); };
    document.addEventListener('dragenter', (e) => {
      e.preventDefault();
      if (!files(e) || !info.ready) return;
      depth++;
      document.body.classList.add('dragging');
    });
    document.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = files(e) && info.ready ? 'copy' : 'none';
    });
    document.addEventListener('dragleave', () => { if (depth && !--depth) end(); });
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      end();
      if (files(e) && info.ready && e.dataTransfer.files.length) {
        bridge.postMessageWithAdditionalObjects({ cmd: 'drop' }, e.dataTransfer.files);
      }
    });
  }

  function start() {
    stage = window.DeltaBridge.create($('bridge'), stageLine);
    applyTheme(themeIndex(theme) < 0 ? 'midnight' : theme);
    wire();
    bridge.addEventListener('message', (e) => onMessage(e.data));
    post('hello');
  }

  if (bridge) start();
  else {
    // Outside the program (development and screenshots): a stand-in host. It is not built into the exe.
    const script = document.createElement('script');
    script.src = 'mock.js';
    script.onload = () => { bridge = window.chrome.webview; start(); window.__bridge = stage; };
    document.head.append(script);
  }
})();

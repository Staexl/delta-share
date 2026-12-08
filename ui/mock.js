/* Development stand-in for src\host.c, loaded only when the page runs outside the program. Not built into the exe.
   index.html?state=waiting|pending|connected|files|messages|full|offline|error|hostile  (&theme=<id>)
   window.__mock.emit(message) delivers a host message; window.__mock.log lists what the page asked for. */
(() => {
  'use strict';
  const state = new URLSearchParams(location.search).get('state') || 'waiting';
  const listeners = [];
  const log = [];
  const KEY = '3f9a1c7e5b2d48f0a6c19e84d07b5a23';
  const phone = { id: 'a'.repeat(32), name: 'Pixel 8', state: 'allowed' };
  const now = Date.now();

  const info = { ready: true, error: '', delta: true, theme: new URLSearchParams(location.search).get('theme') || 'midnight' };
  const share = { url: `http://192.168.1.24:52817/#k=${KEY}`, pc: 'DELTA-PC', device: null, offers: [], messages: [], uploads: [] };

  const offers = [
    { id: 1, name: 'Lecture 07 - Transport layer.pdf', size: 4823449, path: 'C:\\Users\\me\\Documents\\Lecture 07 - Transport layer.pdf' },
    { id: 2, name: 'holiday-video-final.mp4', size: 734003200, path: 'D:\\Videos\\holiday-video-final.mp4' },
    { id: 3, name: 'notes.txt', size: 812, path: 'C:\\Users\\me\\notes.txt' },
  ];
  const uploads = [
    { id: 1, name: 'IMG_2041.jpg', size: 3145728, done: 3145728, state: 'done', savedAs: 'IMG_2041.jpg' },
    { id: 2, name: 'IMG_2042.jpg', size: 2883584, done: 2883584, state: 'done', savedAs: 'IMG_2042 (2).jpg' },
    { id: 3, name: 'VID_20261208_birthday_party_long_name.mp4', size: 524288000, done: 188743680, state: 'active', savedAs: '' },
  ];
  const messages = [
    { id: 1, from: 'phone', text: 'https://releases.example.org/linux/delta-live-24.04-desktop-amd64.iso', time: now - 240000 },
    { id: 2, from: 'pc', text: 'Got it. Downloading on the PC now.', time: now - 180000 },
    { id: 3, from: 'phone', text: 'Wi-Fi password for the lab: delta-2026', time: now - 60000 },
  ];

  if (state === 'pending') share.device = { ...phone, state: 'pending' };
  if (['connected', 'files', 'messages', 'full', 'hostile'].includes(state)) share.device = { ...phone };
  if (state === 'files' || state === 'full') { share.offers = offers.slice(); share.uploads = uploads.slice(); }
  if (state === 'messages' || state === 'full') share.messages = messages.slice();
  if (state === 'offline') Object.assign(info, { ready: false, error: 'network' });
  if (state === 'error') Object.assign(info, { ready: false, error: 'The folder for received files cannot be created.' });
  if (state === 'hostile') {
    const evil = '<img src=x onerror="window.__pwned=1"><b>bold</b>';
    share.device.name = `${evil} ${'W'.repeat(40)}`;
    share.uploads = [{ id: 9, name: `${evil}.exe`, size: 10, done: 10, state: 'done', savedAs: `${evil}.exe` }];
    share.messages = [{ id: 1, from: 'phone', text: `${evil}\n${'x'.repeat(600)}`, time: now },
      { id: 2, from: 'phone', text: 'javascript:alert(1) and http://a"b', time: now }];
  }

  const emit = (message) => listeners.forEach((f) => f({ data: structuredClone(message) }));
  const snapshot = () => emit({ type: 'state', info, share: info.ready ? share : null });
  const event = (e) => emit({ type: 'event', event: e });

  function handle(message) {
    log.push(message);
    switch (message.cmd) {
      case 'theme': info.theme = message.theme; snapshot(); break;
      case 'hello':
        snapshot();
        if (state === 'files' || state === 'full') {
          // real progress events, so speed and bars come from the same path as in the program
          let done = uploads[2].done, sent = 220200960, n = 0;
          const step = () => {
            done += 4194304; sent += 6291456; n++;
            event({ event: 'upload', id: 3, name: uploads[2].name, size: uploads[2].size, done, state: 'active', savedAs: '' });
            event({ event: 'download', offer: 2, done: sent, size: offers[1].size, state: 'active' });
            if (n < 8) setTimeout(step, 250);
          };
          step();
          event({ event: 'download', offer: 1, done: offers[0].size, size: offers[0].size, state: 'done' });
        }
        break;
      case 'retry': Object.assign(info, { ready: true, error: '' }); snapshot(); break;
      case 'allow':
        share.device = message.allow ? { ...phone } : null;
        snapshot();
        break;
      case 'disconnect': share.device = null; share.messages = []; event({ event: 'left', device: phone.id }); snapshot(); break;
      case 'addFiles': share.offers.push({ id: 90 + share.offers.length, name: 'added.zip', size: 1048576, path: 'C:\\added.zip' }); snapshot(); break;
      case 'drop': snapshot(); break;
      case 'remove': share.offers = share.offers.filter((o) => o.id !== message.id); snapshot(); break;
      case 'send':
        share.messages.push({ id: 100 + share.messages.length, from: 'pc', text: message.text, time: Date.now() });
        snapshot();
        emit({ type: 'sent', ok: true, text: message.text });
        break;
      default: break;
    }
  }

  window.chrome = window.chrome || {};
  window.chrome.webview = {
    postMessage: (m) => setTimeout(() => handle(m), 0),
    postMessageWithAdditionalObjects: (m) => setTimeout(() => handle(m), 0),
    addEventListener: (type, f) => listeners.push(f),
  };
  window.__mock = { emit, event, log, share, info, snapshot };
})();

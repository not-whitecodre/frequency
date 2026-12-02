import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

// Boots the real client (public/js/app.js) in a simulated browser. This exists because
// a startup crash (a variable used before its declaration) once left the page blank and
// nothing in the server tests could notice. The source is imported as-is, NOT bundled:
// bundlers quietly rewrite `let` to `var`, which would hide exactly that kind of bug.

const windows = [];
let boots = 0;

// Node's own timers, wrapped so everything the client schedules can be cancelled at the end.
const handles = new Set();
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const trackedSetTimeout = (...a) => handles.add(realSetTimeout(...a)) && [...handles].at(-1);
const trackedSetInterval = (...a) => handles.add(realSetInterval(...a)) && [...handles].at(-1);

async function boot({ name, saved = {}, bridge = false, host = {}, info = {} } = {}) {
  const html = readFileSync('public/index.html', 'utf8').replace(/<script[^>]*src=[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url: 'http://192.168.0.5:3000/', pretendToBeVisual: true });
  const { window } = dom;
  windows.push(window);

  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.CSS = { escape: (s) => s };
  const sockets = [];
  window.WebSocket = class {
    constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); }
    send() {}
    close() {}
  };
  window.scrollTo = () => {};
  if (name) window.localStorage.setItem('fq.name', name);
  for (const [k, v] of Object.entries(saved)) window.localStorage.setItem(`fq.${k}`, v);
  const calls = [];
  const Capacitor = bridge ? { Plugins: { Host: { setHosting: (a) => calls.push(a), quit() {}, ...host } } } : undefined;

  const errors = [];
  window.addEventListener('error', (e) => errors.push(e.error ?? e.message));
  window.addEventListener('unhandledrejection', (e) => errors.push(e.reason));

  // Expose the simulated browser as the globals the client expects. Timers come from the
  // window so closing it stops everything the client scheduled.
  const globals = {
    window, Capacitor, document: window.document, location: window.location, localStorage: window.localStorage,
    navigator: window.navigator, matchMedia: window.matchMedia, CSS: window.CSS, WebSocket: window.WebSocket,
    requestAnimationFrame: (fn) => trackedSetTimeout(() => fn(Date.now()), 16), cancelAnimationFrame: (h) => clearTimeout(h),
    setTimeout: trackedSetTimeout, setInterval: trackedSetInterval,
    getComputedStyle: window.getComputedStyle.bind(window), fetch: async () => ({ json: async () => info }),
    // DOM classes the client checks against (for example `x instanceof Node`).
    ...Object.fromEntries(['Node', 'Element', 'HTMLElement', 'Event', 'KeyboardEvent', 'MouseEvent', 'MutationObserver'].map((k) => [k, window[k]])),
  };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });

  try {
    await import(`../public/js/app.js?boot=${boots++}`);
  } catch (e) {
    errors.push(e);
  }
  await new Promise((r) => realSetTimeout(r, 100));
  return { window, errors, sockets, calls, text: () => window.document.getElementById('app').textContent };
}

after(() => {
  for (const h of handles) {
    clearTimeout(h);
    clearInterval(h);
  }
  for (const w of windows) w.close();
});

test('first launch boots and shows the welcome screen', async () => {
  const { errors, text, window } = await boot();
  assert.deepEqual(errors.map(String), []);
  assert.ok(window.document.getElementById('app').children.length > 0, 'nothing was rendered');
  assert.match(text(), /Chat with everyone on the same Wi-Fi/);
});

test('returning user boots straight to the home screen', async () => {
  const { errors, text } = await boot({ name: 'Ada' });
  assert.deepEqual(errors.map(String), []);
  assert.match(text(), /What.s on/);
});

// ---- Local / Online (Android app) ---------------------------------------------

test('in a browser there is no switch and the page talks to its own server', async () => {
  const { errors, sockets, text, window } = await boot({ name: 'Ada' });
  assert.deepEqual(errors.map(String), []);
  assert.equal(sockets[0].url, 'ws://192.168.0.5:3000/ws');
  assert.equal(window.document.querySelector('.mode-row').hidden, true, 'the switch is hidden outside the app');
  assert.match(text(), /nearby/);
});

test('the app in Local mode shows the switch and connects to the phone itself', async () => {
  const { errors, sockets, text, window } = await boot({ name: 'Ada', bridge: true });
  assert.deepEqual(errors.map(String), []);
  assert.equal(sockets[0].url, 'ws://192.168.0.5:3000/ws');
  assert.equal(window.document.querySelector('.mode-row').hidden, false, 'the switch is visible in the app');
  assert.match(text(), /On this Wi-Fi/);
  assert.match(text(), /Online/);
});

test('the app in Online mode connects to the internet server with its own identity', async () => {
  const { errors, sockets, text, window } = await boot({
    name: 'Ada',
    bridge: true,
    saved: { mode: 'online', clientId: 'local-secret', 'clientId.online': 'online-secret' },
  });
  assert.deepEqual(errors.map(String), []);
  assert.equal(sockets[0].url, 'wss://chat.frequencychat.workers.dev/ws', 'secure address -> wss');
  assert.match(text(), /right now/, 'online wording, not "nearby"');
    // The two servers must never share a secret device ID.
  assert.equal(window.localStorage.getItem('fq.clientId'), 'local-secret');
  assert.equal(window.localStorage.getItem('fq.clientId.online'), 'online-secret');
});

test('Online mode connects straight to the built-in server, with no address to type', async () => {
  const { errors, sockets, window, calls } = await boot({ name: 'Ada', bridge: true });
  assert.deepEqual(errors.map(String), []);
  const online = [...window.document.querySelectorAll('.seg button')].find((b) => b.textContent === 'Online');
  online.click();
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(window.document.querySelector('[aria-label="Online server"]'), null, 'no address sheet');
  assert.deepEqual(calls, [{ enabled: false }], 'hosting stopped');
  assert.equal(sockets.at(-1).url, 'wss://chat.frequencychat.workers.dev/ws');
});

test('the built-in server cannot be changed from the app, even by an old saved address', async () => {
  const { errors, sockets, window } = await boot({ name: 'Ada', bridge: true, saved: { mode: 'online', onlineUrl: 'https://chat.example.com' } });
  assert.deepEqual(errors.map(String), []);
  assert.equal(sockets[0].url, 'wss://chat.frequencychat.workers.dev/ws', 'the saved address is ignored');
  const line = window.document.querySelector('.server-link');
  assert.equal(line.hidden, true, 'no "change" link');
});

// The phone's own frame that says "connected": what the client waits for before nudging.
const ready = (socket) => {
  socket.onopen?.();
  socket.onmessage?.({ data: JSON.stringify({ t: 'ready', you: { uid: 'u1', name: 'Ada' }, spaces: [], mine: [] }) });
};
const wait = (ms) => new Promise((r) => realSetTimeout(r, ms));

test('hosting phone asks once to be exempt from battery limits, and only once', async () => {
  const asked = [];
  const host = { batteryStatus: async () => ({ exempt: false, maker: 'xiaomi' }), requestBatteryExemption: () => asked.push('exempt'), openAutostart: () => asked.push('autostart') };
  const { errors, sockets, window } = await boot({ name: 'Ada', bridge: true, host });
  ready(sockets[0]);
  await wait(2400);
  assert.deepEqual(errors.map(String), []);
  const sheet = window.document.querySelector('[aria-label="Keep hosting running"]');
  assert.ok(sheet, 'the battery sheet opened');
  assert.match(sheet.textContent, /Also turn on autostart/, 'Xiaomi gets the autostart link');
  [...sheet.querySelectorAll('button')].find((b) => b.textContent === 'Allow').click();
  assert.deepEqual(asked, ['exempt']);
  assert.equal(window.localStorage.getItem('fq.batteryAsked'), '1');
});

test('no battery sheet when already exempt, already asked, or the host app is too old', async () => {
  for (const [host, saved] of [
    [{ batteryStatus: async () => ({ exempt: true, maker: 'samsung' }) }, {}],
    [{ batteryStatus: async () => ({ exempt: false, maker: 'samsung' }) }, { batteryAsked: '1' }],
    [{}, {}],
  ]) {
    const { errors, sockets, window } = await boot({ name: 'Ada', bridge: true, host, saved });
    ready(sockets[0]);
    await wait(2400);
    assert.deepEqual(errors.map(String), []);
    assert.equal(window.document.querySelector('[aria-label="Keep hosting running"]'), null);
  }
});

test('a hosted site with a home page gets a way back to it, but the app and Wi-Fi hosts do not', async () => {
  const withHome = async (bridge) => {
    const { errors, window } = await boot({ name: 'Ada', bridge, info: { public: true, home: true } });
    assert.deepEqual(errors.map(String), []);
    return window.document.querySelector('a.home-back');
  };
  const link = await withHome(false);
  assert.ok(link, 'browser on a hosted site: back button shown');
  assert.equal(link.getAttribute('href'), '/');
  assert.match(link.getAttribute('aria-label'), /home page/);
  assert.equal(await withHome(true), null, 'inside the Android app: no back button');
  const { window } = await boot({ name: 'Ada', info: { public: false } });
  assert.equal(window.document.querySelector('a.home-back'), null, 'a Wi-Fi host has no home page');
});

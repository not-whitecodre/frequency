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

async function boot({ name, saved = {}, bridge = false } = {}) {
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
  const Capacitor = bridge ? { Plugins: { Host: { setHosting: (a) => calls.push(a), quit() {} } } } : undefined;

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
    getComputedStyle: window.getComputedStyle.bind(window), fetch: async () => ({ json: async () => ({}) }),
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
    saved: { mode: 'online', onlineUrl: 'https://chat.example.com', clientId: 'local-secret', 'clientId.online': 'online-secret' },
  });
  assert.deepEqual(errors.map(String), []);
  assert.equal(sockets[0].url, 'wss://chat.example.com/ws', 'secure address -> wss');
  assert.match(text(), /right now/, 'online wording, not "nearby"');
  assert.match(text(), /chat\.example\.com/, 'shows which server');
  // The two servers must never share a secret device ID.
  assert.equal(window.localStorage.getItem('fq.clientId'), 'local-secret');
  assert.equal(window.localStorage.getItem('fq.clientId.online'), 'online-secret');
});

test('Online mode asks for an address first when none is set', async () => {
  const { errors, sockets, window, calls } = await boot({ name: 'Ada', bridge: true });
  assert.deepEqual(errors.map(String), []);
  const online = [...window.document.querySelectorAll('.seg button')].find((b) => b.textContent === 'Online');
  online.click();
  await new Promise((r) => setTimeout(r, 450));
  assert.ok(window.document.querySelector('[aria-label="Online server"]'), 'the address sheet opened');
  assert.deepEqual(calls, [], 'nothing switched yet');
  assert.equal(sockets.length, 1, 'still only the local connection');
});

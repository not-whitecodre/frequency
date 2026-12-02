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

async function boot({ name } = {}) {
  const html = readFileSync('public/index.html', 'utf8').replace(/<script[^>]*src=[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url: 'http://192.168.0.5:3000/', pretendToBeVisual: true });
  const { window } = dom;
  windows.push(window);

  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.CSS = { escape: (s) => s };
  window.WebSocket = class {
    constructor() { this.readyState = 0; }
    send() {}
    close() {}
  };
  window.scrollTo = () => {};
  if (name) window.localStorage.setItem('fq.name', name);

  const errors = [];
  window.addEventListener('error', (e) => errors.push(e.error ?? e.message));
  window.addEventListener('unhandledrejection', (e) => errors.push(e.reason));

  // Expose the simulated browser as the globals the client expects. Timers come from the
  // window so closing it stops everything the client scheduled.
  const globals = {
    window, document: window.document, location: window.location, localStorage: window.localStorage,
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
  return { window, errors, text: () => window.document.getElementById('app').textContent };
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

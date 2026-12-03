import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { Hub, REACTIONS } from '../server/hub.js';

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
  window.HTMLElement.prototype.scrollIntoView = () => {};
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

test('in a browser the page talks to its own server', async () => {
  const { errors, sockets, text, window } = await boot({ name: 'Ada' });
  assert.deepEqual(errors.map(String), []);
  assert.equal(sockets[0].url, 'ws://192.168.0.5:3000/ws');
  assert.equal(window.document.querySelector('.mode-row').hidden, false, 'a Wi-Fi host page shows its way back to Online');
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

// ---- the real client talking to the real hub ---------------------------------
// The jsdom client is wired straight into a Hub, so these tests cover what a person sees and does
// (reply, edit, delete, react) together with what the server does about it.

async function world() {
  const hub = new Hub();
  const page = await boot({ name: 'Ada', bridge: false });
  const socket = page.sockets[0];
  const inbox = []; // everything the server sent to Ada
  const adaConn = { send: (o) => { inbox.push(o); socket.onmessage?.({ data: JSON.stringify(o) }); }, close() {} };
  socket.send = (text) => hub.handle(adaConn, text);
  socket.readyState = 1;
  socket.onopen();
  await wait(50);

  // Ben is a second person, driven by hand.
  const ben = { sent: [], send(o) { this.sent.push(o); }, close() {}, last(t) { return [...this.sent].reverse().find((f) => f.t === t); } };
  const say = (o) => hub.handle(ben, JSON.stringify(o));
  say({ t: 'hello', clientId: 'ben-1', name: 'Ben' });
  say({ t: 'space.create', name: 'Lab', rules: {} });
  const code = ben.last('joined').space.code;
  hub.handle(adaConn, JSON.stringify({ t: 'space.join', space: code }));
  page.window.location.hash = `#/s/${code}`;
  await wait(500);

  const one = (sel) => page.window.document.querySelector(sel);
  const all = (sel) => [...page.window.document.querySelectorAll(sel)];
  const click = async (el, ms = 450) => {
    el.click();
    await wait(ms);
  };
  const bubbleWith = (text) => all('.bubble').find((b) => b.textContent.includes(text));
  const sheetButton = (label) => all('.sheet button').find((b) => b.textContent.trim() === label || b.getAttribute('aria-label')?.startsWith(label));
  const type = (text) => {
    const ta = one('.composer textarea');
    ta.value = text;
    ta.dispatchEvent(new page.window.Event('input'));
  };
  const submit = async () => {
    one('.composer').dispatchEvent(new page.window.Event('submit', { cancelable: true }));
    await wait(120);
  };
  const adaUid = inbox.find((f) => f.t === 'ready').you.uid;
  const toAda = (o) => hub.handle(adaConn, JSON.stringify(o));
  return { ...page, hub, ben, say, code, inbox, adaUid, toAda, one, all, click, bubbleWith, sheetButton, type, submit };
}

test('the client shows replies, edits, deleted messages and reactions from other people', async () => {
  const w = await world();
  w.say({ t: 'msg.send', space: w.code, id: 'm1', text: 'Is the projector working?' });
  w.say({ t: 'msg.send', space: w.code, id: 'r1', text: 'Yes it is', replyTo: 'm1' });
  w.say({ t: 'msg.edit', space: w.code, id: 'm1', text: 'Is the projector on?' });
  w.say({ t: 'msg.send', space: w.code, id: 'm2', text: 'secret' });
  w.say({ t: 'msg.delete', space: w.code, id: 'm2' });
  w.say({ t: 'msg.react', space: w.code, id: 'm1', emoji: REACTIONS[0] });
  await wait(200);
  assert.deepEqual(w.errors.map(String), []);
  assert.match(w.bubbleWith('Yes it is').textContent, /Is the projector on\?/, 'the quote shows the edited text');
  assert.match(w.bubbleWith('Is the projector on?').textContent, /edited/);
  assert.ok(w.all('.bubble.gone').some((b) => /This message was deleted/.test(b.textContent)));
  assert.ok(!w.one('.thread').textContent.includes('secret'), 'deleted text is nowhere on screen');
  const chip = w.one('.react');
  assert.ok(chip.textContent.includes(REACTIONS[0]) && chip.textContent.includes('1'));
  assert.equal(chip.getAttribute('aria-pressed'), 'false');
});

test('replying from the message sheet sends the reply with its quote', async () => {
  const w = await world();
  w.say({ t: 'msg.send', space: w.code, id: 'm1', text: 'Who has the keys?' });
  await wait(150);
  await w.click(w.bubbleWith('Who has the keys?'));
  await w.click(w.sheetButton('Reply'));
  assert.match(w.one('.ctx-bar').textContent, /Replying to Ben/);
  assert.match(w.one('.ctx-bar').textContent, /Who has the keys\?/);
  w.type('I do');
  await w.submit();
  const got = w.ben.last('msg').msg;
  assert.equal(got.text, 'I do');
  assert.equal(got.replyTo.id, 'm1');
  assert.equal(w.one('.ctx-bar').hidden, true, 'the reply bar goes away after sending');
  assert.match(w.bubbleWith('I do').textContent, /Who has the keys\?/, 'and the quote shows in the thread');
  // Cancelling a reply sends nothing special.
  await w.click(w.bubbleWith('Who has the keys?'));
  await w.click(w.sheetButton('Reply'));
  await w.click(w.one('.ctx-bar button'), 100);
  assert.equal(w.one('.ctx-bar').hidden, true);
  w.type('plain');
  await w.submit();
  assert.equal(w.ben.last('msg').msg.replyTo, undefined);
});

test('editing your own message: prefilled, saved for everyone, marked edited, draft kept', async () => {
  const w = await world();
  w.type('meet at 5');
  await w.submit();
  w.type('half-written draft'); // a draft in progress
  await w.click(w.bubbleWith('meet at 5'));
  await w.click(w.sheetButton('Edit'));
  assert.equal(w.one('.composer textarea').value, 'meet at 5', 'the message is loaded into the box');
  assert.match(w.one('.ctx-bar').textContent, /Editing your message/);
  w.type('meet at 6');
  await w.submit();
  assert.equal(w.ben.last('edited').text, 'meet at 6');
  assert.match(w.bubbleWith('meet at 6').textContent, /edited/);
  assert.equal(w.one('.composer textarea').value, 'half-written draft', 'the draft you were writing is back');
  assert.equal(w.one('.ctx-bar').hidden, true);
});

test('deleting your own message asks first, then leaves a marker for everyone', async () => {
  const w = await world();
  w.type('oops wrong chat');
  await w.submit();
  await w.click(w.bubbleWith('oops wrong chat'));
  await w.click(w.sheetButton('Delete'));
  assert.ok(w.bubbleWith('oops wrong chat'), 'still there until confirmed');
  assert.equal(w.ben.last('deleted'), undefined);
  await w.click(w.all('.sheet button').find((b) => b.textContent.trim() === 'Delete'));
  assert.equal(w.ben.last('deleted').by, 'author');
  assert.ok(!w.one('.thread').textContent.includes('oops wrong chat'));
  assert.equal(w.all('.bubble.gone').length, 1);
});

test('reacting from the sheet and from a chip toggles your reaction', async () => {
  const w = await world();
  w.say({ t: 'msg.send', space: w.code, id: 'm1', text: 'good news' });
  await wait(150);
  await w.click(w.bubbleWith('good news'));
  await w.click(w.sheetButton(`React ${REACTIONS[1]}`));
  const chip = w.one('.react');
  assert.equal(chip.getAttribute('aria-pressed'), 'true');
  assert.equal(w.ben.last('reacted').react[REACTIONS[1]].length, 1);
  await w.click(chip, 200);
  assert.equal(w.one('.react'), null, 'tapping your own reaction removes it');
});

test('the reaction list in the client matches the hub', () => {
  const src = readFileSync('public/js/app.js', 'utf8');
  const line = src.match(/const REACTIONS = (\[.*?\]);/)[1];
  assert.deepEqual(JSON.parse(line.replaceAll("'", '"')), REACTIONS);
});

test('a plain member can reply and copy on others’ messages but not delete them', async () => {
  const w = await world(); // Ada is a plain member of Ben's space
  w.say({ t: 'msg.send', space: w.code, id: 'm1', text: 'hello from ben' });
  await wait(150);
  await w.click(w.bubbleWith('hello from ben'));
  assert.ok(!w.sheetButton('Remove for everyone') && !w.sheetButton('Delete'));
  assert.ok(w.sheetButton('Reply') && w.sheetButton('Copy text'));
});

// ---- pins, forwards, mentions, typing, search --------------------------------

test('several pinned messages: the banner counts them and opens a list; moderators can unpin', async () => {
  const w = await world();
  w.say({ t: 'msg.send', space: w.code, id: 'm1', text: 'Doors open at nine' });
  w.say({ t: 'msg.send', space: w.code, id: 'm2', text: 'Bring your own mug' });
  w.say({ t: 'mod.pin', space: w.code, id: 'm1' });
  w.say({ t: 'mod.pin', space: w.code, id: 'm2' });
  await wait(200);
  const banner = w.one('.banner.pin');
  assert.match(banner.textContent, /Pinned · 2/);
  assert.match(banner.textContent, /Bring your own mug/, 'shows the newest pin');
  await w.click(banner);
  assert.match(w.one('.sheet').textContent, /Pinned \(2\)/);
  assert.match(w.one('.sheet').textContent, /Doors open at nine/);
  assert.equal(w.all('.sheet .pin-row .round').length, 0, 'a plain member cannot unpin');
  // Make Ada a moderator: now she can.
  w.say({ t: 'mod.role', space: w.code, uid: w.adaUid, role: 'moderator' });
  await wait(100);
  await w.click(w.one('.sheet-wrap .backdrop'), 300);
  await w.click(w.one('.banner.pin'));
  const unpin = w.all('.sheet .pin-row .round')[0];
  assert.ok(unpin, 'a moderator sees unpin buttons');
  await w.click(unpin, 400);
  assert.doesNotMatch(w.one('.banner.pin').textContent, /Pinned · \d/, 'one pin left, so no count');
  assert.match(w.one('.banner.pin').textContent, /Bring your own mug/);
  assert.equal(w.hub.spaces.get(w.code).pinned.length, 1);
});

test('forwarding a message to another space labels it with the original author', async () => {
  const w = await world();
  w.say({ t: 'space.create', name: 'Lab two', rules: {} });
  const two = w.ben.last('joined').space.code;
  w.toAda({ t: 'space.join', space: two });
  w.say({ t: 'msg.send', space: w.code, id: 'm1', text: 'The key is under the mat' });
  await wait(250);
  await w.click(w.bubbleWith('The key is under the mat'));
  await w.click(w.sheetButton('Forward'));
  assert.match(w.one('.sheet').textContent, /Lab two/);
  assert.ok(!w.one('.sheet').textContent.includes('Lab check'), 'not offered back to the space it came from');
  await w.click(w.all('.sheet .menu-item').find((b) => b.textContent.includes('Lab two')), 200);
  const got = w.ben.sent.filter((f) => f.t === 'msg' && f.msg.space === two).at(-1).msg;
  assert.equal(got.text, 'The key is under the mat');
  assert.deepEqual(got.fwd, { name: 'Ben' });
  assert.equal(got.from.name, 'Ada', 'Ada is the one who forwarded it');
  assert.match(w.one('#toasts .toast')?.textContent ?? '', /Forwarded to Lab two/);
});

test('mentions are highlighted, tint the message, and flag the space when you are elsewhere', async () => {
  const w = await world();
  w.say({ t: 'msg.send', space: w.code, id: 'm1', text: 'hey @Ada, lunch?' });
  await wait(200);
  assert.ok(w.one('.mention.me'), 'my own mention is highlighted');
  assert.equal(w.one('.mention.me').textContent, '@Ada');
  assert.ok(w.one('.aimed'), 'the message is tinted');
  // Away from the chat, a mention shows as an @ badge on the space.
  w.page = null;
  w.window.location.hash = '#/';
  await wait(500);
  w.say({ t: 'msg.send', space: w.code, id: 'm2', text: 'ping @Ada again' });
  await wait(250);
  const badge = w.one('.rail-item .badge');
  assert.ok(badge, 'an unread badge');
  assert.equal(badge.textContent, '@');
  assert.ok(badge.classList.contains('mention'));
});

test('typing @ suggests people, and picking one fills in their name', async () => {
  const w = await world();
  const ta = w.one('.composer textarea');
  ta.value = 'hello @Be';
  ta.setSelectionRange(9, 9);
  ta.dispatchEvent(new w.window.Event('input'));
  await wait(50);
  const opt = w.one('.mention-opt');
  assert.ok(opt && /Ben/.test(opt.textContent), 'Ben is suggested');
  assert.equal(w.one('.mention-bar').hidden, false);
  await w.click(opt, 100);
  assert.equal(ta.value, 'hello @Ben ');
  assert.equal(w.one('.mention-bar').hidden, true, 'the suggestions go away');
  ta.value = 'no mention here';
  ta.dispatchEvent(new w.window.Event('input'));
  assert.equal(w.one('.mention-bar').hidden, true);
});

test('typing: others see "is typing", and typing tells the others (but only now and then)', async () => {
  const w = await world();
  w.say({ t: 'typing', space: w.code });
  await wait(100);
  assert.match(w.one('.typing-line').textContent, /Ben is typing/);
  w.say({ t: 'msg.send', space: w.code, id: 'm1', text: 'done typing' });
  await wait(100);
  assert.equal(w.one('.typing-line').textContent, '', 'it clears as soon as their message arrives');
  w.type('h');
  w.type('he');
  w.type('hel');
  assert.equal(w.ben.all?.('typing')?.length ?? w.ben.sent.filter((f) => f.t === 'typing').length, 1, 'three keystrokes, one typing notice');
});

test('searching a space lists matching messages and jumps to the one you tap', async () => {
  const w = await world();
  w.say({ t: 'msg.send', space: w.code, id: 'm1', text: 'Meet at the loading dock' });
  w.say({ t: 'msg.send', space: w.code, id: 'm2', text: 'Coffee is ready' });
  w.say({ t: 'msg.send', space: w.code, id: 'm3', text: 'Loading dock key is with Sam' });
  w.say({ t: 'msg.send', space: w.code, id: 'm4', text: 'Deleted one about the dock' });
  w.say({ t: 'msg.delete', space: w.code, id: 'm4' });
  await wait(250);
  await w.click(w.one('[aria-label="Search messages"]'));
  const box = w.one('.sheet input[type="search"]');
  box.value = 'dock';
  box.dispatchEvent(new w.window.Event('input'));
  await wait(50);
  const found = w.all('.sheet .result');
  assert.equal(found.length, 2, 'matches, newest first, and nothing from a deleted message');
  assert.match(found[0].textContent, /with Sam/);
  assert.equal(w.one('.sheet mark').textContent.toLowerCase(), 'dock');
  box.value = 'zzz';
  box.dispatchEvent(new w.window.Event('input'));
  assert.match(w.one('.sheet').textContent, /No messages match/);
  box.value = 'coffee';
  box.dispatchEvent(new w.window.Event('input'));
  await w.click(w.one('.sheet .result'), 700);
  assert.equal(w.one('.sheet'), null, 'the sheet closes when you pick a result');
});

test('on a hosted site the browser gets a Wi-Fi guide, not a real switch; the app and Wi-Fi hosts do not', async () => {
  const visible = async (bridge, info) => {
    const { window } = await boot({ name: 'Ada', bridge, info });
    const row = window.document.querySelector('.mode-row');
    const web = [...row.querySelectorAll('.seg')].filter((s) => !s.hidden);
    return { row, web, window };
  };
  const hosted = await visible(false, { public: true, home: true });
  assert.equal(hosted.row.hidden, false, 'the switch shows on the hosted site');
  assert.equal(hosted.web.length, 1);
  [...hosted.web[0].querySelectorAll('button')].find((b) => b.textContent === 'On this Wi-Fi').click();
  await new Promise((r) => realSetTimeout(r, 450));
  assert.ok(hosted.window.document.querySelector('[aria-label="Join a Wi-Fi chat"]'), 'the guide opens');
  assert.equal(hosted.web[0].querySelector('[aria-checked="true"]').textContent, 'Online', 'and it stays on Online');
  assert.equal((await visible(true, {})).web.length, 1, 'the app keeps its real switch');
});

test('a Wi-Fi host page opened in a browser has a way back to Online', async () => {
  const { window, errors } = await boot({ name: 'Ada', info: { public: false } });
  assert.deepEqual(errors, []);
  const row = window.document.querySelector('.mode-row');
  assert.equal(row.hidden, false, 'the switch shows on a Wi-Fi host page');
  const seg = [...row.querySelectorAll('.seg')].find((x) => !x.hidden);
  assert.equal(seg.querySelector('[aria-checked="true"]').textContent, 'On this Wi-Fi', 'it shows where you are');
  // With no internet, Online explains itself instead of going nowhere.
  Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true });
  [...seg.querySelectorAll('button')].find((b) => b.textContent === 'Online').click();
  assert.match(window.document.body.textContent, /not connected to the internet/);
  assert.equal(seg.querySelector('[aria-checked="true"]').textContent, 'On this Wi-Fi', 'and it stays put');
});

test('the Wi-Fi address is checked, and mistakes are explained', async () => {
  const { parseHostAddress } = await import('../public/js/address.js');
  assert.equal(parseHostAddress('192.168.0.12').url, 'http://192.168.0.12:3000/', 'port defaults to 3000');
  assert.equal(parseHostAddress('  http://192.168.0.12:3001/  ').url, 'http://192.168.0.12:3001/', 'prefix, spaces and slash are fine');
  assert.equal(parseHostAddress('frequency.local').url, 'http://frequency.local:3000/');
  assert.match(parseHostAddress('10.219.85.189.3000').error, /colon.*10\.219\.85\.189:3000/, 'a dot where the colon belongs');
  assert.match(parseHostAddress('300.1.1.1').error, /255/);
  assert.match(parseHostAddress('10.0.0.5:99999').error, /port/);
  assert.match(parseHostAddress('10.0.0.5:').error, /port/);
  assert.match(parseHostAddress('10.0.0').error, /doesn’t look like an address/);
  assert.match(parseHostAddress('').error, /QR code/);

  const hosted = await boot({ name: 'Ada', info: { public: true, home: true } });
  const shown = [...hosted.window.document.querySelectorAll('.mode-row .seg')].find((x) => !x.hidden);
  [...shown.querySelectorAll('button')].find((b) => b.textContent === 'On this Wi-Fi').click();
  await new Promise((r) => realSetTimeout(r, 450));
  const doc = hosted.window.document;
  doc.getElementById('wifi-host').value = '10.219.85.189.3000';
  doc.querySelector('[aria-label="Join a Wi-Fi chat"] form').dispatchEvent(new hosted.window.Event('submit', { cancelable: true }));
  assert.match(doc.getElementById('wifi-note').textContent, /Use a colon before the port/, 'the error shows right under the field');
  assert.equal(doc.getElementById('wifi-host').getAttribute('aria-invalid'), 'true');
  doc.getElementById('wifi-host').dispatchEvent(new hosted.window.Event('input'));
  assert.equal(doc.getElementById('wifi-note').textContent, '', 'and goes away when you type');
});

// ---- Joining another phone's chat (Android app) -----------------------------------

const other = (extra = {}) => ({ ip: '10.0.0.9', port: 3000, url: 'http://10.0.0.9:3000', name: 'Redmi 14C', users: 3, spaces: 2, ...extra });

test('the app joins a host it finds on the Wi-Fi by itself, and stops hosting', async () => {
  const { errors, sockets, calls, window } = await boot({ name: 'Ada', bridge: true, host: { discover: async () => ({ hosts: [other()] }) } });
  assert.deepEqual(errors.map(String), []);
  assert.equal(sockets.at(-1).url, 'ws://10.0.0.9:3000/ws', 'it connects to that host');
  assert.deepEqual(calls.at(-1), { enabled: false }, 'and this phone stops hosting');
  assert.equal(window.localStorage.getItem('fq.mode'), 'join');
  assert.match(window.document.querySelector('.mode-row').textContent, /Redmi 14C/);
});

test('a phone that chose to host, or that nobody outranks, offers instead of joining', async () => {
  const pinned = await boot({ name: 'Ada', bridge: true, saved: { hostPinned: '1' }, host: { discover: async () => ({ hosts: [other()] }) } });
  assert.equal(pinned.window.localStorage.getItem('fq.mode'), null, 'still hosting');
  assert.match(pinned.window.document.querySelector('.notice').textContent, /Redmi 14C is hosting/);
  // Two phones with equally busy chats: only the one with the higher address gives way, so they never swap.
  const tie = await boot({ name: 'Ada', bridge: true, info: { users: 3, url: 'http://10.0.0.5:3000' }, host: { discover: async () => ({ hosts: [other()] }) } });
  assert.equal(tie.window.localStorage.getItem('fq.mode'), null, 'the lower address keeps hosting');
  assert.equal((await boot({ name: 'Ada', bridge: true, info: { users: 3, url: 'http://10.0.0.20:3000' }, host: { discover: async () => ({ hosts: [other()] }) } })).window.localStorage.getItem('fq.mode'), 'join', 'the higher one joins');
});

test('turning auto-connect off keeps the phone hosting', async () => {
  const { window } = await boot({ name: 'Ada', bridge: true, saved: { autoConnect: '0' }, host: { discover: async () => ({ hosts: [other()] }) } });
  assert.equal(window.localStorage.getItem('fq.mode'), null);
});

test('Join lists hosts, joins by tapping or typing, and explains mistakes', async () => {
  const { window, sockets, calls } = await boot({ name: 'Ada', bridge: true, saved: { autoConnect: '0' }, host: { discover: async () => ({ hosts: [other()] }) } });
  const doc = window.document;
  const join = [...doc.querySelector('.mode-row .seg').querySelectorAll('button')].find((b) => b.textContent === 'Join');
  join.click();
  await new Promise((r) => realSetTimeout(r, 500));
  assert.match(doc.querySelector('.host-list').textContent, /Redmi 14C/);
  doc.getElementById('join-host').value = '10.219.85.189.3000';
  doc.querySelector('[aria-label="Join a chat on this Wi-Fi"] form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.match(doc.getElementById('join-note').textContent, /Use a colon/);
  doc.getElementById('join-host').value = 'https://chat.example.com';
  doc.querySelector('[aria-label="Join a chat on this Wi-Fi"] form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.match(doc.getElementById('join-note').textContent, /online link/);
  doc.querySelector('.host-row').click();
  await new Promise((r) => realSetTimeout(r, 100));
  assert.equal(sockets.at(-1).url, 'ws://10.0.0.9:3000/ws');
  assert.deepEqual(calls.at(-1), { enabled: false });
  // Back to hosting by hand, and the host being gone is explained.
  [...doc.querySelector('.mode-row .seg').querySelectorAll('button')].find((b) => b.textContent === 'Host').click();
  assert.deepEqual(calls.at(-1), { enabled: true });
  assert.equal(window.localStorage.getItem('fq.hostPinned'), '1');
});

test('the People screen shows no stray "false" for sections that are skipped', async () => {
  const w = await world(); // Ada is a plain member: no "waiting to join" list, no moderators
  w.window.location.hash = `#/s/${w.code}/people`;
  await wait(600);
  const people = w.one('.people');
  assert.ok(people, 'the People screen is showing');
  assert.match(people.textContent, /Owner/);
  assert.doesNotMatch(people.textContent, /false|null|undefined/);
});

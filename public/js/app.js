import {
  h, icon, orb, avatar, hue, clock, dayLabel, plural, newId,
  toast, sheet, closeSheet, confirmSheet, copyText,
} from './dom.js';
import { Net } from './net.js';
import { DEFAULT_ONLINE_URL } from './config.js';
import { parseHostAddress, ADDRESS_HELP } from './address.js';

// ============================================================================
// State
// ============================================================================

const RANK = { member: 0, moderator: 1, owner: 2 };
const HISTORY_CAP = 300;
// The reactions people can use. Must match REACTIONS in server/hub.js (a test checks this).
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const QUOTE_LEN = 120;

const store = {
  get(k) {
    try {
      return localStorage.getItem(`fq.${k}`);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(`fq.${k}`, v);
    } catch {
      /* private mode: keep going without persistence */
    }
  },
};

function loadJSON(key, fallback) {
  try {
    return JSON.parse(store.get(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

// The Android app can talk to its own Wi-Fi host ('local') or to an internet server ('online').
// Each has its own device identity and its own list of waiting requests, so one server
// can never act as you on the other. In a normal browser there is only ever one server.
const keyFor = (k, mode) => (mode === 'online' ? `${k}.online` : mode === 'join' ? `${k}.join` : k);
// 'local' = this phone hosts, 'join' = it joins another phone's host on the Wi-Fi, 'online' = the internet server.
const savedMode = store.get('mode');
const initialMode = savedMode === 'online' ? 'online' : savedMode === 'join' && store.get('joinUrl') ? 'join' : 'local';

const S = {
  mode: initialMode,
  // The built-in address wins, so people can't end up pointed at the wrong server. Only a build with
  // no default (config.js empty) lets the person type one.
  onlineUrl: DEFAULT_ONLINE_URL || store.get('onlineUrl') || '',
  public: false, // true when this page is served by an internet (public-mode) server
  joinUrl: store.get('joinUrl') || '', // the Wi-Fi host this phone joined, e.g. http://192.168.0.5:3000
  joinName: store.get('joinName') || '',
  autoConnect: store.get('autoConnect') !== '0', // join a host on the Wi-Fi when the app opens
  nearby: [], // other hosts found on the Wi-Fi while this phone hosts
  infoKnown: false, // true once this server has told us what kind of page it is (/api/info)
  home: false, // true when this site has a home page at / to go back to (a hosted site, not the app or a Wi-Fi host)
  clientId: store.get(keyFor('clientId', initialMode)) || newId(),
  name: store.get('name') || '',
  me: null,
  conn: 'connecting', // connecting | online | offline
  listing: [],
  spaces: new Map(), // code -> { info, you, members, history, pinned, pending }
  waiting: new Map(loadJSON(keyFor('waiting', initialMode), [])), // code -> space name (awaiting approval)
  unread: new Map(),
  outbox: new Map(), // id -> { id, space, text, at, state: sending|waiting|failed, reason, quote? }
  replying: new Map(), // space code -> the message being replied to { id, uid, name, text }
  editing: new Map(), // space code -> the message being edited { id, text }
  typing: new Map(), // space code -> Map(uid -> { name, until }) of people typing right now
  mentioned: new Set(), // space codes with an unread message that names you
  lastPost: new Map(), // code -> local ms of my last post (for slow mode)
  seenSent: new Set(),
  drafts: new Map(),
  intent: null, // a code (or 'create') we are waiting to land in
  saving: null,
  info: null,
};
store.set(keyFor('clientId', S.mode), S.clientId);

// Inside the Android host app, the page can reach native controls through Capacitor.
// In a normal browser this is simply null and none of the hosting UI appears.
const hostBridge = () => globalThis.Capacitor?.Plugins?.Host ?? null;

const saveWaiting = () => store.set(keyFor('waiting', S.mode), JSON.stringify([...S.waiting]));

// Online (internet) wording and behaviour apply on a public server's own page, and in the app's Online mode.
// The way back to the site's home page, for people who opened the chat in a browser from it.
const homeLink = (cls = '') => (S.home && !hostBridge()
  ? h('a', { class: `round home-back ${cls}`.trim(), href: '/', 'aria-label': 'Back to the Frequency home page' }, icon('back'))
  : null);

const isOnline = () => S.public || (hostBridge() !== null && S.mode === 'online');
// The web address people use to reach the online server.
const onlineBase = () => (hostBridge() ? S.onlineUrl : location.origin);

// 'chat.example.com' or 'https://chat.example.com/x' -> 'https://chat.example.com' (or '' if unusable).
function normalizeServerUrl(input) {
  let text = String(input ?? '').trim();
  if (!text) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : '';
  } catch {
    return '';
  }
}

// Where the chat connection goes: the online server in Online mode, otherwise this page's own server.
function serverWsUrl() {
  if (!hostBridge()) return null;
  if (S.mode === 'join' && S.joinUrl) return `ws://${new URL(S.joinUrl).host}/ws`;
  if (S.mode !== 'online' || !S.onlineUrl) return null;
  const url = new URL(S.onlineUrl);
  return `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}/ws`;
}

const ERR = {
  bad_pin: "That PIN isn't right.",
  banned: "You can't join this space.",
  space_full: 'This space is full.',
  no_space: 'No space with that code. Check the letters and try again.',
  too_many_spaces: 'This network already has as many spaces as it can hold.',
  too_many_owned: 'You already run 5 spaces. Close one to start another.',
  too_many_pending: 'Too many people are waiting to join. Try again soon.',
  read_only: 'Only moderators can post here.',
  muted: "You're muted in this space for now.",
  slow_mode: 'Slow mode is on. Give it a moment.',
  rate_limited: "You're sending very fast. Slow down a little.",
  not_member: "You're not in that space any more.",
  forbidden: "You don't have permission to do that.",
  pin_required: 'Add a PIN of at least 3 characters.',
  bad_rules: "Some of those settings aren't valid.",
  too_many_quick: 'You can have up to 12 quick replies.',
  bad_name: 'That name is too short.',
  empty: 'Write something first.',
  unknown_message: 'That message is gone.',
  bad_reaction: "That reaction isn't available.",
  too_many_pins: 'You can pin up to 5 messages. Unpin one first.',
  no_member: "That person isn't in the space any more.",
  no_request: 'That request was already handled.',
  bad_duration: "That mute length isn't allowed.",
};

const clean = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const isMod = (sp) => RANK[sp.you.role] >= RANK.moderator;
const isOwner = (sp) => sp.you.role === 'owner';
const onlineCount = (sp) => sp.members.filter((m) => m.online).length;

function fmtDuration(ms) {
  if (ms < 60000) return `${Math.round(ms / 1000)} s`;
  return `${Math.round(ms / 60000)} min`;
}

// ============================================================================
// Network
// ============================================================================

const net = new Net({
  url: serverWsUrl,
  onOpen: () => net.send({ t: 'hello', clientId: S.clientId, name: S.name }),
  onStatus: (status) => {
    S.conn = status;
    schedule();
  },
  onFrame,
});

function onFrame(f) {
  const sp = f.space && typeof f.space === 'string' ? S.spaces.get(f.space) : null;

  switch (f.t) {
    case 'ready': {
      S.me = f.you;
      S.conn = 'online';
      S.listing = f.spaces;
      const mine = new Set(f.mine ?? []);
      for (const code of [...S.spaces.keys()]) if (!mine.has(code)) S.spaces.delete(code);
      // The server already queued 'joined' for each of our spaces; once they land,
      // confirm pending requests and resend anything that never got an ack.
      checkBattery();
      setTimeout(() => {
        for (const code of S.waiting.keys()) net.send({ t: 'space.join', space: code });
        for (const m of S.outbox.values()) {
          if (m.state === 'sending') net.send(outboxFrame(m));
        }
      }, 0);
      break;
    }

    case 'spaces':
      S.listing = f.spaces;
      break;

    case 'joined': {
      const code = f.space.code;
      const wasWaiting = S.waiting.has(code);
      S.spaces.set(code, {
        info: f.space,
        you: { ...f.you, muted: Boolean(f.members.find((m) => m.uid === f.you.uid)?.muted) },
        members: f.members,
        history: f.history,
        pinned: f.pinned,
        pending: f.pending ?? [],
      });
      for (const m of f.history) S.outbox.delete(m.id); // acked while we were away
      if (wasWaiting) {
        S.waiting.delete(code);
        saveWaiting();
        if (current.code !== code) toast(`You're in ${f.space.name}.`);
      }
      if (S.intent === code || S.intent === 'create') {
        S.intent = null;
        go(`/s/${code}`);
      }
      break;
    }

    case 'join.pending':
      S.waiting.set(f.space, f.name);
      saveWaiting();
      if (S.intent === f.space) {
        S.intent = null;
        go(`/s/${f.space}`);
      }
      break;

    case 'join.request':
      if (sp && !sp.pending.some((p) => p.uid === f.uid)) {
        sp.pending.push({ uid: f.uid, name: f.name });
        toast(`${f.name} wants to join ${sp.info.name}.`);
        buzz();
      }
      break;

    case 'join.resolved':
      if (sp) sp.pending = sp.pending.filter((p) => p.uid !== f.uid);
      break;

    case 'left': {
      const name = sp?.info.name ?? S.waiting.get(f.space) ?? 'the space';
      if (f.denied) toast(`Your request to join ${name} was declined.`);
      dropSpace(f.space);
      break;
    }

    case 'kicked': {
      const name = sp?.info.name ?? 'a space';
      toast(f.banned ? `You were removed from ${name} and can't rejoin.` : `You were removed from ${name}.`, 'bad');
      dropSpace(f.space);
      break;
    }

    case 'closed': {
      const name = sp?.info.name ?? S.waiting.get(f.space) ?? 'A space';
      toast(`${name} was closed.`);
      dropSpace(f.space);
      break;
    }

    case 'members':
      if (sp) {
        sp.members = f.members;
        const meRow = f.members.find((m) => m.uid === S.me?.uid);
        if (meRow) sp.you = { ...sp.you, role: meRow.role, muted: meRow.muted };
      }
      break;

    case 'msg': {
      const target = S.spaces.get(f.msg.space);
      if (!target || target.history.some((m) => m.id === f.msg.id)) break;
      insertMessage(target, f.msg);
      S.typing.get(f.msg.space)?.delete(f.msg.from.uid); // they sent it, so they're done typing
      const viewing = current.view === 'chat' && current.code === f.msg.space && document.visibilityState === 'visible';
      if (!viewing) {
        S.unread.set(f.msg.space, (S.unread.get(f.msg.space) ?? 0) + 1);
        if (f.msg.mentions?.includes(S.me?.uid)) S.mentioned.add(f.msg.space);
        buzz();
      }
      break;
    }

    case 'ack': {
      const out = S.outbox.get(f.id);
      const target = S.spaces.get(f.space);
      if (!out) break;
      S.outbox.delete(f.id);
      if (target && !target.history.some((m) => m.id === f.id)) {
        const text = clean(out.text, target.info.rules.maxLen);
        insertMessage(target, {
          id: f.id,
          space: f.space,
          from: { uid: S.me.uid, name: S.name, role: target.you.role },
          text,
          quick: target.info.rules.quick.includes(text),
          ts: f.ts,
          ...(out.quote ? { replyTo: out.quote } : {}),
          ...(out.fwd ? { fwd: out.fwd } : {}),
        });
      }
      break;
    }

    case 'receipts':
      if (sp) {
        for (const item of f.items) {
          const msg = sp.history.find((m) => m.id === item.id);
          if (msg) {
            msg.seenBy = item.seenBy;
            msg.seenCount = item.count;
          }
        }
      }
      break;

    case 'pinned':
      if (sp) sp.pinned = f.ids ?? [];
      break;

    case 'typing': {
      if (!sp || f.uid === S.me?.uid) break;
      let who = S.typing.get(f.space);
      if (!who) S.typing.set(f.space, (who = new Map()));
      who.set(f.uid, { name: f.name, until: Date.now() + 4500 });
      setTimeout(schedule, 4600); // and drop them again when it runs out
      break;
    }

    case 'edited':
      if (sp) {
        const m = sp.history.find((x) => x.id === f.id);
        if (m) {
          m.text = f.text;
          m.edited = f.edited;
          m.quick = sp.info.rules.quick.includes(f.text);
          if (f.mentions?.length) m.mentions = f.mentions;
          else delete m.mentions;
        }
        for (const r of sp.history) if (r.replyTo?.id === f.id) r.replyTo.text = f.text.slice(0, QUOTE_LEN);
        if (S.replying.get(f.space)?.id === f.id) S.replying.get(f.space).text = f.text.slice(0, QUOTE_LEN);
      }
      break;

    case 'deleted':
      if (sp) {
        const m = sp.history.find((x) => x.id === f.id);
        if (m) {
          m.deleted = f.by;
          m.text = '';
          m.quick = false;
          delete m.edited;
          delete m.react;
          delete m.replyTo;
          delete m.seenBy;
          delete m.fwd;
          delete m.mentions;
        }
        for (const r of sp.history) if (r.replyTo?.id === f.id) r.replyTo.text = '';
        sp.pinned = (sp.pinned ?? []).filter((x) => x !== f.id);
        if (S.replying.get(f.space)?.id === f.id) S.replying.delete(f.space);
        if (S.editing.get(f.space)?.id === f.id) {
          composers.get(f.space)?.cancel();
          toast('That message was deleted.');
        }
      }
      break;

    case 'reacted':
      if (sp) {
        const m = sp.history.find((x) => x.id === f.id);
        if (m) {
          if (f.react && Object.keys(f.react).length) m.react = f.react;
          else delete m.react;
        }
      }
      break;

    case 'rules':
      if (sp) {
        sp.info = { ...sp.info, name: f.name, description: f.description, rules: f.rules };
        if (S.saving === f.space) {
          S.saving = null;
          toast('Rules saved.');
          go(`/s/${f.space}`);
        }
      }
      break;

    case 'error':
      onError(f);
      break;
  }
  schedule();
}

function onError(f) {
  const out = f.id && S.outbox.get(f.id);
  if (out) {
    if ((f.code === 'slow_mode' || f.code === 'rate_limited') && f.retryAfterMs) {
      out.state = 'waiting';
      setTimeout(() => {
        if (!S.outbox.has(out.id)) return;
        out.state = 'sending';
        net.send(outboxFrame(out));
        schedule();
      }, f.retryAfterMs + 60);
    } else {
      out.state = 'failed';
      out.reason = ERR[f.code] ?? 'It could not be sent.';
      if (f.code === 'muted' || f.code === 'read_only') toast(ERR[f.code], 'bad');
    }
    return;
  }
  if (f.code === 'not_ready') return;
  if (f.code === 'bad_pin' && f.space) {
    S.intent = null;
    const listed = S.listing.find((s) => s.code === f.space);
    return pinSheet(f.space, listed?.name, true);
  }
  if (f.ref === 'space.join' || f.ref === 'space.create' || ['banned', 'space_full'].includes(f.code)) S.intent = null;
  if (S.saving && f.ref === 'space.update') S.saving = null;
  toast(ERR[f.code] ?? 'Something went wrong. Try again.', 'bad');
}

function insertMessage(sp, msg) {
  const list = sp.history;
  list.push(msg);
  if (list.length > 1 && list[list.length - 2].ts > msg.ts) list.sort((a, b) => a.ts - b.ts);
  if (list.length > HISTORY_CAP) list.splice(0, list.length - HISTORY_CAP);
}

function dropSpace(code) {
  S.spaces.delete(code);
  S.waiting.delete(code);
  S.unread.delete(code);
  saveWaiting();
  for (const [id, m] of S.outbox) if (m.space === code) S.outbox.delete(id);
  if (current.code === code) go('/');
}

function buzz() {
  try {
    navigator.vibrate?.(35);
  } catch {
    /* not supported */
  }
}

// ---- actions ---------------------------------------------------------------

function requireOnline() {
  if (S.conn === 'online') return true;
  toast("You're not connected right now. Trying again…", 'bad');
  net.check();
  return false;
}

function joinSpace(code, pin) {
  if (!requireOnline()) return;
  if (S.spaces.has(code)) return go(`/s/${code}`);
  S.intent = code;
  net.send({ t: 'space.join', space: code, ...(pin ? { pin } : {}) });
}

function sendText(code, raw) {
  // If a reply is in progress, this message answers it, then the reply context is done.
  const quote = S.replying.get(code) ?? null;
  S.replying.delete(code);
  queueMessage(code, raw, { quote });
}

// Puts a message in the outbox and sends it. `quote` makes it a reply; `fwd` ({ name }) marks it as
// forwarded from someone.
function queueMessage(code, raw, { quote = null, fwd = null } = {}) {
  const sp = S.spaces.get(code);
  const text = clean(raw, sp?.info.rules.maxLen ?? 1000);
  if (!sp || !text) return null;
  const id = newId();
  S.outbox.set(id, { id, space: code, text, at: Date.now(), state: 'sending', ...(quote ? { quote } : {}), ...(fwd ? { fwd } : {}) });
  S.lastPost.set(code, Date.now());
  net.send({ t: 'msg.send', space: code, id, text, ...(quote ? { replyTo: quote.id } : {}), ...(fwd ? { fwd } : {}) });
  schedule();
  return id;
}

// What a resend of an outbox message looks like.
const outboxFrame = (m) => ({ t: 'msg.send', space: m.space, id: m.id, text: m.text, ...(m.quote ? { replyTo: m.quote.id } : {}), ...(m.fwd ? { fwd: m.fwd } : {}) });

// ---- reply / edit / delete / react -----------------------------------------

const composers = new Map(); // space code -> { reply(m), edit(m), cancel() } for the open composer
const typedAt = new Map(); // space code -> when we last told the others we were typing

const quoteOf = (m) => ({ id: m.id, uid: m.from.uid, name: m.from.name, text: m.text.slice(0, QUOTE_LEN) });

function reactTo(code, id, emoji) {
  if (!requireOnline()) return;
  net.send({ t: 'msg.react', space: code, id, emoji });
  tap();
}

function jumpTo(id) {
  const el = document.querySelector(`.thread [data-id="${CSS.escape(id)}"]`);
  if (!el) return toast('That message is no longer here.');
  el.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1500);
}

function slowWait(sp, code) {
  const slow = sp.info.rules.slowMs;
  if (!slow || isMod(sp)) return 0;
  return Math.max(0, (S.lastPost.get(code) ?? 0) + slow - Date.now());
}

// ============================================================================
// Routing and rendering
// ============================================================================

const app = document.getElementById('app');
let current = { view: null, code: null };
let mounted = null;
let queued = false;

function go(path) {
  if (location.hash !== `#${path}`) location.hash = path;
  else schedule();
}

function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'help') return { view: 'help' };
  if (!S.name) return { view: 'welcome' };
  if (parts[0] === 's' && parts[1]) {
    const code = parts[1].toUpperCase().slice(0, 12);
    const sp = S.spaces.get(code);
    if (!sp) return { view: 'chat', code, state: S.waiting.has(code) ? 'wait' : 'out' };
    if (parts[2] === 'people') return { view: 'people', code };
    if (parts[2] === 'rules' && isOwner(sp)) return { view: 'rules', code };
    return { view: 'chat', code, state: 'in' };
  }
  return { view: 'home' };
}

function schedule() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    render();
  });
}

// How "deep" each screen is, so navigation can slide forward or back.
const DEPTH = { welcome: 0, home: 1, help: 2, chat: 2, people: 3, rules: 4 };
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

function render() {
  renderConn();
  updateTitle();
  const r = route();
  const key = [r.view, r.code, r.state].filter(Boolean).join(':');
  current = r;
  if (!mounted || mounted.key !== key) {
    const prev = mounted;
    const view = VIEWS[r.view](r);
    mounted = { key, name: r.view, ...view };
    const next = mounted;
    const swap = () => {
      app.replaceChildren(view.el);
      window.scrollTo(0, 0);
      next.update?.();
      next.entered?.();
    };

    let dir = 'none';
    if (prev) {
      const a = DEPTH[prev.name];
      const b = DEPTH[r.view];
      dir = b > a ? 'forward' : b < a ? 'back' : 'fade';
    }
    if (dir === 'none' || reducedMotion()) {
      swap();
    } else if (document.startViewTransition) {
      root.dataset.nav = dir;
      const t = document.startViewTransition(swap);
      // Chrome aborts a transition when the viewport changes mid-way (the keyboard opening,
      // rotating). That is harmless, but its promises reject, so each one is handled.
      t.ready.catch(() => {});
      t.updateCallbackDone.catch(() => {});
      t.finished
        .catch(() => {})
        .finally(() => {
          if (root.dataset.nav === dir) delete root.dataset.nav;
          if (!view.el.isConnected && mounted === next) swap(); // never leave the screen empty
        });
    } else {
      swap();
      view.el.classList.add(`enter-${dir}`);
    }
    return;
  }
  // Views build off-screen during a transition; only touch them once attached.
  if (mounted.el.isConnected) mounted.update?.();
}

function renderConn() {
  const bar = document.getElementById('conn');
  if (!S.name || S.conn === 'online') {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  bar.className = `conn ${S.conn}`;
  bar.replaceChildren(
    h('span', { class: 'spin', 'aria-hidden': 'true' }),
    S.conn === 'connecting' ? (isOnline() ? 'Connecting to the server…' : 'Connecting to the host…') : (isOnline() ? "Can't reach the server. Retrying…" : "Can't reach the host. Retrying…"),
    h('a', { href: '#/help' }, 'Help'),
  );
}

function updateTitle() {
  const n = [...S.unread.values()].reduce((a, b) => a + b, 0);
  document.title = n ? `(${n}) Frequency` : 'Frequency';
}

window.addEventListener('hashchange', () => {
  closeSheet();
  schedule();
});
document.addEventListener('visibilitychange', schedule);
setInterval(() => mounted?.tick?.(), 500);

// ============================================================================
// Keyboard and viewport
// ============================================================================
// Chrome on Android is told (in the viewport meta tag) to shrink the page when the
// keyboard opens. We still track the visible area, so anything pinned to the bottom
// can sit above the keyboard on browsers that overlay it instead, and so the field
// being typed in is scrolled into view once the keyboard has finished opening.

const root = document.documentElement;
const isTyping = (el) => el?.matches?.('input:not([type=checkbox]):not([type=radio]), textarea, [contenteditable="true"]');
let lastHeight = window.innerHeight;
let typingTimer = null; // declared before syncViewport() first runs below

// When the keyboard opens, Chrome shrinks the page in a single step, so anything
// pinned to the bottom (sheets, the composer, the save bar) would snap up. Instead we
// play that jump back as a short glide (FLIP), so it moves with the keyboard.
function glide(el, fromY) {
  if (!el?.animate || reducedMotion()) return;
  el.animate([{ transform: `translateY(${fromY}px)` }, { transform: 'translateY(0)' }], {
    duration: 260,
    easing: 'cubic-bezier(.2, .8, .2, 1)',
  });
}

function syncViewport() {
  // Browsers that overlay the keyboard instead of resizing: lift bottom sheets by its height.
  const vv = window.visualViewport;
  const keyboard = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
  root.style.setProperty('--kb', `${Math.round(keyboard)}px`);

  const height = window.innerHeight;
  const delta = height - lastHeight;
  lastHeight = height;
  if (Math.abs(delta) > 1) {
    for (const el of document.querySelectorAll('.sheet-wrap.open .sheet, .chat .bottom, .dock')) glide(el, -delta);
    mounted?.onResize?.();
  }
  if (!isTyping(document.activeElement)) settleTyping();
}

window.visualViewport?.addEventListener('resize', syncViewport);
window.addEventListener('resize', syncViewport);
syncViewport();

// body.typing hides the floating button. It is added the instant a field is focused
// (before the keyboard moves anything) and removed only once the keyboard has closed,
// so the button never jumps around on its way in or out.
function settleTyping() {
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => document.body.classList.toggle('typing', isTyping(document.activeElement)), 450);
}
document.addEventListener('focusin', (e) => {
  if (!isTyping(e.target)) return;
  clearTimeout(typingTimer);
  document.body.classList.add('typing');
});
document.addEventListener('focusout', settleTyping);

// Light haptic tick on Android; silently does nothing elsewhere.
function tap(ms = 8) {
  try {
    navigator.vibrate?.(ms);
  } catch {
    /* not supported */
  }
}

// ============================================================================
// Shared building blocks
// ============================================================================

// A section that opens and closes smoothly (height + fade) instead of popping in.
function reveal(open, ...kids) {
  const el = h('div', { class: `reveal${open ? ' open' : ''}`, inert: !open }, h('div', { class: 'reveal-inner' }, ...kids));
  el.setOpen = (v) => {
    el.classList.toggle('open', v);
    el.inert = !v;
  };
  return el;
}

function seg(label, options, value, onChange) {
  const el = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label, style: { '--n': options.length } });
  const paint = (v) => {
    [...el.children].forEach((b, i) => {
      const on = b.dataset.v === v;
      b.setAttribute('aria-checked', String(on));
      if (on) el.style.setProperty('--idx', i);
    });
  };
  for (const [v, text] of options) {
    el.append(h('button', {
      type: 'button',
      role: 'radio',
      'data-v': v,
      onclick: () => {
        paint(v);
        onChange(v);
      },
    }, text));
  }
  paint(value);
  el.set = paint;
  return el;
}

function toggleRow(label, hint, checked, onChange) {
  const btn = h('button', { class: 'tog', type: 'button', role: 'switch', 'aria-checked': String(checked), 'aria-label': label });
  btn.addEventListener('click', () => {
    const next = btn.getAttribute('aria-checked') !== 'true';
    btn.setAttribute('aria-checked', String(next));
    onChange(next);
  });
  return h('div', { class: 'set row' }, h('div', {}, h('div', { class: 'l' }, label), hint && h('div', { class: 'hint' }, hint)), btn);
}

function menuItem(name, label, onClick, cls = '') {
  return h('button', { class: `menu-item ${cls}`.trim(), type: 'button', onclick: onClick }, icon(name), h('span', {}, label));
}

function joinTag(s) {
  if (s.post === 'mods') return h('span', { class: 'tag' }, icon('horn'), 'Announcements');
  if (s.join === 'pin') return h('span', { class: 'tag' }, icon('lock'), 'PIN');
  if (s.join === 'approval') return h('span', { class: 'tag' }, icon('ask'), 'Ask to join');
  return h('span', { class: 'tag' }, icon('open'), 'Open');
}

// ============================================================================
// Sheets
// ============================================================================

// Forget everything about the server we were on and connect afresh (used when switching
// between Local and Online, or after changing the online address).
function resetServerState(mode) {
  S.mode = mode;
  store.set('mode', mode);
  S.clientId = store.get(keyFor('clientId', mode)) || newId();
  store.set(keyFor('clientId', mode), S.clientId);
  S.waiting = new Map(loadJSON(keyFor('waiting', mode), []));
  S.me = null;
  S.listing = [];
  S.spaces.clear();
  S.unread.clear();
  S.outbox.clear();
  S.lastPost.clear();
  S.seenSent.clear();
  S.drafts.clear();
  S.intent = null;
  S.saving = null;
  S.info = null;
  S.conn = 'connecting';
  closeSheet();
  net.restart();
  go('/');
  schedule();
}

function switchMode(mode) {
  // Join with nobody chosen yet, or tapped again while joined: pick a chat.
  if (mode === 'join' && (S.mode === 'join' || !S.joinUrl)) return joinSheet();
  if (mode === S.mode) return;
  if (mode === 'online' && !S.onlineUrl) return openOnlineSheet(() => switchMode('online'));
  resetServerState(mode);
  // Online and Join: this phone is only a client (no notification, no locks). Host: start hosting again.
  try {
    hostBridge()?.setHosting({ enabled: mode === 'local' });
  } catch {
    /* older host build */
  }
  // Choosing Host by hand means "stay a host": opening the app won't pull this phone into someone else's chat.
  if (mode === 'local') store.set('hostPinned', '1');
  toast(mode === 'online' ? 'Connected to the online server.' : mode === 'join' ? `Joined ${joinLabel()}.` : 'Hosting on your Wi-Fi.');
}

const joinLabel = () => S.joinName || S.joinUrl.replace(/^https?:\/\//, '');

// Joins another phone's chat on this Wi-Fi.
function joinHost(url, name = '') {
  const origin = new URL(url).origin;
  S.joinUrl = origin;
  S.joinName = name;
  store.set('joinUrl', origin);
  store.set('joinName', name);
  store.set('hostPinned', '0');
  S.nearby = [];
  resetServerState('join');
  try {
    hostBridge()?.setHosting({ enabled: false });
  } catch {
    /* older host build */
  }
  toast(`Joined ${joinLabel()}.`);
}

// Other Frequency hosts on this Wi-Fi, best first (most people). null when this app can't search.
async function findHosts() {
  const host = hostBridge();
  if (!host?.discover) return null;
  try {
    const found = await host.discover();
    return (found?.hosts ?? []).filter((x) => x && typeof x.url === 'string');
  } catch {
    return [];
  }
}

// How busy this phone's own chat is, so two phones that both host settle on one (the busier one, then the lower address).
async function outranksSelf(other) {
  try {
    const mine = await (await fetch('/healthz', { cache: 'no-store' })).json();
    const info = await (await fetch('/api/info', { cache: 'no-store' })).json();
    const ip = (info?.url ?? '').replace(/^https?:\/\//, '').split(':')[0];
    const num = (a) => a.split('.').reduce((n, x) => n * 256 + Number(x), 0);
    const users = Number(mine?.users ?? 0);
    if (other.users !== users) return other.users > users;
    return !ip || num(other.ip) < num(ip);
  } catch {
    return true;
  }
}

let checkingHosts = false;
// On opening the app (and a little after): look for a host on the Wi-Fi and join it, so people on the same
// Wi-Fi end up in one chat without typing anything. Only the first look joins on its own; later ones just
// offer, so two phones that start together can't join each other.
async function autoConnect(first = false) {
  if (checkingHosts || !hostBridge()?.discover || S.mode === 'online') return;
  if (S.mode === 'join' ? !S.autoConnect : false) return;
  checkingHosts = true;
  try {
    const found = await findHosts();
    if (!found || S.mode === 'online') return;
    if (S.mode === 'join') {
      // Rejoin the same host; only move if it's gone and another one is there.
      if (!found.length || found.some((x) => x.url === S.joinUrl)) return;
      if (S.autoConnect) joinHost(found[0].url, found[0].name ?? '');
      return;
    }
    if (!found.length) {
      S.nearby = [];
    } else if (first && S.autoConnect && store.get('hostPinned') !== '1' && await outranksSelf(found[0])) {
      return joinHost(found[0].url, found[0].name ?? '');
    } else {
      S.nearby = found;
    }
    schedule();
  } finally {
    checkingHosts = false;
  }
}

// The sheet for joining a chat: hosts found on this Wi-Fi, the camera, an address, and the auto-connect switch.
function joinSheet() {
  sheet('Join a chat on this Wi-Fi', (close) => {
    const status = h('p', { class: 'sheet-text', role: 'status' });
    const list = h('div', { class: 'host-list' });
    const search = h('button', { class: 'btn ghost', type: 'button', onclick: () => look() }, 'Search again');
    const note = h('p', { class: 'field-note', id: 'join-note', role: 'status' });
    const input = h('input', {
      class: 'field', id: 'join-host', inputmode: 'url', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false',
      placeholder: '192.168.0.12:3000', enterkeyhint: 'go', 'aria-describedby': 'join-note',
    });
    const fail = (text) => {
      note.className = 'field-note bad';
      note.textContent = text;
      input.setAttribute('aria-invalid', 'true');
    };
    input.addEventListener('input', () => {
      input.removeAttribute('aria-invalid');
      note.className = 'field-note';
      note.textContent = '';
    });
    const joinTo = (text) => {
      if (/^https:/i.test(String(text).trim())) return fail('That’s an online link. Open it in a browser, or switch this app to Online.');
      const found = parseHostAddress(text);
      if (found.error) return fail(found.error);
      close();
      joinHost(found.url);
    };
    async function look() {
      search.disabled = true;
      list.replaceChildren();
      status.textContent = 'Looking for chats on this Wi-Fi…';
      const found = await findHosts();
      search.disabled = false;
      if (found === null) {
        status.textContent = 'This app can’t search for chats. Scan a QR code or type the address below.';
        return;
      }
      status.textContent = found.length
        ? `Found ${plural(found.length, 'chat')} on this Wi-Fi. Tap one to join.`
        : 'No chats found. Ask the host to open Frequency on their phone, then search again.';
      list.replaceChildren(...found.map((x) => h('button', {
        class: 'host-row',
        type: 'button',
        onclick: () => {
          close();
          joinHost(x.url, x.name ?? '');
        },
      }, h('b', {}, x.name || x.url.replace(/^https?:\/\//, '')),
      h('small', {}, `${x.url.replace(/^https?:\/\//, '')} · ${plural(x.users ?? 0, 'person', 'people')}`))));
    }
    const scan = async () => {
      try {
        const got = await hostBridge().scanQr();
        if (got?.text) joinTo(got.text);
      } catch {
        fail('Couldn’t open the camera. Check that Frequency is allowed to use it.');
      }
    };
    look();
    return h('form', {
      class: 'sheet-body',
      novalidate: true,
      onsubmit: (e) => {
        e.preventDefault();
        joinTo(input.value);
      },
    },
    h('h3', { class: 'sheet-title' }, 'Join a chat on this Wi-Fi'),
    status,
    list,
    h('div', { class: 'sheet-actions' }, search, h('button', { class: 'btn ghost', type: 'button', onclick: scan }, icon('qr'), 'Scan QR code')),
    h('label', { class: 'label-sm', for: 'join-host' }, 'Or type the host’s address'),
    h('div', { class: 'join-row' }, input, h('button', { class: 'btn zap', type: 'submit' }, 'Join')),
    note,
    toggleRow('Connect automatically', 'When you open the app, join a chat on the Wi-Fi if there is one.', S.autoConnect, (on) => {
      S.autoConnect = on;
      store.set('autoConnect', on ? '1' : '0');
    }),
    h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'Close'));
  });
}

// While this phone hosts, Android may stop the app to save battery and drop everyone. Ask once,
// in plain words, to be exempt. Not shown again once allowed or dismissed (and not at all when the
// host app is too old to know how to ask).
let batteryChecked = false;
async function checkBattery() {
  const host = hostBridge();
  if (batteryChecked || !host?.batteryStatus || S.mode !== 'local') return;
  batteryChecked = true;
  try {
    const status = await host.batteryStatus();
    S.batteryExempt = Boolean(status.exempt);
    S.maker = String(status.maker ?? '');
    if (status.exempt) return store.set('batteryAsked', '1');
    if (store.get('batteryAsked') === '1') return;
    setTimeout(() => {
      if (S.mode === 'local' && !document.querySelector('.sheet-wrap')) openBatterySheet();
    }, 2000);
  } catch {
    /* keep going: this is only a nudge */
  }
}

function openBatterySheet() {
  const host = hostBridge();
  const phoneMaker = /xiaomi|redmi|poco/.test(S.maker ?? '');
  store.set('batteryAsked', '1');
  sheet('Keep hosting running', (close) =>
    h('div', { class: 'sheet-body' },
      h('h3', { class: 'sheet-title' }, 'Keep hosting running'),
      h('p', { class: 'sheet-text' }, 'To save battery, Android can stop apps that run in the background. If it stops Frequency, everyone on your Wi-Fi is disconnected.'),
      h('p', { class: 'sheet-text' }, 'Allow Frequency to run without battery limits so it keeps going with the screen off.'),
      h('div', { class: 'sheet-actions' },
        h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'Not now'),
        h('button', {
          class: 'btn zap',
          type: 'button',
          onclick: () => {
            close();
            host?.requestBatteryExemption?.();
            S.batteryExempt = true; // asked; Android remembers the answer
          },
        }, 'Allow')),
      phoneMaker && h('button', {
        class: 'link',
        type: 'button',
        onclick: () => host?.openAutostart?.(),
      }, 'Also turn on autostart (Xiaomi)')));
}

// A browser can't connect to a Wi-Fi host from a secure (https) page, so the way in is to open the
// host's own page: scan its QR code, or type the address shown under it.
function wifiGuideSheet() {
  sheet('Join a Wi-Fi chat', (close) => {
    const input = h('input', {
      class: 'field',
      id: 'wifi-host',
      inputmode: 'url',
      autocapitalize: 'none',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: '192.168.0.12:3000',
      enterkeyhint: 'go',
      autofocus: true,
      'aria-describedby': 'wifi-note',
    });
    const note = h('p', { class: 'field-note', id: 'wifi-note', role: 'status' });
    const open = h('button', { class: 'btn zap', type: 'submit' }, 'Open');
    const showError = (text) => {
      note.className = 'field-note bad';
      note.textContent = text;
      input.setAttribute('aria-invalid', 'true');
    };
    input.addEventListener('input', () => {
      input.removeAttribute('aria-invalid');
      note.className = 'field-note';
      note.textContent = '';
    });
    return h('form', {
      class: 'sheet-body',
      novalidate: true,
      onsubmit: (e) => {
        e.preventDefault();
        const found = parseHostAddress(input.value);
        if (found.error) {
          showError(found.error);
          input.focus();
          return;
        }
        // The browser can't check the host first (a secure page may not talk to a Wi-Fi address),
        // so say what's happening and what to check if nothing loads.
        input.value = `${found.host}:${found.port}`;
        note.className = 'field-note';
        note.textContent = `Opening ${found.url}. If nothing loads, check the address, and that you’re on the same Wi-Fi as the host.`;
        open.disabled = true;
        open.textContent = 'Opening…';
        setTimeout(() => {
          open.disabled = false;
          open.textContent = 'Open';
        }, 8000);
        location.href = found.url;
      },
    },
    h('h3', { class: 'sheet-title' }, 'Join a Wi-Fi chat'),
    h('p', { class: 'sheet-text' }, 'A chat on your Wi-Fi runs on the host’s phone, so you open its page directly. Make sure you’re on the same Wi-Fi.'),
    h('p', { class: 'sheet-text' }, 'Easiest: scan the QR code the host shows, with your camera. Or type the address shown under it.'),
    h('label', { class: 'label-sm', for: 'wifi-host' }, 'Host address'),
    input,
    note,
    h('div', { class: 'sheet-actions' },
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'Cancel'),
      open));
  });
}

// On a Wi-Fi host's own page in a browser, the way back to the online site. Needs internet, so say so when there isn't any.
function goOnline() {
  if (navigator.onLine === false) return toast('You’re not connected to the internet, so Online isn’t available right now.', 'bad');
  location.href = `${DEFAULT_ONLINE_URL}/app/`;
}

function openOnlineSheet(onSaved) {
  sheet('Online server', (close) => {
    const input = h('input', {
      class: 'field',
      id: 'server-url',
      type: 'url',
      inputmode: 'url',
      autocapitalize: 'none',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: 'chat.example.com',
      value: S.onlineUrl,
      enterkeyhint: 'go',
    });
    return h('form', {
      class: 'sheet-body',
      onsubmit: (e) => {
        e.preventDefault();
        const url = normalizeServerUrl(input.value);
        if (!url) return toast('Enter a web address, like chat.example.com.', 'bad');
        const changed = url !== S.onlineUrl;
        S.onlineUrl = url;
        store.set('onlineUrl', url);
        close();
        if (onSaved) onSaved();
        else if (changed && S.mode === 'online') resetServerState('online');
      },
    },
    h('h3', { class: 'sheet-title' }, 'Online server'),
    h('p', { class: 'sheet-text' }, 'The address of the Frequency server on the internet. Whoever runs it can give you this.'),
    h('label', { class: 'label-sm', for: 'server-url' }, 'Address'),
    input,
    h('div', { class: 'sheet-actions' },
      h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'Cancel'),
      h('button', { class: 'btn zap', type: 'submit' }, S.mode === 'online' || onSaved ? 'Save and connect' : 'Save')));
  });
}

function openProfile() {
  sheet('Your name', (close) => {
    const input = h('input', { class: 'field', id: 'rename', maxlength: 24, value: S.name, autocomplete: 'nickname', autofocus: true, enterkeyhint: 'done' });
    return h('form', {
      class: 'sheet-body',
      onsubmit: (e) => {
        e.preventDefault();
        const name = clean(input.value, 24);
        if (!name) return toast('Your name can’t be empty.', 'bad');
        S.name = name;
        store.set('name', name);
        net.send({ t: 'hello', clientId: S.clientId, name });
        close();
        toast('Name updated.');
      },
    },
    h('h3', { class: 'sheet-title' }, 'Your name'),
    h('p', { class: 'sheet-text' }, 'This is how you appear in every space.'),
    h('label', { class: 'sr', for: 'rename' }, 'Name'),
    input,
    h('div', { class: 'sheet-actions' }, h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'Cancel'), h('button', { class: 'btn zap', type: 'submit' }, 'Save')));
  });
}

function openCreate() {
  if (!requireOnline()) return;
  const draft = { join: 'open', listed: true };
  sheet('New space', (close) => {
    const name = h('input', { class: 'field', id: 'sp-name', maxlength: 40, placeholder: 'For example: Study group', autofocus: true, autocomplete: 'off' });
    const desc = h('input', { class: 'field', id: 'sp-desc', maxlength: 120, placeholder: 'What is it for? (optional)', autocomplete: 'off' });
    const pin = h('input', { class: 'field mono-field', id: 'sp-pin', maxlength: 16, placeholder: 'At least 3 characters', autocomplete: 'off', inputmode: 'text' });
    const pinRow = reveal(false, h('div', { class: 'field-row' }, h('label', { for: 'sp-pin', class: 'label-sm' }, 'PIN'), pin));
    return h('form', {
      class: 'sheet-body',
      onsubmit: (e) => {
        e.preventDefault();
        const n = clean(name.value, 40);
        if (n.length < 2) {
          name.focus();
          return toast('Give the space a name (2 characters or more).', 'bad');
        }
        if (draft.join === 'pin' && clean(pin.value, 16).length < 3) {
          pin.focus();
          return toast(ERR.pin_required, 'bad');
        }
        S.intent = 'create';
        net.send({
          t: 'space.create',
          name: n,
          description: clean(desc.value, 120),
          rules: { join: draft.join, listed: draft.listed },
          ...(draft.join === 'pin' ? { pin: clean(pin.value, 16) } : {}),
        });
        close();
      },
    },
    h('h3', { class: 'sheet-title' }, 'Start a space'),
    h('p', { class: 'sheet-text' }, 'You’ll be its owner. You can change everything later in its rules.'),
    h('div', { class: 'field-row' }, h('label', { for: 'sp-name', class: 'label-sm' }, 'Name'), name),
    h('div', { class: 'field-row' }, h('label', { for: 'sp-desc', class: 'label-sm' }, 'Description'), desc),
    h('div', { class: 'field-row' }, h('span', { class: 'label-sm' }, 'Who can get in'),
      seg('Who can get in', [['open', 'Anyone'], ['pin', 'With PIN'], ['approval', 'I approve']], 'open', (v) => {
        draft.join = v;
        pinRow.setOpen(v === 'pin');
      })),
    pinRow,
    toggleRow('Show on the nearby list', 'Off means people need the code to find it.', true, (v) => (draft.listed = v)),
    h('div', { class: 'sheet-actions' }, h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'Cancel'), h('button', { class: 'btn zap', type: 'submit' }, 'Create space')));
  });
}

function pinSheet(code, name, retry = false) {
  sheet('Enter PIN', (close) => {
    const pin = h('input', { class: 'field mono-field', id: 'join-pin', maxlength: 16, autofocus: true, autocomplete: 'off', enterkeyhint: 'go' });
    return h('form', {
      class: 'sheet-body',
      onsubmit: (e) => {
        e.preventDefault();
        const value = clean(pin.value, 16);
        if (!value) return pin.focus();
        close();
        joinSpace(code, value);
      },
    },
    h('h3', { class: 'sheet-title' }, name ? `Join ${name}` : `Join ${code}`),
    h('p', { class: `sheet-text${retry ? ' bad-text' : ''}` }, retry ? "That PIN didn't work. Check with whoever runs the space." : 'This space needs a PIN. Ask whoever runs it.'),
    h('label', { class: 'sr', for: 'join-pin' }, 'PIN'),
    pin,
    h('div', { class: 'sheet-actions' }, h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'Cancel'), h('button', { class: 'btn zap', type: 'submit' }, 'Join')));
  });
}

async function openInvite(sp, { hosting = false } = {}) {
  // The address can change (new Wi-Fi), so ask every time.
  const joined = Boolean(hostBridge()) && S.mode === 'join';
  try {
    S.info = joined ? null : await (await fetch('/api/info', { cache: 'no-store' })).json();
  } catch {
    S.info = null;
  }
  try {
    if (joined) throw new Error('not hosting');
    const health = await (await fetch('/healthz', { cache: 'no-store' })).json();
    S.hostPeople = Math.max(0, (health.users ?? 1) - 1); // everyone except this phone's own chat
  } catch {
    S.hostPeople = 0;
  }
  const online = isOnline();
  const localUrl = joined ? S.joinUrl : (S.info?.url ?? null);
  // Online: the link is the internet server's address. Local: this phone's Wi-Fi address.
  const base = online ? onlineBase() : (localUrl ?? location.origin);
  // An online server's home page is a landing page; the chat itself lives at /app/.
  const url = online ? `${base}/app/` : localUrl;
  const link = sp && url ? `${online ? `${base}/app/` : `${base}/`}#/s/${sp.info.code}` : url;
  const qrSrc = online || joined ? `/qr.svg?u=${encodeURIComponent(link)}` : `/qr.svg?v=${Date.now()}`;
  sheet(hosting ? 'Hosting' : 'Invite people', (close) =>
    h('div', { class: 'sheet-body invite' },
      h('h3', { class: 'sheet-title' }, hosting ? 'You’re hosting' : 'Invite people'),
      h('p', { class: 'sheet-text' }, online
        ? (url ? 'Share this link. Anyone with it can open Frequency in their browser, with nothing to install.' : 'Set the online server address first, then open this again.')
        : url
          ? (hosting ? 'Everyone on the same Wi-Fi can join your chat. They scan this or open the link.' : 'They need to be on the same Wi-Fi as you. Then they scan this or open the link.')
          : 'No Wi-Fi found. Connect this phone to a Wi-Fi network (or turn on its hotspot), then open this again.'),
      url && h('img', { class: 'qr', src: qrSrc, alt: `QR code for ${link}`, width: 216, height: 216 }),
      url && h('div', { class: 'url' }, link),
      hosting && !online && h('div', { class: 'host-stats' }, h('span', { class: 'dot online' }), `${S.hostPeople === 0 ? 'No one else' : plural(S.hostPeople, 'other person', 'other people')} connected`),
      sp && h('div', { class: 'invite-code' },
        h('span', {}, 'Space code'),
        h('b', {}, sp.info.code),
        sp.info.rules.join === 'pin' && h('small', {}, 'They will also need the PIN.'),
        sp.info.rules.join === 'approval' && h('small', {}, 'You will need to approve them.')),
      h('div', { class: 'sheet-actions' },
        h('button', {
          class: 'btn ghost',
          type: 'button',
          onclick: async () => toast((await copyText(link ?? base)) ? 'Link copied.' : "Couldn't copy on this device."),
        }, icon('copy'), 'Copy link'),
        h('button', { class: 'btn zap', type: 'button', onclick: close }, 'Done')),
      hosting && !online && S.batteryExempt === false && h('button', {
        class: 'link',
        type: 'button',
        onclick: () => openBatterySheet(),
      }, icon('bolt'), 'Keep hosting running'),
      hosting && !online && h('button', {
        class: 'link stop-link',
        type: 'button',
        onclick: () => confirmSheet({
          title: 'Stop hosting?',
          body: 'Everyone is disconnected and Frequency closes. Open it again whenever you want to host.',
          action: 'Stop hosting',
          danger: true,
          onConfirm: () => hostBridge()?.quit(),
        }),
      }, icon('exit'), 'Stop hosting')));
}

function messageSheet(sp, m) {
  const code = sp.info.code;
  const mod = isMod(sp);
  const own = m.from.uid === S.me?.uid;
  const pinned = (sp.pinned ?? []).includes(m.id);
  const muted = !mod && sp.you.muted;
  const canPost = mod || (sp.info.rules.post !== 'mods' && !sp.you.muted);
  const mine = Object.keys(m.react ?? {}).find((e) => m.react[e].includes(S.me?.uid));
  sheet('Message options', (close) =>
    h('div', { class: 'sheet-body' },
      !muted && h('div', { class: 'react-bar', role: 'group', 'aria-label': 'React to this message' }, REACTIONS.map((e) => h('button', {
        class: `react-pick${e === mine ? ' mine' : ''}`,
        type: 'button',
        'aria-label': `React ${e}${e === mine ? ' (remove)' : ''}`,
        'aria-pressed': e === mine ? 'true' : 'false',
        onclick: () => {
          close();
          reactTo(code, m.id, e);
        },
      }, e))),
      h('div', { class: 'quote' }, h('div', { class: 'quote-head' }, h('b', {}, m.from.name), h('span', {}, `${m.edited ? 'edited · ' : ''}${clock(m.ts)}`)), h('p', {}, m.text)),
      m.seenBy?.length > 0 && h('p', { class: 'sheet-note' }, `Seen by ${m.seenBy.join(', ')}${m.seenCount > m.seenBy.length ? ` and ${m.seenCount - m.seenBy.length} more` : ''}.`),
      h('div', { class: 'menu' },
        canPost && menuItem('reply', 'Reply', () => {
          close();
          composers.get(code)?.reply(m);
        }),
        menuItem('copy', 'Copy text', async () => {
          close();
          toast((await copyText(m.text)) ? 'Copied.' : "Couldn't copy on this device.");
        }),
        own && canPost && menuItem('edit', 'Edit', () => {
          close();
          composers.get(code)?.edit(m);
        }),
        menuItem('fwd', 'Forward', () => {
          close();
          forwardSheet(sp, m);
        }),
        mod && menuItem('pin', pinned ? 'Unpin' : 'Pin', () => {
          close();
          if (requireOnline()) net.send({ t: 'mod.pin', space: code, id: m.id, on: !pinned });
        }),
        (own || mod) && menuItem('trash', own ? 'Delete' : 'Remove for everyone', () => {
          close();
          confirmSheet({
            title: own ? 'Delete this message?' : 'Remove this message?',
            body: 'It’s deleted for everyone in the space.',
            action: own ? 'Delete' : 'Remove',
            danger: true,
            onConfirm: () => (requireOnline() ? net.send({ t: 'msg.delete', space: code, id: m.id }) : null),
          });
        }, 'danger'))));
}

// Pick another space to forward a message to. Only spaces you can post in are offered.
function forwardSheet(from, m) {
  const targets = [...S.spaces.values()].filter((sp) => sp.info.code !== from.info.code && (isMod(sp) || (sp.info.rules.post !== 'mods' && !sp.you.muted)));
  sheet('Forward message', (close) =>
    h('div', { class: 'sheet-body' },
      h('h3', { class: 'sheet-title' }, 'Forward to…'),
      h('div', { class: 'quote' }, h('div', { class: 'quote-head' }, h('b', {}, m.fwd?.name ?? m.from.name)), h('p', { class: 'clip' }, m.text)),
      targets.length
        ? h('div', { class: 'menu' }, targets.map((sp) => h('button', {
          class: 'menu-item',
          type: 'button',
          onclick: () => {
            if (!requireOnline()) return;
            close();
            queueMessage(sp.info.code, m.text, { fwd: { name: m.fwd?.name ?? m.from.name } });
            toast(`Forwarded to ${sp.info.name}.`);
          },
        }, orb(sp.info.code, 32), h('span', {}, sp.info.name))))
        : h('p', { class: 'sheet-note' }, 'You’re not in another space you can post in. Join or start one, then try again.')));
}

// All the pinned messages in a space. Tap one to jump to it; moderators can unpin.
function pinnedSheet(sp) {
  const code = sp.info.code;
  const mod = isMod(sp);
  const list = () => (sp.pinned ?? []).map((id) => sp.history.find((m) => m.id === id)).filter(Boolean);
  sheet('Pinned messages', (close) => {
    const body = h('div', { class: 'sheet-body' });
    const paint = () => {
      const items = list();
      body.replaceChildren(
        h('h3', { class: 'sheet-title' }, `Pinned (${items.length})`),
        items.length ? h('div', { class: 'menu' }, items.map((m) => h('div', { class: 'pin-row' },
          h('button', {
            class: 'pin-main',
            type: 'button',
            onclick: () => {
              close();
              setTimeout(() => jumpTo(m.id), 260);
            },
          }, h('b', {}, m.from.name), h('span', { class: 'clip' }, m.text)),
          mod && h('button', {
            class: 'round',
            type: 'button',
            'aria-label': `Unpin: ${m.text.slice(0, 40)}`,
            onclick: () => {
              if (requireOnline()) net.send({ t: 'mod.pin', space: code, id: m.id, on: false });
              setTimeout(paint, 120);
            },
          }, icon('x'))))) : h('p', { class: 'sheet-note' }, 'Nothing is pinned.'),
        mod && items.length > 1 && h('button', {
          class: 'btn ghost wide',
          type: 'button',
          onclick: () => {
            if (requireOnline()) net.send({ t: 'mod.pin', space: code, id: null });
            close();
          },
        }, 'Unpin all'));
    };
    paint();
    return body;
  });
}

// Search the messages loaded in this space (the last 200). Tap a result to jump to it.
function searchSheet(sp) {
  sheet('Search messages', (close) => {
    const input = h('input', { class: 'field', type: 'search', placeholder: 'Search this space', autocomplete: 'off', enterkeyhint: 'search', autofocus: true, 'aria-label': 'Search messages' });
    const results = h('div', { class: 'menu search-results', role: 'list' });
    const hint = h('p', { class: 'sheet-note' });
    const run = () => {
      const q = input.value.trim().toLowerCase();
      if (!q) {
        results.replaceChildren();
        hint.textContent = `Searches the last ${sp.history.length} messages in ${sp.info.name}.`;
        return;
      }
      const found = sp.history.filter((m) => !m.deleted && m.text.toLowerCase().includes(q)).reverse().slice(0, 40);
      hint.textContent = found.length ? `${found.length === 40 ? '40+' : found.length} found` : 'No messages match.';
      results.replaceChildren(...found.map((m) => {
        const at = m.text.toLowerCase().indexOf(q);
        const from = Math.max(0, at - 24);
        return h('button', {
          class: 'result',
          type: 'button',
          role: 'listitem',
          onclick: () => {
            close();
            setTimeout(() => jumpTo(m.id), 260);
          },
        }, h('span', { class: 'result-head' }, h('b', {}, m.from.name), h('span', {}, `${dayLabel(m.ts)} · ${clock(m.ts)}`)),
        h('span', { class: 'result-text' }, from > 0 ? '…' : '', m.text.slice(from, at), h('mark', {}, m.text.slice(at, at + q.length)), m.text.slice(at + q.length, at + q.length + 80)));
      }));
    };
    input.addEventListener('input', run);
    run();
    return h('div', { class: 'sheet-body' }, h('h3', { class: 'sheet-title' }, 'Search'), input, hint, results);
  });
}

function outboxSheet(out) {
  sheet('Message not sent', (close) =>
    h('div', { class: 'sheet-body' },
      h('h3', { class: 'sheet-title' }, 'Not sent'),
      h('p', { class: 'sheet-text' }, out.reason ?? 'It could not be sent.'),
      h('div', { class: 'menu' },
        menuItem('retry', 'Try again', () => {
          close();
          out.state = 'sending';
          out.reason = null;
          net.send({ t: 'msg.send', space: out.space, id: out.id, text: out.text });
          schedule();
        }),
        menuItem('trash', 'Delete it', () => {
          close();
          S.outbox.delete(out.id);
          schedule();
        }, 'danger'))));
}

function memberSheet(sp, m) {
  const code = sp.info.code;
  const send = (frame, done) => {
    net.send({ space: code, uid: m.uid, ...frame });
    closeSheet();
    if (done) toast(done);
  };
  sheet(m.name, () =>
    h('div', { class: 'sheet-body' },
      h('div', { class: 'person-head' }, avatar(m.name, m.uid, 'av lg'), h('div', {}, h('h3', { class: 'sheet-title' }, m.name), h('p', { class: 'sheet-text' }, `${roleName(m.role)} · ${m.online ? 'Here now' : 'Away'}${m.muted ? ' · Muted' : ''}`))),
      h('div', { class: 'menu' },
        isOwner(sp) && (m.role === 'moderator'
          ? menuItem('shield', 'Make a regular member', () => send({ t: 'mod.role', role: 'member' }, `${m.name} is now a member.`))
          : menuItem('shield', 'Make a moderator', () => send({ t: 'mod.role', role: 'moderator' }, `${m.name} is now a moderator.`))),
        m.muted
          ? menuItem('mute', 'Unmute', () => send({ t: 'mod.mute', ms: 0 }, `${m.name} can post again.`))
          : [
            menuItem('mute', 'Mute for 10 minutes', () => send({ t: 'mod.mute', ms: 600000 }, `${m.name} is muted for 10 minutes.`)),
            menuItem('mute', 'Mute for 1 hour', () => send({ t: 'mod.mute', ms: 3600000 }, `${m.name} is muted for an hour.`)),
          ],
        menuItem('exit', 'Remove from space', () => confirmSheet({
          title: `Remove ${m.name}?`,
          body: 'They can join again if the space lets them.',
          action: 'Remove',
          danger: true,
          onConfirm: () => send({ t: 'mod.kick' }),
        }), 'danger'),
        menuItem('ban', 'Remove and ban', () => confirmSheet({
          title: `Ban ${m.name}?`,
          body: 'They are removed and can’t come back to this space.',
          action: 'Ban',
          danger: true,
          onConfirm: () => send({ t: 'mod.kick', ban: true }),
        }), 'danger'))));
}

const roleName = (role) => ({ owner: 'Owner', moderator: 'Moderator', member: 'Member' })[role] ?? 'Member';

// ============================================================================
// Views
// ============================================================================

function welcomeView() {
  const input = h('input', { class: 'field big', id: 'name', maxlength: 24, autocomplete: 'nickname', placeholder: 'Your name', value: S.name, autofocus: true, enterkeyhint: 'go' });
  const back = h('div', { class: 'back-slot' }); // filled by update(), once we know the site has a home page
  const el = h('main', { class: 'screen welcome' },
    back,
    h('div', { class: 'welcome-mark' }, h('span', { class: 'brand-orb', 'aria-hidden': 'true' })),
    h('h1', {}, 'Frequency'),
    h('p', { class: 'lede' }, 'Chat with everyone on the same Wi-Fi. No internet, no sign-up, nothing to install.'),
    h('form', {
      class: 'welcome-form',
      onsubmit: (e) => {
        e.preventDefault();
        const name = clean(input.value, 24);
        if (!name) {
          input.focus();
          return toast('Add a name so people know who’s talking.', 'bad');
        }
        S.name = name;
        store.set('name', name);
        net.connect();
        if (net.ws?.readyState === 1) net.send({ t: 'hello', clientId: S.clientId, name });
        schedule();
      },
    },
    h('label', { for: 'name', class: 'label-sm' }, 'What should people call you?'),
    input,
    h('button', { class: 'btn zap wide', type: 'submit' }, 'Continue')),
    h('a', { href: '#/help', class: 'link center' }, icon('help'), 'Can’t connect?'));
  return { el, update: () => back.replaceChildren(...[homeLink()].filter(Boolean)) };
}

function homeView() {
  const status = h('span');
  const backSlot = h('span', { class: 'back-slot' });
  const meBtn = h('button', { class: 'me', type: 'button', onclick: openProfile });
  const sub = h('p');
  const rail = h('div', { class: 'rail' });
  const list = h('div', { class: 'cards' });
  const listLabel = h('span');
  const heading = h('h1');
  const openLabel = h('span');
  const modeSeg = seg('Where to chat', [['local', 'Host'], ['join', 'Join'], ['online', 'Online']], S.mode, (v) => {
    switchMode(v);
    modeSeg.set(S.mode); // a refused switch (no address yet) snaps back
  });
  const serverLine = h('button', { class: 'link server-link', type: 'button', onclick: () => openOnlineSheet() });
  // In a browser on the hosted site there's nothing to host, so "On this Wi-Fi" is a guide to joining one.
  // On a Wi-Fi host's own page it's the other way round: you're on Wi-Fi, and "Online" leads back to the site.
  const webSeg = seg('Where to chat', [['local', 'On this Wi-Fi'], ['online', 'Online']], 'online', (v) => {
    const onHostPage = !S.home;
    webSeg.set(onHostPage ? 'local' : 'online'); // it's a link, not a real switch: it never moves
    if (onHostPage) {
      if (v === 'online') goOnline();
    } else if (v === 'local') wifiGuideSheet();
  });
  const joinLine = h('button', { class: 'link server-link', type: 'button', onclick: () => joinSheet() });
  const notice = h('div', { class: 'notice', hidden: true });
  const modeRow = h('div', { class: 'mode-row', hidden: true }, modeSeg, webSeg, serverLine, joinLine, notice);
  let railKey = '';
  let listKey = '';
  let listCodes = [];
  const seenUnread = new Map();

  const codeInput = h('input', { class: 'code-input', id: 'code', maxlength: 6, placeholder: 'ABC123', autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'go' });
  codeInput.addEventListener('input', () => {
    const v = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (v !== codeInput.value) codeInput.value = v;
  });

  const el = h('main', { class: 'screen home' },
    h('div', { class: 'top' }, h('div', { class: 'top-left' }, backSlot, status), meBtn),
    h('div', { class: 'hello' }, heading, sub),
    modeRow,
    h('div', { class: 'label' }, h('span', {}, 'Your spaces')),
    rail,
    h('form', {
      class: 'codepill',
      onsubmit: (e) => {
        e.preventDefault();
        if (codeInput.value.length < 6) {
          codeInput.focus();
          return toast('Space codes have 6 characters.', 'bad');
        }
        joinSpace(codeInput.value);
        codeInput.value = '';
        codeInput.blur();
      },
    },
    h('label', { class: 't', for: 'code' }, h('b', {}, 'Got a code?'), 'Join a private space'),
    codeInput,
    h('button', { class: 'btn zap sm', type: 'submit' }, 'Join')),
    h('div', { class: 'label' }, openLabel, listLabel),
    list,
    h('footer', { class: 'home-foot' },
      h('button', { class: 'link', type: 'button', onclick: () => openInvite() }, icon('qr'), 'Invite people'),
      h('a', { class: 'link', href: '#/help' }, icon('help'), 'Can’t connect?')),
    h('div', { class: 'fab-space' }),
    h('button', { class: 'btn zap fab', type: 'button', onclick: openCreate }, icon('plus'), 'New space'));

  function update() {
    const online = isOnline();
    backSlot.replaceChildren(...[homeLink()].filter(Boolean));
    heading.replaceChildren('What’s on', h('br'), online ? 'right now' : 'nearby');
    openLabel.textContent = online ? 'Open spaces' : 'Open nearby';
    // A browser either sits on the hosted site (guide to joining a Wi-Fi chat) or on a Wi-Fi host's page
    // (a way back to the site). Wait until the server has said which, so the wrong one never flashes.
    const web = !hostBridge() && S.infoKnown && (S.home || (!S.public && Boolean(DEFAULT_ONLINE_URL)));
    modeRow.hidden = !hostBridge() && !web;
    modeSeg.hidden = !hostBridge();
    webSeg.hidden = !web;
    if (web) webSeg.set(S.home ? 'online' : 'local');
    modeSeg.set(S.mode);
    serverLine.hidden = !hostBridge() || S.mode !== 'online' || Boolean(DEFAULT_ONLINE_URL);
    serverLine.textContent = S.onlineUrl ? `${S.onlineUrl.replace(/^https?:\/\//, '')} · change` : 'Set the server address';

    joinLine.hidden = !hostBridge() || S.mode !== 'join';
    joinLine.textContent = S.joinUrl ? `${joinLabel()} · change` : '';
    // What the person might want to do next: the host is gone, or another chat is on this Wi-Fi.
    const near = S.nearby.filter((x) => x.url !== S.joinUrl);
    const noticeKey = !hostBridge() ? '' : S.mode === 'join' && S.conn === 'offline' ? `gone|${S.joinUrl}` : S.mode === 'local' && near.length ? `near|${near[0].url}` : '';
    if (notice.dataset.key !== noticeKey) {
      notice.dataset.key = noticeKey;
      notice.hidden = !noticeKey;
      if (noticeKey.startsWith('gone')) {
        notice.replaceChildren(
          h('p', {}, `Can’t reach ${joinLabel()} right now.`),
          h('div', { class: 'notice-actions' },
            h('button', { class: 'btn ghost', type: 'button', onclick: () => joinSheet() }, 'Find a chat'),
            h('button', { class: 'btn zap', type: 'button', onclick: () => switchMode('local') }, 'Host my own')));
      } else if (noticeKey.startsWith('near')) {
        const first = near[0];
        notice.replaceChildren(
          h('p', {}, `${first.name || first.url.replace(/^https?:\/\//, '')} is hosting a chat on this Wi-Fi.`),
          h('div', { class: 'notice-actions' }, h('button', { class: 'btn zap', type: 'button', onclick: () => joinHost(first.url, first.name ?? '') }, 'Join it')));
      } else {
        notice.replaceChildren();
      }
    }

    if (hostBridge() && S.mode === 'local') {
      status.replaceChildren(h('button', {
        class: 'pill host-pill',
        type: 'button',
        onclick: () => openInvite(null, { hosting: true }),
        'aria-label': 'You are hosting. Show the QR code to invite people',
      }, h('span', { class: `dot ${S.conn}` }), S.conn === 'online' ? 'Hosting' : 'Starting…', icon('qr')));
    } else if (hostBridge() && S.mode === 'join') {
      status.replaceChildren(h('button', {
        class: 'pill host-pill',
        type: 'button',
        onclick: () => openInvite(null),
        'aria-label': `Joined ${joinLabel()}. Show the invite link`,
      }, h('span', { class: `dot ${S.conn}` }), S.conn === 'online' ? 'Joined' : 'Connecting…', icon('qr')));
    } else if (hostBridge()) {
      status.replaceChildren(h('button', {
        class: 'pill host-pill',
        type: 'button',
        onclick: () => openInvite(null),
        'aria-label': 'Connected to the online server. Show the invite link',
      }, h('span', { class: `dot ${S.conn}` }), S.conn === 'online' ? 'Online' : 'Connecting…', icon('qr')));
    } else {
      status.replaceChildren(h('span', { class: 'pill' }, h('span', { class: `dot ${S.conn}` }), S.conn === 'online' ? (online ? 'Online' : 'On local network') : 'Connecting…'));
    }
    meBtn.replaceChildren(S.name ? [...S.name][0].toUpperCase() : '?');
    meBtn.setAttribute('aria-label', `Your name: ${S.name}. Change it`);
    if (S.me) meBtn.style.setProperty('--hue', hue(S.me.uid));

    const people = S.listing.reduce((n, s) => n + s.online, 0);
    if (S.me) sub.replaceChildren(h('b', {}, plural(S.listing.length, 'open space')), ` · ${plural(people, 'person', 'people')} active`);
    else sub.replaceChildren(isOnline() ? 'Looking for spaces…' : 'Looking for spaces on this network…');

    // Before the first sync, show placeholders instead of a misleading "nothing here".
    if (!S.me) {
      if (railKey !== 'loading') {
        railKey = listKey = 'loading';
        rail.replaceChildren(...[0, 1, 2].map(() => h('span', { class: 'rail-item' }, h('span', { class: 'skel orb-skel' }), h('span', { class: 'skel line-skel' }))));
        list.replaceChildren(...[0, 1, 2].map(() => h('div', { class: 'card skel-card', 'aria-hidden': 'true' }, h('span', { class: 'skel orb-skel sm' }), h('span', { class: 'card-body' }, h('span', { class: 'skel line-skel w60' }), h('span', { class: 'skel line-skel w90' })))));
      }
      return;
    }

    // Your spaces: most recent activity first, then any waiting for approval.
    const mine = [...S.spaces.values()].sort((a, b) => (b.history.at(-1)?.ts ?? 0) - (a.history.at(-1)?.ts ?? 0));
    const rk = JSON.stringify([mine.map((sp) => [sp.info.code, sp.info.name, S.unread.get(sp.info.code) ?? 0, onlineCount(sp) > 1, S.mentioned.has(sp.info.code)]), [...S.waiting]]);
    if (rk !== railKey) {
      const animate = railKey === 'loading' || railKey === '';
      railKey = rk;
      rail.replaceChildren(
        ...mine.map((sp, i) => {
          const code = sp.info.code;
          const unread = S.unread.get(code) ?? 0;
          const o = orb(code, 64, onlineCount(sp) > 1 ? 'on' : '');
          if (unread) o.append(h('span', { class: `badge${S.mentioned.has(code) ? ' mention' : ''}${unread > (seenUnread.get(code) ?? 0) ? ' pop' : ''}`, 'aria-label': S.mentioned.has(code) ? 'You were mentioned' : null }, S.mentioned.has(code) ? '@' : unread > 99 ? '99+' : unread));
          seenUnread.set(code, unread);
          return h('a', { class: `rail-item${animate ? ' rise' : ''}`, style: { '--i': i }, href: `#/s/${code}`, 'aria-label': `${sp.info.name}${unread ? `, ${unread} unread` : ''}${S.mentioned.has(code) ? ', you were mentioned' : ''}` }, o, h('span', { class: 'rail-name' }, sp.info.name));
        }),
        ...[...S.waiting].map(([code, name]) =>
          h('a', { class: 'rail-item waiting', href: `#/s/${code}` }, orb(code, 64), h('span', { class: 'rail-name' }, name), h('span', { class: 'rail-sub' }, 'Waiting'))),
        h('button', { class: 'rail-item', type: 'button', onclick: openCreate }, h('span', { class: 'new-orb' }, icon('plus')), h('span', { class: 'rail-name' }, 'New')),
      );
      if (!mine.length && !S.waiting.size) rail.prepend(h('p', { class: 'rail-empty' }, 'Spaces you join show up here.'));
    }

    listLabel.textContent = S.listing.length > 1 ? 'Most active first' : '';
    const lk = JSON.stringify([S.listing, [...S.spaces.keys()]]);
    if (lk === listKey) return;
    const animate = listKey === 'loading' || listKey === '';
    const before = new Set(listCodes);
    listKey = lk;
    listCodes = S.listing.map((s) => s.code);
    if (!S.listing.length) {
      list.replaceChildren(h('div', { class: 'empty rise' }, h('b', {}, isOnline() ? 'No open spaces yet.' : 'No open spaces on this network yet.'), h('p', {}, 'Start one, or ask someone for a code.')));
      return;
    }
    list.replaceChildren(...S.listing.map((s, i) => {
      const joined = S.spaces.has(s.code);
      // Animate the first paint as a cascade, and later only spaces that just appeared.
      const rise = animate || !before.has(s.code);
      return h('button', {
        class: `card${rise ? ' rise' : ''}`,
        style: { '--i': animate ? i : 0 },
        type: 'button',
        onclick: () => (joined ? go(`/s/${s.code}`) : s.join === 'pin' ? pinSheet(s.code, s.name) : joinSpace(s.code)),
      },
      orb(s.code, 52, s.online ? 'on' : ''),
      h('span', { class: 'card-body' },
        h('span', { class: 'card-title' }, s.name),
        s.description && h('span', { class: 'card-desc' }, s.description),
        h('span', { class: 'card-foot' },
          h('span', { class: 'here' }, s.online ? h('span', { class: 'dot online' }) : null, s.online ? `${s.online} here` : plural(s.members, 'member')),
          joinTag(s),
          joined && h('span', { class: 'tag joined' }, icon('check'), 'Joined'))));
    }));
  }
  return { el, update };
}

function chatView(r) {
  const code = r.code;
  if (r.state === 'wait') return waitingView(code);
  if (r.state === 'out') return outsideView(code);

  const head = h('header', { class: 'chat-head' });
  const banners = h('div', { class: 'banners' });
  const thread = h('div', { class: 'thread', role: 'log', 'aria-label': 'Messages' });
  const scroller = h('div', { class: 'scroll' }, thread);
  const bottom = h('div', { class: 'bottom' });
  const typingEl = h('div', { class: 'typing-line', 'aria-live': 'polite' });
  const el = h('main', { class: 'screen chat' }, head, banners, scroller, typingEl, bottom);
  let typingKey = '';

  let bottomKey = '';
  let headKey = '';
  let bannerKey = '';
  let composer = null;
  let first = true;
  let stick = true; // keep the newest message in view unless the reader scrolled up
  const known = new Set(); // ids already on screen, so only genuinely new ones animate
  const cache = new Map(); // message id -> rendered element

  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  const toBottom = () => {
    scroller.scrollTop = scroller.scrollHeight;
  };
  scroller.addEventListener('scroll', () => {
    stick = nearBottom();
  }, { passive: true });

  // Swipe a message to the right to reply to it (the sheet's Reply does the same, for anyone who
  // doesn't swipe). A direction lock keeps this from fighting with scrolling.
  let swipe = null;
  const ARM = 56;
  thread.addEventListener('touchstart', (e) => {
    const bubble = e.target.closest?.('.bubble:not(.gone):not(.pending)');
    const row = bubble?.closest('[data-id]');
    if (!bubble || !row || e.touches.length !== 1) return;
    swipe = { bubble, row, x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, lock: null, armed: false };
  }, { passive: true });
  thread.addEventListener('touchmove', (e) => {
    if (!swipe) return;
    const t = e.touches[0];
    const dx = t.clientX - swipe.x;
    const dy = t.clientY - swipe.y;
    if (!swipe.lock && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) swipe.lock = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.4 ? 'x' : 'y';
    if (swipe.lock !== 'x') return;
    e.preventDefault();
    swipe.dx = Math.max(0, Math.min(dx, 84));
    swipe.bubble.style.transition = 'none';
    swipe.bubble.style.transform = `translateX(${swipe.dx * 0.8}px)`;
    const armed = swipe.dx >= ARM;
    if (armed !== swipe.armed) {
      swipe.armed = armed;
      swipe.bubble.classList.toggle('armed', armed);
      if (armed) buzz();
    }
  }, { passive: false });
  const endSwipe = () => {
    if (!swipe) return;
    const done = swipe;
    swipe = null;
    done.bubble.style.transition = '';
    done.bubble.style.transform = '';
    done.bubble.classList.remove('armed');
    if (done.lock === 'x') {
      swipedAt = Date.now();
      const msg = S.spaces.get(code)?.history.find((m) => m.id === done.row.dataset.id);
      const sp = S.spaces.get(code);
      if (done.armed && msg && !msg.deleted && sp && (isMod(sp) || (sp.info.rules.post !== 'mods' && !sp.you.muted))) composers.get(code)?.reply(msg);
    }
  };
  thread.addEventListener('touchend', endSwipe, { passive: true });
  thread.addEventListener('touchcancel', endSwipe, { passive: true });

  function update() {
    const sp = S.spaces.get(code);
    if (!sp) return;
    S.unread.delete(code);
    S.mentioned.delete(code);
    const online = onlineCount(sp);

    const hk = `${sp.info.name}|${online}|${sp.pending.length}`;
    if (hk !== headKey) {
      headKey = hk;
      paintHead(sp, online);
    }

    const pins = (sp.pinned ?? []).map((id) => sp.history.find((m) => m.id === id)).filter(Boolean);
    const bk = `${isMod(sp) ? sp.pending.length : 0}|${pins.map((m) => m.id).join(',')}|${pins.at(-1)?.text ?? ''}`;
    if (bk !== bannerKey) {
      bannerKey = bk;
      paintBanners(sp, pins);
    }
    paintTyping();

    const ids = [...sp.history.map((m) => m.id), ...[...S.outbox.values()].filter((o) => o.space === code).map((o) => o.id)];
    const fresh = new Set(first ? [] : ids.filter((id) => !known.has(id)));
    for (const id of ids) known.add(id);
    syncChildren(thread, renderThread(sp, code, fresh, cache));
    if (first || stick) toBottom();
    first = false;

    const mode = !isMod(sp) && sp.info.rules.post === 'mods' ? 'read' : !isMod(sp) && sp.you.muted ? 'muted' : 'post';
    const key = `${mode}|${sp.info.rules.slowMs}|${sp.info.rules.maxLen}|${sp.info.rules.quick.join('\u0001')}|${sp.info.name}|${sp.you.role}`;
    if (key !== bottomKey) {
      bottomKey = key;
      composer = buildBottom(sp, code, mode, () => {
        stick = true;
        toBottom();
      });
      bottom.replaceChildren(...composer.nodes);
    }
    composer.refresh?.();
    markSeen(sp, code);
  }

  function paintHead(sp, online) {
    head.replaceChildren(
      h('a', { class: 'round', href: '#/', 'aria-label': 'Back to spaces' }, icon('back')),
      orb(code, 42, online > 1 ? 'on' : ''),
      h('button', { class: 't', type: 'button', onclick: () => openInvite(sp), 'aria-label': `${sp.info.name}. Invite people` },
        h('h1', {}, sp.info.name),
        h('span', { class: 'sub' }, h('span', { class: 'dot online' }), `${online} here · `, h('span', { class: 'mono' }, code))),
      h('button', { class: 'round', type: 'button', 'aria-label': 'Search messages', onclick: () => searchSheet(S.spaces.get(code) ?? sp) }, icon('search')),
      h('a', { class: 'round', href: `#/s/${code}/people`, 'aria-label': `People and settings${sp.pending.length ? `, ${sp.pending.length} waiting to join` : ''}` },
        icon('users'), sp.pending.length ? h('span', { class: 'mini-badge' }, sp.pending.length) : null),
    );
  }

  function paintTyping() {
    const now = Date.now();
    const who = [...(S.typing.get(code)?.values() ?? [])].filter((v) => v.until > now).map((v) => v.name);
    const text = !who.length ? '' : who.length === 1 ? `${who[0]} is typing` : who.length === 2 ? `${who[0]} and ${who[1]} are typing` : `${who.length} people are typing`;
    if (text === typingKey) return;
    typingKey = text;
    typingEl.replaceChildren(...(text ? [h('span', { class: 'dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), text] : []));
  }

  function paintBanners(sp, pins) {
    const last = pins.at(-1);
    banners.replaceChildren(
      ...(isMod(sp) && sp.pending.length
        ? [h('a', { class: 'banner action', href: `#/s/${code}/people` }, icon('ask'), h('span', {}, `${plural(sp.pending.length, 'person', 'people')} waiting to join`), h('b', {}, 'Review'))]
        : []),
      ...(last
        ? [h('button', {
          class: 'banner pin',
          type: 'button',
          'aria-label': pins.length > 1 ? `${pins.length} pinned messages. Show them` : 'Pinned message. Jump to it',
          onclick: () => (pins.length > 1 ? pinnedSheet(S.spaces.get(code) ?? sp) : jumpTo(last.id)),
        }, icon('pin'), h('span', { class: 'clip' }, h('b', {}, pins.length > 1 ? `Pinned · ${pins.length}` : 'Pinned'), ` · ${last.text}`), pins.length > 1 && icon('chev'))]
        : []),
    );
  }

  function tick() {
    const sp = S.spaces.get(code);
    if (sp && sp.info.rules.slowMs) composer?.refresh?.();
  }

  // The keyboard shrank (or grew) the screen. The list keeps its scroll position, so
  // glide it to the newest message rather than jumping, in step with the composer.
  function onResize() {
    if (stick) scroller.scrollTo({ top: scroller.scrollHeight, behavior: reducedMotion() ? 'auto' : 'smooth' });
  }

  return { el, update, tick, onResize };
}

// Moves/inserts only what changed, so messages already on screen are never
// re-created (which would restart their animations and lose tap state).
function syncChildren(parent, nodes) {
  nodes.forEach((node, i) => {
    const at = parent.childNodes[i];
    if (at !== node) parent.insertBefore(node, at ?? null);
  });
  while (parent.childNodes.length > nodes.length) parent.lastChild.remove();
}

function renderThread(sp, code, fresh, cache) {
  const me = S.me?.uid;
  const items = [
    ...sp.history,
    ...[...S.outbox.values()].filter((o) => o.space === code).map((o) => ({ id: o.id, from: { uid: me, name: S.name }, text: o.text, ts: o.at, local: o, replyTo: o.quote, fwd: o.fwd })),
  ];
  if (!items.length) {
    cache.clear();
    return [h('div', { class: 'empty chat-empty' }, orb(code, 72), h('b', {}, `Welcome to ${sp.info.name}`), h('p', {}, sp.info.description || 'Say hello. Everyone here is on the same network as you.'))];
  }
  let lastMine = -1;
  items.forEach((m, i) => {
    if (m.from.uid === me) lastMine = i;
  });

  const out = [];
  const used = new Set();
  // One cached element per message id; rebuilt in place only when its signature changes.
  const put = (key, sig, cls, kids) => {
    let entry = cache.get(key);
    if (!entry) {
      const el = h('div', { 'data-id': key });
      entry = { el, sig: null };
      cache.set(key, entry);
      if (fresh.has(key)) {
        el.classList.add('new');
        el.addEventListener('animationend', (e) => e.target === el && el.classList.remove('new'));
      }
    }
    if (entry.sig !== sig) {
      const animating = entry.el.classList.contains('new');
      entry.el.className = `${cls}${animating ? ' new' : ''}`;
      entry.el.replaceChildren(...[kids()].flat(Infinity).filter((k) => k != null && k !== false));
      entry.sig = sig;
    }
    used.add(key);
    out.push(entry.el);
  };
  const live = () => S.spaces.get(code) ?? sp;

  let prev = null;
  let lastDay = '';
  items.forEach((m, i) => {
    const day = new Date(m.ts).toDateString();
    if (day !== lastDay) {
      const label = dayLabel(m.ts);
      put(`day:${day}`, label, 'day', () => label);
      lastDay = day;
      prev = null;
    }
    const cont = Boolean(prev && prev.from.uid === m.from.uid && m.ts - prev.ts < 5 * 60 * 1000);
    const pinned = (sp.pinned ?? []).includes(m.id);
    const aimed = Boolean(m.mentions?.includes(me)); // names you
    const cls = (base) => `${base}${cont ? ' cont' : ''}${pinned ? ' is-pinned' : ''}${aimed ? ' aimed' : ''}`;

    const sig = [m.text, m.ts, cont, pinned, m.edited ?? 0, m.deleted ?? '', m.replyTo ? [m.replyTo.name, m.replyTo.text] : '', m.react ? JSON.stringify(m.react) : '', me, m.fwd?.name ?? '', m.mentions ? m.mentions.map((u) => sp.members.find((x) => x.uid === u)?.name).join('|') : ''];

    if (m.deleted) {
      // A deleted message stays as a quiet marker so replies to it and the flow still make sense.
      const who = m.from.uid === me;
      put(m.id, JSON.stringify(['gone', ...sig, who]), cls(who ? 'mine' : 'm'), () => [
        !who && avatar(m.from.name, m.from.uid),
        h('div', { class: 'bubble gone' }, h('span', { class: 'tx' }, m.deleted === 'mod' ? 'Removed by a moderator' : 'This message was deleted'), h('span', { class: 'time' }, clock(m.ts))),
      ]);
    } else if (m.from.uid === me) {
      const showStatus = Boolean(m.local) || i === lastMine;
      const statusKey = !showStatus ? '' : m.local ? `${m.local.state}|${m.local.reason}|${S.conn}` : `${sp.info.rules.acks}|${(m.seenBy ?? []).join(',')}|${m.seenCount ?? 0}`;
      put(m.id, JSON.stringify(['me', ...sig, Boolean(m.local), statusKey]), cls('mine'), () => [
        h('button', {
          class: `bubble${m.local?.state === 'failed' ? ' failed' : ''}${m.local ? ' pending' : ''}`,
          type: 'button',
          onclick: () => (m.local ? m.local.state === 'failed' && outboxSheet(m.local) : tapBubble(() => messageSheet(live(), m))),
        }, fwdLabel(m), quoteBlock(m), h('span', { class: 'tx' }, messageText(sp, m)), !m.local && h('span', { class: 'time' }, `${m.edited ? 'edited · ' : ''}${clock(m.ts)}`)),
        !m.local && reactionRow(code, m),
        showStatus && mineStatus(sp, m),
      ]);
    } else {
      put(m.id, JSON.stringify(['them', ...sig, m.from.name, m.from.role]), cls('m'), () => [
        avatar(m.from.name, m.from.uid),
        h('button', { class: 'bubble', type: 'button', onclick: () => tapBubble(() => messageSheet(live(), m)) },
          !cont && h('span', { class: 'n', style: { '--hue': hue(m.from.uid) } }, m.from.name,
            m.from.role !== 'member' && h('span', { class: 'role' }, m.from.role === 'owner' ? 'Owner' : 'Mod')),
          fwdLabel(m),
          quoteBlock(m),
          h('span', { class: 'tx' }, messageText(sp, m)),
          h('span', { class: 'time' }, `${m.edited ? 'edited · ' : ''}${clock(m.ts)}`)),
        reactionRow(code, m),
      ]);
    }
    prev = m;
  });
  for (const key of cache.keys()) if (!used.has(key)) cache.delete(key);
  return out;
}

// The words of a message, with @Name highlighted for the people it mentions (and yours stronger).
function messageText(sp, m) {
  const names = (m.mentions ?? []).map((uid) => ({ uid, name: sp.members.find((x) => x.uid === uid)?.name })).filter((x) => x.name);
  if (!names.length) return m.text;
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`@(${names.map((x) => esc(x.name)).sort((a, b) => b.length - a.length).join('|')})(?![\\p{L}\\p{N}_])`, 'giu');
  const out = [];
  let last = 0;
  for (const hit of m.text.matchAll(re)) {
    if (hit.index > last) out.push(m.text.slice(last, hit.index));
    const who = names.find((x) => x.name.toLowerCase() === hit[1].toLowerCase());
    out.push(h('span', { class: `mention${who?.uid === S.me?.uid ? ' me' : ''}` }, hit[0]));
    last = hit.index + hit[0].length;
  }
  if (last < m.text.length) out.push(m.text.slice(last));
  return out;
}

// "Forwarded from Ben" above a forwarded message.
const fwdLabel = (m) => (m.fwd ? h('span', { class: 'fwd' }, icon('fwd'), `Forwarded from ${m.fwd.name}`) : null);

// The quoted message at the top of a reply. Tapping it scrolls to the original.
function quoteBlock(m) {
  const q = m.replyTo;
  if (!q) return null;
  return h('span', {
    class: 'qt',
    role: 'link',
    tabindex: '0',
    style: { '--hue': hue(q.uid) },
    'aria-label': `In reply to ${q.name}: ${q.text || 'a deleted message'}. Jump to it`,
    onclick: (e) => {
      e.stopPropagation();
      jumpTo(q.id);
    },
    onkeydown: (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        jumpTo(q.id);
      }
    },
  }, h('b', {}, q.name), h('span', { class: q.text ? 'qx' : 'qx gone' }, q.text || 'Message deleted'));
}

// Reaction chips under a bubble: emoji and count; yours is highlighted, tap to add or remove.
function reactionRow(code, m) {
  const entries = Object.entries(m.react ?? {}).filter(([, who]) => who.length);
  if (!entries.length) return null;
  const me = S.me?.uid;
  return h('div', { class: 'reacts' }, entries.map(([emoji, who]) => {
    const mine = who.includes(me);
    return h('button', {
      class: `react${mine ? ' mine' : ''}`,
      type: 'button',
      'aria-pressed': mine ? 'true' : 'false',
      'aria-label': `${emoji} ${who.length}${mine ? ', including you. Tap to remove' : '. Tap to add yours'}`,
      onclick: () => reactTo(code, m.id, emoji),
    }, h('span', {}, emoji), h('span', { class: 'n' }, who.length));
  }));
}

// A tap that ends a swipe must not also open the message sheet.
let swipedAt = 0;
function tapBubble(open) {
  if (Date.now() - swipedAt > 350) open();
}

function mineStatus(sp, m) {
  if (m.local) {
    const text = {
      sending: S.conn === 'online' ? 'Sending…' : 'Will send when you reconnect',
      waiting: 'Slow mode, sending in a moment…',
      failed: `Not sent. ${m.local.reason ?? ''} Tap to try again.`,
    }[m.local.state];
    return h('span', { class: `status ${m.local.state}` }, text);
  }
  if (sp.info.rules.acks && m.seenBy?.length) {
    const names = m.seenBy.slice(0, 2).join(', ');
    const more = (m.seenCount ?? m.seenBy.length) - Math.min(2, m.seenBy.length);
    return h('span', { class: 'status seen' }, icon('check'), `Seen by ${names}${more > 0 ? ` and ${more} more` : ''}`);
  }
  return h('span', { class: 'status' }, 'Sent');
}

function markSeen(sp, code) {
  if (!sp.info.rules.acks || document.visibilityState !== 'visible' || S.conn !== 'online') return;
  const ids = sp.history
    .filter((m) => !m.deleted && m.from.uid !== S.me?.uid && !S.seenSent.has(`${code}:${m.id}`))
    .slice(-50)
    .map((m) => m.id);
  if (!ids.length) return;
  for (const id of ids) S.seenSent.add(`${code}:${id}`);
  net.send({ t: 'msg.seen', space: code, ids });
}

function buildBottom(sp, code, mode, onSent = () => {}) {
  if (mode === 'read') return { nodes: [h('div', { class: 'note-bar' }, icon('horn'), 'Only moderators can post in this space.')] };
  if (mode === 'muted') return { nodes: [h('div', { class: 'note-bar' }, icon('mute'), 'You’re muted here for now. You can still read along.')] };

  const rules = sp.info.rules;
  const ta = h('textarea', { class: 'field', rows: 1, placeholder: `Message ${sp.info.name}`, 'aria-label': `Message ${sp.info.name}`, maxlength: rules.maxLen, enterkeyhint: 'send' });
  ta.value = S.editing.get(code)?.text ?? S.drafts.get(code) ?? '';
  // preventDefault on pointerdown keeps focus in the textarea, so the keyboard stays open.
  const sendBtn = h('button', { class: 'send', type: 'submit', onpointerdown: (e) => e.preventDefault() });
  const counter = h('span', { class: 'counter', 'aria-live': 'polite' });
  const slowNote = rules.slowMs > 0 && !isMod(sp) ? h('div', { class: 'slow-note' }, `Slow mode · one message every ${fmtDuration(rules.slowMs)}`) : null;

  const grow = () => {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 132)}px`;
  };
  const refresh = () => {
    const wait = slowWait(sp, code);
    const secs = Math.ceil(wait / 1000);
    const editing = S.editing.has(code);
    const blocked = wait > 0 && !editing; // slow mode limits new messages, not fixing a typo
    sendBtn.disabled = !ta.value.trim() || blocked;
    sendBtn.replaceChildren(blocked ? h('span', { class: 'secs' }, secs) : icon(editing ? 'check' : 'send'));
    sendBtn.setAttribute('aria-label', blocked ? `You can send in ${secs} seconds` : editing ? 'Save the edit' : 'Send');
    paintContext();
    const left = rules.maxLen - ta.value.length;
    counter.textContent = left <= 30 ? `${left}` : '';
    counter.className = `counter${left <= 0 ? ' over' : ''}`;
  };
  // Tell the others you're typing (at most every 3 seconds, and never while editing).
  const notifyTyping = () => {
    if (!ta.value.trim() || S.editing.has(code) || S.conn !== 'online') return;
    const now = Date.now();
    if (now - (typedAt.get(code) ?? 0) < 3000) return;
    typedAt.set(code, now);
    net.send({ t: 'typing', space: code });
  };

  // After an "@", suggest people in the space whose names start with what you've typed.
  const mentionBar = h('div', { class: 'mention-bar', role: 'listbox', 'aria-label': 'People to mention', hidden: true });
  const paintMentions = () => {
    const caret = ta.selectionStart ?? ta.value.length;
    const at = ta.value.slice(0, caret).match(/(^|\s)@([^\s@]{0,24})$/u);
    const partial = at?.[2].toLowerCase() ?? '';
    const live = S.spaces.get(code) ?? sp;
    const options = at ? live.members.filter((x) => x.uid !== S.me?.uid && x.name.toLowerCase().startsWith(partial)).slice(0, 6) : [];
    mentionBar.hidden = !options.length;
    mentionBar.replaceChildren(...options.map((x) => h('button', {
      class: 'mention-opt',
      type: 'button',
      role: 'option',
      onpointerdown: (e) => e.preventDefault(),
      onclick: () => {
        const start = caret - at[2].length - 1;
        ta.value = `${ta.value.slice(0, start)}@${x.name} ${ta.value.slice(caret)}`;
        const pos = start + x.name.length + 2;
        ta.setSelectionRange(pos, pos);
        ta.dispatchEvent(new Event('input'));
        ta.focus({ preventScroll: true });
      },
    }, avatar(x.name, x.uid), h('span', {}, x.name))));
  };

  const ctxBar = h('div', { class: 'ctx-bar', hidden: true });
  let ctxKey = '';
  function paintContext() {
    const ed = S.editing.get(code);
    const re = S.replying.get(code);
    const key = ed ? `e|${ed.id}` : re ? `r|${re.id}|${re.text}` : '';
    if (key === ctxKey) return;
    ctxKey = key;
    ctxBar.hidden = !key;
    if (!key) return ctxBar.replaceChildren();
    ctxBar.replaceChildren(
      icon(ed ? 'edit' : 'reply'),
      h('span', { class: 'ctx-text' }, h('b', {}, ed ? 'Editing your message' : `Replying to ${re.name}`), h('span', { class: 'clip' }, ed ? ed.text : re.text || 'Message deleted')),
      h('button', { class: 'round', type: 'button', 'aria-label': ed ? 'Cancel editing' : 'Cancel reply', onpointerdown: (e) => e.preventDefault(), onclick: cancelContext }, icon('x')),
    );
  }
  // Ends a reply or an edit and puts the draft you were writing back.
  function cancelContext() {
    S.editing.delete(code);
    S.replying.delete(code);
    ta.value = S.drafts.get(code) ?? '';
    grow();
    refresh();
  }
  composers.set(code, {
    reply(m) {
      if (S.editing.delete(code)) ta.value = S.drafts.get(code) ?? ''; // leaving an edit restores your draft
      S.replying.set(code, quoteOf(m));
      grow();
      refresh();
      ta.focus({ preventScroll: true });
    },
    edit(m) {
      S.replying.delete(code);
      S.editing.set(code, { id: m.id, text: m.text });
      ta.value = m.text;
      grow();
      refresh();
      ta.focus({ preventScroll: true });
    },
    cancel: cancelContext,
  });

  const submit = () => {
    const editing = S.editing.get(code);
    if (editing) {
      const text = clean(ta.value, rules.maxLen);
      if (!text) return;
      if (text !== editing.text) {
        if (!requireOnline()) return;
        net.send({ t: 'msg.edit', space: code, id: editing.id, text });
      }
      tap();
      return cancelContext();
    }
    if (slowWait(sp, code) > 0 || !ta.value.trim()) return;
    sendText(code, ta.value);
    ta.value = '';
    S.drafts.delete(code);
    typedAt.delete(code);
    grow();
    paintMentions();
    refresh();
    tap();
    onSent();
  };
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape' && (S.editing.has(code) || S.replying.has(code))) {
      cancelContext();
    }
  });
  ta.addEventListener('input', () => {
    if (!S.editing.has(code)) S.drafts.set(code, ta.value); // an edit is not a draft
    notifyTyping();
    paintMentions();
    grow();
    refresh();
  });
  ta.addEventListener('click', paintMentions);
  ta.addEventListener('keyup', (e) => (e.key.startsWith('Arrow') ? paintMentions() : null));
  requestAnimationFrame(grow);

  const quick = rules.quick.length
    ? h('div', { class: 'quick', role: 'group', 'aria-label': 'Quick replies' }, rules.quick.map((q) => h('button', {
      type: 'button',
      onpointerdown: (e) => e.preventDefault(),
      onclick: () => {
        const wait = slowWait(sp, code);
        if (wait > 0) return toast(`Slow mode: you can send in ${Math.ceil(wait / 1000)} s.`);
        if (S.editing.has(code)) return toast('Finish or cancel your edit first.');
        sendText(code, q);
        refresh();
        tap();
        onSent();
      },
    }, q)))
    : null;

  const form = h('form', {
    class: 'composer',
    onsubmit: (e) => {
      e.preventDefault();
      submit();
    },
  }, h('div', { class: 'field-wrap' }, ta, counter), sendBtn);

  return { nodes: [slowNote, quick, ctxBar, mentionBar, form].filter(Boolean), refresh };
}

function waitingView(code) {
  const name = S.waiting.get(code) ?? code;
  const el = h('main', { class: 'screen center-screen' },
    h('a', { class: 'round corner', href: '#/', 'aria-label': 'Back to spaces' }, icon('back')),
    orb(code, 96, 'on'),
    h('h1', {}, 'Waiting to be let in'),
    h('p', { class: 'lede' }, `Someone who runs ${name} needs to approve you. You can leave this screen. We’ll let you know.`),
    h('button', {
      class: 'btn ghost',
      type: 'button',
      onclick: () => net.send({ t: 'space.leave', space: code }),
    }, 'Cancel request'));
  return { el };
}

function outsideView(code) {
  const body = h('div', { class: 'center-body' });
  const el = h('main', { class: 'screen center-screen' }, h('a', { class: 'round corner', href: '#/', 'aria-label': 'Back to spaces' }, icon('back')), body);
  let key = '';
  function update() {
    const listed = S.listing.find((s) => s.code === code);
    const k = JSON.stringify([listed, S.conn]);
    if (k === key) return;
    key = k;
    body.replaceChildren(
      orb(code, 96),
      h('h1', {}, listed ? listed.name : `Space ${code}`),
      h('p', { class: 'lede' }, listed?.description || (S.conn === 'online' ? 'You’re not in this space yet.' : 'Connecting…')),
      h('button', {
        class: 'btn zap',
        type: 'button',
        onclick: () => (listed?.join === 'pin' ? pinSheet(code, listed.name) : joinSpace(code)),
      }, 'Join this space'));
  }
  return { el, update };
}

function peopleView(r) {
  const code = r.code;
  const body = h('div', { class: 'scroll pad' });
  const el = h('main', { class: 'screen people' },
    h('header', { class: 'bar' }, h('a', { class: 'round', href: `#/s/${code}`, 'aria-label': 'Back to chat' }, icon('back')), h('h1', {}, 'People')),
    body);

  function update() {
    const sp = S.spaces.get(code);
    if (!sp) return;
    const mod = isMod(sp);
    const myRank = RANK[sp.you.role];
    const sorted = (list) => [...list].sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
    const row = (m) => {
      const me = m.uid === S.me?.uid;
      const canAct = !me && myRank > RANK[m.role] && mod;
      const inner = [
        avatar(m.name, m.uid),
        h('span', { class: 'person' },
          h('span', { class: 'person-name' }, m.name, me && h('span', { class: 'you' }, ' (you)')),
          h('span', { class: 'person-sub' }, h('span', { class: `dot ${m.online ? 'online' : 'away'}` }), m.online ? 'Here now' : 'Away', m.muted && ' · Muted')),
      ];
      return canAct
        ? h('button', { class: 'person-row', type: 'button', onclick: () => memberSheet(sp, m), 'aria-label': `${m.name}, options` }, ...inner, icon('sliders'))
        : h('div', { class: 'person-row' }, ...inner);
    };
    const group = (title, list) => list.length > 0 && h('section', { class: 'group' }, h('h2', { class: 'label' }, h('span', {}, title), h('span', {}, String(list.length))), h('div', { class: 'list' }, sorted(list).map(row)));

    body.replaceChildren(
      h('div', { class: 'space-id' }, orb(code, 56), h('div', {}, h('h2', {}, sp.info.name), h('p', {}, `${plural(sp.members.length, 'member')} · ${onlineCount(sp)} here now`))),
      mod && sp.pending.length > 0 && h('section', { class: 'group' },
        h('h2', { class: 'label' }, h('span', {}, 'Waiting to join'), h('span', {}, String(sp.pending.length))),
        h('div', { class: 'list' }, sp.pending.map((p) => h('div', { class: 'person-row' },
          avatar(p.name, p.uid),
          h('span', { class: 'person' }, h('span', { class: 'person-name' }, p.name)),
          h('span', { class: 'row-actions' },
            h('button', { class: 'btn ghost sm', type: 'button', onclick: () => net.send({ t: 'join.deny', space: code, uid: p.uid }) }, 'Decline'),
            h('button', { class: 'btn zap sm', type: 'button', onclick: () => net.send({ t: 'join.approve', space: code, uid: p.uid }) }, 'Let in')))))),
      group('Owner', sp.members.filter((m) => m.role === 'owner')),
      group('Moderators', sp.members.filter((m) => m.role === 'moderator')),
      group('Members', sp.members.filter((m) => m.role === 'member')),
      h('div', { class: 'menu stack' },
        menuItem('qr', 'Invite people', () => openInvite(sp)),
        isOwner(sp) && menuItem('sliders', 'Space rules', () => go(`/s/${code}/rules`)),
        menuItem('exit', 'Leave space', () => leaveSpace(sp), 'danger')),
    );
  }
  return { el, update };
}

function leaveSpace(sp) {
  const code = sp.info.code;
  let body = 'You can join again later if the space allows it.';
  if (isOwner(sp)) {
    const rest = sp.members.filter((m) => m.uid !== S.me?.uid);
    const heir = rest.find((m) => m.role === 'moderator') ?? rest[0];
    body = heir ? `You own this space. ${heir.name} will become the owner.` : 'You’re the last one here, so the space will close.';
  }
  confirmSheet({ title: `Leave ${sp.info.name}?`, body, action: 'Leave', danger: true, onConfirm: () => net.send({ t: 'space.leave', space: code }) });
}

function rulesView(r) {
  const code = r.code;
  const sp = S.spaces.get(code);
  const d = { ...sp.info.rules, quick: [...sp.info.rules.quick] };
  const wasPin = sp.info.rules.join === 'pin';

  const name = h('input', { class: 'field', id: 'r-name', maxlength: 40, value: sp.info.name, autocomplete: 'off' });
  const desc = h('input', { class: 'field', id: 'r-desc', maxlength: 120, value: sp.info.description, placeholder: 'What is it for?', autocomplete: 'off' });
  const pin = h('input', { class: 'field mono-field', id: 'r-pin', maxlength: 16, placeholder: wasPin ? 'Leave empty to keep the current PIN' : 'At least 3 characters', autocomplete: 'off' });
  const pinRow = reveal(d.join === 'pin', h('div', { class: 'field-row' }, h('label', { for: 'r-pin', class: 'label-sm' }, wasPin ? 'New PIN' : 'PIN'), pin));

  const chips = h('div', { class: 'chips' });
  const qInput = h('input', { class: 'field', id: 'r-quick', maxlength: 40, placeholder: 'Add a reply, for example: On my way', autocomplete: 'off', enterkeyhint: 'done' });
  const qCount = h('span', { class: 'count' });
  const paintQuick = () => {
    qCount.textContent = `${d.quick.length} of 12`;
    chips.replaceChildren(...d.quick.map((q, i) => h('span', { class: 'chip' }, q,
      h('button', { type: 'button', 'aria-label': `Remove ${q}`, onclick: () => { d.quick.splice(i, 1); paintQuick(); } }, icon('x')))));
  };
  const addQuick = () => {
    const q = clean(qInput.value, 40);
    if (!q) return;
    if (d.quick.length >= 12) return toast(ERR.too_many_quick, 'bad');
    if (!d.quick.includes(q)) d.quick.push(q);
    qInput.value = '';
    paintQuick();
    qInput.focus();
  };
  qInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addQuick();
    }
  });
  paintQuick();

  const choice = (label, options, value, onChange) => {
    const el = h('div', { class: 'choices', role: 'radiogroup', 'aria-label': label });
    const paint = (v) => { for (const b of el.children) b.setAttribute('aria-checked', String(Number(b.dataset.v) === v)); };
    for (const [v, text] of options) el.append(h('button', { type: 'button', role: 'radio', 'data-v': v, onclick: () => { paint(v); onChange(v); } }, text));
    paint(value);
    return el;
  };

  const save = () => {
    const n = clean(name.value, 40);
    if (n.length < 2) {
      name.focus();
      return toast('The name needs 2 characters or more.', 'bad');
    }
    const p = clean(pin.value, 16);
    if (d.join === 'pin' && !wasPin && p.length < 3) {
      pin.focus();
      return toast(ERR.pin_required, 'bad');
    }
    if (p && p.length < 3) return toast(ERR.pin_required, 'bad');
    if (!requireOnline()) return;
    S.saving = code;
    net.send({ t: 'space.update', space: code, name: n, description: clean(desc.value, 120), rules: d, ...(d.join === 'pin' && p ? { pin: p } : {}) });
  };

  const el = h('main', { class: 'screen rules' },
    h('header', { class: 'bar' }, h('a', { class: 'round', href: `#/s/${code}/people`, 'aria-label': 'Back' }, icon('back')), h('h1', {}, 'Space rules')),
    h('div', { class: 'scroll pad' },
      h('div', { class: 'space-id' }, orb(code, 56), h('div', {}, h('h2', {}, sp.info.name), h('p', {}, 'You own this space · code ', h('span', { class: 'mono' }, code)))),

      h('section', { class: 'panel' },
        h('span', { class: 'k' }, 'About'),
        h('div', { class: 'field-row' }, h('label', { for: 'r-name', class: 'label-sm' }, 'Name'), name),
        h('div', { class: 'field-row' }, h('label', { for: 'r-desc', class: 'label-sm' }, 'Description'), desc)),

      h('section', { class: 'panel' },
        h('span', { class: 'k' }, 'Access'),
        h('div', { class: 'set' }, h('div', { class: 'l' }, 'Who can get in'), h('div', { class: 'hint' }, 'Anyone, people with the PIN, or only people you approve.'),
          seg('Who can get in', [['open', 'Anyone'], ['pin', 'With PIN'], ['approval', 'I approve']], d.join, (v) => {
            d.join = v;
            pinRow.setOpen(v === 'pin');
          })),
        pinRow,
        toggleRow('Show on the nearby list', 'Off means people need the code to find it.', d.listed, (v) => (d.listed = v))),

      h('section', { class: 'panel' },
        h('span', { class: 'k' }, 'Conversation'),
        h('div', { class: 'set' }, h('div', { class: 'l' }, 'Who can post'), h('div', { class: 'hint' }, 'Moderators only turns this into an announcement space.'),
          seg('Who can post', [['everyone', 'Everyone'], ['mods', 'Moderators']], d.post, (v) => (d.post = v))),
        h('div', { class: 'set' }, h('div', { class: 'l' }, 'Slow mode'), h('div', { class: 'hint' }, 'How long members wait between messages. Moderators are never slowed.'),
          choice('Slow mode', [[0, 'Off'], [5000, '5 s'], [10000, '10 s'], [30000, '30 s'], [60000, '1 min']], d.slowMs, (v) => (d.slowMs = v))),
        h('div', { class: 'set' }, h('div', { class: 'l' }, 'Longest message'), h('div', { class: 'hint' }, 'In characters.'),
          choice('Longest message', [[140, '140'], [280, '280'], [500, '500'], [1000, '1000']], d.maxLen, (v) => (d.maxLen = v))),
        toggleRow('Read receipts', 'Show who has seen each message.', d.acks, (v) => (d.acks = v))),

      h('section', { class: 'panel' },
        h('span', { class: 'k' }, 'Quick replies'),
        h('div', { class: 'set' },
          h('div', { class: 'row' }, h('div', { class: 'l' }, 'One-tap replies'), qCount),
          h('div', { class: 'hint' }, 'Buttons above everyone’s keyboard, for things people say a lot.'),
          chips,
          h('div', { class: 'add-row' }, h('label', { class: 'sr', for: 'r-quick' }, 'New quick reply'), qInput, h('button', { class: 'btn ghost sm', type: 'button', onclick: addQuick }, 'Add')))),

      h('section', { class: 'danger-card' },
        h('div', {}, h('b', {}, 'Close this space'), h('p', {}, 'Removes it for everyone. This can’t be undone.')),
        h('button', {
          class: 'round danger',
          type: 'button',
          'aria-label': 'Close this space',
          onclick: () => confirmSheet({
            title: `Close ${sp.info.name}?`,
            body: 'Everyone is removed and the messages are gone for good.',
            action: 'Close space',
            danger: true,
            onConfirm: () => net.send({ t: 'space.delete', space: code }),
          }),
        }, icon('trash'))),
      h('div', { class: 'fab-space' })),
    h('div', { class: 'dock' }, h('button', { class: 'btn zap wide', type: 'button', onclick: save }, 'Save rules')));

  // The form is a local draft: incoming updates must not wipe what the owner is typing.
  return { el };
}

function helpView() {
  // Each tip is a collapsed row; tapping it opens the detail. Keeps the page short.
  const tip = (title, text) => h('li', {}, h('details', {}, h('summary', {}, h('span', { class: 'tip-title' }, title), icon('chev')), h('p', {}, text)));
  if (isOnline()) {
    return {
      el: h('main', { class: 'screen help' },
        h('header', { class: 'bar' }, h('a', { class: 'round', href: '#/', 'aria-label': 'Back' }, icon('back')), h('h1', {}, 'Can’t connect?')),
        h('div', { class: 'scroll pad' },
          h('p', { class: 'lede' }, 'You’re chatting through a Frequency server on the internet, so this comes down to your internet connection or the server’s address.'),
          h('ol', { class: 'tips' },
            tip('Check your internet', 'Open any website. If that doesn’t load either, reconnect to Wi-Fi or turn on mobile data.'),
            tip('Check the server address', 'In the app, tap the address under the Online switch and make sure it matches what whoever runs the server gave you.'),
            tip('Give it a moment', 'Servers sometimes restart. Frequency keeps retrying by itself, and your spaces are saved on the server.'),
            tip('No internet at all?', 'Switch to “On this Wi-Fi” and chat locally through a phone running Frequency.')),
          h('p', { class: 'small' }, 'Your connection: ', h('b', {}, S.conn === 'online' ? 'connected' : S.conn === 'connecting' ? 'connecting' : 'not connected')))),
    };
  }
  const el = h('main', { class: 'screen help' },
    h('header', { class: 'bar' }, h('a', { class: 'round', href: '#/', 'aria-label': 'Back' }, icon('back')), h('h1', {}, 'Can’t connect?')),
    h('div', { class: 'scroll pad' },
      h('p', { class: 'lede' }, 'Frequency runs on one device on your Wi-Fi (the host). Everyone else connects to it. No internet is involved, so most problems come down to the network.'),
      h('ol', { class: 'tips' },
        tip('Join the same Wi-Fi', 'Your phone must be on the same Wi-Fi network as the host, not on mobile data or a different network.'),
        tip('Stop your phone leaving the Wi-Fi', 'Phones often drop Wi-Fi that has no internet. Turn off “Switch to mobile data” or “Smart network switch”, and if your phone asks whether to stay connected to a network with no internet, choose to stay.'),
        tip('Check the host is awake', 'The host device must be on, plugged in if possible, with Frequency running. If it sleeps, everyone disconnects.'),
        tip('Check the address', 'Use the exact address or QR code shown on the host, including the number after the colon, for example 192.168.0.12:3000.'),
        tip('Keep your screen on', 'Browsers pause pages when the screen locks. Frequency reconnects by itself when you come back, but for live use, set a longer screen timeout.'),
        tip('Still stuck?', 'Some routers stop devices from seeing each other (often called “AP isolation” or “client isolation”). Whoever manages the router can switch it off.')),
      h('p', { class: 'small' }, 'Your connection: ', h('b', {}, S.conn === 'online' ? 'connected' : S.conn === 'connecting' ? 'connecting' : 'not connected'), ` to ${location.host}.`)));
  return { el };
}

const VIEWS = { welcome: welcomeView, home: homeView, chat: chatView, people: peopleView, rules: rulesView, help: helpView };

// ============================================================================
// Boot
// ============================================================================

// ============================================================================
// Pull to refresh
// ============================================================================
// Pull down at the top of the home or people screen to re-sync. Chrome's own
// pull-to-refresh would reload the whole page, so the app blocks that (overscroll-behavior)
// and offers this instead: it reconnects if the link dropped, then asks the host for a
// fresh copy of every space and the nearby list.

function refreshNow() {
  if (S.conn !== 'online') {
    net.attempt = 0;
    net.connect();
    net.check();
    return;
  }
  net.send({ t: 'hello', clientId: S.clientId, name: S.name });
}

function setupPullToRefresh() {
  const spinner = h('span', { class: 'ptr-ring' }, icon('retry'));
  const bubble = h('div', { class: 'ptr', 'aria-hidden': 'true' }, spinner);
  document.body.append(bubble);

  const THRESHOLD = 72;
  const MAX = 128;
  let startX = 0;
  let startY = 0;
  let pull = 0;
  let tracking = false;
  let armed = false;
  let crossed = false;
  let busy = false;
  let scroller = null;

  const atTop = () => (scroller ? scroller.scrollTop <= 0 : (window.scrollY || document.documentElement.scrollTop) <= 0);
  const eligible = () => (mounted?.name === 'home' || mounted?.name === 'people') && !document.querySelector('.sheet-wrap');

  function paint(y) {
    const progress = Math.min(1, y / THRESHOLD);
    bubble.style.setProperty('--pull', `${y}px`);
    bubble.style.setProperty('--progress', String(progress));
    bubble.style.setProperty('--turn', `${progress * 300}deg`);
  }

  function settle() {
    bubble.classList.remove('dragging', 'ready', 'busy', 'done');
    bubble.classList.add('settling');
    paint(0);
    setTimeout(() => spinner.replaceChildren(icon('retry')), 300);
    setTimeout(() => bubble.classList.remove('settling'), 320);
    busy = false;
  }

  async function run() {
    busy = true;
    bubble.classList.remove('dragging', 'ready');
    bubble.classList.add('settling', 'busy');
    paint(THRESHOLD * 0.85);
    refreshNow();
    await new Promise((r) => setTimeout(r, 900));
    // Still offline after a moment: say so instead of pretending it worked.
    if (S.conn !== 'online') {
      toast("Still can't reach the host. Check you're on the same Wi-Fi.", 'bad');
      return settle();
    }
    bubble.classList.remove('busy');
    bubble.classList.add('done');
    spinner.replaceChildren(icon('check'));
    tap(12);
    await new Promise((r) => setTimeout(r, 420));
    settle();
  }

  document.addEventListener('touchstart', (e) => {
    if (busy || e.touches.length !== 1 || !eligible()) return;
    scroller = e.target.closest?.('.scroll') ?? null;
    if (!atTop()) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    tracking = true;
    armed = false;
    crossed = false;
    pull = 0;
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!tracking) return;
    const dy = e.touches[0].clientY - startY;
    const dx = e.touches[0].clientX - startX;
    if (!armed) {
      // A sideways swipe (the spaces rail) or an upward scroll is not a pull.
      if ((Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) || dy < -6) {
        tracking = false;
        return;
      }
      if (dy < 10) return;
      if (!atTop()) {
        tracking = false;
        return;
      }
      armed = true;
      bubble.classList.remove('settling');
      bubble.classList.add('dragging');
    }
    e.preventDefault(); // take over the gesture from the page
    pull = Math.min(MAX, (dy - 10) * 0.55);
    paint(pull);
    const ready = pull >= THRESHOLD;
    if (ready !== crossed) {
      crossed = ready;
      bubble.classList.toggle('ready', ready);
      if (ready) tap(10);
    }
  }, { passive: false });

  const end = () => {
    if (!tracking) return;
    tracking = false;
    if (!armed) return;
    armed = false;
    if (pull >= THRESHOLD) run();
    else settle();
  };
  document.addEventListener('touchend', end, { passive: true });
  document.addEventListener('touchcancel', end, { passive: true });
}

setupPullToRefresh();

// A server on the internet says so; the page then uses online wording (no mention of Wi-Fi).
fetch('/api/info', { cache: 'no-store' })
  .then((r) => r.json())
  .then((info) => {
    if (info && typeof info === 'object') {
      S.public = Boolean(info.public);
      S.home = Boolean(info.home);
      S.infoKnown = true;
      schedule();
    }
  })
  .catch(() => {});

if (S.name) net.connect();
render();

// Look for a host on the Wi-Fi now, and again a little later (a host may only just have started).
if (hostBridge()?.discover) {
  autoConnect(true);
  setTimeout(() => autoConnect(false), 8000);
  setTimeout(() => autoConnect(false), 30000);
}

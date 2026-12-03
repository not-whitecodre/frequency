// Pure hub logic for a LAN chat made of "spaces". No sockets, no timers, no I/O:
// every connection is a `{ send(obj), close() }` object, so the whole protocol is
// unit-testable without a network.
//
// Identity: a device keeps a secret `clientId` (never sent to other people) and
// gets a public `uid`. Roles and memberships hang off the secret id, so nobody can
// take over someone else's seat or owner role by copying what they see on screen.
//
// Client -> server (every frame is JSON with a `t` field)
//   hello         { clientId, name }
//   space.list
//   space.create  { name, description?, rules?, pin? }
//   space.join    { space, pin? }
//   space.leave   { space }
//   space.update  { space, name?, description?, rules?, pin? }      owner
//   space.delete  { space }                                        owner
//   msg.send      { space, id, text, replyTo?, fwd? }              replyTo: id of a message in the space; fwd: { name } of the original author
//   msg.edit      { space, id, text }                              own messages only
//   msg.delete    { space, id }                                    own message, or any (moderator+)
//   msg.react     { space, id, emoji }                             one reaction each; same emoji again removes it
//   msg.seen      { space, ids: [id] }
//   join.approve  { space, uid } / join.deny { space, uid }        moderator+
//   mod.mute      { space, uid, ms? }  (ms: 0 unmutes)             moderator+
//   mod.kick      { space, uid, ban? }                             moderator+
//   mod.role      { space, uid, role: 'moderator' | 'member' }     owner
//   mod.pin       { space, id, on? } | { space, id: null }         moderator+; up to 5 pinned; on:false unpins one, id:null unpins all
//   typing        { space }                                        "I'm typing", not saved
//   mod.remove    { space, id }                                    moderator+
//
// Server -> client
//   ready, spaces, joined, join.pending, join.request, left, kicked, closed,
//   members, msg, ack, receipts, pinned, edited, deleted, reacted, typing, rules, error
//
// A message is { id, space, from, text, quick, ts } plus, when they apply:
//   replyTo  { id, uid, name, text }   a short copy of the message it answers
//   edited   timestamp of the last edit
//   deleted  'author' | 'mod'          a deleted message stays as an empty marker, so replies still make sense
//   react    { emoji: [uid, ...] }
//   fwd      { name }                  forwarded from someone (the original author's name)
//   mentions [uid, ...]                people named with @Name in the text

// Engine-neutral on purpose: no Node imports. The same file runs on the Node server
// and inside QuickJS in the Android host app. Randomness is injected (`random`).

// Default random source: Web Crypto, available in Node 19+ and browsers. QuickJS has
// none, so the Android adapter passes its own source backed by Android's SecureRandom.
const webRandom = {
  bytes(n) {
    const out = new Uint8Array(n);
    globalThis.crypto.getRandomValues(out);
    return out;
  },
};

export const ROLES = ['member', 'moderator', 'owner'];
// The reactions people can use. The client shows the same list.
export const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const RANK = { member: 0, moderator: 1, owner: 2 };
export const JOIN_MODES = ['open', 'pin', 'approval'];
export const POST_MODES = ['everyone', 'mods'];

export const DEFAULT_RULES = Object.freeze({
  join: 'open', //      open | pin | approval
  listed: true, //      show in the public list (false = join by code only)
  post: 'everyone', //  everyone | mods (announcement mode)
  slowMs: 0, //         minimum gap between a member's messages (mods exempt)
  maxLen: 280, //       max characters per message
  acks: false, //       members can mark messages as seen
  quick: [], //         optional one-tap replies, defined by the owner
});

const LIMITS = {
  maxName: 24,
  maxSpaceName: 40,
  maxDescription: 120,
  maxSpaces: 100,
  maxSpacesPerOwner: 5,
  maxMembers: 300,
  maxPending: 50,
  historyLimit: 200,
  maxPins: 5,
  quoteLen: 120, //       how much of a replied-to message is copied into the reply
  maxQuick: 12,
  maxQuickLen: 40,
  maxMuteMs: 24 * 60 * 60 * 1000,
  pruneAfterMs: 60 * 24 * 60 * 60 * 1000, // spaces untouched for 60 days are dropped on restore
  defaultMuteMs: 10 * 60 * 1000,
};

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

function stripControl(value) {
  let out = '';
  for (const ch of value) {
    const c = ch.codePointAt(0);
    out += c < 32 || c === 127 || c === 0x2028 || c === 0x2029 ? ' ' : ch;
  }
  return out;
}

export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return stripControl(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

// Constant-time comparison, so response timing never hints at how much of a PIN matched.
function safeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return diff === 0;
}

// Validates and merges rule changes. Returns { rules } or { error }.
export function buildRules(input, base = DEFAULT_RULES) {
  const rules = { ...base, quick: [...base.quick] };
  if (input == null) return { rules };
  if (typeof input !== 'object' || Array.isArray(input)) return { error: 'bad_rules' };

  if ('join' in input) {
    if (!JOIN_MODES.includes(input.join)) return { error: 'bad_rules' };
    rules.join = input.join;
  }
  if ('post' in input) {
    if (!POST_MODES.includes(input.post)) return { error: 'bad_rules' };
    rules.post = input.post;
  }
  for (const key of ['listed', 'acks']) {
    if (key in input) {
      if (typeof input[key] !== 'boolean') return { error: 'bad_rules' };
      rules[key] = input[key];
    }
  }
  if ('slowMs' in input) {
    if (!Number.isInteger(input.slowMs) || input.slowMs < 0 || input.slowMs > 300000) {
      return { error: 'bad_rules' };
    }
    rules.slowMs = input.slowMs;
  }
  if ('maxLen' in input) {
    if (!Number.isInteger(input.maxLen) || input.maxLen < 20 || input.maxLen > 1000) {
      return { error: 'bad_rules' };
    }
    rules.maxLen = input.maxLen;
  }
  if ('quick' in input) {
    if (!Array.isArray(input.quick) || input.quick.length > 40) return { error: 'bad_rules' };
    const seen = new Set();
    const quick = [];
    for (const item of input.quick) {
      const text = cleanText(item, LIMITS.maxQuickLen);
      if (text && !seen.has(text)) {
        seen.add(text);
        quick.push(text);
      }
    }
    if (quick.length > LIMITS.maxQuick) return { error: 'too_many_quick' };
    rules.quick = quick;
  }
  return { rules };
}

export class Hub {
  constructor({ now = () => Date.now(), limits = {}, rate = { max: 8, perMs: 5000 }, random = webRandom } = {}) {
    this.now = now;
    this.random = random;
    this.limits = { ...LIMITS, ...limits };
    this.rate = rate;

    this.users = new Map(); //       clientId -> user (persists across reconnects)
    this.byUid = new Map(); //       public uid -> user
    this.sessions = new Map(); //    conn -> user
    this.spaces = new Map(); //      code -> space
    this.memberships = new Map(); // clientId -> Set(code)

    // True once something worth saving has changed. The host (Node server or Android app)
    // polls takeSnapshot(), which clears it, and writes the result to disk.
    this.dirty = false;
  }

  #type = '';

  // ---- entry points ---------------------------------------------------------

  handle(conn, raw) {
    this.#type = '';
    this.#dispatch(conn, raw);
    if (this.#type && this.#type !== 'space.list' && this.#type !== 'typing') this.dirty = true;
  }

  #dispatch(conn, raw) {
    let data;
    try {
      data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return this.#err(conn, 'bad_json');
    }
    if (!data || typeof data !== 'object' || typeof data.t !== 'string') {
      return this.#err(conn, 'bad_frame');
    }
    this.#type = data.t;
    if (data.t === 'hello') return this.#hello(conn, data);

    const user = this.sessions.get(conn);
    if (!user) return this.#err(conn, 'not_ready', { ref: data.t });
    // Blanket flood guard on top of the per-feature limits.
    if (this.#bucket(user, 'frames', 60, 5000) > 0) return this.#err(conn, 'rate_limited', { ref: data.t });

    switch (data.t) {
      case 'space.list':
        return conn.send({ t: 'spaces', spaces: this.#listing() });
      case 'space.create':
        return this.#create(conn, user, data);
      case 'space.join':
        return this.#join(conn, user, data);
      case 'space.leave':
        return this.#leave(conn, user, data);
      case 'space.update':
        return this.#update(conn, user, data);
      case 'space.delete':
        return this.#delete(conn, user, data);
      case 'msg.send':
        return this.#send(conn, user, data);
      case 'msg.seen':
        return this.#seen(conn, user, data);
      case 'typing':
        return this.#typing(conn, user, data);
      case 'msg.edit':
        return this.#editMsg(conn, user, data);
      case 'msg.delete':
        return this.#deleteMsg(conn, user, data);
      case 'msg.react':
        return this.#reactMsg(conn, user, data);
      case 'join.approve':
      case 'join.deny':
        return this.#decide(conn, user, data);
      case 'mod.mute':
        return this.#mute(conn, user, data);
      case 'mod.kick':
        return this.#kick(conn, user, data);
      case 'mod.role':
        return this.#role(conn, user, data);
      case 'mod.pin':
        return this.#pin(conn, user, data);
      case 'mod.remove':
        return this.#deleteMsg(conn, user, data);
      default:
        return this.#err(conn, 'unknown_type', { ref: data.t });
    }
  }

  disconnect(conn) {
    const user = this.sessions.get(conn);
    if (!user) return; // stale socket already replaced by a newer one
    this.sessions.delete(conn);
    if (user.conn === conn) user.conn = null;
    this.#presenceFor(user);
  }

  // ---- persistence ----------------------------------------------------------
  // Everything a restart must not lose: identities, spaces, roles, bans, messages, pins
  // and receipts. Presence, rate limits and open sockets are deliberately not saved.

  /** Returns the state to save if anything changed since the last call, else null. */
  takeSnapshot() {
    if (!this.dirty) return null;
    this.dirty = false;
    return this.snapshot();
  }

  snapshot() {
    return {
      v: 1,
      savedAt: this.now(),
      users: [...this.users.values()].map((u) => ({ clientId: u.clientId, uid: u.uid, name: u.name })),
      spaces: [...this.spaces.values()].map((sp) => ({
        code: sp.code,
        name: sp.name,
        description: sp.description,
        rules: sp.rules,
        pin: sp.pin,
        ownerId: sp.ownerId,
        createdAt: sp.createdAt,
        touchedAt: sp.touchedAt,
        pinned: sp.pinned,
        banned: [...sp.banned],
        members: [...sp.members].map(([clientId, m]) => ({ clientId, uid: m.uid, name: m.name, role: m.role, mutedUntil: m.mutedUntil, joinedAt: m.joinedAt })),
        pending: [...sp.pending].map(([clientId, p]) => ({ clientId, uid: p.uid, name: p.name, at: p.at })),
        history: sp.history,
        seen: [...sp.seen].map(([id, who]) => [id, [...who]]),
      })),
    };
  }

  /**
   * Loads a saved snapshot into a fresh hub. Never trusts the file: anything malformed is
   * skipped rather than thrown, and rules/text are cleaned again. Returns how many
   * spaces were restored.
   */
  restore(data) {
    if (!data || data.v !== 1 || !Array.isArray(data.users) || !Array.isArray(data.spaces)) return 0;
    if (this.sessions.size || this.spaces.size) throw new Error('restore() is only valid on an empty hub');
    const str = (v, max) => cleanText(v, max);
    const t = this.now();

    for (const u of data.users) {
      const clientId = str(u?.clientId, 64);
      const uid = str(u?.uid, 16);
      const name = str(u?.name, this.limits.maxName);
      if (!clientId || !uid || !name || this.byUid.has(uid)) continue;
      const user = { clientId, uid, name, conn: null, stamps: new Map() };
      this.users.set(clientId, user);
      this.byUid.set(uid, user);
    }

    for (const raw of data.spaces) {
      const code = str(raw?.code, 12).toUpperCase();
      const name = str(raw?.name, this.limits.maxSpaceName);
      if (!code || name.length < 2 || this.spaces.has(code)) continue;
      if (t - (Number(raw.touchedAt) || Number(raw.createdAt) || 0) > this.limits.pruneAfterMs) continue;

      const built = buildRules(raw.rules);
      const rules = built.error ? { ...DEFAULT_RULES, quick: [] } : built.rules;
      const members = new Map();
      for (const m of Array.isArray(raw.members) ? raw.members : []) {
        const clientId = str(m?.clientId, 64);
        const user = this.users.get(clientId);
        if (!user || members.has(clientId) || !(m.role in RANK)) continue;
        members.set(clientId, {
          uid: user.uid,
          name: user.name,
          role: m.role,
          mutedUntil: Number(m.mutedUntil) || 0,
          lastPostAt: -Infinity,
          joinedAt: Number(m.joinedAt) || t,
        });
      }
      if (!members.size) continue;
      // A space always has exactly one owner: repair it if the file says otherwise.
      let ownerId = str(raw.ownerId, 64);
      if (members.get(ownerId)?.role !== 'owner') {
        ownerId = [...members].find(([, m]) => m.role === 'owner')?.[0] ?? [...members.keys()][0];
      }
      for (const [clientId, m] of members) m.role = clientId === ownerId ? 'owner' : m.role === 'owner' ? 'moderator' : m.role;

      const pending = new Map();
      for (const p of Array.isArray(raw.pending) ? raw.pending : []) {
        const clientId = str(p?.clientId, 64);
        const user = this.users.get(clientId);
        if (user && !members.has(clientId)) pending.set(clientId, { uid: user.uid, name: user.name, at: Number(p.at) || t });
      }

      const history = [];
      const byId = new Map();
      for (const msg of Array.isArray(raw.history) ? raw.history : []) {
        const id = str(msg?.id, 64);
        const deleted = msg?.deleted === 'author' || msg?.deleted === 'mod' ? msg.deleted : null;
        const text = deleted ? '' : str(msg?.text, 1000);
        const from = msg?.from;
        if (!id || (!text && !deleted) || byId.has(id) || typeof from?.uid !== 'string' || !Number.isFinite(msg.ts)) continue;
        const clean = {
          id,
          space: code,
          from: { uid: str(from.uid, 16), name: str(from.name, this.limits.maxName), role: from.role in RANK ? from.role : 'member' },
          text,
          quick: Boolean(msg.quick) && !deleted,
          ts: msg.ts,
        };
        if (deleted) clean.deleted = deleted;
        if (!deleted && msg.fwd && typeof msg.fwd.name === 'string' && msg.fwd.name) clean.fwd = { name: str(msg.fwd.name, this.limits.maxName) };
        if (!deleted && Array.isArray(msg.mentions)) {
          const who = [...new Set(msg.mentions.filter((u) => typeof u === 'string').map((u) => str(u, 16)))].slice(0, 20);
          if (who.length) clean.mentions = who;
        }
        if (!deleted && Number.isFinite(msg.edited)) clean.edited = msg.edited;
        if (!deleted && msg.replyTo && typeof msg.replyTo.id === 'string' && typeof msg.replyTo.uid === 'string') {
          clean.replyTo = { id: str(msg.replyTo.id, 64), uid: str(msg.replyTo.uid, 16), name: str(msg.replyTo.name, this.limits.maxName), text: str(msg.replyTo.text, this.limits.quoteLen) };
        }
        if (!deleted && msg.react && typeof msg.react === 'object') {
          const react = {};
          for (const emoji of REACTIONS) {
            const who = Array.isArray(msg.react[emoji]) ? [...new Set(msg.react[emoji].filter((u) => typeof u === 'string').map((u) => str(u, 16)))] : [];
            if (who.length) react[emoji] = who;
          }
          if (Object.keys(react).length) clean.react = react;
        }
        history.push(clean);
        byId.set(id, clean);
      }
      history.splice(0, Math.max(0, history.length - this.limits.historyLimit));
      for (const id of [...byId.keys()]) if (!history.some((m) => m.id === id)) byId.delete(id);

      const seen = new Map();
      for (const entry of Array.isArray(raw.seen) ? raw.seen : []) {
        const [id, who] = Array.isArray(entry) ? entry : [];
        if (!byId.has(id) || !Array.isArray(who)) continue;
        seen.set(id, new Map(who.filter((w) => Array.isArray(w) && typeof w[0] === 'string').map(([uid, n]) => [uid, str(n, this.limits.maxName)])));
      }

      const space = {
        code,
        name,
        description: str(raw.description, this.limits.maxDescription),
        rules,
        pin: rules.join === 'pin' ? str(raw.pin, 16) : '',
        ownerId,
        members,
        pending,
        banned: new Set((Array.isArray(raw.banned) ? raw.banned : []).map((b) => str(b, 64)).filter(Boolean)),
        history,
        byId,
        seen,
        pinned: [...new Set([].concat(raw.pinned ?? []))].filter((id) => byId.has(id) && !byId.get(id).deleted).slice(0, this.limits.maxPins),
        createdAt: Number(raw.createdAt) || t,
        touchedAt: Number(raw.touchedAt) || t,
      };
      this.spaces.set(code, space);
      for (const clientId of members.keys()) {
        let set = this.memberships.get(clientId);
        if (!set) this.memberships.set(clientId, (set = new Set()));
        set.add(code);
      }
    }
    // Drop identities that no longer belong to any space so the file doesn't grow forever.
    for (const [clientId, user] of [...this.users]) {
      const inSpace = this.memberships.has(clientId) || [...this.spaces.values()].some((sp) => sp.pending.has(clientId) || sp.banned.has(clientId));
      if (!inSpace) {
        this.users.delete(clientId);
        this.byUid.delete(user.uid);
      }
    }
    return this.spaces.size;
  }

  // ---- identity -------------------------------------------------------------

  #hello(conn, d) {
    const clientId = cleanText(d.clientId, 64);
    const name = cleanText(d.name, this.limits.maxName);
    if (!clientId) return this.#err(conn, 'bad_client', { ref: 'hello' });
    if (!name) return this.#err(conn, 'bad_name', { ref: 'hello' });

    let user = this.users.get(clientId);
    if (!user) {
      user = { clientId, uid: this.#newUid(), name, conn: null, stamps: new Map() };
      this.users.set(clientId, user);
      this.byUid.set(user.uid, user);
    }
    user.name = name;

    // Same device reconnecting after a Wi-Fi drop: retire the stale socket.
    const stale = user.conn;
    if (stale && stale !== conn) {
      this.sessions.delete(stale);
      try {
        stale.close();
      } catch {
        /* already gone */
      }
    }
    // This socket was a different identity before: detach it.
    const previous = this.sessions.get(conn);
    if (previous && previous !== user) {
      previous.conn = null;
      this.#presenceFor(previous);
    }

    user.conn = conn;
    this.sessions.set(conn, user);

    for (const code of this.#codesOf(user)) {
      const member = this.spaces.get(code)?.members.get(clientId);
      if (member) member.name = name;
    }

    conn.send({ t: 'ready', you: { uid: user.uid, name }, spaces: this.#listing(), mine: this.#codesOf(user) });
    for (const code of this.#codesOf(user)) conn.send(this.#joinedFrame(this.spaces.get(code), user));
    this.#presenceFor(user);
  }

  // ---- spaces ---------------------------------------------------------------

  #create(conn, user, d) {
    const name = cleanText(d.name, this.limits.maxSpaceName);
    if (name.length < 2) return this.#err(conn, 'bad_name', { ref: 'space.create' });
    if (this.spaces.size >= this.limits.maxSpaces) return this.#err(conn, 'too_many_spaces');
    const owned = [...this.spaces.values()].filter((s) => s.ownerId === user.clientId).length;
    if (owned >= this.limits.maxSpacesPerOwner) return this.#err(conn, 'too_many_owned');

    const built = buildRules(d.rules);
    if (built.error) return this.#err(conn, built.error, { ref: 'space.create' });
    const pin = this.#pinFor(built.rules, d.pin, '');
    if (pin.error) return this.#err(conn, pin.error, { ref: 'space.create' });

    const space = {
      code: this.#newCode(),
      name,
      description: cleanText(d.description, this.limits.maxDescription),
      rules: built.rules,
      pin: pin.value,
      ownerId: user.clientId,
      members: new Map(),
      pending: new Map(),
      banned: new Set(),
      history: [],
      byId: new Map(),
      seen: new Map(), // msg id -> Map(uid -> name)
      pinned: [],
      createdAt: this.now(),
      touchedAt: this.now(),
    };
    this.spaces.set(space.code, space);
    this.#addMember(space, user, 'owner');
    conn.send(this.#joinedFrame(space, user));
    this.#broadcastListing();
  }

  #join(conn, user, d) {
    const space = this.#find(d.space);
    if (!space) return this.#err(conn, 'no_space', { ref: 'space.join' });
    if (space.members.has(user.clientId)) return conn.send(this.#joinedFrame(space, user));
    if (space.banned.has(user.clientId)) return this.#err(conn, 'banned', { space: space.code });
    if (space.members.size >= this.limits.maxMembers) return this.#err(conn, 'space_full', { space: space.code });

    if (space.rules.join === 'pin') {
      if (!safeEqual(d.pin ?? '', space.pin)) return this.#err(conn, 'bad_pin', { space: space.code });
    } else if (space.rules.join === 'approval') {
      if (!space.pending.has(user.clientId)) {
        if (space.pending.size >= this.limits.maxPending) return this.#err(conn, 'too_many_pending');
        space.pending.set(user.clientId, { uid: user.uid, name: user.name, at: this.now() });
        this.#toMods(space, { t: 'join.request', space: space.code, uid: user.uid, name: user.name });
      }
      return conn.send({ t: 'join.pending', space: space.code, name: space.name });
    }
    this.#addMember(space, user, 'member');
    conn.send(this.#joinedFrame(space, user));
    this.#presence(space);
  }

  #leave(conn, user, d) {
    const space = this.#find(d.space);
    if (!space) return this.#err(conn, 'no_space', { ref: 'space.leave' });
    if (space.pending.delete(user.clientId)) return conn.send({ t: 'left', space: space.code });
    if (!space.members.has(user.clientId)) return this.#err(conn, 'not_member', { space: space.code });

    this.#dropMember(space, user.clientId);
    conn.send({ t: 'left', space: space.code });

    if (space.ownerId === user.clientId) {
      // Hand the space to the longest-standing moderator, else the longest-standing member.
      const rest = [...space.members.entries()];
      const heir = rest.find(([, m]) => m.role === 'moderator') ?? rest[0];
      if (!heir) return this.#close(space);
      space.ownerId = heir[0];
      heir[1].role = 'owner';
    }
    this.#presence(space);
    this.#broadcastListing();
  }

  #update(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'owner');
    if (!ctx) return;
    const { space } = ctx;

    let name = space.name;
    if ('name' in d) {
      name = cleanText(d.name, this.limits.maxSpaceName);
      if (name.length < 2) return this.#err(conn, 'bad_name', { ref: 'space.update' });
    }
    const built = buildRules(d.rules, space.rules);
    if (built.error) return this.#err(conn, built.error, { ref: 'space.update' });
    const pin = this.#pinFor(built.rules, d.pin, space.pin);
    if (pin.error) return this.#err(conn, pin.error, { ref: 'space.update' });

    space.name = name;
    if ('description' in d) space.description = cleanText(d.description, this.limits.maxDescription);
    space.rules = built.rules;
    space.pin = pin.value;
    this.#broadcast(space, { t: 'rules', space: space.code, name: space.name, description: space.description, rules: space.rules });
    this.#broadcastListing();
  }

  #delete(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'owner');
    if (!ctx) return;
    this.#close(ctx.space);
  }

  // ---- messages -------------------------------------------------------------

  #send(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'member');
    if (!ctx) return;
    const { space, member } = ctx;
    const id = cleanText(d.id, 64);
    if (!id) return this.#err(conn, 'bad_id', { space: space.code });

    // Idempotent resend (client retried after a reconnect): re-ack, don't re-broadcast.
    const existing = space.byId.get(id);
    if (existing) {
      if (existing.from.uid === user.uid) conn.send({ t: 'ack', space: space.code, id, ts: existing.ts });
      return;
    }

    const t = this.now();
    const mod = RANK[member.role] >= RANK.moderator;
    if (!mod) {
      if (space.rules.post === 'mods') return this.#err(conn, 'read_only', { space: space.code, id });
      if (member.mutedUntil > t) {
        return this.#err(conn, 'muted', { space: space.code, id, retryAfterMs: member.mutedUntil - t });
      }
      const gap = member.lastPostAt + space.rules.slowMs - t;
      if (space.rules.slowMs > 0 && gap > 0) {
        return this.#err(conn, 'slow_mode', { space: space.code, id, retryAfterMs: gap });
      }
    }
    const text = cleanText(d.text, space.rules.maxLen);
    if (!text) return this.#err(conn, 'empty', { space: space.code, id });
    const wait = this.#bucket(user, 'send', this.rate.max, this.rate.perMs);
    if (wait > 0) return this.#err(conn, 'rate_limited', { space: space.code, id, retryAfterMs: wait });

    const msg = {
      id,
      space: space.code,
      from: { uid: user.uid, name: member.name, role: member.role },
      text,
      quick: space.rules.quick.includes(text),
      ts: t,
    };
    const mentions = this.#mentionsIn(space, text, user.uid);
    if (mentions.length) msg.mentions = mentions;
    // A forwarded message keeps the name of whoever wrote it.
    if (d.fwd && typeof d.fwd === 'object') {
      const name = cleanText(d.fwd.name, this.limits.maxName);
      if (name) msg.fwd = { name };
    }
    // A reply carries a short copy of what it answers. If that message is gone by now, it just
    // goes out as an ordinary message rather than failing.
    const quoted = d.replyTo == null ? null : space.byId.get(cleanText(d.replyTo, 64));
    if (quoted && !quoted.deleted) msg.replyTo = { id: quoted.id, uid: quoted.from.uid, name: quoted.from.name, text: quoted.text.slice(0, this.limits.quoteLen) };
    member.lastPostAt = t;
    space.touchedAt = t;
    space.history.push(msg);
    space.byId.set(id, msg);
    while (space.history.length > this.limits.historyLimit) {
      const old = space.history.shift();
      space.byId.delete(old.id);
      space.seen.delete(old.id);
      space.pinned = space.pinned.filter((x) => x !== old.id);
    }
    conn.send({ t: 'ack', space: space.code, id, ts: t });
    this.#broadcast(space, { t: 'msg', msg }, conn);
  }

  #seen(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'member');
    if (!ctx) return;
    const { space } = ctx;
    if (!space.rules.acks || !Array.isArray(d.ids)) return;

    const items = [];
    for (const raw of d.ids.slice(0, 50)) {
      const id = cleanText(raw, 64);
      const msg = space.byId.get(id);
      if (!msg || msg.deleted || msg.from.uid === user.uid) continue;
      let seen = space.seen.get(id);
      if (!seen) space.seen.set(id, (seen = new Map()));
      if (seen.has(user.uid)) continue;
      seen.set(user.uid, user.name);
      items.push({ id, seenBy: [...seen.values()].slice(0, 20), count: seen.size });
    }
    if (items.length) this.#broadcast(space, { t: 'receipts', space: space.code, items });
  }

  // ---- moderation -----------------------------------------------------------

  #decide(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'moderator');
    if (!ctx) return;
    const { space } = ctx;
    const target = this.byUid.get(cleanText(d.uid, 16));
    if (!target || !space.pending.has(target.clientId)) return this.#err(conn, 'no_request', { space: space.code });
    space.pending.delete(target.clientId);

    if (d.t === 'join.deny') {
      target.conn?.send({ t: 'left', space: space.code, denied: true });
    } else if (space.members.size < this.limits.maxMembers && !space.banned.has(target.clientId)) {
      this.#addMember(space, target, 'member');
      target.conn?.send(this.#joinedFrame(space, target));
      this.#presence(space);
    }
    this.#toMods(space, { t: 'join.resolved', space: space.code, uid: target.uid });
  }

  #mute(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'moderator');
    const t = ctx && this.#target(conn, ctx, d.uid);
    if (!t) return;
    let ms = d.ms === undefined ? this.limits.defaultMuteMs : d.ms;
    if (!Number.isInteger(ms) || ms < 0 || ms > this.limits.maxMuteMs) return this.#err(conn, 'bad_duration');
    t.member.mutedUntil = ms === 0 ? 0 : this.now() + ms;
    this.#presence(ctx.space);
  }

  #kick(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'moderator');
    const t = ctx && this.#target(conn, ctx, d.uid);
    if (!t) return;
    const { space } = ctx;
    const ban = d.ban === true;
    this.#dropMember(space, t.user.clientId);
    if (ban) space.banned.add(t.user.clientId);
    t.user.conn?.send({ t: 'kicked', space: space.code, banned: ban });
    this.#presence(space);
    this.#broadcastListing();
  }

  #role(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'owner');
    const t = ctx && this.#target(conn, ctx, d.uid);
    if (!t) return;
    if (d.role !== 'moderator' && d.role !== 'member') return this.#err(conn, 'bad_role');
    t.member.role = d.role;
    this.#presence(ctx.space);
  }

  // A short list of pinned messages, newest last. { id } pins, { id, on: false } unpins that one,
  // and { id: null } clears them all.
  #pin(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'moderator');
    if (!ctx) return;
    const { space } = ctx;
    const id = d.id == null ? null : cleanText(d.id, 64);
    if (id === null) {
      space.pinned = [];
    } else {
      const msg = space.byId.get(id);
      if (!msg || msg.deleted) return this.#err(conn, 'unknown_message', { space: space.code });
      const has = space.pinned.includes(id);
      if (d.on === false) {
        space.pinned = space.pinned.filter((x) => x !== id);
      } else if (!has) {
        if (space.pinned.length >= this.limits.maxPins) return this.#err(conn, 'too_many_pins', { space: space.code });
        space.pinned = [...space.pinned, id];
      }
    }
    this.#broadcast(space, { t: 'pinned', space: space.code, ids: [...space.pinned] });
  }

  // "Ada is typing...". Not saved, and limited so it can't flood a space.
  #typing(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'member');
    if (!ctx) return;
    const { space, member } = ctx;
    if (RANK[member.role] < RANK.moderator && (space.rules.post === 'mods' || member.mutedUntil > this.now())) return;
    if (this.#bucket(user, 'typing', 1, 1500) > 0) return;
    this.#broadcast(space, { t: 'typing', space: space.code, uid: user.uid, name: member.name }, conn);
  }

  // Who the text names with @Name. Matches the longest member name first, ignores case, and never
  // counts the author naming themselves.
  #mentionsIn(space, text, authorUid) {
    if (!text.includes('@')) return [];
    const names = [...space.members.values()].filter((m) => m.uid !== authorUid).sort((a, b) => b.name.length - a.name.length);
    const lower = text.toLowerCase();
    const found = [];
    for (const m of names) {
      const needle = `@${m.name.toLowerCase()}`;
      for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
        const next = lower[at + needle.length];
        if (next === undefined || !/[\p{L}\p{N}_]/u.test(next)) {
          found.push(m.uid);
          break;
        }
      }
    }
    return found.slice(0, 20);
  }

  // Changes the text of one of your own messages. Muted people and read-only spaces can't edit
  // either, or editing would be a way around those rules.
  #editMsg(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'member');
    if (!ctx) return;
    const { space, member } = ctx;
    const id = cleanText(d.id, 64);
    const msg = space.byId.get(id);
    if (!msg || msg.deleted) return this.#err(conn, 'unknown_message', { space: space.code });
    if (msg.from.uid !== user.uid) return this.#err(conn, 'forbidden', { space: space.code });
    const t = this.now();
    if (RANK[member.role] < RANK.moderator) {
      if (space.rules.post === 'mods') return this.#err(conn, 'read_only', { space: space.code, id });
      if (member.mutedUntil > t) return this.#err(conn, 'muted', { space: space.code, id, retryAfterMs: member.mutedUntil - t });
    }
    const text = cleanText(d.text, space.rules.maxLen);
    if (!text) return this.#err(conn, 'empty', { space: space.code, id });
    if (text === msg.text) return;
    const wait = this.#bucket(user, 'edit', this.rate.max, this.rate.perMs);
    if (wait > 0) return this.#err(conn, 'rate_limited', { space: space.code, id, retryAfterMs: wait });

    msg.text = text;
    msg.edited = t;
    msg.quick = space.rules.quick.includes(text);
    const mentions = this.#mentionsIn(space, text, user.uid);
    if (mentions.length) msg.mentions = mentions;
    else delete msg.mentions;
    space.touchedAt = t;
    for (const m of space.history) if (m.replyTo?.id === id) m.replyTo.text = text.slice(0, this.limits.quoteLen);
    this.#broadcast(space, { t: 'edited', space: space.code, id, text, edited: t, mentions: msg.mentions ?? [] });
  }

  // Deleting leaves an empty marker instead of a hole, so replies to it and the flow of the
  // conversation still make sense. The text itself is erased, here and in every quote of it.
  #deleteMsg(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'member');
    if (!ctx) return;
    const { space, member } = ctx;
    const id = cleanText(d.id, 64);
    const msg = space.byId.get(id);
    if (!msg || msg.deleted) return this.#err(conn, 'unknown_message', { space: space.code });
    const own = msg.from.uid === user.uid;
    if (!own && RANK[member.role] < RANK.moderator) return this.#err(conn, 'forbidden', { space: space.code });

    msg.deleted = own ? 'author' : 'mod';
    msg.text = '';
    msg.quick = false;
    delete msg.edited;
    delete msg.react;
    delete msg.replyTo;
    delete msg.fwd;
    delete msg.mentions;
    space.seen.delete(id);
    for (const m of space.history) if (m.replyTo?.id === id) m.replyTo.text = '';
    space.pinned = space.pinned.filter((x) => x !== id);
    this.#broadcast(space, { t: 'deleted', space: space.code, id, by: msg.deleted });
  }

  // One reaction each: a different emoji swaps yours, the same one takes it back.
  #reactMsg(conn, user, d) {
    const ctx = this.#ctx(conn, user, d, 'member');
    if (!ctx) return;
    const { space, member } = ctx;
    const id = cleanText(d.id, 64);
    const msg = space.byId.get(id);
    if (!msg || msg.deleted) return this.#err(conn, 'unknown_message', { space: space.code });
    if (!REACTIONS.includes(d.emoji)) return this.#err(conn, 'bad_reaction', { space: space.code });
    const t = this.now();
    if (RANK[member.role] < RANK.moderator && member.mutedUntil > t) return this.#err(conn, 'muted', { space: space.code, id, retryAfterMs: member.mutedUntil - t });
    const wait = this.#bucket(user, 'react', 20, 5000);
    if (wait > 0) return this.#err(conn, 'rate_limited', { space: space.code, id, retryAfterMs: wait });

    const react = msg.react ?? {};
    const had = Object.keys(react).find((e) => react[e].includes(user.uid));
    if (had) {
      react[had] = react[had].filter((u) => u !== user.uid);
      if (!react[had].length) delete react[had];
    }
    if (had !== d.emoji) react[d.emoji] = [...(react[d.emoji] ?? []), user.uid];
    if (Object.keys(react).length) msg.react = react;
    else delete msg.react;
    space.touchedAt = t;
    this.#broadcast(space, { t: 'reacted', space: space.code, id, react: msg.react ?? {} });
  }

  // ---- helpers --------------------------------------------------------------

  // Resolves the space + the caller's membership and checks they hold `min` role.
  #ctx(conn, user, d, min) {
    const space = this.#find(d.space);
    if (!space) return void this.#err(conn, 'no_space', { ref: d.t });
    const member = space.members.get(user.clientId);
    if (!member) return void this.#err(conn, 'not_member', { space: space.code });
    if (RANK[member.role] < RANK[min]) return void this.#err(conn, 'forbidden', { space: space.code });
    return { space, member, user };
  }

  // Resolves a moderation target who must rank strictly below the actor.
  #target(conn, ctx, uid) {
    const user = this.byUid.get(cleanText(uid, 16));
    const member = user && ctx.space.members.get(user.clientId);
    if (!member) return void this.#err(conn, 'no_member', { space: ctx.space.code });
    if (RANK[member.role] >= RANK[ctx.member.role]) {
      return void this.#err(conn, 'forbidden', { space: ctx.space.code });
    }
    return { user, member };
  }

  #pinFor(rules, input, current) {
    if (rules.join !== 'pin') return { value: '' };
    const pin = input == null ? current : cleanText(String(input), 16);
    if (pin.length < 3) return { error: 'pin_required' };
    return { value: pin };
  }

  #find(code) {
    if (typeof code !== 'string') return null;
    return this.spaces.get(cleanText(code, 12).toUpperCase()) ?? null;
  }

  #codesOf(user) {
    return [...(this.memberships.get(user.clientId) ?? [])];
  }

  #addMember(space, user, role) {
    space.members.set(user.clientId, {
      uid: user.uid,
      name: user.name,
      role,
      mutedUntil: 0,
      lastPostAt: -Infinity,
      joinedAt: this.now(),
    });
    let set = this.memberships.get(user.clientId);
    if (!set) this.memberships.set(user.clientId, (set = new Set()));
    set.add(space.code);
    space.pending.delete(user.clientId);
    space.touchedAt = this.now();
  }

  #dropMember(space, clientId) {
    space.members.delete(clientId);
    this.memberships.get(clientId)?.delete(space.code);
  }

  #close(space) {
    const frame = { t: 'closed', space: space.code };
    for (const clientId of space.members.keys()) {
      this.users.get(clientId)?.conn?.send(frame);
      this.memberships.get(clientId)?.delete(space.code);
    }
    for (const clientId of space.pending.keys()) this.users.get(clientId)?.conn?.send(frame);
    this.spaces.delete(space.code);
    this.#broadcastListing();
  }

  #view(space) {
    return {
      code: space.code,
      name: space.name,
      description: space.description,
      rules: space.rules,
      createdAt: space.createdAt,
    };
  }

  #membersOf(space) {
    const t = this.now();
    return [...space.members.values()].map((m) => ({
      uid: m.uid,
      name: m.name,
      role: m.role,
      online: Boolean(this.byUid.get(m.uid)?.conn),
      muted: m.mutedUntil > t,
    }));
  }

  #joinedFrame(space, user) {
    const member = space.members.get(user.clientId);
    const frame = {
      t: 'joined',
      space: this.#view(space),
      you: { uid: user.uid, role: member.role },
      members: this.#membersOf(space),
      history: space.history.map((m) => {
        const seen = space.seen.get(m.id);
        return seen ? { ...m, seenBy: [...seen.values()].slice(0, 20) } : m;
      }),
      pinned: [...space.pinned],
    };
    if (RANK[member.role] >= RANK.moderator) {
      frame.pending = [...space.pending.values()].map(({ uid, name }) => ({ uid, name }));
    }
    return frame;
  }

  #listing() {
    return [...this.spaces.values()]
      .filter((s) => s.rules.listed)
      .map((s) => ({
        code: s.code,
        name: s.name,
        description: s.description,
        join: s.rules.join,
        post: s.rules.post,
        members: s.members.size,
        online: this.#membersOf(s).filter((m) => m.online).length,
      }))
      .sort((a, b) => b.online - a.online || a.name.localeCompare(b.name));
  }

  #broadcastListing() {
    const frame = { t: 'spaces', spaces: this.#listing() };
    for (const conn of this.sessions.keys()) this.#try(conn, frame);
  }

  #broadcast(space, frame, except = null) {
    for (const clientId of space.members.keys()) {
      const conn = this.users.get(clientId)?.conn;
      if (conn && conn !== except) this.#try(conn, frame);
    }
  }

  #toMods(space, frame) {
    for (const [clientId, m] of space.members) {
      if (RANK[m.role] >= RANK.moderator) this.#try(this.users.get(clientId)?.conn, frame);
    }
  }

  #presence(space) {
    this.#broadcast(space, { t: 'members', space: space.code, members: this.#membersOf(space) });
  }

  #presenceFor(user) {
    for (const code of this.#codesOf(user)) {
      const space = this.spaces.get(code);
      if (space) this.#presence(space);
    }
  }

  // Sliding window per user and key. Returns ms to wait (0 = allowed) and records the attempt.
  #bucket(user, key, max, perMs) {
    const t = this.now();
    const stamps = (user.stamps.get(key) ?? []).filter((s) => t - s < perMs);
    user.stamps.set(key, stamps);
    if (stamps.length >= max) return perMs - (t - stamps[0]);
    stamps.push(t);
    return 0;
  }

  // Uniform integer in [0, max) without modulo bias (rejection sampling).
  #randomInt(max) {
    const limit = 256 - (256 % max);
    for (;;) {
      const [b] = this.random.bytes(1);
      if (b < limit) return b % max;
    }
  }

  #newUid() {
    let uid;
    do uid = [...this.random.bytes(4)].map((b) => b.toString(16).padStart(2, '0')).join('');
    while (this.byUid.has(uid));
    return uid;
  }

  #newCode() {
    let code;
    do {
      code = '';
      for (let i = 0; i < 6; i++) code += CODE_ALPHABET[this.#randomInt(CODE_ALPHABET.length)];
    } while (this.spaces.has(code));
    return code;
  }

  #try(conn, frame) {
    try {
      conn?.send(frame);
    } catch {
      /* a dead socket is cleaned up by its close event */
    }
  }

  #err(conn, code, extra = {}) {
    this.#try(conn, { t: 'error', code, ...extra });
  }
}

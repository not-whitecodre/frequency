// Pure message-hub logic. No sockets, no timers, no I/O: every connection is a
// `{ send(obj), close() }` object, so the whole protocol is unit-testable.
//
// Wire protocol (JSON, one object per frame)
//   client -> server
//     { t: 'join', clientId, name, role: 'mixer' | 'team', pin? }
//     { t: 'note', id, preset?: <presetId>, text?: <string> }
//     { t: 'seen' | 'done', id }              (mixer only)
//   server -> client
//     { t: 'welcome', you, presets, history, users }
//     { t: 'note', msg }                      (new note, broadcast)
//     { t: 'ack', id, status }                (to sender: 'sent' | 'delivered')
//     { t: 'status', id, status, by }         ('delivered' | 'seen' | 'done')
//     { t: 'presence', users }
//     { t: 'error', code, retryAfterMs? }

import { timingSafeEqual } from 'node:crypto';

export const ROLES = ['mixer', 'team'];
export const STATUS_ORDER = { sent: 0, delivered: 1, seen: 2, done: 3 };

const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F\u2028\u2029]/g;

export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export class Hub {
  constructor({
    presets = [],
    pin = '',
    now = () => Date.now(),
    historyLimit = 100,
    maxText = 280,
    maxName = 24,
    rate = { max: 6, perMs: 5000 },
  } = {}) {
    this.presets = presets;
    this.presetById = new Map(presets.map((p) => [p.id, p]));
    this.pin = pin;
    this.now = now;
    this.historyLimit = historyLimit;
    this.maxText = maxText;
    this.maxName = maxName;
    this.rate = rate;

    this.sessions = new Map(); // conn -> session
    this.byClient = new Map(); // clientId -> conn
    this.history = []; // oldest first
    this.byId = new Map(); // note id -> msg (only ids still in history)
  }

  // ---- connection lifecycle -------------------------------------------------

  handle(conn, raw) {
    let data;
    try {
      data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return this.#error(conn, 'bad_json');
    }
    if (!data || typeof data !== 'object' || typeof data.t !== 'string') {
      return this.#error(conn, 'bad_frame');
    }
    if (data.t === 'join') return this.#join(conn, data);

    const session = this.sessions.get(conn);
    if (!session) return this.#error(conn, 'not_joined');

    switch (data.t) {
      case 'note':
        return this.#note(conn, session, data);
      case 'seen':
      case 'done':
        return this.#mark(conn, session, data);
      default:
        return this.#error(conn, 'unknown_type');
    }
  }

  disconnect(conn) {
    const session = this.sessions.get(conn);
    if (!session) return;
    this.sessions.delete(conn);
    if (this.byClient.get(session.clientId) === conn) this.byClient.delete(session.clientId);
    this.#broadcastPresence();
  }

  users() {
    return [...this.sessions.values()].map((s) => ({
      clientId: s.clientId,
      name: s.name,
      role: s.role,
    }));
  }

  mixerOnline() {
    for (const s of this.sessions.values()) if (s.role === 'mixer') return true;
    return false;
  }

  // ---- handlers -------------------------------------------------------------

  #join(conn, data) {
    if (this.pin && !safeEqual(data.pin ?? '', this.pin)) {
      return this.#error(conn, 'bad_pin');
    }
    const name = cleanText(data.name, this.maxName);
    const clientId = cleanText(data.clientId, 64);
    if (!name) return this.#error(conn, 'bad_name');
    if (!clientId) return this.#error(conn, 'bad_client');
    if (!ROLES.includes(data.role)) return this.#error(conn, 'bad_role');

    // Same device reconnecting (e.g. after a Wi-Fi drop): replace the stale socket.
    const previous = this.byClient.get(clientId);
    if (previous && previous !== conn) {
      this.sessions.delete(previous);
      try {
        previous.close();
      } catch {
        /* already gone */
      }
    }
    // Same socket joining again (e.g. changed role): drop the old session entry.
    this.sessions.delete(conn);

    const session = { clientId, name, role: data.role, stamps: [] };
    this.sessions.set(conn, session);
    this.byClient.set(clientId, conn);

    conn.send({
      t: 'welcome',
      you: { clientId, name, role: session.role },
      presets: this.presets,
      history: this.history,
      users: this.users(),
    });
    this.#broadcastPresence();

    // A mixer arriving means everything still 'sent' has now been delivered.
    if (session.role === 'mixer') this.#deliverPending();
  }

  #note(conn, session, data) {
    const id = cleanText(data.id, 64);
    if (!id) return this.#error(conn, 'bad_id');

    // Idempotent resend (client retried after a reconnect): re-ack, don't re-broadcast.
    const existing = this.byId.get(id);
    if (existing) {
      if (existing.from.clientId === session.clientId) {
        conn.send({ t: 'ack', id, status: existing.status });
      }
      return;
    }

    let text = '';
    let presetId = null;
    if (data.preset != null) {
      const preset = this.presetById.get(data.preset);
      if (!preset) return this.#error(conn, 'bad_preset');
      text = preset.label;
      presetId = preset.id;
    } else {
      text = cleanText(data.text, this.maxText);
    }
    if (!text) return this.#error(conn, 'empty_note');

    const wait = this.#rateLimit(session);
    if (wait > 0) return this.#error(conn, 'rate_limited', { retryAfterMs: wait, id });

    const delivered = this.mixerOnline();
    const msg = {
      id,
      from: { clientId: session.clientId, name: session.name, role: session.role },
      text,
      preset: presetId,
      ts: this.now(),
      status: delivered ? 'delivered' : 'sent',
    };
    this.#remember(msg);

    conn.send({ t: 'ack', id, status: msg.status });
    this.#broadcast({ t: 'note', msg }, conn);
  }

  #mark(conn, session, data) {
    if (session.role !== 'mixer') return this.#error(conn, 'forbidden');
    const msg = this.byId.get(cleanText(data.id, 64));
    if (!msg) return this.#error(conn, 'unknown_note');
    // Statuses only move forward (a late 'seen' must not undo 'done').
    if (STATUS_ORDER[data.t] <= STATUS_ORDER[msg.status]) return;
    msg.status = data.t;
    this.#broadcast({ t: 'status', id: msg.id, status: msg.status, by: session.name });
  }

  // ---- internals ------------------------------------------------------------

  #deliverPending() {
    for (const msg of this.history) {
      if (msg.status !== 'sent') continue;
      msg.status = 'delivered';
      this.#broadcast({ t: 'status', id: msg.id, status: 'delivered', by: null });
    }
  }

  #remember(msg) {
    this.history.push(msg);
    this.byId.set(msg.id, msg);
    while (this.history.length > this.historyLimit) {
      const old = this.history.shift();
      this.byId.delete(old.id);
    }
  }

  // Sliding window. Returns ms to wait (0 = allowed) and records the attempt.
  #rateLimit(session) {
    const t = this.now();
    const { max, perMs } = this.rate;
    session.stamps = session.stamps.filter((s) => t - s < perMs);
    if (session.stamps.length >= max) return perMs - (t - session.stamps[0]);
    session.stamps.push(t);
    return 0;
  }

  #broadcast(frame, except = null) {
    for (const conn of this.sessions.keys()) {
      if (conn === except) continue;
      try {
        conn.send(frame);
      } catch {
        /* a dead socket is cleaned up by its close event */
      }
    }
  }

  #broadcastPresence() {
    this.#broadcast({ t: 'presence', users: this.users() });
  }

  #error(conn, code, extra = {}) {
    try {
      conn.send({ t: 'error', code, ...extra });
    } catch {
      /* ignore */
    }
  }
}

// Adapter that lets the chat hub run inside a bare JavaScript engine (QuickJS in the
// Android host app). The host owns the sockets; it calls these functions with plain
// strings and gets back JSON describing what to send, so no callbacks cross the bridge.
//
//   init(seedHex)          -> 'ok'          start a hub, with random bytes from the host
//   feed(hex)              -> 'ok'          top up the random pool (when `low` is true)
//   message(connId, text)  -> result JSON   a frame arrived on a socket
//   disconnect(connId)     -> result JSON   a socket closed
//   stats()                -> JSON          { spaces, users }
//
// result JSON = { out: [[connId, frameText | null], ...], low: boolean }
//   frameText null means "close that socket" (a device reconnected elsewhere).

import { Hub } from './hub.js';

const pool = [];
let hub = null;
let out = [];
const conns = new Map();

const random = {
  bytes(n) {
    if (pool.length < n) throw new Error('Random pool is empty; the host must call feed().');
    return Uint8Array.from(pool.splice(0, n));
  },
};

export function feed(hex) {
  for (let i = 0; i + 1 < hex.length; i += 2) pool.push(parseInt(hex.slice(i, i + 2), 16));
  return 'ok';
}

// Starts a fresh hub. Also used when the host taps Stop then Start, so it clears
// everything left over from the previous run.
export function init(seedHex) {
  pool.length = 0;
  out = [];
  conns.clear();
  feed(seedHex);
  hub = new Hub({ random });
  return 'ok';
}

function conn(id) {
  let c = conns.get(id);
  if (!c) {
    c = {
      send: (frame) => out.push([id, JSON.stringify(frame)]),
      close: () => out.push([id, null]),
    };
    conns.set(id, c);
  }
  return c;
}

function flush() {
  const result = JSON.stringify({ out, low: pool.length < 512 });
  out = [];
  return result;
}

export function message(id, text) {
  hub.handle(conn(id), text);
  return flush();
}

export function disconnect(id) {
  const c = conns.get(id);
  if (c) {
    hub.disconnect(c);
    conns.delete(id);
  }
  return flush();
}

export function stats() {
  return JSON.stringify({ spaces: hub.spaces.size, users: hub.sessions.size });
}

// The chat server's brain for Cloudflare: one Hub, its sockets, and saving to Durable Object
// storage. Kept free of Cloudflare-only globals so it is tested in plain Node (test/room.test.js);
// worker.js is the thin layer that connects it to real WebSockets and real storage.
//
// A "socket" here is anything with send(text), close(code, reason) and addEventListener for
// 'message' | 'close' | 'error'. `storage` is a Durable Object storage (get/put/delete).

import { Hub } from '../server/hub.js';

// One storage value may not exceed 2 MB, and a full server can hold more than that, so the saved
// state is cut into pieces and written in one atomic put.
const CHUNK = 400_000;
const META = 'state:chunks';

export class Room {
  constructor(storage, { hubOptions = {}, maxPerIp = 30, maxFrame = 8 * 1024, saveDelayMs = 1500, scheduleSave = () => {}, chunkSize = CHUNK } = {}) {
    this.storage = storage;
    this.hub = new Hub(hubOptions);
    this.maxPerIp = maxPerIp;
    this.maxFrame = maxFrame;
    this.saveDelayMs = saveDelayMs;
    this.scheduleSave = scheduleSave;
    this.perIp = new Map();
    this.open = 0;
    this.chunkSize = chunkSize;
    this.saveQueued = false;
  }

  async load() {
    try {
      const count = Number(await this.storage.get(META)) || 0;
      if (!count) return 0;
      const parts = await this.storage.get(Array.from({ length: count }, (_, i) => `state:${i}`));
      const json = Array.from({ length: count }, (_, i) => parts.get(`state:${i}`) ?? '').join('');
      return this.hub.restore(JSON.parse(json));
    } catch (e) {
      // A bad save must never keep the server from starting; it is left in place, not overwritten
      // until something changes.
      console.error(`Could not read saved state (${e.message}). Starting empty.`);
      return 0;
    }
  }

  // Writes the state if anything changed since the last save.
  async save() {
    this.saveQueued = false;
    const snapshot = this.hub.takeSnapshot();
    if (!snapshot) return false;
    try {
      const json = JSON.stringify(snapshot);
      const entries = {};
      let count = 0;
      for (let i = 0; i < json.length; i += this.chunkSize) entries[`state:${count++}`] = json.slice(i, i + this.chunkSize);
      const before = Number(await this.storage.get(META)) || 0;
      entries[META] = count;
      await this.storage.put(entries);
      const stale = [];
      for (let i = count; i < before; i++) stale.push(`state:${i}`);
      if (stale.length) await this.storage.delete(stale);
      return true;
    } catch (e) {
      this.hub.dirty = true; // try again on the next change
      console.error(`Could not save state: ${e.message}`);
      return false;
    }
  }

  #touch() {
    if (this.hub.dirty && !this.saveQueued) {
      this.saveQueued = true;
      this.scheduleSave(this.saveDelayMs);
    }
  }

  stats() {
    return { spaces: this.hub.spaces.size, users: this.hub.sessions.size };
  }

  // Connects one accepted socket to the hub. `ip` is the person's address, used only to stop one
  // address from opening piles of connections.
  attach(socket, ip = '?') {
    const count = (this.perIp.get(ip) ?? 0) + 1;
    if (count > this.maxPerIp) return socket.close(1013, 'Too many connections');
    this.perIp.set(ip, count);
    this.open++;

    const conn = {
      send: (frame) => {
        try {
          socket.send(JSON.stringify(frame));
        } catch {
          /* the socket is already gone; its close event cleans up */
        }
      },
      close: () => {
        try {
          socket.close(1000, 'Replaced');
        } catch {
          /* already closed */
        }
      },
    };

    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      const left = (this.perIp.get(ip) ?? 1) - 1;
      if (left <= 0) this.perIp.delete(ip);
      else this.perIp.set(ip, left);
      this.open--;
      this.hub.disconnect(conn);
      this.#touch();
      // The last person leaving may let Cloudflare put this server to sleep, so save right now.
      if (this.open === 0) this.save();
    };

    socket.addEventListener('message', (e) => {
      if (typeof e.data !== 'string' || e.data.length > this.maxFrame) return socket.close(1009, 'Message too big');
      this.hub.handle(conn, e.data);
      this.#touch();
    });
    socket.addEventListener('close', end);
    socket.addEventListener('error', end);
  }
}

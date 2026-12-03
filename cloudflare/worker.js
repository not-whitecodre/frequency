// Frequency on Cloudflare's free plan: static files from ../public, plus one Durable Object that
// holds every space and WebSocket. All chat logic is the same server/hub.js that runs on a
// Node server and inside the Android app; see room.js.

import qr from 'qrcode/lib/core/qrcode.js';
import { render } from 'qrcode/lib/renderer/svg-tag.js';
import { Room } from './room.js';

const QR_OPTIONS = { margin: 1, color: { dark: '#0e0c14', light: '#ffffff' } };

export class FrequencyRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.build = env.BUILD ?? null;
    this.room = new Room(ctx.storage, {
      maxPerIp: Number(env.MAX_PER_IP) || 30,
      hubOptions: { limits: env.MAX_SPACES ? { maxSpaces: Number(env.MAX_SPACES) } : {} },
      // Saving runs from an alarm, which Cloudflare keeps even if this object is put to sleep.
      scheduleSave: (ms) => ctx.storage.setAlarm(Date.now() + ms),
    });
    ctx.blockConcurrencyWhile(() => this.room.load());
  }

  async fetch(request) {
    // A Durable Object keeps running its old code for as long as anyone is connected to it. Each
    // deploy is stamped (see `cf:deploy`) and the Worker passes the stamp along: an object that finds
    // it is out of date saves what it has and restarts, so the new code takes over right away.
    // People reconnect on their own.
    const wanted = request.headers.get('X-Build');
    if (wanted && this.build && wanted !== this.build) {
      await this.room.save();
      this.ctx.abort('New version deployed');
    }
    if (new URL(request.url).pathname === '/healthz') return Response.json({ ok: true, ...this.room.stats() });
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket.', { status: 426 });
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    this.room.attach(server, request.headers.get('CF-Connecting-IP') ?? '?');
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm() {
    await this.room.save();
  }
}

const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const room = async () => {
      const stub = env.ROOM.get(env.ROOM.idFromName('main'));
      const stamped = new Request(request);
      if (env.BUILD) stamped.headers.set('X-Build', env.BUILD);
      try {
        return await stub.fetch(stamped);
      } catch {
        // The object was out of date and restarted itself; the new one answers this time.
        return stub.fetch(stamped);
      }
    };

    if (url.pathname === '/ws') return room();
    if (url.pathname === '/healthz') return room();
    // There is no Wi-Fi address on a public server; the app uses its web address instead.
    if (url.pathname === '/api/info') return Response.json({ url: null, urls: [], public: true, home: true }, { headers: SECURITY });
    if (url.pathname === '/qr.svg') {
      const link = url.searchParams.get('u');
      if (!link || !/^https?:\/\/[^\s<>"']{1,300}$/.test(link)) return new Response(null, { status: 400 });
      const svg = render(qr.create(link, { errorCorrectionLevel: 'M' }), QR_OPTIONS);
      return new Response(svg, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-cache', ...SECURITY } });
    }
    return new Response('Not found', { status: 404, headers: SECURITY });
  },
};

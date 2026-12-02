import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';
import { Hub } from './hub.js';
import { createPersister, loadState } from './persist.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Builds (but does not start) the HTTP + WebSocket server.
// `urls` returns the addresses people can join on (first = best guess).
// `stateFile` makes spaces survive restarts; leave it out for a throwaway in-memory server.
// Public/online servers also pass: `publicMode` (tells clients this is an internet server, not a
// Wi-Fi host), `trustProxy` (read the real client IP from X-Forwarded-For, for use behind a
// TLS-terminating proxy) and `maxPerIp` (most simultaneous connections from one address).
export function createApp({
  heartbeatMs = 15000,
  hubOptions = {},
  urls = () => [],
  stateFile = null,
  saveDelayMs = 1500,
  publicMode = false,
  trustProxy = false,
  maxPerIp = 30,
} = {}) {
  const hub = new Hub(hubOptions);
  const restored = loadState(hub, stateFile);
  const persist = createPersister(hub, stateFile, { delayMs: saveDelayMs });
  const app = express();
  app.disable('x-powered-by');
  if (trustProxy) app.set('trust proxy', true);
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/healthz', (_req, res) => res.json({ ok: true, spaces: hub.spaces.size, users: hub.sessions.size }));
  app.get('/api/info', (_req, res) => {
    const list = urls();
    res.json({ url: list[0] ?? null, urls: list, public: publicMode });
  });

  // QR code for a join address: our own by default, or a given http(s) link (?u=...), which is how
  // the app shows a QR for an online server's address. Anything that is not a plain web link is refused.
  const qrOptions = { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0e0c14', light: '#ffffff' } };
  app.get('/qr.svg', async (req, res) => {
    const custom = typeof req.query.u === 'string' ? req.query.u : null;
    if (custom !== null && !/^https?:\/\/[^\s<>"']{1,300}$/.test(custom)) return res.status(400).end();
    const text = custom ?? urls()[0];
    if (!text) return res.status(404).end();
    res.type('image/svg+xml').set('Cache-Control', 'no-cache').send(await QRCode.toString(text, qrOptions));
  });

  // The chat is at / here, but online links and the installed app use /app/ (a hosted site keeps a
  // home page at /), so every server answers on both.
  app.get(['/app', '/app/'], (_req, res) => res.sendFile(path.join(root, 'public', 'index.html')));
  app.use(express.static(path.join(root, 'public'), { maxAge: 0, extensions: ['html'] }));

  const server = createServer(app);
  // Frames are tiny (a message is a few hundred bytes). Oversized frames are rejected by ws.
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024 });

  // Public servers: stop one address from opening piles of connections.
  const perIp = new Map();
  const clientIp = (req) => (trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '') || req.socket.remoteAddress || '?';

  wss.on('connection', (socket, req) => {
    const ip = clientIp(req);
    const count = (perIp.get(ip) ?? 0) + 1;
    if (count > maxPerIp) return socket.close(1013, 'Too many connections');
    perIp.set(ip, count);
    socket.on('close', () => {
      const left = (perIp.get(ip) ?? 1) - 1;
      if (left <= 0) perIp.delete(ip);
      else perIp.set(ip, left);
    });
    const conn = {
      send: (obj) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(obj));
      },
      close: () => socket.close(),
    };
    socket.isAlive = true;
    socket.on('pong', () => (socket.isAlive = true));
    socket.on('message', (raw) => {
      hub.handle(conn, raw.toString());
      persist.touch();
    });
    socket.on('close', () => hub.disconnect(conn));
    socket.on('error', () => socket.terminate());
  });

  // Phones silently drop off Wi-Fi without closing the socket. Ping, and terminate the
  // ones that don't answer so presence stays truthful.
  const beat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!socket.isAlive) {
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      socket.ping();
    }
  }, heartbeatMs);
  server.on('close', () => {
    clearInterval(beat);
    persist.flush();
  });

  return { server, hub, wss, persist, restored };
}

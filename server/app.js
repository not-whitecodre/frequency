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
export function createApp({ heartbeatMs = 15000, hubOptions = {}, urls = () => [], stateFile = null, saveDelayMs = 1500 } = {}) {
  const hub = new Hub(hubOptions);
  const restored = loadState(hub, stateFile);
  const persist = createPersister(hub, stateFile, { delayMs: saveDelayMs });
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/healthz', (_req, res) => res.json({ ok: true, spaces: hub.spaces.size, users: hub.sessions.size }));
  app.get('/api/info', (_req, res) => {
    const list = urls();
    res.json({ url: list[0] ?? null, urls: list });
  });

  // QR for the join address. Only ever encodes our own address, never user input.
  const qrCache = new Map();
  app.get('/qr.svg', async (_req, res) => {
    const url = urls()[0];
    if (!url) return res.status(404).end();
    if (!qrCache.has(url)) {
      qrCache.set(url, await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0e0c14', light: '#ffffff' } }));
    }
    res.type('image/svg+xml').set('Cache-Control', 'no-cache').send(qrCache.get(url));
  });

  app.use(express.static(path.join(root, 'public'), { maxAge: 0, extensions: ['html'] }));

  const server = createServer(app);
  // Frames are tiny (a message is a few hundred bytes). Oversized frames are rejected by ws.
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024 });

  wss.on('connection', (socket) => {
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

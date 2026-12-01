import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import { Hub } from './hub.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadPresets(file = path.join(root, 'presets.json')) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed.presets)) throw new Error('presets.json needs a "presets" array');
  return parsed.presets;
}

// Builds (but does not start) the HTTP + WebSocket server.
export function createApp({ presets = loadPresets(), pin = '', heartbeatMs = 15000 } = {}) {
  const hub = new Hub({ presets, pin });
  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => res.json({ ok: true, users: hub.users().length }));
  app.get('/api/info', (_req, res) => res.json({ pinRequired: Boolean(pin) }));
  app.use(express.static(path.join(root, 'public'), { maxAge: 0 }));

  const server = createServer(app);
  // Tiny frames only: a note is a few hundred bytes. Oversized frames are dropped by ws.
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4 * 1024 });

  wss.on('connection', (socket) => {
    const conn = {
      send: (obj) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(obj));
      },
      close: () => socket.close(),
    };
    socket.isAlive = true;
    socket.on('pong', () => (socket.isAlive = true));
    socket.on('message', (raw) => hub.handle(conn, raw.toString()));
    socket.on('close', () => hub.disconnect(conn));
    socket.on('error', () => socket.terminate());
  });

  // Phones silently drop off Wi-Fi without closing the socket. Ping, and kill the
  // ones that don't answer so presence and 'delivered' stay truthful.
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
  server.on('close', () => clearInterval(beat));

  return { server, hub, wss };
}

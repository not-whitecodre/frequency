import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import { Hub } from './hub.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Builds (but does not start) the HTTP + WebSocket server.
export function createApp({ heartbeatMs = 15000, hubOptions = {} } = {}) {
  const hub = new Hub(hubOptions);
  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => res.json({ ok: true, spaces: hub.spaces.size, users: hub.sessions.size }));
  app.use(express.static(path.join(root, 'public'), { maxAge: 0 }));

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
    socket.on('message', (raw) => hub.handle(conn, raw.toString()));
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
  server.on('close', () => clearInterval(beat));

  return { server, hub, wss };
}

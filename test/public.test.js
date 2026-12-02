import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../server/app.js';

async function listen(opts) {
  const app = createApp({ heartbeatMs: 60000, ...opts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}`, port: app.server.address().port };
}
const done = (app) => new Promise((r) => app.server.close(r));

test('info tells clients whether this is a public internet server', async () => {
  const wifi = await listen({ urls: () => ['http://192.168.0.2:3000'] });
  assert.equal((await (await fetch(`${wifi.base}/api/info`)).json()).public, false);
  await done(wifi);
  const online = await listen({ publicMode: true });
  assert.equal((await (await fetch(`${online.base}/api/info`)).json()).public, true);
  await done(online);
});

test('qr.svg encodes a given web link, and refuses anything else', async () => {
  const app = await listen({ urls: () => ['http://192.168.0.2:3000'] });
  const ok = await fetch(`${app.base}/qr.svg?u=${encodeURIComponent('https://chat.example.com/#/s/ABC234')}`);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-type'), /svg/);
  for (const bad of ['javascript:alert(1)', 'ftp://x.example.com', 'https://a b.com', `https://x.com/${'a'.repeat(400)}`, '']) {
    const r = await fetch(`${app.base}/qr.svg?u=${encodeURIComponent(bad)}`);
    assert.equal(r.status, 400, `should refuse: ${bad.slice(0, 30)}`);
  }
  assert.equal((await fetch(`${app.base}/qr.svg`)).status, 200, 'default QR (our own address) still works');
  await done(app);
});

test('one address cannot open unlimited connections (public servers)', async () => {
  const app = await listen({ maxPerIp: 3 });
  const sockets = [];
  const results = [];
  for (let i = 0; i < 5; i++) {
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws`);
    sockets.push(ws);
    results.push(await new Promise((resolve) => {
      ws.once('open', () => setTimeout(() => resolve(ws.readyState === 1 ? 'kept' : 'closed'), 80));
      ws.once('error', () => resolve('error'));
    }));
  }
  assert.deepEqual(results.slice(0, 3), ['kept', 'kept', 'kept']);
  assert.deepEqual(results.slice(3), ['closed', 'closed']);
  sockets.forEach((s) => s.close());
  await new Promise((r) => setTimeout(r, 100));
  // Closing frees the slots again.
  const again = new WebSocket(`ws://127.0.0.1:${app.port}/ws`);
  assert.equal(await new Promise((r) => again.once('open', () => setTimeout(() => r(again.readyState === 1 ? 'kept' : 'closed'), 80))), 'kept');
  again.close();
  await done(app);
});

test('behind a proxy the real client address (X-Forwarded-For) is what counts', async () => {
  const app = await listen({ maxPerIp: 1, trustProxy: true });
  const connect = (ip) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws`, { headers: { 'x-forwarded-for': ip } });
    ws.once('open', () => setTimeout(() => resolve({ ws, ok: ws.readyState === 1 }), 80));
  });
  const a = await connect('203.0.113.7');
  const b = await connect('203.0.113.8'); // different person, same proxy: allowed
  const c = await connect('203.0.113.7'); // same person again: refused
  assert.deepEqual([a.ok, b.ok, c.ok], [true, true, false]);
  [a, b, c].forEach((x) => x.ws.close());
  await done(app);
});

test('the chat is served at /app/ as well as at the root', async () => {
  const app = await listen({});
  for (const path of ['/', '/app', '/app/']) {
    const r = await fetch(`${app.base}${path}`);
    assert.equal(r.status, 200, path);
    assert.match(await r.text(), /<title>Frequency<\/title>/, path);
  }
  await done(app);
});

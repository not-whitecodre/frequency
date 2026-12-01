import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../server/app.js';

const presets = [{ id: 'bass', label: 'More bass' }];

function open(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.frames = [];
    ws.on('message', (d) => ws.frames.push(JSON.parse(d.toString())));
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

const until = async (fn, ms = 1500) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out waiting for condition');
};

test('end to end over a real WebSocket + health endpoint + oversize frame', async (t) => {
  const { server } = createApp({ presets, heartbeatMs: 60000 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address();

  const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  assert.equal(health.ok, true);

  const mixer = await open(port);
  const team = await open(port);
  mixer.send(JSON.stringify({ t: 'join', clientId: 'm', name: 'Mixer', role: 'mixer' }));
  team.send(JSON.stringify({ t: 'join', clientId: 't', name: 'Tolu', role: 'team' }));
  await until(() => mixer.frames.find((f) => f.t === 'welcome'));
  await until(() => team.frames.find((f) => f.t === 'welcome'));

  team.send(JSON.stringify({ t: 'note', id: 'n1', preset: 'bass' }));
  const got = await until(() => mixer.frames.find((f) => f.t === 'note'));
  assert.equal(got.msg.text, 'More bass');
  assert.equal((await until(() => team.frames.find((f) => f.t === 'ack'))).status, 'delivered');

  mixer.send(JSON.stringify({ t: 'seen', id: 'n1' }));
  assert.equal((await until(() => team.frames.find((f) => f.t === 'status' && f.status === 'seen'))).by, 'Mixer');

  // Oversized frame: server must drop the connection, not crash.
  const closed = new Promise((r) => team.once('close', r));
  team.send('x'.repeat(10 * 1024));
  await closed;
  assert.equal(
    (await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()).ok,
    true,
  );

  mixer.close();
});

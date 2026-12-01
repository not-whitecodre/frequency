import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../server/app.js';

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

const find = (ws, t, pred = () => true) => () => ws.frames.find((f) => f.t === t && pred(f));
const send = (ws, o) => ws.send(JSON.stringify(o));

test('two clients chat in a space over a real WebSocket', async (t) => {
  const { server } = createApp({ heartbeatMs: 60000 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address();

  const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  assert.equal(health.ok, true);

  const a = await open(port);
  const b = await open(port);
  send(a, { t: 'hello', clientId: 'dev-a', name: 'Ada' });
  send(b, { t: 'hello', clientId: 'dev-b', name: 'Ben' });
  await until(find(a, 'ready'));
  await until(find(b, 'ready'));

  send(a, { t: 'space.create', name: 'Lab 4', rules: { acks: true } });
  const { space } = await until(find(a, 'joined'));
  // Ben sees it appear in the live list, then joins it.
  await until(find(b, 'spaces', (f) => f.spaces.some((s) => s.code === space.code)));
  send(b, { t: 'space.join', space: space.code });
  await until(find(b, 'joined'));

  send(a, { t: 'msg.send', space: space.code, id: 'm1', text: 'Is the projector working?' });
  const got = await until(find(b, 'msg'));
  assert.equal(got.msg.text, 'Is the projector working?');
  assert.equal(got.msg.from.name, 'Ada');
  await until(find(a, 'ack'));

  send(b, { t: 'msg.seen', space: space.code, ids: ['m1'] });
  const receipt = await until(find(a, 'receipts'));
  assert.deepEqual(receipt.items[0].seenBy, ['Ben']);

  // Oversized frame: the connection is dropped, the server keeps running.
  const closed = new Promise((r) => b.once('close', r));
  b.send('x'.repeat(20 * 1024));
  await closed;
  const after = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  assert.equal(after.ok, true);

  // Dropping a socket flips presence for the others.
  const c = await open(port);
  send(c, { t: 'hello', clientId: 'dev-c', name: 'Cy' });
  await until(find(c, 'ready'));
  send(c, { t: 'space.join', space: space.code });
  await until(find(a, 'members', (f) => f.members.some((m) => m.name === 'Cy' && m.online)));
  c.close();
  await until(find(a, 'members', (f) => f.members.some((m) => m.name === 'Cy' && !m.online)));
  a.close();
});

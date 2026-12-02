import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { Hub } from '../server/hub.js';
import { createApp } from '../server/app.js';

// ---- helpers ----------------------------------------------------------------

function fakeConn() {
  const sent = [];
  return {
    sent,
    send(o) { sent.push(o); },
    close() {},
    last(t) { return [...sent].reverse().find((f) => f.t === t); },
    all(t) { return sent.filter((f) => f.t === t); },
  };
}
const frame = (hub, c, o) => hub.handle(c, JSON.stringify(o));
function hello(hub, name, clientId = `dev-${name}`) {
  const c = fakeConn();
  frame(hub, c, { t: 'hello', clientId, name });
  c.uid = c.last('ready').you.uid;
  return c;
}
// Simulates a full restart: JSON on disk, then a brand-new hub loading it.
function restart(hub, opts) {
  const text = JSON.stringify(hub.snapshot());
  const next = new Hub(opts);
  next.restore(JSON.parse(text));
  return next;
}

// ---- the hub ----------------------------------------------------------------

test('a restart keeps spaces, roles, messages, pins, receipts, bans and mutes', () => {
  const hub = new Hub();
  const owner = hello(hub, 'Owner');
  const ann = hello(hub, 'Ann');
  const bob = hello(hub, 'Bob');
  const eve = hello(hub, 'Eve');
  frame(hub, owner, { t: 'space.create', name: 'Lab 4', description: 'Kit questions', rules: { acks: true, slowMs: 5000, quick: ['On my way'], maxLen: 140 } });
  const code = owner.last('joined').space.code;
  for (const c of [ann, bob, eve]) frame(hub, c, { t: 'space.join', space: code });
  frame(hub, ann, { t: 'msg.send', space: code, id: 'm1', text: 'hello there' });
  frame(hub, owner, { t: 'msg.seen', space: code, ids: ['m1'] });
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm1' });
  frame(hub, owner, { t: 'mod.role', space: code, uid: ann.uid, role: 'moderator' });
  frame(hub, owner, { t: 'mod.mute', space: code, uid: bob.uid, ms: 3600000 });
  frame(hub, owner, { t: 'mod.kick', space: code, uid: eve.uid, ban: true });

  const after = restart(hub);
  assert.equal(after.spaces.size, 1);

  // Everyone reconnects with the same device IDs and finds things as they left them.
  const owner2 = hello(after, 'Owner');
  const joined = owner2.last('joined');
  assert.equal(joined.space.code, code);
  assert.equal(joined.space.name, 'Lab 4');
  assert.equal(joined.space.description, 'Kit questions');
  assert.equal(joined.space.rules.maxLen, 140);
  assert.deepEqual(joined.space.rules.quick, ['On my way']);
  assert.equal(joined.you.role, 'owner');
  assert.deepEqual(joined.pinned, ['m1']);
  assert.equal(joined.history.length, 1);
  assert.equal(joined.history[0].text, 'hello there');
  assert.deepEqual(joined.history[0].seenBy, ['Owner']);
  assert.equal(owner2.uid, owner.uid, 'identity (uid) is stable across restarts');
  const roles = Object.fromEntries(joined.members.map((m) => [m.name, m.role]));
  assert.deepEqual(roles, { Owner: 'owner', Ann: 'moderator', Bob: 'member' });
  assert.equal(joined.members.find((m) => m.name === 'Bob').muted, true);

  const eve2 = hello(after, 'Eve');
  frame(after, eve2, { t: 'space.join', space: code });
  assert.equal(eve2.last('error').code, 'banned');

  const ann2 = hello(after, 'Ann');
  assert.equal(ann2.last('joined').you.role, 'moderator');
  // The restored hub keeps working: new messages, and duplicate ids from old retries are ignored.
  frame(after, ann2, { t: 'msg.send', space: code, id: 'm2', text: 'back online' });
  assert.equal(owner2.last('msg').msg.text, 'back online');
  frame(after, ann2, { t: 'msg.send', space: code, id: 'm1', text: 'hello there' });
  assert.equal(owner2.all('msg').length, 1);
});

test('PINs and pending join requests survive a restart', () => {
  const hub = new Hub();
  const a = hello(hub, 'A');
  frame(hub, a, { t: 'space.create', name: 'Secret', rules: { join: 'pin' }, pin: '4321' });
  const pinCode = a.last('joined').space.code;
  frame(hub, a, { t: 'space.create', name: 'Gated', rules: { join: 'approval' } });
  const gateCode = a.last('joined').space.code;
  const b = hello(hub, 'B');
  frame(hub, b, { t: 'space.join', space: gateCode });

  const after = restart(hub);
  const b2 = hello(after, 'B');
  frame(after, b2, { t: 'space.join', space: pinCode, pin: '0000' });
  assert.equal(b2.last('error').code, 'bad_pin');
  frame(after, b2, { t: 'space.join', space: pinCode, pin: '4321' });
  assert.ok(b2.last('joined'));
  const a2 = hello(after, 'A');
  const pending = a2.all('joined').find((j) => j.space.code === gateCode).pending;
  assert.deepEqual(pending.map((p) => p.name), ['B']);
});

test('takeSnapshot only hands out state when something changed', () => {
  const hub = new Hub();
  assert.equal(hub.takeSnapshot(), null);
  const a = hello(hub, 'A');
  assert.ok(hub.takeSnapshot(), 'joining marks it changed');
  assert.equal(hub.takeSnapshot(), null, 'second call: nothing new');
  frame(hub, a, { t: 'space.list' });
  assert.equal(hub.takeSnapshot(), null, 'reading the list changes nothing');
  frame(hub, a, { t: 'space.create', name: 'Test' });
  assert.ok(hub.takeSnapshot());
});

test('spaces idle for too long are dropped on restore', () => {
  let t = 1_000;
  const hub = new Hub({ now: () => t, limits: { pruneAfterMs: 10_000 } });
  const a = hello(hub, 'A');
  frame(hub, a, { t: 'space.create', name: 'Old one' });
  const snap = JSON.parse(JSON.stringify(hub.snapshot()));
  t += 5_000;
  const fresh = new Hub({ now: () => t, limits: { pruneAfterMs: 10_000 } });
  assert.equal(fresh.restore(snap), 1);
  t += 20_000;
  const stale = new Hub({ now: () => t, limits: { pruneAfterMs: 10_000 } });
  assert.equal(stale.restore(snap), 0);
});

test('restore never trusts the file: garbage is skipped, not thrown', () => {
  const bad = [null, 'text', {}, { v: 2, users: [], spaces: [] }, { v: 1, users: 'x', spaces: [] }];
  for (const data of bad) assert.equal(new Hub().restore(data), 0);

  const hub = new Hub();
  const a = hello(hub, 'A');
  frame(hub, a, { t: 'space.create', name: 'Good' });
  frame(hub, a, { t: 'msg.send', space: a.last('joined').space.code, id: 'm1', text: 'fine' });
  const snap = JSON.parse(JSON.stringify(hub.snapshot()));
  const sp = snap.spaces[0];
  sp.rules = { join: 'banana', slowMs: -4 }; // invalid rules fall back to defaults
  sp.members.push({ clientId: 'ghost', role: 'owner' }); // no such identity
  sp.history.push({ id: 5, text: {} }, null, { id: 'x', text: 'no sender' });
  sp.members[0].role = 'moderator'; // no owner: one must be repaired
  sp.ownerId = 'nobody';
  snap.spaces.push({ code: 'BAD', name: 'x' }, 42);
  const next = new Hub();
  assert.equal(next.restore(snap), 1);
  const a2 = hello(next, 'A');
  const j = a2.last('joined');
  assert.equal(j.space.rules.join, 'open');
  assert.equal(j.you.role, 'owner', 'ownerless space gets an owner again');
  assert.deepEqual(j.history.map((m) => m.id), ['m1']);
});

test('restore refuses a hub that is already in use', () => {
  const hub = new Hub();
  hello(hub, 'A');
  assert.throws(() => hub.restore({ v: 1, users: [], spaces: [] }), /empty hub/);
});

// ---- the real server on disk ------------------------------------------------

const open = (port) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws.frames = [];
  ws.on('message', (d) => ws.frames.push(JSON.parse(d.toString())));
  ws.once('open', () => resolve(ws));
  ws.once('error', reject);
});
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error('timed out');
};
async function listen(opts) {
  const app = createApp({ heartbeatMs: 60000, saveDelayMs: 30, ...opts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  return { ...app, port: app.server.address().port };
}

test('server restart: spaces and messages come back from the state file', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'freq-')), 'data', 'state.json');

  const one = await listen({ stateFile: file });
  const a = await open(one.port);
  a.send(JSON.stringify({ t: 'hello', clientId: 'dev-a', name: 'Ada' }));
  await until(() => a.frames.find((f) => f.t === 'ready'));
  a.send(JSON.stringify({ t: 'space.create', name: 'Survivor', rules: { listed: true } }));
  const { space } = await until(() => a.frames.find((f) => f.t === 'joined'));
  a.send(JSON.stringify({ t: 'msg.send', space: space.code, id: 'm1', text: 'still here after restart' }));
  await until(() => a.frames.find((f) => f.t === 'ack'));
  await until(() => existsSync(file)); // written shortly after the change
  a.close();
  await new Promise((r) => one.server.close(r));
  assert.equal(readdirSync(path.dirname(file)).some((n) => n.endsWith('.tmp')), false, 'no half-written temp file left');

  const two = await listen({ stateFile: file });
  assert.equal(two.restored, 1);
  const b = await open(two.port);
  b.send(JSON.stringify({ t: 'hello', clientId: 'dev-a', name: 'Ada' })); // same device
  const ready = await until(() => b.frames.find((f) => f.t === 'ready'));
  assert.deepEqual(ready.mine, [space.code]);
  assert.equal(ready.spaces.find((s) => s.code === space.code).name, 'Survivor');
  const joined = await until(() => b.frames.find((f) => f.t === 'joined'));
  assert.equal(joined.history[0].text, 'still here after restart');
  assert.equal(joined.you.role, 'owner');
  b.close();
  await new Promise((r) => two.server.close(r));
});

test('a corrupt state file is kept aside and the server starts empty', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'freq-'));
  const file = path.join(dir, 'state.json');
  writeFileSync(file, '{ this is not json');
  const originalError = console.error;
  console.error = () => {};
  const app = await listen({ stateFile: file });
  console.error = originalError;
  assert.equal(app.restored, 0);
  assert.ok(readdirSync(dir).some((n) => n.startsWith('state.json.corrupt-')), 'the bad file is preserved');
  await new Promise((r) => app.server.close(r));
});

test('the state file is private to the user and valid JSON', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'freq-')), 'state.json');
  const app = await listen({ stateFile: file });
  const a = await open(app.port);
  a.send(JSON.stringify({ t: 'hello', clientId: 'dev-a', name: 'Ada' }));
  await until(() => a.frames.find((f) => f.t === 'ready'));
  await until(() => existsSync(file));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).v, 1);
  if (process.platform !== 'win32') assert.equal((await import('node:fs')).statSync(file).mode & 0o077, 0, 'no group/other access');
  a.close();
  await new Promise((r) => app.server.close(r));
});

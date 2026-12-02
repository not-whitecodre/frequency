import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Room } from '../cloudflare/room.js';

// Room is the Cloudflare server's logic without Cloudflare: fake sockets and fake storage here,
// the real thing is checked end to end with `wrangler dev` + scripts/contract.mjs.

class FakeStorage {
  data = new Map();
  async get(k) {
    return Array.isArray(k) ? new Map(k.filter((x) => this.data.has(x)).map((x) => [x, this.data.get(x)])) : this.data.get(k);
  }
  async put(entries) {
    for (const [k, v] of Object.entries(entries)) this.data.set(k, v);
  }
  async delete(keys) {
    for (const k of keys) this.data.delete(k);
  }
}

class FakeSocket extends EventTarget {
  sent = [];
  closed = null;
  send(text) {
    this.sent.push(JSON.parse(text));
  }
  close(code, reason) {
    this.closed = { code, reason };
    this.dispatchEvent(new Event('close'));
  }
  say(obj) {
    this.dispatchEvent(Object.assign(new Event('message'), { data: typeof obj === 'string' ? obj : JSON.stringify(obj) }));
  }
  last(type) {
    return this.sent.findLast((f) => f.t === type);
  }
}

const join = (room, clientId, name, ip = '1.1.1.1') => {
  const s = new FakeSocket();
  room.attach(s, ip);
  s.say({ t: 'hello', clientId, name });
  return s;
};

test('two people chat through the room', () => {
  const room = new Room(new FakeStorage());
  const ada = join(room, 'a-1', 'Ada');
  const ben = join(room, 'b-1', 'Ben');
  assert.ok(ada.last('ready') && ben.last('ready'));
  ada.say({ t: 'space.create', name: 'Lab', rules: {} });
  const { space } = ada.last('joined');
  ben.say({ t: 'space.join', space: space.code });
  ada.say({ t: 'msg.send', space: space.code, id: 'm1', text: 'hello' });
  assert.equal(ben.last('msg').msg.text, 'hello');
  assert.ok(ada.last('ack'));
});

test('one address can only open so many connections, and frees the slot on close', () => {
  const room = new Room(new FakeStorage(), { maxPerIp: 2 });
  const [a, b, c] = [new FakeSocket(), new FakeSocket(), new FakeSocket()];
  room.attach(a, '9.9.9.9');
  room.attach(b, '9.9.9.9');
  room.attach(c, '9.9.9.9');
  assert.equal(c.closed?.code, 1013);
  assert.equal(a.closed, null);
  room.attach(new FakeSocket(), '8.8.8.8'); // someone else is unaffected
  a.close();
  const d = new FakeSocket();
  room.attach(d, '9.9.9.9');
  assert.equal(d.closed, null, 'the freed slot can be used again');
});

test('oversized and non-text frames are refused', () => {
  const room = new Room(new FakeStorage());
  const s = join(room, 'a-1', 'Ada');
  s.say('x'.repeat(9 * 1024));
  assert.equal(s.closed?.code, 1009);
  const t = join(room, 'b-1', 'Ben');
  t.say({ toString: () => 'x' }); // stringified by say(): fine. Now a binary frame:
  t.dispatchEvent(Object.assign(new Event('message'), { data: new ArrayBuffer(4) }));
  assert.equal(t.closed?.code, 1009);
});

test('saving is scheduled once per burst of changes, and not at all when nothing changed', () => {
  const asks = [];
  const room = new Room(new FakeStorage(), { scheduleSave: (ms) => asks.push(ms) });
  const ada = join(room, 'a-1', 'Ada');
  ada.say({ t: 'space.create', name: 'Lab', rules: {} });
  ada.say({ t: 'space.list' });
  assert.equal(asks.length, 1);
});

test('spaces survive a restart, even when the saved state is split into pieces', async () => {
  const storage = new FakeStorage();
  const first = new Room(storage, { chunkSize: 150 });
  const ada = join(first, 'a-1', 'Ada');
  ada.say({ t: 'space.create', name: 'Lab one', rules: {} });
  ada.say({ t: 'space.create', name: 'Lab two', rules: {} });
  assert.equal(await first.save(), true);
  assert.ok(Number(storage.data.get('state:chunks')) > 1, 'it was cut into several pieces');
  assert.equal(await first.save(), false, 'nothing new to save');

  const second = new Room(storage, { chunkSize: 150 });
  assert.equal(await second.load(), 2);
  assert.equal(second.stats().spaces, 2);
});

test('when the saved state shrinks, leftover pieces are removed', async () => {
  const storage = new FakeStorage();
  const room = new Room(storage, { chunkSize: 100 });
  const ada = join(room, 'a-1', 'Ada');
  ada.say({ t: 'space.create', name: 'Lab one', rules: {} });
  ada.say({ t: 'space.create', name: 'Lab two', rules: {} });
  await room.save();
  const big = Number(storage.data.get('state:chunks'));
  const [one, two] = ada.sent.filter((f) => f.t === 'joined').map((f) => f.space.code);
  ada.say({ t: 'space.delete', space: one });
  ada.say({ t: 'space.delete', space: two });
  await room.save();
  const small = Number(storage.data.get('state:chunks'));
  assert.ok(small < big);
  assert.equal([...storage.data.keys()].filter((k) => /^state:\d+$/.test(k)).length, small);
});

test('the last person leaving saves straight away', async () => {
  const storage = new FakeStorage();
  const room = new Room(storage);
  const ada = join(room, 'a-1', 'Ada');
  ada.say({ t: 'space.create', name: 'Lab', rules: {} });
  assert.equal(storage.data.size, 0, 'nothing written yet, the save is only scheduled');
  ada.close();
  await new Promise((r) => setImmediate(r));
  assert.ok(storage.data.get('state:chunks'), 'saved on the way out');
});

test('a damaged save does not stop the server starting', async () => {
  const storage = new FakeStorage();
  storage.data.set('state:chunks', 1);
  storage.data.set('state:0', '{not json');
  const room = new Room(storage);
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.equal(await room.load(), 0);
  } finally {
    console.error = quiet;
  }
  assert.equal(room.stats().spaces, 0);
});

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import vm from 'node:vm';

// Runs the bundled engine in a bare sandbox (no require, process, Buffer or crypto),
// which is as close as Node gets to QuickJS on Android.
let E;
before(() => {
  execFileSync(process.execPath, ['scripts/build-engine.mjs', 'dist/engine.js']);
  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync('dist/engine.js', 'utf8'), sandbox);
  E = sandbox.FrequencyEngine;
});

const seed = () => randomBytes(1024).toString('hex');
const call = (json) => JSON.parse(json);
const framesFor = (res, id) => res.out.filter(([c]) => c === id).map(([, f]) => (f ? JSON.parse(f) : null));

test('bundle has no Node dependencies and boots in a bare context', () => {
  assert.equal(typeof E.init, 'function');
  assert.equal(E.init(seed()), 'ok');
  assert.deepEqual(JSON.parse(E.stats()), { spaces: 0, users: 0 });
});

test('two connections chat through the engine', () => {
  E.init(seed());
  const hello = (id, name) => framesFor(call(E.message(id, JSON.stringify({ t: 'hello', clientId: `dev-${id}`, name }))), id);
  assert.equal(hello(1, 'Ada')[0].t, 'ready');
  assert.equal(hello(2, 'Ben')[0].t, 'ready');

  const created = call(E.message(1, JSON.stringify({ t: 'space.create', name: 'Lab 4' })));
  const code = framesFor(created, 1).find((f) => f.t === 'joined').space.code;
  assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.ok(framesFor(created, 2).some((f) => f.t === 'spaces'));

  call(E.message(2, JSON.stringify({ t: 'space.join', space: code })));
  const sent = call(E.message(1, JSON.stringify({ t: 'msg.send', space: code, id: 'm1', text: 'hello' })));
  assert.equal(framesFor(sent, 1)[0].t, 'ack');
  assert.equal(framesFor(sent, 2)[0].msg.text, 'hello');
});

test('reconnect tells the host to close the stale socket; disconnect updates presence', () => {
  E.init(seed());
  call(E.message(1, JSON.stringify({ t: 'hello', clientId: 'same-phone', name: 'Ada' })));
  const again = call(E.message(9, JSON.stringify({ t: 'hello', clientId: 'same-phone', name: 'Ada' })));
  assert.deepEqual(again.out.find(([c]) => c === 1), [1, null]);
  E.disconnect(1); // stale socket closing must not evict the new one
  assert.equal(JSON.parse(E.stats()).users, 1);
});

test('the pool reports when it runs low, and refuses to run dry silently', () => {
  E.init('00'.repeat(300)); // below the 512-byte low-water mark
  const res = call(E.message(1, JSON.stringify({ t: 'hello', clientId: 'x', name: 'A' })));
  assert.equal(res.low, true);
  E.init('');
  assert.throws(() => E.message(2, JSON.stringify({ t: 'hello', clientId: 'y', name: 'B' })), /Random pool is empty/);
});

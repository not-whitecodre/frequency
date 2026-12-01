import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, cleanText } from '../server/hub.js';

const presets = [
  { id: 'bass', label: 'More bass' },
  { id: 'fb', label: 'Feedback!' },
];

function fakeConn() {
  const sent = [];
  return {
    sent,
    closed: false,
    send(o) {
      sent.push(o);
    },
    close() {
      this.closed = true;
    },
    last(t) {
      return [...sent].reverse().find((f) => f.t === t);
    },
    all(t) {
      return sent.filter((f) => f.t === t);
    },
  };
}

function join(hub, role, name, clientId = name, extra = {}) {
  const c = fakeConn();
  hub.handle(c, JSON.stringify({ t: 'join', clientId, name, role, ...extra }));
  return c;
}

const note = (hub, c, body) => hub.handle(c, JSON.stringify({ t: 'note', ...body }));

test('cleanText strips control chars, collapses whitespace, caps length', () => {
  assert.equal(cleanText('  hi\u0000\n  there  ', 50), 'hi there');
  assert.equal(cleanText('abcdef', 3), 'abc');
  assert.equal(cleanText(42, 5), '');
});

test('join returns welcome with presets, history and users', () => {
  const hub = new Hub({ presets });
  const c = join(hub, 'team', 'Tolu');
  const w = c.last('welcome');
  assert.equal(w.you.name, 'Tolu');
  assert.equal(w.presets.length, 2);
  assert.deepEqual(w.history, []);
  assert.equal(w.users.length, 1);
});

test('rejects bad input and unjoined sockets', () => {
  const hub = new Hub({ presets });
  const c = fakeConn();
  hub.handle(c, 'not json');
  assert.equal(c.last('error').code, 'bad_json');
  hub.handle(c, JSON.stringify({ t: 'note', id: 'a', text: 'x' }));
  assert.equal(c.last('error').code, 'not_joined');
  hub.handle(c, JSON.stringify({ t: 'join', clientId: 'x', name: '   ', role: 'team' }));
  assert.equal(c.last('error').code, 'bad_name');
  hub.handle(c, JSON.stringify({ t: 'join', clientId: 'x', name: 'A', role: 'admin' }));
  assert.equal(c.last('error').code, 'bad_role');
});

test('room PIN is enforced when set', () => {
  const hub = new Hub({ presets, pin: '1234' });
  const bad = join(hub, 'team', 'A', 'a', { pin: '0000' });
  assert.equal(bad.last('error').code, 'bad_pin');
  assert.equal(hub.users().length, 0);
  const ok = join(hub, 'team', 'B', 'b', { pin: '1234' });
  assert.ok(ok.last('welcome'));
});

test('note reaches the mixer and sender gets a delivered ack', () => {
  const hub = new Hub({ presets });
  const mixer = join(hub, 'mixer', 'Mixer');
  const team = join(hub, 'team', 'Tolu');
  note(hub, team, { id: 'n1', preset: 'bass' });
  assert.equal(team.last('ack').status, 'delivered');
  const got = mixer.last('note').msg;
  assert.equal(got.text, 'More bass');
  assert.equal(got.from.name, 'Tolu');
  // sender does not get its own note echoed back
  assert.equal(team.all('note').length, 0);
});

test('notes sent while no mixer is online are queued, then delivered when a mixer joins', () => {
  const hub = new Hub({ presets });
  const team = join(hub, 'team', 'Tolu');
  note(hub, team, { id: 'n1', text: 'Vocals too loud' });
  assert.equal(team.last('ack').status, 'sent');
  const mixer = join(hub, 'mixer', 'Mixer');
  assert.equal(mixer.last('welcome').history.length, 1);
  const s = team.last('status');
  assert.equal(s.id, 'n1');
  assert.equal(s.status, 'delivered');
});

test('only the mixer can mark seen/done, and status never moves backwards', () => {
  const hub = new Hub({ presets });
  const mixer = join(hub, 'mixer', 'Mixer');
  const team = join(hub, 'team', 'Tolu');
  note(hub, team, { id: 'n1', preset: 'fb' });

  hub.handle(team, JSON.stringify({ t: 'seen', id: 'n1' }));
  assert.equal(team.last('error').code, 'forbidden');

  hub.handle(mixer, JSON.stringify({ t: 'done', id: 'n1' }));
  assert.equal(team.last('status').status, 'done');
  const before = team.all('status').length;
  hub.handle(mixer, JSON.stringify({ t: 'seen', id: 'n1' })); // late, must be ignored
  assert.equal(team.all('status').length, before);
});

test('resending the same note id is idempotent (retry after reconnect)', () => {
  const hub = new Hub({ presets });
  const mixer = join(hub, 'mixer', 'Mixer');
  const team = join(hub, 'team', 'Tolu');
  note(hub, team, { id: 'n1', preset: 'bass' });
  note(hub, team, { id: 'n1', preset: 'bass' });
  assert.equal(mixer.all('note').length, 1);
  assert.equal(team.all('ack').length, 2);
});

test('unknown preset, empty and over-long notes', () => {
  const hub = new Hub({ presets, maxText: 10 });
  const team = join(hub, 'team', 'Tolu');
  note(hub, team, { id: 'a', preset: 'nope' });
  assert.equal(team.last('error').code, 'bad_preset');
  note(hub, team, { id: 'b', text: '   ' });
  assert.equal(team.last('error').code, 'empty_note');
  note(hub, team, { id: 'c', text: 'x'.repeat(50) });
  assert.equal(hub.history[0].text.length, 10);
});

test('rate limit blocks spam and recovers after the window', () => {
  let t = 1000;
  const hub = new Hub({ presets, now: () => t, rate: { max: 2, perMs: 1000 } });
  const team = join(hub, 'team', 'Tolu');
  note(hub, team, { id: '1', text: 'a' });
  note(hub, team, { id: '2', text: 'b' });
  note(hub, team, { id: '3', text: 'c' });
  const err = team.last('error');
  assert.equal(err.code, 'rate_limited');
  assert.ok(err.retryAfterMs > 0);
  assert.equal(hub.history.length, 2);
  t += 1001;
  note(hub, team, { id: '4', text: 'd' });
  assert.equal(hub.history.length, 3);
});

test('history is capped and replayed to late joiners', () => {
  const hub = new Hub({ presets, historyLimit: 3, rate: { max: 99, perMs: 1 } });
  const team = join(hub, 'team', 'Tolu');
  for (let i = 0; i < 5; i++) note(hub, team, { id: `n${i}`, text: `msg ${i}` });
  const late = join(hub, 'team', 'Late');
  assert.deepEqual(
    late.last('welcome').history.map((m) => m.id),
    ['n2', 'n3', 'n4'],
  );
});

test('reconnecting with the same clientId replaces the stale socket', () => {
  const hub = new Hub({ presets });
  const first = join(hub, 'team', 'Tolu', 'device-1');
  const second = join(hub, 'team', 'Tolu', 'device-1');
  assert.equal(first.closed, true);
  assert.equal(hub.users().length, 1);
  hub.disconnect(first); // late close event from the stale socket must not evict the new one
  assert.equal(hub.users().length, 1);
  assert.ok(second.last('welcome'));
});

test('presence updates on join and disconnect', () => {
  const hub = new Hub({ presets });
  const a = join(hub, 'team', 'A');
  const b = join(hub, 'mixer', 'B');
  assert.equal(a.last('presence').users.length, 2);
  hub.disconnect(b);
  assert.equal(a.last('presence').users.length, 1);
  assert.equal(hub.mixerOnline(), false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, buildRules, cleanText, DEFAULT_RULES, REACTIONS } from '../server/hub.js';

// ---- helpers ----------------------------------------------------------------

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

const frame = (hub, c, o) => hub.handle(c, JSON.stringify(o));

function hello(hub, name, clientId = `dev-${name}`) {
  const c = fakeConn();
  frame(hub, c, { t: 'hello', clientId, name });
  c.uid = c.last('ready').you.uid;
  return c;
}

// Creates a space owned by `owner` and returns its code.
function createSpace(hub, owner, extra = {}) {
  frame(hub, owner, { t: 'space.create', name: 'Test space', ...extra });
  return owner.last('joined').space.code;
}

function joinSpace(hub, c, code, extra = {}) {
  frame(hub, c, { t: 'space.join', space: code, ...extra });
}

const say = (hub, c, space, id, text) => frame(hub, c, { t: 'msg.send', space, id, text });

function setup(rules = {}, opts = {}) {
  const hub = new Hub(opts);
  const owner = hello(hub, 'Owner');
  const code = createSpace(hub, owner, { rules });
  const ann = hello(hub, 'Ann');
  joinSpace(hub, ann, code, rules.join === 'pin' ? { pin: '1234' } : {});
  // In approval spaces Ann only becomes a member once the owner lets her in.
  if (rules.join === 'approval') frame(hub, owner, { t: 'join.approve', space: code, uid: ann.uid });
  return { hub, owner, ann, code };
}

// ---- text and rules ---------------------------------------------------------

test('cleanText strips control chars, collapses whitespace, caps length', () => {
  assert.equal(cleanText('  hi\u0000\n  there  ', 50), 'hi there');
  assert.equal(cleanText('abcdef', 3), 'abc');
  assert.equal(cleanText(42, 5), '');
});

test('buildRules applies defaults, merges, and rejects bad values', () => {
  assert.deepEqual(buildRules().rules, DEFAULT_RULES);
  assert.equal(buildRules({ slowMs: 3000 }).rules.slowMs, 3000);
  for (const bad of [
    { join: 'x' },
    { post: 'nobody' },
    { listed: 'yes' },
    { slowMs: -1 },
    { slowMs: 1.5 },
    { maxLen: 5 },
    { quick: 'a' },
    'nope',
  ]) {
    assert.equal(buildRules(bad).error, 'bad_rules', JSON.stringify(bad));
  }
  const quick = buildRules({ quick: ['  Hi  ', 'Hi', '', 'Bye'] }).rules.quick;
  assert.deepEqual(quick, ['Hi', 'Bye']);
  assert.equal(buildRules({ quick: Array.from({ length: 20 }, (_, i) => `q${i}`) }).error, 'too_many_quick');
});

// ---- identity ---------------------------------------------------------------

test('hello validates input and gates everything else', () => {
  const hub = new Hub();
  const c = fakeConn();
  hub.handle(c, 'not json');
  assert.equal(c.last('error').code, 'bad_json');
  frame(hub, c, { t: 'space.list' });
  assert.equal(c.last('error').code, 'not_ready');
  frame(hub, c, { t: 'hello', clientId: 'x', name: '   ' });
  assert.equal(c.last('error').code, 'bad_name');
  frame(hub, c, { t: 'hello', name: 'A' });
  assert.equal(c.last('error').code, 'bad_client');
  frame(hub, c, { t: 'hello', clientId: 'x', name: 'A' });
  assert.ok(c.last('ready'));
});

test('secret clientId is never sent to anyone', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, ann, code, 'm1', 'hi');
  const everything = JSON.stringify([...owner.sent, ...ann.sent]);
  assert.equal(everything.includes('dev-Owner'), false);
  assert.equal(everything.includes('dev-Ann'), false);
});

test('reconnecting restores memberships and replaces the stale socket', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, ann, code, 'm1', 'hello world');
  const again = hello(hub, 'Ann', 'dev-Ann'); // same device, new socket
  assert.equal(ann.closed, true);
  assert.deepEqual(again.last('ready').mine, [code]);
  const joined = again.last('joined');
  assert.equal(joined.space.code, code);
  assert.equal(joined.history.length, 1);
  hub.disconnect(ann); // late close event from the stale socket must not evict the new one
  assert.equal(owner.last('members').members.find((m) => m.name === 'Ann').online, true);
});

test('someone cannot claim a role by guessing a uid: roles follow the secret clientId', () => {
  const { hub, owner, code } = setup();
  const thief = hello(hub, 'Thief');
  joinSpace(hub, thief, code);
  frame(hub, thief, { t: 'mod.role', space: code, uid: thief.uid, role: 'moderator' });
  assert.equal(thief.last('error').code, 'forbidden');
  frame(hub, thief, { t: 'hello', clientId: owner.uid, name: 'Owner' }); // uid used as a clientId
  const imposter = thief.last('ready');
  assert.notEqual(imposter.you.uid, owner.uid); // a brand new identity, no seat in the space
  assert.equal(thief.all('joined').length, 1);
});

// ---- spaces: create, list, join modes ---------------------------------------

test('creating a space makes the creator its owner and lists it', () => {
  const hub = new Hub();
  const a = hello(hub, 'A');
  frame(hub, a, { t: 'space.create', name: 'Study group', description: 'Maths revision' });
  const j = a.last('joined');
  assert.equal(j.you.role, 'owner');
  assert.match(j.space.code, /^[A-HJ-NP-Z2-9]{6}$/);
  const b = hello(hub, 'B');
  const list = b.last('ready').spaces;
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'Study group');
  assert.equal('pin' in list[0], false);
});

test('unlisted spaces are hidden from the list but joinable by code', () => {
  const hub = new Hub();
  const a = hello(hub, 'A');
  const code = createSpace(hub, a, { rules: { listed: false } });
  const b = hello(hub, 'B');
  assert.equal(b.last('ready').spaces.length, 0);
  joinSpace(hub, b, code.toLowerCase()); // codes are case-insensitive
  assert.equal(b.last('joined').you.role, 'member');
});

test('creation limits and validation', () => {
  const hub = new Hub({ limits: { maxSpacesPerOwner: 2 } });
  const a = hello(hub, 'A');
  frame(hub, a, { t: 'space.create', name: 'x' });
  assert.equal(a.last('error').code, 'bad_name');
  frame(hub, a, { t: 'space.create', name: 'One' });
  frame(hub, a, { t: 'space.create', name: 'Two' });
  frame(hub, a, { t: 'space.create', name: 'Three' });
  assert.equal(a.last('error').code, 'too_many_owned');
  frame(hub, a, { t: 'space.create', name: 'Pinned', rules: { join: 'pin' } });
  assert.equal(a.last('error').code, 'too_many_owned'); // checked before pin
});

test('PIN spaces require a pin to create and to join, and never leak it', () => {
  const hub = new Hub();
  const a = hello(hub, 'A');
  frame(hub, a, { t: 'space.create', name: 'Secret', rules: { join: 'pin' } });
  assert.equal(a.last('error').code, 'pin_required');
  frame(hub, a, { t: 'space.create', name: 'Secret', rules: { join: 'pin' }, pin: '4321' });
  const code = a.last('joined').space.code;
  const b = hello(hub, 'B');
  joinSpace(hub, b, code, { pin: '0000' });
  assert.equal(b.last('error').code, 'bad_pin');
  joinSpace(hub, b, code);
  assert.equal(b.last('error').code, 'bad_pin');
  joinSpace(hub, b, code, { pin: '4321' });
  assert.ok(b.last('joined'));
  // Look for the PIN as a whole value. A bare substring match would also trip over a timestamp or an
  // ID that happens to contain those digits, which made this test fail about once in a hundred runs.
  assert.equal(JSON.stringify([...a.sent, ...b.sent]).includes('"4321"'), false);
});

test('approval spaces queue requests; a moderator approves or denies', () => {
  const { hub, owner, code } = setup({ join: 'approval' });
  const b = hello(hub, 'B');
  const c = hello(hub, 'C');
  joinSpace(hub, b, code);
  joinSpace(hub, c, code);
  assert.equal(b.last('join.pending').space, code);
  assert.deepEqual(owner.all('join.request').map((r) => r.name).slice(-2), ['B', 'C']);
  say(hub, b, code, 'x', 'let me in'); // pending users cannot talk
  assert.equal(b.last('error').code, 'not_member');

  frame(hub, owner, { t: 'join.approve', space: code, uid: b.uid });
  assert.equal(b.last('joined').you.role, 'member');
  frame(hub, owner, { t: 'join.deny', space: code, uid: c.uid });
  assert.equal(c.last('left').denied, true);
  assert.deepEqual(owner.all('join.resolved').map((r) => r.uid).slice(-2), [b.uid, c.uid]);
  const d = hello(hub, 'D'); // not a mod: cannot approve
  frame(hub, d, { t: 'join.approve', space: code, uid: c.uid });
  assert.equal(d.last('error').code, 'not_member');
});

test('a moderator who reconnects still sees pending requests', () => {
  const { hub, owner, code } = setup({ join: 'approval' });
  const b = hello(hub, 'B');
  joinSpace(hub, b, code);
  const again = hello(hub, 'Owner', 'dev-Owner');
  assert.equal(again.last('joined').pending.length, 1);
  assert.equal(again.last('joined').pending[0].name, 'B');
});

test('joining an unknown space errors; double join is harmless', () => {
  const { hub, ann, code } = setup();
  joinSpace(hub, ann, 'NOPE22');
  assert.equal(ann.last('error').code, 'no_space');
  joinSpace(hub, ann, code);
  assert.equal(hub.spaces.get(code).members.size, 2);
});

test('member cap is enforced', () => {
  const hub = new Hub({ limits: { maxMembers: 2 } });
  const a = hello(hub, 'A');
  const code = createSpace(hub, a);
  joinSpace(hub, hello(hub, 'B'), code);
  const c = hello(hub, 'C');
  joinSpace(hub, c, code);
  assert.equal(c.last('error').code, 'space_full');
});

// ---- messaging --------------------------------------------------------------

test('messages are acked to the sender and broadcast to other members only', () => {
  const { hub, owner, ann, code } = setup();
  const outsider = hello(hub, 'Out');
  say(hub, ann, code, 'm1', '  hello   there ');
  assert.equal(ann.last('ack').id, 'm1');
  assert.equal(ann.all('msg').length, 0);
  const got = owner.last('msg').msg;
  assert.equal(got.text, 'hello there');
  assert.equal(got.from.name, 'Ann');
  assert.equal(outsider.all('msg').length, 0);
  say(hub, outsider, code, 'm2', 'sneaky');
  assert.equal(outsider.last('error').code, 'not_member');
});

test('resending the same id is idempotent (retry after a reconnect)', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, ann, code, 'm1', 'once');
  say(hub, ann, code, 'm1', 'once');
  assert.equal(owner.all('msg').length, 1);
  assert.equal(ann.all('ack').length, 2);
});

test('empty and over-long messages; maxLen is a per-space rule', () => {
  const { hub, ann, code } = setup({ maxLen: 20 });
  say(hub, ann, code, 'a', '   ');
  assert.equal(ann.last('error').code, 'empty');
  say(hub, ann, code, 'b', 'x'.repeat(100));
  assert.equal(hub.spaces.get(code).history[0].text.length, 20);
});

test('announcement mode: only moderators and the owner can post', () => {
  const { hub, owner, ann, code } = setup({ post: 'mods' });
  say(hub, ann, code, 'a', 'hi');
  assert.equal(ann.last('error').code, 'read_only');
  say(hub, owner, code, 'b', 'Meeting at 5');
  assert.equal(ann.last('msg').msg.text, 'Meeting at 5');
  frame(hub, owner, { t: 'mod.role', space: code, uid: ann.uid, role: 'moderator' });
  say(hub, ann, code, 'c', 'now I can talk');
  assert.equal(owner.last('msg').msg.text, 'now I can talk');
});

test('slow mode delays members but not moderators', () => {
  let t = 1000;
  const { hub, owner, ann, code } = setup({ slowMs: 10000 }, { now: () => t });
  say(hub, ann, code, '1', 'first');
  t += 3000;
  say(hub, ann, code, '2', 'too soon');
  const err = ann.last('error');
  assert.equal(err.code, 'slow_mode');
  assert.equal(err.retryAfterMs, 7000);
  t += 7000;
  say(hub, ann, code, '3', 'ok now');
  assert.equal(hub.spaces.get(code).history.length, 2);
  say(hub, owner, code, 'o1', 'a');
  say(hub, owner, code, 'o2', 'b');
  assert.equal(hub.spaces.get(code).history.length, 4);
});

test('rate limiting blocks spam across spaces and recovers', () => {
  let t = 1000;
  const hub = new Hub({ now: () => t, rate: { max: 2, perMs: 1000 } });
  const a = hello(hub, 'A');
  const code = createSpace(hub, a);
  say(hub, a, code, '1', 'a');
  say(hub, a, code, '2', 'b');
  say(hub, a, code, '3', 'c');
  assert.equal(a.last('error').code, 'rate_limited');
  assert.equal(hub.spaces.get(code).history.length, 2);
  t += 1001;
  say(hub, a, code, '4', 'd');
  assert.equal(hub.spaces.get(code).history.length, 3);
});

test('quick replies are flagged, and history is capped and replayed', () => {
  const { hub, ann, owner, code } = setup({ quick: ['On my way'] }, { limits: { historyLimit: 3 }, rate: { max: 99, perMs: 1 } });
  say(hub, ann, code, 'q', 'On my way');
  assert.equal(owner.last('msg').msg.quick, true);
  for (let i = 0; i < 5; i++) say(hub, ann, code, `n${i}`, `msg ${i}`);
  const late = hello(hub, 'Late');
  joinSpace(hub, late, code);
  assert.deepEqual(late.last('joined').history.map((m) => m.id), ['n2', 'n3', 'n4']);
});

test('read receipts only work when the space enables them', () => {
  const off = setup();
  say(off.hub, off.ann, off.code, 'm', 'hi');
  frame(off.hub, off.owner, { t: 'msg.seen', space: off.code, ids: ['m'] });
  assert.equal(off.ann.all('receipts').length, 0);

  const on = setup({ acks: true });
  say(on.hub, on.ann, on.code, 'm', 'hi');
  frame(on.hub, on.ann, { t: 'msg.seen', space: on.code, ids: ['m'] }); // own message: ignored
  assert.equal(on.owner.all('receipts').length, 0);
  frame(on.hub, on.owner, { t: 'msg.seen', space: on.code, ids: ['m', 'm'] });
  frame(on.hub, on.owner, { t: 'msg.seen', space: on.code, ids: ['m'] }); // duplicate: ignored
  const r = on.ann.all('receipts');
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].items[0], { id: 'm', seenBy: ['Owner'], count: 1 });
});

// ---- moderation -------------------------------------------------------------

test('mute blocks posting until it expires; ms 0 unmutes', () => {
  let t = 1000;
  const { hub, owner, ann, code } = setup({}, { now: () => t });
  frame(hub, owner, { t: 'mod.mute', space: code, uid: ann.uid, ms: 60000 });
  assert.equal(ann.last('members').members.find((m) => m.name === 'Ann').muted, true);
  say(hub, ann, code, '1', 'hi');
  assert.equal(ann.last('error').code, 'muted');
  assert.equal(ann.last('error').retryAfterMs, 60000);
  frame(hub, owner, { t: 'mod.mute', space: code, uid: ann.uid, ms: 0 });
  say(hub, ann, code, '2', 'hi');
  assert.equal(owner.last('msg').msg.id, '2');
  frame(hub, owner, { t: 'mod.mute', space: code, uid: ann.uid, ms: 5000 });
  t += 5001;
  say(hub, ann, code, '3', 'back');
  assert.equal(owner.last('msg').msg.id, '3');
  frame(hub, owner, { t: 'mod.mute', space: code, uid: ann.uid, ms: 99999999999 });
  assert.equal(owner.last('error').code, 'bad_duration');
});

test('role hierarchy: moderators act on members only; owner is untouchable', () => {
  const { hub, owner, ann, code } = setup();
  const bob = hello(hub, 'Bob');
  joinSpace(hub, bob, code);
  frame(hub, owner, { t: 'mod.role', space: code, uid: ann.uid, role: 'moderator' });
  frame(hub, ann, { t: 'mod.mute', space: code, uid: bob.uid });
  assert.equal(owner.last('members').members.find((m) => m.name === 'Bob').muted, true);
  frame(hub, ann, { t: 'mod.kick', space: code, uid: owner.uid });
  assert.equal(ann.last('error').code, 'forbidden');
  frame(hub, ann, { t: 'mod.role', space: code, uid: bob.uid, role: 'moderator' }); // owner only
  assert.equal(ann.last('error').code, 'forbidden');
  frame(hub, bob, { t: 'mod.kick', space: code, uid: ann.uid });
  assert.equal(bob.last('error').code, 'forbidden');
});

test('kick removes a member; ban stops them rejoining', () => {
  const { hub, owner, ann, code } = setup();
  frame(hub, owner, { t: 'mod.kick', space: code, uid: ann.uid });
  assert.equal(ann.last('kicked').banned, false);
  assert.equal(hub.spaces.get(code).members.has('dev-Ann'), false);
  joinSpace(hub, ann, code);
  assert.ok(ann.last('joined')); // open space: may come back
  frame(hub, owner, { t: 'mod.kick', space: code, uid: ann.uid, ban: true });
  joinSpace(hub, ann, code);
  assert.equal(ann.last('error').code, 'banned');
  say(hub, ann, code, 'x', 'hi');
  assert.equal(ann.last('error').code, 'not_member');
});

test('pin and remove messages', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, ann, code, 'm1', 'important');
  frame(hub, ann, { t: 'mod.pin', space: code, id: 'm1' });
  assert.equal(ann.last('error').code, 'forbidden');
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm1' });
  assert.deepEqual(ann.last('pinned').ids, ['m1']);
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'nope' });
  assert.equal(owner.last('error').code, 'unknown_message');
  frame(hub, owner, { t: 'mod.remove', space: code, id: 'm1' });
  assert.equal(ann.last('deleted').id, 'm1');
  const late = hello(hub, 'Late');
  joinSpace(hub, late, code);
  const [gone] = late.last('joined').history;
  assert.deepEqual([gone.deleted, gone.text], ['mod', ''], 'a removed message stays as an empty marker');
  assert.deepEqual(late.last('joined').pinned, []);
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm1' });
  assert.equal(owner.last('error').code, 'unknown_message', 'a deleted message cannot be pinned');
});

// ---- owner controls ---------------------------------------------------------

test('only the owner can change rules; changes reach everyone and take effect', () => {
  const { hub, owner, ann, code } = setup();
  frame(hub, ann, { t: 'space.update', space: code, rules: { post: 'mods' } });
  assert.equal(ann.last('error').code, 'forbidden');
  frame(hub, owner, { t: 'space.update', space: code, name: 'Renamed', rules: { post: 'mods', quick: ['Hi'] } });
  const r = ann.last('rules');
  assert.equal(r.name, 'Renamed');
  assert.equal(r.rules.post, 'mods');
  assert.deepEqual(r.rules.quick, ['Hi']);
  say(hub, ann, code, 'a', 'hi');
  assert.equal(ann.last('error').code, 'read_only');
  frame(hub, owner, { t: 'space.update', space: code, rules: { slowMs: -5 } });
  assert.equal(owner.last('error').code, 'bad_rules');
  frame(hub, owner, { t: 'space.update', space: code, rules: { join: 'pin' } });
  assert.equal(owner.last('error').code, 'pin_required');
});

test('switching to PIN keeps working, and an existing pin is retained when rules change', () => {
  const { hub, owner, code } = setup();
  frame(hub, owner, { t: 'space.update', space: code, rules: { join: 'pin' }, pin: '777' });
  frame(hub, owner, { t: 'space.update', space: code, rules: { slowMs: 1000 } });
  const b = hello(hub, 'B');
  joinSpace(hub, b, code, { pin: '777' });
  assert.ok(b.last('joined'));
});

test('leaving: members leave, the owner role passes on, empty spaces close', () => {
  const { hub, owner, ann, code } = setup();
  frame(hub, owner, { t: 'space.leave', space: code });
  assert.equal(owner.last('left').space, code);
  assert.equal(ann.last('members').members.find((m) => m.name === 'Ann').role, 'owner');
  say(hub, owner, code, 'x', 'hi');
  assert.equal(owner.last('error').code, 'not_member');
  frame(hub, ann, { t: 'space.leave', space: code });
  assert.equal(hub.spaces.size, 0);
});

test('deleting a space closes it for everyone and updates the list', () => {
  const { hub, owner, ann, code } = setup();
  frame(hub, ann, { t: 'space.delete', space: code });
  assert.equal(ann.last('error').code, 'forbidden');
  frame(hub, owner, { t: 'space.delete', space: code });
  assert.equal(ann.last('closed').space, code);
  assert.equal(ann.last('spaces').spaces.length, 0);
  assert.equal(hub.memberships.get('dev-Ann').size, 0);
});

test('presence follows connect and disconnect', () => {
  const { hub, owner, ann } = setup();
  assert.equal(owner.last('members').members.find((m) => m.name === 'Ann').online, true);
  hub.disconnect(ann);
  assert.equal(owner.last('members').members.find((m) => m.name === 'Ann').online, false);
});

test('renaming yourself updates every space you are in', () => {
  const { hub, owner, ann, code } = setup();
  frame(hub, ann, { t: 'hello', clientId: 'dev-Ann', name: 'Annabel' });
  assert.equal(owner.last('members').members.find((m) => m.uid === ann.uid).name, 'Annabel');
  say(hub, ann, code, 'm', 'hi');
  assert.equal(owner.last('msg').msg.from.name, 'Annabel');
});

test('unknown frames and malformed ids are rejected without crashing', () => {
  const { hub, ann, code } = setup();
  frame(hub, ann, { t: 'nope' });
  assert.equal(ann.last('error').code, 'unknown_type');
  frame(hub, ann, { t: 'msg.send', space: code, text: 'no id' });
  assert.equal(ann.last('error').code, 'bad_id');
  frame(hub, ann, { t: 'msg.send', space: { evil: 1 }, id: 'x', text: 'y' });
  assert.equal(ann.last('error').code, 'no_space');
  frame(hub, ann, { t: 'mod.mute', space: code, uid: 5 });
  assert.equal(ann.last('error').code, 'forbidden');
  frame(hub, ann, null);
  assert.equal(ann.last('error').code, 'bad_frame');
});

// ---- replies, edits, deletes, reactions -------------------------------------

const send = (hub, c, o) => frame(hub, c, { t: 'msg.send', ...o });

test('a reply carries a short copy of the message it answers', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, owner, code, 'm1', 'Is the projector working?');
  send(hub, ann, { space: code, id: 'r1', text: 'Yes, checked it', replyTo: 'm1' });
  const msg = owner.last('msg').msg;
  assert.deepEqual(msg.replyTo, { id: 'm1', uid: owner.uid, name: 'Owner', text: 'Is the projector working?' });
  // The quote is cut short, and a reply to something unknown just goes out as a normal message.
  say(hub, owner, code, 'long', 'x'.repeat(300));
  send(hub, ann, { space: code, id: 'r2', text: 'wow', replyTo: 'long' });
  assert.equal(owner.last('msg').msg.replyTo.text.length, 120);
  send(hub, ann, { space: code, id: 'r3', text: 'hello?', replyTo: 'nope' });
  assert.equal(owner.last('msg').msg.replyTo, undefined);
  assert.ok(ann.last('ack'));
});

test('editing: only the author, text changes for everyone, quotes follow, "edited" is recorded', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, ann, code, 'm1', 'meet at 5');
  send(hub, owner, { space: code, id: 'r1', text: 'ok', replyTo: 'm1' });
  frame(hub, owner, { t: 'msg.edit', space: code, id: 'm1', text: 'hacked' });
  assert.equal(owner.last('error').code, 'forbidden', 'not your message');
  frame(hub, ann, { t: 'msg.edit', space: code, id: 'm1', text: '  meet at 6  ' });
  const ev = owner.last('edited');
  assert.deepEqual([ev.id, ev.text], ['m1', 'meet at 6']);
  assert.ok(ev.edited > 0);
  assert.ok(ann.last('edited'), 'the author is told too');
  const late = hello(hub, 'Late');
  joinSpace(hub, late, code);
  const h = late.last('joined').history;
  assert.equal(h.find((m) => m.id === 'm1').text, 'meet at 6');
  assert.ok(h.find((m) => m.id === 'm1').edited);
  assert.equal(h.find((m) => m.id === 'r1').replyTo.text, 'meet at 6', 'the quote follows the edit');
  frame(hub, ann, { t: 'msg.edit', space: code, id: 'm1', text: '   ' });
  assert.equal(ann.last('error').code, 'empty');
  frame(hub, ann, { t: 'msg.edit', space: code, id: 'nope', text: 'x' });
  assert.equal(ann.last('error').code, 'unknown_message');
});

test('editing cannot get around mute or announcement-only rules, and respects max length', () => {
  const { hub, owner, ann, code } = setup({ maxLen: 20 });
  say(hub, ann, code, 'm1', 'hello');
  frame(hub, ann, { t: 'msg.edit', space: code, id: 'm1', text: 'x'.repeat(50) });
  assert.equal(owner.last('edited').text.length, 20, 'cut to the space limit');
  frame(hub, owner, { t: 'mod.mute', space: code, uid: ann.uid, ms: 60000 });
  frame(hub, ann, { t: 'msg.edit', space: code, id: 'm1', text: 'sneaky' });
  assert.equal(ann.last('error').code, 'muted');
  frame(hub, owner, { t: 'mod.mute', space: code, uid: ann.uid, ms: 0 });
  frame(hub, owner, { t: 'space.update', space: code, rules: { post: 'mods' } });
  frame(hub, ann, { t: 'msg.edit', space: code, id: 'm1', text: 'sneaky' });
  assert.equal(ann.last('error').code, 'read_only');
});

test('deleting: authors delete their own, moderators anyone, others cannot; the text is erased everywhere', () => {
  const { hub, owner, ann, code } = setup();
  const bob = hello(hub, 'Bob');
  joinSpace(hub, bob, code);
  say(hub, ann, code, 'm1', 'secret plan');
  send(hub, bob, { space: code, id: 'r1', text: 'what?', replyTo: 'm1' });
  frame(hub, bob, { t: 'msg.delete', space: code, id: 'm1' });
  assert.equal(bob.last('error').code, 'forbidden', 'only the author or a moderator');
  frame(hub, ann, { t: 'msg.delete', space: code, id: 'm1' });
  assert.deepEqual([bob.last('deleted').id, bob.last('deleted').by], ['m1', 'author']);
  const late = hello(hub, 'Late');
  joinSpace(hub, late, code);
  const h = late.last('joined').history;
  assert.deepEqual([h[0].deleted, h[0].text], ['author', '']);
  assert.equal(h[1].replyTo.text, '', 'the quote of a deleted message is blanked');
  assert.equal(JSON.stringify(hub.snapshot()).includes('secret plan'), false, 'gone from saved state too');
  frame(hub, ann, { t: 'msg.delete', space: code, id: 'm1' });
  assert.equal(ann.last('error').code, 'unknown_message', 'already deleted');
  say(hub, bob, code, 'm2', 'rude');
  frame(hub, owner, { t: 'msg.delete', space: code, id: 'm2' });
  assert.equal(bob.last('deleted').by, 'mod');
});

test('a muted member can still delete their own message', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, ann, code, 'm1', 'oops');
  frame(hub, owner, { t: 'mod.mute', space: code, uid: ann.uid, ms: 60000 });
  frame(hub, ann, { t: 'msg.delete', space: code, id: 'm1' });
  assert.equal(owner.last('deleted').id, 'm1');
});

test('deleting the pinned message unpins it', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, ann, code, 'm1', 'pin me');
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm1' });
  frame(hub, ann, { t: 'msg.delete', space: code, id: 'm1' });
  const late = hello(hub, 'Late');
  joinSpace(hub, late, code);
  assert.deepEqual(late.last('joined').pinned, []);
});

test('reactions: one each, same emoji removes it, a new one swaps, only the allowed set', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, ann, code, 'm1', 'great news');
  const react = (c, emoji) => frame(hub, c, { t: 'msg.react', space: code, id: 'm1', emoji });
  react(owner, REACTIONS[0]);
  assert.deepEqual(ann.last('reacted').react, { [REACTIONS[0]]: [owner.uid] });
  react(ann, REACTIONS[0]);
  assert.deepEqual(owner.last('reacted').react[REACTIONS[0]], [owner.uid, ann.uid]);
  react(owner, REACTIONS[1]); // swap
  assert.deepEqual(ann.last('reacted').react, { [REACTIONS[0]]: [ann.uid], [REACTIONS[1]]: [owner.uid] });
  react(owner, REACTIONS[1]); // take back
  assert.deepEqual(ann.last('reacted').react, { [REACTIONS[0]]: [ann.uid] });
  react(ann, REACTIONS[0]);
  assert.deepEqual(ann.last('reacted').react, {}, 'nothing left');
  react(owner, '💩');
  assert.equal(owner.last('error').code, 'bad_reaction');
  react(owner, REACTIONS[2]);
  const late = hello(hub, 'Late');
  joinSpace(hub, late, code);
  assert.deepEqual(late.last('joined').history[0].react, { [REACTIONS[2]]: [owner.uid] });
});

test('reactions work in announcement-only spaces, but not for muted people or on deleted messages', () => {
  const { hub, owner, ann, code } = setup({ post: 'mods' });
  say(hub, owner, code, 'm1', 'Doors open at 9');
  frame(hub, ann, { t: 'msg.react', space: code, id: 'm1', emoji: REACTIONS[0] });
  assert.ok(owner.last('reacted'), 'members can respond to announcements');
  frame(hub, owner, { t: 'mod.mute', space: code, uid: ann.uid, ms: 60000 });
  frame(hub, ann, { t: 'msg.react', space: code, id: 'm1', emoji: REACTIONS[1] });
  assert.equal(ann.last('error').code, 'muted');
  frame(hub, owner, { t: 'msg.delete', space: code, id: 'm1' });
  frame(hub, owner, { t: 'msg.react', space: code, id: 'm1', emoji: REACTIONS[0] });
  assert.equal(owner.last('error').code, 'unknown_message');
});

test('replies, edits, deletes and reactions survive a save and restore, and bad data is cleaned', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, owner, code, 'm1', 'original');
  send(hub, ann, { space: code, id: 'r1', text: 'reply', replyTo: 'm1' });
  frame(hub, owner, { t: 'msg.edit', space: code, id: 'm1', text: 'original v2' });
  frame(hub, ann, { t: 'msg.react', space: code, id: 'r1', emoji: REACTIONS[3] });
  say(hub, ann, code, 'm3', 'to delete');
  frame(hub, ann, { t: 'msg.delete', space: code, id: 'm3' });
  const saved = JSON.parse(JSON.stringify(hub.snapshot()));
  saved.spaces[0].history.find((m) => m.id === 'r1').react['💩'] = ['x']; // not an allowed emoji
  saved.spaces[0].history.find((m) => m.id === 'r1').replyTo.text = 7; // junk
  const fresh = new Hub();
  fresh.restore(saved);
  const again = hello(fresh, 'Owner');
  joinSpace(fresh, again, code);
  const h = again.last('joined').history;
  assert.ok(h.find((m) => m.id === 'm1').edited);
  assert.equal(h.find((m) => m.id === 'r1').replyTo.id, 'm1');
  assert.deepEqual(h.find((m) => m.id === 'r1').react, { [REACTIONS[3]]: [ann.uid] });
  assert.equal(h.find((m) => m.id === 'm3').deleted, 'author');
});

// ---- several pins, forwards, mentions, typing -------------------------------

test('several messages can be pinned (up to five); one can be unpinned; all can be cleared', () => {
  const { hub, owner, ann, code } = setup();
  for (let i = 1; i <= 6; i++) say(hub, ann, code, `m${i}`, `message ${i}`);
  for (let i = 1; i <= 5; i++) frame(hub, owner, { t: 'mod.pin', space: code, id: `m${i}` });
  assert.deepEqual(ann.last('pinned').ids, ['m1', 'm2', 'm3', 'm4', 'm5']);
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm6' });
  assert.equal(owner.last('error').code, 'too_many_pins');
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm3', on: false });
  assert.deepEqual(ann.last('pinned').ids, ['m1', 'm2', 'm4', 'm5']);
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm6' });
  assert.deepEqual(ann.last('pinned').ids, ['m1', 'm2', 'm4', 'm5', 'm6'], 'newest goes last');
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm1' });
  assert.deepEqual(ann.last('pinned').ids, ['m1', 'm2', 'm4', 'm5', 'm6'], 'pinning twice changes nothing');
  frame(hub, ann, { t: 'mod.pin', space: code, id: 'm1', on: false });
  assert.equal(ann.last('error').code, 'forbidden', 'members cannot pin or unpin');
  frame(hub, owner, { t: 'mod.pin', space: code, id: null });
  assert.deepEqual(ann.last('pinned').ids, []);
});

test('deleting a pinned message removes just that pin', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, ann, code, 'm1', 'one');
  say(hub, ann, code, 'm2', 'two');
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm1' });
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm2' });
  frame(hub, ann, { t: 'msg.delete', space: code, id: 'm1' });
  const late = hello(hub, 'Late');
  joinSpace(hub, late, code);
  assert.deepEqual(late.last('joined').pinned, ['m2']);
});

test('forwarded messages keep the original author’s name and nothing else', () => {
  const { hub, owner, ann, code } = setup();
  frame(hub, ann, { t: 'msg.send', space: code, id: 'f1', text: 'the wifi password is on the board', fwd: { name: 'Owner', evil: '<b>x</b>' } });
  const got = owner.last('msg').msg;
  assert.deepEqual(got.fwd, { name: 'Owner' });
  assert.equal(got.from.name, 'Ann', 'the forwarder is the sender');
  frame(hub, ann, { t: 'msg.send', space: code, id: 'f2', text: 'plain', fwd: 'nonsense' });
  assert.equal(owner.last('msg').msg.fwd, undefined);
});

test('@mentions: matched by member name, case-insensitive, whole names only, never yourself', () => {
  const { hub, owner, ann, code } = setup();
  const anna = hello(hub, 'Anna');
  joinSpace(hub, anna, code);
  say(hub, owner, code, 'm1', 'hey @ann can you check?');
  assert.deepEqual(ann.last('msg').msg.mentions, [ann.uid], '"@ann" is Ann, not Anna');
  say(hub, owner, code, 'm2', '@ANNA and @Ann, thanks');
  assert.deepEqual(new Set(ann.last('msg').msg.mentions), new Set([ann.uid, anna.uid]));
  say(hub, owner, code, 'm3', 'email me@annabel.com');
  assert.equal(ann.last('msg').msg.mentions, undefined, 'an email address is not a mention');
  say(hub, ann, code, 'm4', 'note to self @Ann');
  assert.equal(owner.last('msg').msg.mentions, undefined, 'naming yourself does not count');
  say(hub, owner, code, 'm5', 'thanks @Ann!');
  assert.deepEqual(ann.last('msg').msg.mentions, [ann.uid], 'punctuation after a name is fine');
});

test('editing a message updates who it mentions, and deleting clears it', () => {
  const { hub, owner, ann, code } = setup();
  say(hub, owner, code, 'm1', 'hello there');
  frame(hub, owner, { t: 'msg.edit', space: code, id: 'm1', text: 'hello @Ann' });
  assert.deepEqual(ann.last('edited').mentions, [ann.uid]);
  frame(hub, owner, { t: 'msg.edit', space: code, id: 'm1', text: 'hello again' });
  assert.deepEqual(ann.last('edited').mentions, []);
  frame(hub, owner, { t: 'msg.edit', space: code, id: 'm1', text: 'hello @Ann' });
  frame(hub, owner, { t: 'msg.delete', space: code, id: 'm1' });
  const late = hello(hub, 'Late');
  joinSpace(hub, late, code);
  assert.equal(late.last('joined').history[0].mentions, undefined);
});

test('typing reaches everyone else, is limited, and is not saved', () => {
  let now = 1_000_000;
  const { hub, owner, ann, code } = setup({}, { now: () => now });
  hub.dirty = false;
  frame(hub, ann, { t: 'typing', space: code });
  assert.deepEqual([owner.last('typing').uid, owner.last('typing').name], [ann.uid, 'Ann']);
  assert.equal(ann.last('typing'), undefined, 'not echoed to the person typing');
  assert.equal(hub.dirty, false, 'typing is not a change to save');
  frame(hub, ann, { t: 'typing', space: code });
  assert.equal(owner.all('typing').length, 1, 'a second one straight away is dropped');
  now += 2000;
  frame(hub, ann, { t: 'typing', space: code });
  assert.equal(owner.all('typing').length, 2, 'allowed again after a moment');
  frame(hub, owner, { t: 'mod.mute', space: code, uid: ann.uid, ms: 60000 });
  now += 2000;
  frame(hub, ann, { t: 'typing', space: code });
  assert.equal(owner.all('typing').length, 2, 'a muted person is not shown as typing');
});

test('forwards, mentions and several pins survive a save and restore', () => {
  const { hub, owner, ann, code } = setup();
  frame(hub, ann, { t: 'msg.send', space: code, id: 'm1', text: 'hi @Owner', fwd: { name: 'Zed' } });
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm1' });
  say(hub, ann, code, 'm2', 'second');
  frame(hub, owner, { t: 'mod.pin', space: code, id: 'm2' });
  const saved = JSON.parse(JSON.stringify(hub.snapshot()));
  saved.spaces[0].pinned.push('ghost'); // a pin for a message that doesn't exist
  const fresh = new Hub();
  fresh.restore(saved);
  const again = hello(fresh, 'Owner');
  joinSpace(fresh, again, code);
  const j = again.last('joined');
  assert.deepEqual(j.pinned, ['m1', 'm2']);
  assert.deepEqual(j.history[0].fwd, { name: 'Zed' });
  assert.deepEqual(j.history[0].mentions, [owner.uid]);
  // An old save with a single pinned id still loads.
  saved.spaces[0].pinned = 'm2';
  const old = new Hub();
  old.restore(saved);
  const third = hello(old, 'Owner');
  joinSpace(old, third, code);
  assert.deepEqual(third.last('joined').pinned, ['m2']);
});

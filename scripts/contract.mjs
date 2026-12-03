// End-to-end protocol check against any running Frequency server: the Node server
// or the Android host app (through `adb forward tcp:3000 tcp:3000`).
//
//   node scripts/contract.mjs http://127.0.0.1:3000
import { WebSocket } from 'ws';

const base = (process.argv[2] ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const wsUrl = `${base.replace(/^http/, 'ws')}/ws`;
let failures = 0;

function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}

function open() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.frames = [];
    ws.on('message', (d) => ws.frames.push(JSON.parse(d.toString())));
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

async function until(fn, label, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const find = (ws, t, pred = () => true) => () => ws.frames.find((f) => f.t === t && pred(f));
const send = (ws, o) => ws.send(JSON.stringify(o));

let a = null; // kept outside the try so a failure can still clean up
let spaceCode = null;
try {
  const t0 = Date.now();
  // The chat is at /app/ on every server (a hosted site has its home page at /).
  const page = await fetch(`${base}/app/`);
  check('serves the chat client at /app/', page.ok && (await page.text()).includes('<title>Frequency</title>'));
  check('serves a page at /', (await fetch(`${base}/`)).ok);
  for (const asset of ['/app.css', '/js/app.js', '/fonts/bricolage-grotesque-latin.woff2']) {
    const r = await fetch(base + asset);
    check(`serves ${asset}`, r.ok, r.headers.get('content-type') ?? '');
  }
  const info = await (await fetch(`${base}/api/info`)).json();
  check('reports a join address', 'url' in info, info.url ?? 'no Wi-Fi address');

  a = await open();
  const b = await open();
  send(a, { t: 'hello', clientId: `contract-a-${t0}`, name: 'Ada' });
  send(b, { t: 'hello', clientId: `contract-b-${t0}`, name: 'Ben' });
  await until(find(a, 'ready'), 'ready A');
  await until(find(b, 'ready'), 'ready B');
  check('both clients get ready', true);

  send(a, { t: 'space.create', name: 'Contract check', rules: { acks: true } });
  const { space } = await until(find(a, 'joined'), 'space created');
  spaceCode = space.code;
  check('creates a space with a valid code', /^[A-HJ-NP-Z2-9]{6}$/.test(space.code), space.code);
  await until(find(b, 'spaces', (f) => f.spaces.some((s) => s.code === space.code)), 'listing update');
  check('other client sees it in the live list', true);

  send(b, { t: 'space.join', space: space.code });
  await until(find(b, 'joined'), 'joined B');
  const sentAt = Date.now();
  send(a, { t: 'msg.send', space: space.code, id: `m-${t0}`, text: 'Is the projector working?' });
  const got = await until(find(b, 'msg'), 'message delivered');
  check('delivers a message', got.msg.text === 'Is the projector working?', `${Date.now() - sentAt} ms`);
  await until(find(a, 'ack'), 'ack');
  check('acks the sender', true);

  send(b, { t: 'msg.seen', space: space.code, ids: [`m-${t0}`] });
  const receipt = await until(find(a, 'receipts'), 'receipt');
  check('read receipts', receipt.items[0].seenBy[0] === 'Ben');

  // Replies, edits, reactions and deletes.
  const m1 = `m-${t0}`;
  send(b, { t: 'msg.send', space: space.code, id: `r-${t0}`, text: 'Yes, it is', replyTo: m1 });
  const reply = await until(find(a, 'msg', (f) => f.msg.id === `r-${t0}`), 'reply delivered');
  check('replies carry a quote', reply.msg.replyTo?.id === m1 && reply.msg.replyTo.text === 'Is the projector working?');

  send(a, { t: 'msg.edit', space: space.code, id: m1, text: 'Is the projector on?' });
  const edited = await until(find(b, 'edited'), 'edit delivered');
  check('edits reach everyone', edited.id === m1 && edited.text === 'Is the projector on?' && edited.edited > 0);

  send(b, { t: 'msg.react', space: space.code, id: m1, emoji: '👍' });
  const reacted = await until(find(a, 'reacted'), 'reaction delivered');
  check('reactions reach everyone', (reacted.react['👍'] ?? []).length === 1);

  send(b, { t: 'msg.edit', space: space.code, id: m1, text: 'not mine' });
  await until(find(b, 'error', (f) => f.code === 'forbidden'), 'edit of someone else refused');
  check("nobody can edit someone else's message", true);

  send(a, { t: 'msg.delete', space: space.code, id: m1 });
  const deleted = await until(find(b, 'deleted'), 'delete delivered');
  check('deletes reach everyone', deleted.id === m1 && deleted.by === 'author');

  // Pins, forwards, mentions and typing.
  send(a, { t: 'msg.send', space: space.code, id: `p-${t0}`, text: 'Doors open at nine' });
  await until(find(b, 'msg', (f) => f.msg.id === `p-${t0}`), 'message to pin');
  send(a, { t: 'mod.pin', space: space.code, id: `p-${t0}` });
  const pinned = await until(find(b, 'pinned'), 'pin delivered');
  check('several messages can be pinned', Array.isArray(pinned.ids) && pinned.ids.includes(`p-${t0}`));

  send(b, { t: 'msg.send', space: space.code, id: `f-${t0}`, text: 'Doors open at nine', fwd: { name: 'Ada' } });
  const fwd = await until(find(a, 'msg', (f) => f.msg.id === `f-${t0}`), 'forward delivered');
  check('forwarded messages keep the original name', fwd.msg.fwd?.name === 'Ada' && fwd.msg.from.name === 'Ben');

  send(a, { t: 'msg.send', space: space.code, id: `x-${t0}`, text: 'thanks @Ben!' });
  const mention = await until(find(b, 'msg', (f) => f.msg.id === `x-${t0}`), 'mention delivered');
  check('@mentions are recognised', mention.msg.mentions?.length === 1);

  send(b, { t: 'typing', space: space.code });
  const typing = await until(find(a, 'typing'), 'typing delivered');
  check('typing is shown to others', typing.name === 'Ben');

  const closed = new Promise((r) => b.once('close', r));
  b.send('x'.repeat(20 * 1024));
  await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('oversized frame not rejected')), 4000))]);
  check('drops oversized frames', true);
  check('still healthy afterwards', (await fetch(`${base}/healthz`)).ok);

  // Clean up after ourselves, and wait for the close handshake so the delete is really sent
  // (exiting straight away can drop it, which would leave a stray space on a live server).
  const aClosed = new Promise((r) => a.once('close', r));
  send(a, { t: 'space.delete', space: space.code });
  a.close();
  await Promise.race([aClosed, new Promise((r) => setTimeout(r, 3000))]);
  console.log(`\n${failures ? `${failures} check(s) failed` : 'All checks passed'} in ${Date.now() - t0} ms against ${base}`);
} catch (e) {
  console.log(`FAIL  ${e.message}`);
  failures++;
  // Whatever went wrong, don't leave a test space behind on a live server.
  if (a?.readyState === 1 && spaceCode) {
    const closing = new Promise((r) => a.once('close', r));
    send(a, { t: 'space.delete', space: spaceCode });
    a.close();
    await Promise.race([closing, new Promise((r) => setTimeout(r, 3000))]);
  }
}
process.exit(failures ? 1 : 0);

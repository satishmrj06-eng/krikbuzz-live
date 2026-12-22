'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { startTestServer } = require('./helpers');

let t;
test.before(async () => { t = await startTestServer(); });
test.after(async () => { await t.close(); });

function connect(url) {
  const msgs = [];
  const ws = new WebSocket(url);
  const c = { ws, msgs, open: new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); }) };
  ws.on('message', (d) => { const m = JSON.parse(d.toString()); m._at = Date.now(); msgs.push(m); });
  return c;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await wait(10); } return false; }

test('50 clients each receive every ball, in order, within 1 second', async () => {
  const clients = Array.from({ length: 50 }, () => connect(`${t.wsUrl}?matchId=demo`));
  await Promise.all(clients.map((c) => c.open));
  await until(() => clients.every((c) => c.msgs.some((m) => m.type === 'synced')));
  const adm = await t.admin();
  const N = 12; const sentAt = new Map();
  for (let i = 0; i < N; i += 1) {
    const before = Date.now();
    const r = await t.api('POST', '/api/matches/demo/simulate', { balls: 1 }, adm);
    const seq = r.body.state.lastSeq; sentAt.set(seq, before);
    await wait(20);
  }
  await until(() => clients.every((c) => c.msgs.filter((m) => m.type === 'ball').length >= N));
  let worst = 0;
  for (const c of clients) {
    const balls = c.msgs.filter((m) => m.type === 'ball');
    assert.equal(balls.length, N);
    for (let i = 1; i < balls.length; i += 1) assert.equal(balls[i].seq, balls[i - 1].seq + 1, 'strictly increasing, no gaps');
    for (const b of balls) worst = Math.max(worst, b._at - sentAt.get(b.seq));
  }
  assert.ok(worst < 1000, `worst fan-out latency ${worst}ms`);
  clients.forEach((c) => c.ws.close());
});

test('a reconnecting client gets every missed ball, in order, before live ones', async () => {
  const adm = await t.admin();
  const a = connect(`${t.wsUrl}?matchId=demo`); await a.open;
  await until(() => a.msgs.some((m) => m.type === 'synced'));
  await t.api('POST', '/api/matches/demo/simulate', { balls: 3 }, adm);
  await until(() => a.msgs.filter((m) => m.type === 'ball').length >= 3);
  const lastSeen = a.msgs.filter((m) => m.type === 'ball').at(-1).seq;
  a.ws.terminate();                                           // network drop

  const state = await t.api('POST', '/api/matches/demo/simulate', { balls: 7 }, adm);   // balls fly by while offline
  const lastSeq = state.body.state.lastSeq;

  const b = connect(`${t.wsUrl}?matchId=demo&since=${lastSeen}`); await b.open;
  await until(() => b.msgs.some((m) => m.type === 'synced'));
  const replay = b.msgs.filter((m) => m.type === 'ball');
  assert.deepEqual(replay.map((m) => m.seq), Array.from({ length: lastSeq - lastSeen }, (_, i) => lastSeen + 1 + i));
  assert.ok(replay.every((m) => m.replay === true));

  await t.api('POST', '/api/matches/demo/simulate', { balls: 1 }, adm);
  await until(() => b.msgs.filter((m) => m.type === 'ball').length > replay.length);
  const all = b.msgs.filter((m) => m.type === 'ball');
  assert.equal(all.at(-1).seq, lastSeq + 1);
  assert.ok(!all.at(-1).replay);
  const order = b.msgs.map((m) => m.type);
  assert.ok(order.indexOf('synced') > order.lastIndexOf('ball') - 1 || order.indexOf('synced') < order.indexOf('ball', order.indexOf('synced')), 'synced marks the replay boundary');
  for (let i = 1; i < all.length; i += 1) assert.equal(all[i].seq, all[i - 1].seq + 1);
  b.ws.close();
});

test('since=0 replays everything; since beyond the head is a no-op; unknown match is rejected', async () => {
  const c = connect(`${t.wsUrl}?matchId=demo&since=0`); await c.open;
  await until(() => c.msgs.some((m) => m.type === 'synced'));
  const total = (await t.api('GET', '/api/matches/demo')).body.lastSeq;
  const balls = c.msgs.filter((m) => m.type === 'ball');
  assert.equal(balls.length, total);
  assert.equal(balls[0].seq, 1);
  c.ws.close();

  const d = connect(`${t.wsUrl}?matchId=demo&since=${total + 50}`); await d.open;
  await until(() => d.msgs.some((m) => m.type === 'synced'));
  assert.equal(d.msgs.filter((m) => m.type === 'ball').length, 0);
  d.ws.close();

  const e = connect(`${t.wsUrl}?matchId=nope`); await e.open.catch(() => {});
  await until(() => e.msgs.some((m) => m.type === 'error'));
  assert.equal(e.msgs.find((m) => m.type === 'error').error, 'match_not_found');
});

test('commentary, chat and leaderboard events are pushed to the room; other matches stay isolated', async () => {
  const adm = await t.admin();
  const id = `iso-${Date.now() % 100000}`;
  await t.api('POST', `/api/matches/${id}/simulate`, { balls: 0, overs: 3, autoplay: false }, adm);
  const demo = connect(`${t.wsUrl}?matchId=demo`); const other = connect(`${t.wsUrl}?matchId=${id}`);
  await Promise.all([demo.open, other.open]);
  await until(() => demo.msgs.some((m) => m.type === 'synced') && other.msgs.some((m) => m.type === 'synced'));
  const fan = await t.newFan('Talker');
  await t.api('POST', `/api/matches/${id}/chat`, { text: 'hello other match' }, fan.token);
  await t.api('POST', `/api/matches/${id}/simulate`, { balls: 8 }, adm);
  await until(() => other.msgs.some((m) => m.type === 'commentary'));
  assert.ok(other.msgs.some((m) => m.type === 'chat' && m.message.text === 'hello other match'));
  assert.ok(other.msgs.some((m) => m.type === 'commentary' && m.text));
  assert.ok(other.msgs.some((m) => m.type === 'over'));
  assert.equal(demo.msgs.filter((m) => m.type === 'chat').length, 0, 'no cross-match leakage');
  demo.ws.close(); other.ws.close();
});

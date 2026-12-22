'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('./helpers');
const E = require('../src/engine');

let t;
test.before(async () => { t = await startTestServer(); });
test.after(async () => { await t.close(); });

test('GET /api/health', async () => {
  const r = await t.api('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { status: 'ok' });
});

test('auth: signup, login, bad credentials, duplicates, validation', async () => {
  const email = `a${Date.now()}@test.dev`;
  let r = await t.api('POST', '/api/auth/signup', { email, password: 'secret123', name: 'Asha' });
  assert.equal(r.status, 201);
  assert.ok(r.body.token); assert.equal(r.body.user.role, 'fan'); assert.equal(r.body.user.name, 'Asha');
  assert.equal(r.body.user.pass_hash, undefined);
  r = await t.api('POST', '/api/auth/signup', { email, password: 'secret123', name: 'Asha' });
  assert.equal(r.status, 409);
  r = await t.api('POST', '/api/auth/login', { email, password: 'secret123' });
  assert.equal(r.status, 200); assert.ok(r.body.token);
  r = await t.api('POST', '/api/auth/login', { email, password: 'wrong-password' });
  assert.equal(r.status, 401);
  r = await t.api('POST', '/api/auth/signup', { email: 'nope', password: 'secret123', name: 'x' });
  assert.equal(r.status, 400);
  r = await t.api('POST', '/api/auth/signup', { email: 'b@test.dev', password: '1', name: 'x' });
  assert.equal(r.status, 400);
});

test('roles are enforced on the server: signup cannot self-assign admin; simulate is admin only', async () => {
  const r = await t.api('POST', '/api/auth/signup', { email: `evil${Date.now()}@test.dev`, password: 'secret123', name: 'Evil', role: 'admin' });
  assert.equal(r.body.user.role, 'fan');
  const fan = r.body.token;
  assert.equal((await t.api('POST', '/api/matches/demo/simulate', {})).status, 401);
  assert.equal((await t.api('POST', '/api/matches/demo/simulate', {}, fan)).status, 403);
  assert.equal((await t.api('POST', '/api/matches/demo/simulate', {}, 'garbage.token.here')).status, 401);
  const adm = await t.admin();
  const ok = await t.api('POST', '/api/matches/demo/simulate', { balls: 2 }, adm);
  assert.equal(ok.status, 200); assert.equal(ok.body.bowled, 2);
});

test('forged tokens are rejected', async () => {
  const jwt = require('jsonwebtoken');
  const forged = jwt.sign({ sub: 1, role: 'admin' }, 'not-the-secret');
  assert.equal((await t.api('POST', '/api/matches/demo/simulate', {}, forged)).status, 401);
  const none = Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url') + '.' + Buffer.from('{"sub":1,"role":"admin"}').toString('base64url') + '.';
  assert.equal((await t.api('POST', '/api/matches/demo/simulate', {}, none)).status, 401);
});

test('balls are sequenced 1..n with no gaps; since returns exactly the later ones', async () => {
  const adm = await t.admin();
  await t.api('POST', '/api/matches/demo/simulate', { balls: 40 }, adm);
  const all = (await t.api('GET', '/api/matches/demo/balls?since=0')).body.balls;
  assert.ok(all.length >= 42);
  all.forEach((b, i) => { assert.equal(b.seq, i + 1); assert.equal(b.type, 'ball'); });
  const since = all[9].seq;
  const rest = (await t.api('GET', `/api/matches/demo/balls?since=${since}`)).body.balls;
  assert.deepEqual(rest.map((b) => b.seq), all.slice(10).map((b) => b.seq));
  assert.equal((await t.api('GET', '/api/matches/demo/balls?since=-3')).status, 400);
  assert.equal((await t.api('GET', '/api/matches/demo/balls?since=abc')).status, 400);
  assert.equal((await t.api('GET', '/api/matches/nope/balls')).status, 404);
  const beyond = (await t.api('GET', '/api/matches/demo/balls?since=999999')).body.balls;
  assert.deepEqual(beyond, []);
});

test('scoreboard is correct to the ball (runs, wickets, legal-ball overs, run rate)', async () => {
  const adm = await t.admin();
  await t.api('POST', '/api/matches/demo/simulate', { balls: 25 }, adm);
  const balls = (await t.api('GET', '/api/matches/demo/balls?since=0')).body.balls;
  const st = (await t.api('GET', '/api/matches/demo')).body;
  const last = balls[balls.length - 1];
  const inn = balls.filter((b) => b.game === last.game && b.innings === last.innings);
  const runs = inn.reduce((a, b) => a + b.batRuns + b.extras, 0);
  const wk = inn.filter((b) => b.wicket).length;
  const legal = inn.filter((b) => b.legal).length;
  assert.equal(st.score.runs, runs);
  assert.equal(st.score.wickets, wk);
  assert.equal(st.score.legalBalls, legal);
  assert.equal(st.score.overs, `${Math.floor(legal / 6)}.${legal % 6}`);
  assert.equal(st.score.runRate, legal ? Math.round((runs / (legal / 6)) * 100) / 100 : 0);
  // every non-legal delivery really is an extra, and the live ball carries the same scoreboard
  for (const b of inn) if (!b.legal) assert.ok(['wide', 'noball'].includes(b.extraType));
  assert.deepEqual(last.score && { r: last.score.runs, w: last.score.wickets, o: last.score.overs }, { r: runs, w: wk, o: st.score.overs });
  const card = (await t.api('GET', '/api/matches/demo/scorecard')).body;
  assert.equal(card.innings.at(-1).batters.reduce((a, b) => a + b.runs, 0) + card.innings.at(-1).extras.total, runs);
});

test('predictions: validation, one per fan per over, locked when the over starts, scored 10/3/0', async () => {
  const fan = await t.newFan(); const fan2 = await t.newFan(); const fan3 = await t.newFan();
  const adm = await t.admin();
  const post = (token, body) => t.api('POST', '/api/matches/demo/predictions', body, token);

  // a fresh match so we control exactly where we are
  const id = `pred-${Date.now() % 100000}`;
  await t.api('POST', `/api/matches/${id}/simulate`, { balls: 0, overs: 5, autoplay: false }, adm);
  const P = (token, body) => t.api('POST', `/api/matches/${id}/predictions`, body, token);

  assert.equal((await t.api('POST', `/api/matches/${id}/predictions`, { innings: 1, over: 1, bucket: '0-5' })).status, 401);
  assert.equal((await P(fan.token, { innings: 1, over: 1, bucket: 'lots' })).status, 400);
  assert.equal((await P(fan.token, { innings: 3, over: 1, bucket: '0-5' })).status, 400);
  assert.equal((await P(fan.token, { innings: 1, over: 0, bucket: '0-5' })).status, 400);
  assert.equal((await P(fan.token, { innings: 1, over: 6, bucket: '0-5' })).status, 400);

  assert.equal((await P(fan.token, { innings: 1, over: 1, bucket: '6-10' })).status, 201);
  assert.equal((await P(fan.token, { innings: 1, over: 1, bucket: '0-5' })).status, 409, 'second prediction for the same over');
  assert.equal((await P(fan2.token, { innings: 1, over: 1, bucket: '0-5' })).status, 201);
  assert.equal((await P(fan3.token, { innings: 1, over: 1, bucket: '11+' })).status, 201);
  assert.equal((await P(fan.token, { innings: 1, over: 2, bucket: '11+' })).status, 201, 'future overs are open');

  // bowl one ball: over 1 starts -> locked
  await t.api('POST', `/api/matches/${id}/simulate`, { balls: 1 }, adm);
  const late = await P((await t.newFan()).token, { innings: 1, over: 1, bucket: '0-5' });
  assert.equal(late.status, 409); assert.equal(late.body.error, 'over_locked');
  assert.equal((await P((await t.newFan()).token, { innings: 1, over: 2, bucket: '0-5' })).status, 201, 'next over still open');

  // finish over 1
  for (let i = 0; i < 12; i += 1) {
    const st = (await t.api('GET', `/api/matches/${id}`)).body;
    if (st.nextOver.over >= 2 && st.currentOver === null) break;
    await t.api('POST', `/api/matches/${id}/simulate`, { balls: 1 }, adm);
  }
  const balls = (await t.api('GET', `/api/matches/${id}/balls?since=0`)).body.balls.filter((b) => b.over === 1 && b.innings === 1);
  const overRuns = balls.reduce((a, b) => a + b.batRuns + b.extras, 0);
  const actual = E.bucketOf(overRuns);

  const mine = (token) => t.api('GET', `/api/matches/${id}/predictions/mine`, undefined, token);
  const p1 = (await mine(fan.token)).body.predictions.find((p) => p.over === 1);
  assert.equal(p1.scored, true);
  assert.equal(p1.points, E.predictionPoints('6-10', actual));
  const p3 = (await mine(fan3.token)).body.predictions.find((p) => p.over === 1);
  assert.equal(p3.points, E.predictionPoints('11+', actual));

  const lb = (await t.api('GET', `/api/matches/${id}/leaderboard`)).body.leaderboard;
  assert.equal(lb.length, 4, 'fan, fan2, fan3 and the fan who took over 2 after the lock');
  for (let i = 1; i < lb.length; i += 1) assert.ok(lb[i - 1].points >= lb[i].points, 'sorted by points');
  assert.equal(lb.find((r) => r.userId === fan.user.id).points, p1.points, 'unscored over-2 prediction adds nothing yet');
});

test('chat: auth required, realtime fan-out, 5 per 10s rate limit, AI moderation -> 422', async () => {
  assert.equal((await t.api('POST', '/api/matches/demo/chat', { text: 'hi' })).status, 401);
  const fan = await t.newFan('Chatty');
  const ok = await t.api('POST', '/api/matches/demo/chat', { text: 'What a match!' }, fan.token);
  assert.equal(ok.status, 201); assert.equal(ok.body.message.name, 'Chatty');
  assert.equal((await t.api('POST', '/api/matches/demo/chat', { text: '' }, fan.token)).status, 400);
  assert.equal((await t.api('POST', '/api/matches/demo/chat', { text: 'x'.repeat(500) }, fan.token)).status, 400);

  const rude = await t.newFan('Rude');
  const bad = await t.api('POST', '/api/matches/demo/chat', { text: 'you are a bastard' }, rude.token);
  assert.equal(bad.status, 422); assert.equal(bad.body.error, 'message_blocked');
  const hist = (await t.api('GET', '/api/matches/demo/chat')).body.messages;
  assert.ok(!hist.some((m) => /bastard/.test(m.text)), 'blocked text is never stored');

  const spammer = await t.newFan('Spammer');
  const codes = [];
  for (let i = 0; i < 7; i += 1) codes.push((await t.api('POST', '/api/matches/demo/chat', { text: `msg ${i}` }, spammer.token)).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429, 429]);
  const lim = await t.api('POST', '/api/matches/demo/chat', { text: 'again' }, spammer.token);
  assert.ok(Number(lim.headers.get('retry-after')) >= 1);

  // parallel burst can't sneak past the limit
  const burst = await t.newFan('Burst');
  const res = await Promise.all(Array.from({ length: 10 }, (_, i) => t.api('POST', '/api/matches/demo/chat', { text: `p${i}` }, burst.token)));
  assert.equal(res.filter((x) => x.status === 201).length, 5);
});

test('ask the match: grounded answers from stored data, refusals for the rest', async () => {
  const adm = await t.admin();
  await t.api('POST', '/api/matches/demo/simulate', { balls: 30 }, adm);
  const q = (question) => t.api('POST', '/api/matches/demo/ask', { question });
  let r = await q('Who is the top scorer?');
  assert.equal(r.status, 200);
  const card = (await t.api('GET', '/api/matches/demo/scorecard')).body.innings;
  const maxRuns = Math.max(...card.flatMap((i) => i.batters.map((b) => b.runs)));
  assert.match(r.body.answer, new RegExp(`\\b${maxRuns}\\b`));
  const topName = card.flatMap((i) => i.batters).find((b) => b.runs === maxRuns).name;
  assert.ok(r.body.answer.includes(topName));

  r = await q("What's the score?");
  const st = (await t.api('GET', '/api/matches/demo')).body;
  assert.ok(r.body.answer.includes(`${st.score.runs}/${st.score.wickets}`));

  for (const bad of ['What is the weather like?', 'How many centuries did Sachin score?', 'Who will win?']) {
    r = await q(bad);
    assert.equal(r.status, 200); assert.equal(r.body.refused, true, bad);
    assert.doesNotMatch(r.body.answer, /\d/);
  }
  assert.equal((await t.api('POST', '/api/matches/demo/ask', { question: '' })).status, 400);
  assert.equal((await t.api('POST', '/api/matches/demo/ask', {})).status, 400);
});

test('every ball eventually gets one line of commentary, produced from ball data', async () => {
  await new Promise((r) => setTimeout(r, 100));
  const balls = (await t.api('GET', '/api/matches/demo/balls?since=0')).body.balls;
  assert.ok(balls.length > 20);
  for (const b of balls) { assert.ok(b.commentary && b.commentary.length > 5, `ball ${b.seq} has commentary`); }
});

test('innings end produces a summary with three highlights; match state & result are consistent', async () => {
  const adm = await t.admin();
  const id = `sum-${Date.now() % 100000}`;
  await t.api('POST', `/api/matches/${id}/simulate`, { balls: 0, overs: 2, autoplay: false }, adm);
  await t.api('POST', `/api/matches/${id}/simulate`, { balls: 300 }, adm);
  await new Promise((r) => setTimeout(r, 150));
  const st = (await t.api('GET', `/api/matches/${id}`)).body;
  assert.equal(st.status, 'completed');
  assert.match(st.result, /won by|tied/);
  const sums = (await t.api('GET', `/api/matches/${id}/summaries`)).body.summaries;
  assert.equal(sums.length, 2);
  for (const s of sums) { assert.equal(s.highlights.length, 3); assert.ok(s.summary.length > 10); }
  assert.equal((await t.api('POST', `/api/matches/${id}/simulate`, { balls: 1 }, adm)).status, 409);
});

test('unknown routes and malformed JSON return JSON errors', async () => {
  assert.equal((await t.api('GET', '/api/nope')).status, 404);
  const res = await fetch(`${t.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
  assert.equal(res.status, 400);
});

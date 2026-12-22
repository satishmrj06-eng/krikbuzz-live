'use strict';
process.env.LLM_DISABLED = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const ai = require('../src/ai');

test('numbersGrounded accepts only numbers present in the data', () => {
  const allowed = ai.collectNumbers({ runs: 42, wickets: 3, overs: '5.2', rr: 7.88 });
  assert.equal(ai.numbersGrounded('42/3 after 5.2 overs', allowed), true);
  assert.equal(ai.numbersGrounded('They are 43/3', allowed), false);
  assert.equal(ai.numbersGrounded('a run rate of 7.88', allowed), true);
  assert.equal(ai.numbersGrounded('he has hit nine sixes', allowed), false);
});

test('moderation blocks abuse (English, Hinglish, leetspeak, spacing) but lets banter through', async () => {
  for (const bad of ['you are a bitch', 'f u c k this team', 'sh1t umpire', 'tu chutiya hai', 'kys loser', 'go back to pakistan', 'FUUUUUCK']) {
    const v = await ai.moderate(bad);
    assert.equal(v.allowed, false, `should block: ${bad}`);
  }
  for (const ok of ['What a shot!', 'umpire needs glasses lol', 'Assassin of a spell, class act', 'Scunthorpe fans are loud', 'Kohli would have hit that for six', 'bowler is rubbish today', 'kya match hai yaar']) {
    const v = await ai.moderate(ok);
    assert.equal(v.allowed, true, `should allow: ${ok}`);
  }
});

const snap = {
  match: { id: 'x' }, status: 'live', result: null, currentInnings: 2,
  lastWicket: { label: '3.4', innings: 1, batter: 'Aarav Kulkarni', kind: 'bowled', bowler: 'Tanay Kapoor' },
  innings: [
    { innings: 1, battingTeam: 'Mumbai Monsoons', runs: 120, wickets: 6, overs: '10.0', runRate: 12, target: null, complete: true,
      runsNeeded: null, ballsRemaining: null, requiredRunRate: null, fours: 9, sixes: 5,
      extras: { wide: 3, noball: 1, bye: 0, legbye: 2, total: 6 }, bestOver: { over: 7, runs: 19 },
      batters: [{ name: 'Aarav Kulkarni', runs: 54, balls: 30, fours: 5, sixes: 3, out: true, dismissal: 'bowled b Tanay Kapoor' },
        { name: 'Vihaan Mehta', runs: 31, balls: 20, fours: 3, sixes: 1, out: false, dismissal: null }],
      bowlers: [{ name: 'Tanay Kapoor', legalBalls: 12, overs: '2.0', runs: 20, wickets: 3 }] },
    { innings: 2, battingTeam: 'Chennai Chargers', runs: 40, wickets: 1, overs: '4.0', runRate: 10, target: 121, complete: false,
      runsNeeded: 81, ballsRemaining: 36, requiredRunRate: 13.5, fours: 3, sixes: 1,
      extras: { wide: 1, noball: 0, bye: 0, legbye: 0, total: 1 }, bestOver: { over: 2, runs: 14 },
      batters: [{ name: 'Ayaan Verma', runs: 22, balls: 12, fours: 2, sixes: 1, out: false, dismissal: null }], bowlers: [] },
  ],
};

test('Ask the match answers from stored data', async () => {
  let r = await ai.ask('who is the top scorer?', snap);
  assert.match(r.answer, /Aarav Kulkarni/); assert.match(r.answer, /54/);
  r = await ai.ask('How many runs does Ayaan Verma have?', snap);
  assert.match(r.answer, /22 off 12/);
  r = await ai.ask('what is the target and what do they need?', snap);
  assert.match(r.answer, /81/); assert.match(r.answer, /36 balls/);
  r = await ai.ask('who took the most wickets', snap);
  assert.match(r.answer, /Tanay Kapoor/);
  r = await ai.ask('how many sixes in the first innings', snap);
  assert.match(r.answer, /5 sixes/);
  r = await ai.ask('who got out last?', snap);
  assert.match(r.answer, /Aarav Kulkarni/);
});

test('Ask the match refuses what the data cannot answer and never invents numbers', async () => {
  for (const q of ['What is the weather in Mumbai?', 'How many centuries has Virat Kohli scored in his career?',
    'Who will win this match?', 'What is the capital of France?', 'What did the captain eat for breakfast?']) {
    const r = await ai.ask(q, snap);
    assert.equal(r.refused, true, q);
    assert.doesNotMatch(r.answer, /\d/, `no numbers in a refusal: ${q}`);
  }
  const empty = await ai.ask('who is the top scorer?', { empty: true });
  assert.match(empty.answer, /no recorded deliveries/i);
});

function withFakeLLM(reply, fn) {
  const real = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: reply } }] }) });
  const env = { GROQ_API_KEY: 'test-key' };
  return fn(env).finally(() => { global.fetch = real; });
}

test('a model reply with an invented number is discarded (commentary)', async () => {
  const ball = { label: '3.2', batter: 'A', bowler: 'B', batRuns: 4, extras: 0, extraType: null, wicket: false, wicketKind: null, dismissed: null };
  const score = { runs: 30, wickets: 1, overs: '3.2' };
  await withFakeLLM('A is on 87 not out after a glorious four!', async (env) => {
    const c = await ai.commentary(ball, score, { env });
    assert.equal(c.source, 'template');
    assert.doesNotMatch(c.text, /87/);
  });
  await withFakeLLM('Glorious four from A, 30/1 now.', async (env) => {
    const c = await ai.commentary(ball, score, { env });
    assert.equal(c.source, 'llm');
  });
});

test('a model answer with an invented number falls back to a refusal (ask)', async () => {
  await withFakeLLM('Kohli has made 71 centuries.', async (env) => {
    const r = await ai.ask('blah blah unknowable', snap, { env });
    assert.equal(r.refused, true);
  });
  await withFakeLLM('REFUSE', async (env) => {
    const r = await ai.ask('tell me about the pitch', snap, { env });
    assert.equal(r.refused, true);
  });
});

test('every ball gets deterministic commentary built from the ball data only', () => {
  const t = ai.templateCommentary({ batter: 'A', bowler: 'B', batRuns: 6, extras: 0, wicket: false }, { runs: 10, wickets: 0, overs: '1.0' });
  assert.match(t, /SIX/); assert.match(t, /10\/0/);
  const w = ai.templateCommentary({ batter: 'A', bowler: 'B', batRuns: 0, extras: 0, wicket: true, wicketKind: 'lbw', dismissed: 'A' }, null);
  assert.match(w, /WICKET/);
});

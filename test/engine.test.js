'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../src/engine');

test('bucketOf maps runs to the three buckets', () => {
  assert.equal(E.bucketOf(0), '0-5');
  assert.equal(E.bucketOf(5), '0-5');
  assert.equal(E.bucketOf(6), '6-10');
  assert.equal(E.bucketOf(10), '6-10');
  assert.equal(E.bucketOf(11), '11+');
  assert.equal(E.bucketOf(36), '11+');
});

test('predictionPoints: 10 exact, 3 for the next bucket, else 0', () => {
  assert.equal(E.predictionPoints('6-10', '6-10'), 10);
  assert.equal(E.predictionPoints('0-5', '6-10'), 3);
  assert.equal(E.predictionPoints('11+', '6-10'), 3);
  assert.equal(E.predictionPoints('6-10', '0-5'), 3);
  assert.equal(E.predictionPoints('0-5', '11+'), 0);
  assert.equal(E.predictionPoints('11+', '0-5'), 0);
});

test('overs are counted from legal balls only', () => {
  assert.equal(E.oversLabel(0), '0.0');
  assert.equal(E.oversLabel(6), '1.0');
  assert.equal(E.oversLabel(13), '2.1');
  assert.equal(E.runRate(30, 12), 15);
  assert.equal(E.runRate(7, 6), 7);
  assert.equal(E.runRate(10, 0), 0);
  assert.equal(E.runRate(10, 7), 8.57);
});

const D = (o) => ({ batRuns: 0, extras: 0, extraType: null, legal: true, wicket: false, wicketKind: null, ...o });

test('wides and no-balls add runs but are not legal balls', () => {
  const s = E.newInnings(1, 1, 5);
  E.applyDelivery(s, D({ legal: false, extras: 1, extraType: 'wide' }));
  E.applyDelivery(s, D({ legal: false, extras: 1, batRuns: 4, extraType: 'noball' }));
  assert.equal(s.runs, 6);
  assert.equal(s.legal, 0);
  assert.equal(E.oversLabel(s.legal), '0.0');
});

test('an over ends after six LEGAL balls and reports its runs', () => {
  const s = E.newInnings(1, 1, 5);
  E.applyDelivery(s, D({ legal: false, extras: 1, extraType: 'wide' }));
  let r;
  for (let i = 0; i < 6; i += 1) r = E.applyDelivery(s, D({ batRuns: 1 }));
  assert.equal(r.overEnded, true);
  assert.equal(r.overRunsFinal, 7);       // 1 wide + 6 singles
  assert.equal(s.over, 1);
  assert.equal(s.legalInOver, 0);
});

test('strike rotates on odd runs and at the end of the over', () => {
  const s = E.newInnings(1, 1, 5);
  assert.equal(s.striker, 0);
  E.applyDelivery(s, D({ batRuns: 1 }));
  assert.equal(s.striker, 1);
  E.applyDelivery(s, D({ batRuns: 2 }));
  assert.equal(s.striker, 1);
});

test('a wicket brings in the next batter; ten wickets end the innings', () => {
  const s = E.newInnings(1, 1, 20);
  let r;
  for (let i = 0; i < 10; i += 1) r = E.applyDelivery(s, D({ wicket: true, wicketKind: 'bowled' }));
  assert.equal(s.wickets, 10);
  assert.equal(s.complete, true);
  assert.equal(r.inningsEnded, true);
});

test('innings ends when overs are bowled, or the target is chased', () => {
  const a = E.newInnings(1, 1, 1);
  let r;
  for (let i = 0; i < 6; i += 1) r = E.applyDelivery(a, D({ batRuns: 1 }));
  assert.equal(r.inningsEnded, true);

  const b = E.newInnings(1, 2, 5, 7);
  E.applyDelivery(b, D({ batRuns: 6 }));
  assert.equal(b.complete, false);
  r = E.applyDelivery(b, D({ batRuns: 1 }));
  assert.equal(b.complete, true);
  assert.equal(r.inningsEnded, true);
});

test('generator is deterministic for a seed and only emits sane deliveries', () => {
  const run = (seed) => {
    const rng = E.mulberry32(seed); const s = E.newInnings(1, 1, 20); const out = [];
    while (!s.complete) { const d = E.generateDelivery(rng, s); E.applyDelivery(s, d); out.push(d); }
    return { out, s };
  };
  const a = run(42); const b = run(42);
  assert.deepEqual(a.out, b.out);
  for (const d of a.out) {
    assert.ok(d.batRuns >= 0 && d.batRuns <= 6);
    if (!d.legal) assert.ok(d.extras >= 1);
    if (d.wicket) assert.equal(d.legal, true);
  }
  assert.ok(a.s.legal <= 120 && a.s.wickets <= 10);
});

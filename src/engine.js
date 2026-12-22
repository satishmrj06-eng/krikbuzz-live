'use strict';
/**
 * Pure cricket logic: buckets, prediction points, innings state machine and a
 * ball generator. No I/O in this file so it is trivially unit-testable.
 *
 * Conventions
 *  - `over` is 0-indexed (over 0 is the first over; the first ball is "0.1").
 *  - A delivery's runs = bat runs + extras. Wides/no-balls are not legal balls.
 *  - Overs are shown from LEGAL balls only: 13 legal balls -> "2.1".
 */

const BUCKETS = ['0-5', '6-10', '11+'];
const BALLS_PER_OVER = 6;

function bucketOf(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

/** 10 for the right bucket, 3 for the adjacent ("next one"), else 0. */
function predictionPoints(predicted, actual) {
  if (predicted === actual) return 10;
  const d = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(actual));
  return d === 1 ? 3 : 0;
}

function oversLabel(legalBalls) {
  return `${Math.floor(legalBalls / BALLS_PER_OVER)}.${legalBalls % BALLS_PER_OVER}`;
}

function runRate(runs, legalBalls) {
  if (!legalBalls) return 0;
  return Math.round((runs / (legalBalls / BALLS_PER_OVER)) * 100) / 100;
}

const TEAM_A = {
  name: 'Mumbai Monsoons',
  short: 'MUM',
  players: ['Aarav Kulkarni', 'Vihaan Mehta', 'Kabir Nair', 'Ishaan Rao', 'Reyansh Iyer', 'Advait Joshi',
    'Dhruv Shetty', 'Yash Patil', 'Samar Khanna', 'Neel Bhatt', 'Om Gokhale'],
};
const TEAM_B = {
  name: 'Chennai Chargers',
  short: 'CHE',
  players: ['Ayaan Verma', 'Rudra Pillai', 'Veer Malhotra', 'Aryan Bose', 'Shaurya Menon', 'Krish Sethi',
    'Tanay Kapoor', 'Parth Dutta', 'Lakshya Chopra', 'Mihir Bajaj', 'Kunal Sinha'],
};

function battingTeam(innings) { return innings === 1 ? TEAM_A : TEAM_B; }
function bowlingTeam(innings) { return innings === 1 ? TEAM_B : TEAM_A; }

/** Fresh innings state. `target` is set for the chasing side (runs needed to win). */
function newInnings(game, innings, overs, target = null) {
  const bat = battingTeam(innings);
  const bowl = bowlingTeam(innings);
  return {
    game, innings, overs,
    batters: bat.players,
    bowlers: bowl.players.slice(-5),
    runs: 0, wickets: 0, legal: 0, deliveries: 0,
    over: 0, legalInOver: 0, overRuns: 0,
    striker: 0, nonStriker: 1, next: 2,
    target, complete: false,
  };
}

function currentBowler(s) { return s.bowlers[s.over % s.bowlers.length]; }
function currentBatter(s) { return s.batters[s.striker]; }

/**
 * Apply one delivery to the innings state (mutates). Returns what happened.
 * d = { batRuns, extras, extraType, legal, wicket, wicketKind }
 */
function applyDelivery(s, d) {
  const total = d.batRuns + d.extras;
  const overBefore = s.over;
  s.runs += total;
  s.overRuns += total;
  s.deliveries += 1;
  if (d.legal) { s.legal += 1; s.legalInOver += 1; }

  let dismissed = null;
  if (d.wicket) {
    s.wickets += 1;
    dismissed = s.batters[s.striker];
    if (s.wickets < 10) s.striker = s.next++;
  } else {
    const ranRuns = d.batRuns + (d.extraType === 'bye' || d.extraType === 'legbye' ? d.extras : 0);
    if (ranRuns % 2 === 1) [s.striker, s.nonStriker] = [s.nonStriker, s.striker];
  }

  let overEnded = false;
  let overRunsFinal = null;
  if (s.legalInOver === BALLS_PER_OVER) {
    overEnded = true;
    overRunsFinal = s.overRuns;
    [s.striker, s.nonStriker] = [s.nonStriker, s.striker];
    s.over += 1; s.legalInOver = 0; s.overRuns = 0;
  }

  const wasComplete = s.complete;
  if (s.wickets >= 10 || s.legal >= s.overs * BALLS_PER_OVER || (s.target != null && s.runs >= s.target)) {
    s.complete = true;
  }
  return {
    overEnded, overIndex: overBefore, overRunsFinal, dismissed,
    inningsEnded: s.complete && !wasComplete,
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickRuns(rng, aggression) {
  const r = rng();
  // 0, 1, 2, 3, 4, 6  (aggression nudges mass from dots/singles toward boundaries)
  const t = [0.38 - aggression, 0.68 - aggression, 0.77 - aggression, 0.78 - aggression, 0.92 - aggression / 2, 1];
  const v = [0, 1, 2, 3, 4, 6];
  for (let i = 0; i < t.length; i++) if (r < t[i]) return v[i];
  return 1;
}

/** Generate the next delivery for the current innings state. */
function generateDelivery(rng, s) {
  const death = s.over >= s.overs - 1 ? 0.04 : 0;
  const d = { batRuns: 0, extras: 0, extraType: null, legal: true, wicket: false, wicketKind: null };
  const p = rng();
  if (p < 0.03) {
    d.legal = false; d.extraType = 'wide'; d.extras = 1;
  } else if (p < 0.045) {
    d.legal = false; d.extraType = 'noball'; d.extras = 1; d.batRuns = pickRuns(rng, death);
  } else if (p < 0.065) {
    d.extraType = rng() < 0.5 ? 'bye' : 'legbye'; d.extras = 1;
  } else if (rng() < 0.05 + death) {
    d.wicket = true;
    const k = rng();
    d.wicketKind = k < 0.35 ? 'bowled' : k < 0.75 ? 'caught' : k < 0.9 ? 'lbw' : 'run out';
  } else {
    d.batRuns = pickRuns(rng, death);
  }
  return d;
}

module.exports = {
  BUCKETS, BALLS_PER_OVER, TEAM_A, TEAM_B,
  bucketOf, predictionPoints, oversLabel, runRate,
  battingTeam, bowlingTeam, newInnings, currentBowler, currentBatter,
  applyDelivery, generateDelivery, mulberry32,
};

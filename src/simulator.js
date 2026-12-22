'use strict';
/**
 * Ball simulator. Drives the always-live `demo` match (loops forever) and any match an admin
 * starts through POST /api/matches/:id/simulate.
 *
 * The in-memory innings state is rebuilt from the stored balls whenever it is missing or stale
 * (restart, or another instance bowled), so the database is the single source of truth.
 */
const E = require('./engine');
const { ballJson } = require('./store');

class Simulator {
  constructor({ store, bus, ai, intervalMs = 2500, keepGames = 50, log = console }) {
    Object.assign(this, { store, bus, ai, intervalMs, keepGames, log });
    this.states = new Map(); // matchId -> { s, seq }
    this.timers = new Map();
    this.rng = E.mulberry32((Date.now() ^ 0x9e3779b9) >>> 0);
    this.stopped = false;
  }

  // -- state -----------------------------------------------------------------
  _apply(s, row) {
    return E.applyDelivery(s, {
      batRuns: row.bat_runs, extras: row.extras, extraType: row.extra_type,
      legal: !!row.legal, wicket: !!row.wicket, wicketKind: row.wicket_kind,
    });
  }

  rehydrate(matchId) {
    const m = this.store.getMatch(matchId);
    const last = this.store.lastBall(matchId);
    let s;
    if (!last) {
      s = E.newInnings(1, 1, m.overs);
    } else {
      const rows = this.store.gameRows(matchId, last.game);
      s = E.newInnings(last.game, 1, m.overs);
      for (const r of rows.filter((x) => x.innings === 1)) this._apply(s, r);
      if (s.complete) {
        s = E.newInnings(last.game, 2, m.overs, s.runs + 1);
        for (const r of rows.filter((x) => x.innings === 2)) this._apply(s, r);
      }
    }
    const st = { s, seq: this.store.maxSeq(matchId) };
    this.states.set(matchId, st);
    return st;
  }

  _state(matchId) {
    const st = this.states.get(matchId);
    if (!st || st.seq !== this.store.maxSeq(matchId)) return this.rehydrate(matchId);
    return st;
  }

  // -- one delivery ------------------------------------------------------------
  /** Bowl exactly one ball for the match. Synchronous; returns the broadcast message (or null if finished). */
  bowl(matchId) {
    const m = this.store.getMatch(matchId);
    if (!m || m.status === 'completed') return null;
    let st = this._state(matchId);

    // previous innings finished -> move on (2nd innings, or the next game for looping matches)
    if (st.s.complete) {
      if (st.s.innings === 1) {
        st.s = E.newInnings(st.s.game, 2, m.overs, st.s.runs + 1);
      } else if (m.mode === 'loop') {
        const next = st.s.game + 1;
        st.s = E.newInnings(next, 1, m.overs);
        this.store.pruneOldGames(matchId, this.keepGames, next);
      } else {
        this.store.setMatchStatus(matchId, 'completed');
        this.bus.publish({ type: 'state', matchId, status: 'completed' });
        return null;
      }
    }
    const s = st.s;

    const d = E.generateDelivery(this.rng, s);
    const row = {
      match_id: matchId, game: s.game, innings: s.innings,
      over: s.over + 1,                                   // 1-based over number
      ball_in_over: d.legal ? s.legalInOver + 1 : s.legalInOver,
      legal: d.legal ? 1 : 0,
      batter: E.currentBatter(s), bowler: E.currentBowler(s),
      bat_runs: d.batRuns, extras: d.extras, extra_type: d.extraType,
      wicket: d.wicket ? 1 : 0, wicket_kind: d.wicketKind,
      dismissed: d.wicket ? E.currentBatter(s) : null,
      ts: Date.now(),
    };
    const saved = this.store.insertBall(row);           // durable BEFORE anyone hears about it
    const res = E.applyDelivery(s, d);
    st.seq = saved.seq;

    // predictions: the over that just finished (or the partial last over of an innings) is scored
    let overResult = null;
    if (res.overEnded || res.inningsEnded) {
      overResult = this.store.scoreOver(matchId, s.game, s.innings, saved.over);
    }
    if (res.inningsEnded) this.store.voidUnscored(matchId, s.game, s.innings);

    const state = this.store.matchState(matchId);
    const msg = this.store.annotate(matchId, saved.seq, {
      score: state.score, nextOver: state.nextOver, currentOver: state.currentOver, result: state.result,
    }) || { ...ballJson(saved), score: state.score, nextOver: state.nextOver, currentOver: state.currentOver, result: state.result };

    this.bus.publish(msg);                              // 1) the ball goes out first, uncommented
    if (overResult) this.bus.publish({ type: 'over', matchId, innings: s.innings, over: saved.over, runs: overResult.runs, bucket: overResult.bucket });
    if (overResult) this.bus.publish({ type: 'leaderboard', matchId, leaderboard: this.store.leaderboard(matchId, 20) });
    if (res.inningsEnded) this._afterInnings(matchId, s.game, s.innings, state.result);

    this._commentate(matchId, msg);                     // 2) commentary follows asynchronously
    return msg;
  }

  _commentate(matchId, ball) {
    // fire-and-forget: LLM latency or failure can never delay or break the live feed
    this.ai.commentary(ball, ball.score).then(({ text, source }) => {
      this.store.setCommentary(matchId, ball.seq, text, source);
      this.bus.publish({ type: 'commentary', matchId, seq: ball.seq, text, source });
    }).catch((e) => this.log.error('[commentary]', e.message));
  }

  _afterInnings(matchId, game, innings, result) {
    if (innings === 2) {
      if (result) this.bus.publish({ type: 'result', matchId, game, result });
      const m = this.store.getMatch(matchId);
      if (m.mode !== 'loop') {
        this.store.setMatchStatus(matchId, 'completed');
        this.bus.publish({ type: 'state', matchId, status: 'completed' });
      }
    }
    // G2: AI innings summary with 3 highlights (async, never blocks)
    (async () => {
      const card = this.store.scorecard(matchId, game).find((c) => c.innings === innings);
      if (!card) return;
      const out = await this.ai.inningsSummary(card);
      this.store.saveSummary(matchId, game, innings, out.summary, out.highlights, out.source);
      this.bus.publish({ type: 'summary', matchId, game, innings, summary: out.summary, highlights: out.highlights, source: out.source });
    })().catch((e) => this.log.error('[summary]', e.message));
  }

  // -- scheduling ----------------------------------------------------------------
  start(matchId) {
    if (this.timers.has(matchId) || this.stopped) return;
    const tick = async () => {
      if (this.stopped) return;
      const t0 = Date.now();
      try {
        if (await this.bus.isLeader(matchId)) this.bowl(matchId);
      } catch (e) {
        this.log.error('[sim]', e);
      }
      const m = this.store.getMatch(matchId);
      if (m && m.status === 'completed') { this.timers.delete(matchId); return; }
      // fixed-rate scheduling: don't drift, never let two ticks overlap
      const wait = Math.max(0, this.intervalMs - (Date.now() - t0));
      this.timers.set(matchId, setTimeout(tick, wait));
    };
    this.timers.set(matchId, setTimeout(tick, 50));
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}

module.exports = { Simulator };

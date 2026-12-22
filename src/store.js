'use strict';
/**
 * Data access + derived views (scoreboard, scorecard, leaderboard, ask snapshot).
 * The scoreboard is ALWAYS computed from stored balls, never from in-memory counters,
 * so it is correct to the ball even after a restart or on a second instance.
 */
const { BUCKETS, oversLabel, runRate, battingTeam, bucketOf, predictionPoints } = require('./engine');

const RING_SIZE = 600;

function ballJson(r) {
  return {
    type: 'ball',
    matchId: r.match_id,
    seq: r.seq,
    game: r.game,
    innings: r.innings,
    over: r.over,
    ballInOver: r.ball_in_over,
    label: `${r.over - 1}.${r.ball_in_over}`,
    legal: !!r.legal,
    batter: r.batter,
    bowler: r.bowler,
    batRuns: r.bat_runs,
    extras: r.extras,
    extraType: r.extra_type,
    runs: r.bat_runs + r.extras,
    wicket: !!r.wicket,
    wicketKind: r.wicket_kind,
    dismissed: r.dismissed,
    commentary: r.commentary,
    commentarySource: r.commentary_src,
    ts: r.ts,
  };
}

class Store {
  constructor(db) {
    this.db = db;
    this.ring = new Map(); // matchId -> ball json[] (latest RING_SIZE)
    this.q = {
      match: db.prepare('SELECT * FROM matches WHERE id = ?'),
      matches: db.prepare('SELECT * FROM matches ORDER BY (id = \'demo\') DESC, created_at DESC'),
      lastBall: db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT 1'),
      maxSeq: db.prepare('SELECT COALESCE(MAX(seq),0) AS s FROM balls WHERE match_id = ?'),
      minSeq: db.prepare('SELECT COALESCE(MIN(seq),0) AS s FROM balls WHERE match_id = ?'),
      ballsSince: db.prepare('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'),
      ballAt: db.prepare('SELECT * FROM balls WHERE match_id = ? AND seq = ?'),
      gameBalls: db.prepare('SELECT * FROM balls WHERE match_id = ? AND game = ? ORDER BY seq ASC'),
      insertBall: db.prepare(`INSERT INTO balls (match_id, seq, game, innings, over, ball_in_over, legal, batter, bowler,
        bat_runs, extras, extra_type, wicket, wicket_kind, dismissed, commentary, commentary_src, ts)
        VALUES (@match_id, @seq, @game, @innings, @over, @ball_in_over, @legal, @batter, @bowler,
        @bat_runs, @extras, @extra_type, @wicket, @wicket_kind, @dismissed, NULL, NULL, @ts)`),
      setCommentary: db.prepare('UPDATE balls SET commentary = ?, commentary_src = ? WHERE match_id = ? AND seq = ?'),
      agg: db.prepare(`SELECT innings, SUM(bat_runs + extras) AS runs, SUM(wicket) AS wickets, SUM(legal) AS legal,
        COUNT(*) AS n FROM balls WHERE match_id = ? AND game = ? GROUP BY innings ORDER BY innings`),
      overRuns: db.prepare(`SELECT COALESCE(SUM(bat_runs + extras),0) AS runs, COUNT(*) AS n FROM balls
        WHERE match_id = ? AND game = ? AND innings = ? AND over = ?`),
      pruneBalls: db.prepare('DELETE FROM balls WHERE match_id = ? AND game <= ?'),
    };
  }

  // ---- matches ----------------------------------------------------------
  getMatch(id) { return this.q.match.get(id); }
  listMatches() { return this.q.matches.all(); }
  upsertMatch(m) {
    this.db.prepare(`INSERT OR IGNORE INTO matches (id,title,team_a,team_b,overs,status,mode,created_at)
      VALUES (@id,@title,@team_a,@team_b,@overs,@status,@mode,@created_at)`).run(m);
  }
  setMatchStatus(id, status) { this.db.prepare('UPDATE matches SET status = ? WHERE id = ?').run(status, id); }

  // ---- balls ------------------------------------------------------------
  maxSeq(matchId) { return this.q.maxSeq.get(matchId).s; }
  oldestSeq(matchId) { return this.q.minSeq.get(matchId).s; }
  lastBall(matchId) { return this.q.lastBall.get(matchId); }

  insertBall(row) {
    const tx = this.db.transaction((r) => {
      const seq = this.q.maxSeq.get(r.match_id).s + 1;
      const full = { ...r, seq };
      this.q.insertBall.run(full);
      return this.q.ballAt.get(r.match_id, seq);
    });
    const saved = tx.immediate(row);
    this._ringPush(saved.match_id, ballJson(saved));
    return saved;
  }

  _ringPush(matchId, b) {
    let r = this.ring.get(matchId);
    if (!r) { r = []; this.ring.set(matchId, r); }
    r.push(b);
    if (r.length > RING_SIZE) r.splice(0, r.length - RING_SIZE);
  }

  /** Attach live context (scoreboard etc.) to the cached ball so replays carry it too. */
  annotate(matchId, seq, extra) {
    const r = this.ring.get(matchId);
    const b = r && r.find((x) => x.seq === seq);
    if (b) Object.assign(b, extra);
    return b;
  }

  /** Cache a ball produced by another instance (Redis fan-out) so replays are served from memory. */
  ringIngest(matchId, ball) {
    const r = this.ring.get(matchId);
    if (r && r.length && r[r.length - 1].seq >= ball.seq) return;
    this._ringPush(matchId, ball);
  }

  gameRows(matchId, game) { return this.q.gameBalls.all(matchId, game); }

  setCommentary(matchId, seq, text, source) {
    this.q.setCommentary.run(text, source, matchId, seq);
    const r = this.ring.get(matchId);
    if (r) {
      const b = r.find((x) => x.seq === seq);
      if (b) { b.commentary = text; b.commentarySource = source; }
    }
  }

  /** Every ball with seq > since, in order. Served from the in-memory ring when it covers the range. */
  ballsSince(matchId, since, limit = 20000) {
    const ring = this.ring.get(matchId);
    if (ring && ring.length && ring[0].seq <= since + 1) {
      const out = [];
      for (const b of ring) if (b.seq > since) out.push(b);
      return out.slice(0, limit);
    }
    return this.q.ballsSince.all(matchId, since, limit).map(ballJson);
  }

  pruneOldGames(matchId, keepGames, currentGame) {
    const cutoff = currentGame - keepGames;
    if (cutoff > 0) {
      this.q.pruneBalls.run(matchId, cutoff);
      const r = this.ring.get(matchId);
      if (r) this.ring.set(matchId, r.filter((b) => b.game > cutoff));
    }
  }

  // ---- scoreboard / state ----------------------------------------------
  scoreboards(matchId, game, overs) {
    const rows = this.q.agg.all(matchId, game);
    const out = [];
    for (const r of rows) {
      const first = out[0];
      const target = r.innings === 2 && first ? first.runs + 1 : null;
      const complete = r.wickets >= 10 || r.legal >= overs * 6 || (target != null && r.runs >= target);
      out.push({
        game, innings: r.innings,
        battingTeam: battingTeam(r.innings).name,
        runs: r.runs, wickets: r.wickets, legalBalls: r.legal, deliveries: r.n,
        overs: oversLabel(r.legal), runRate: runRate(r.runs, r.legal),
        target, complete,
      });
    }
    return out;
  }

  /** Scoreboard of the innings the given ball belongs to (used in every live ball message). */
  scoreAfter(matchId, ballRow, overs) {
    const all = this.scoreboards(matchId, ballRow.game, overs);
    return all.find((s) => s.innings === ballRow.innings) || null;
  }

  matchState(matchId) {
    const m = this.getMatch(matchId);
    if (!m) return null;
    const last = this.lastBall(matchId);
    const base = {
      id: m.id, title: m.title, teamA: m.team_a, teamB: m.team_b, status: m.status,
      oversPerInnings: m.overs, lastSeq: this.maxSeq(matchId), oldestSeq: this.oldestSeq(matchId),
    };
    if (!last) {
      return { ...base, game: 1, currentInnings: 1, score: null, innings: [], nextOver: { game: 1, innings: 1, over: 1 }, currentOver: null, result: null };
    }
    const game = last.game;
    const sbs = this.scoreboards(matchId, game, m.overs);
    const cur = sbs.find((s) => s.innings === last.innings);
    let nextOver;
    if (!cur.complete) nextOver = { game, innings: last.innings, over: last.over + 1 };  // overs are 1-based
    else if (last.innings === 1) nextOver = { game, innings: 2, over: 1 };
    else nextOver = m.status === 'completed' ? null : { game: game + 1, innings: 1, over: 1 };
    if (nextOver && nextOver.over > m.overs) {
      // the last over of the innings is running: the next open over is the following innings' first
      nextOver = nextOver.innings === 1 ? { game, innings: 2, over: 1 }
        : (m.status === 'completed' ? null : { game: game + 1, innings: 1, over: 1 });
    }
    let currentOver = null;
    if (!cur.complete) {
      const overDone = last.legal && last.ball_in_over === 6;
      if (!overDone) {
        const o = this.q.overRuns.get(matchId, game, last.innings, last.over);
        currentOver = { innings: last.innings, over: last.over, runs: o.runs, deliveries: o.n };
      }
    }
    return {
      ...base, game, currentInnings: last.innings, score: cur, innings: sbs, nextOver, currentOver,
      result: this.resultText(sbs),
    };
  }

  resultText(sbs) {
    if (sbs.length < 2 || !sbs[1].complete) return null;
    const [a, b] = sbs;
    if (b.runs >= b.target) return `${b.battingTeam} won by ${10 - b.wickets} wickets`;
    if (b.runs === a.runs) return 'Match tied';
    return `${a.battingTeam} won by ${a.runs - b.runs} runs`;
  }

  /**
   * An over is open for predictions only while it has NOT started: it must be at or after
   * `nextOver`, inside the innings length. Returns the game the prediction belongs to.
   */
  isOverOpen(state, innings, over, overs) {
    if (!Number.isInteger(over) || over < 1 || over > overs || ![1, 2].includes(innings)) return { ok: false, reason: 'invalid_over' };
    const n = state.nextOver;
    if (!n) return { ok: false, reason: 'match_completed' };
    if (innings === n.innings && over >= n.over) return { ok: true, game: n.game };
    if (n.innings === 1 && innings === 2) return { ok: true, game: n.game }; // later innings of the same game
    return { ok: false, reason: 'locked' };
  }

  // ---- predictions / leaderboard ---------------------------------------
  scoreOver(matchId, game, innings, over) {
    const { runs } = this.q.overRuns.get(matchId, game, innings, over);
    const actual = bucketOf(runs);
    const pending = this.db.prepare(`SELECT id, bucket FROM predictions WHERE match_id = ? AND game = ? AND innings = ?
      AND over = ? AND scored = 0`).all(matchId, game, innings, over);
    const upd = this.db.prepare('UPDATE predictions SET points = ?, scored = 1 WHERE id = ?');
    const tx = this.db.transaction(() => { for (const p of pending) upd.run(predictionPoints(p.bucket, actual), p.id); });
    tx();
    return { runs, bucket: actual, scored: pending.length };
  }

  voidUnscored(matchId, game, innings) {
    this.db.prepare('UPDATE predictions SET scored = 1, points = 0 WHERE match_id = ? AND game = ? AND innings = ? AND scored = 0')
      .run(matchId, game, innings);
  }

  leaderboard(matchId, limit = 50) {
    const rows = this.db.prepare(`SELECT u.id AS userId, u.name AS name,
        COALESCE(SUM(CASE WHEN p.scored = 1 THEN p.points ELSE 0 END),0) AS points,
        COALESCE(SUM(CASE WHEN p.scored = 1 AND p.points = 10 THEN 1 ELSE 0 END),0) AS correct,
        COUNT(*) AS predictions
      FROM predictions p JOIN users u ON u.id = p.user_id WHERE p.match_id = ?
      GROUP BY u.id ORDER BY points DESC, correct DESC, u.id ASC LIMIT ?`).all(matchId, limit);
    let rank = 0; let prev = null;
    return rows.map((r, i) => {
      if (r.points !== prev) { rank = i + 1; prev = r.points; }
      return { rank, ...r };
    });
  }

  myPredictions(matchId, userId, limit = 30) {
    return this.db.prepare(`SELECT game, innings, over, bucket, points, scored, created_at AS createdAt FROM predictions
      WHERE match_id = ? AND user_id = ? ORDER BY id DESC LIMIT ?`).all(matchId, userId, limit);
  }

  // ---- chat --------------------------------------------------------------
  recentChat(matchId, limit = 50, beforeId = null) {
    const rows = beforeId
      ? this.db.prepare('SELECT id, name, text, ts, user_id AS userId FROM chat WHERE match_id = ? AND id < ? ORDER BY id DESC LIMIT ?').all(matchId, beforeId, limit)
      : this.db.prepare('SELECT id, name, text, ts, user_id AS userId FROM chat WHERE match_id = ? ORDER BY id DESC LIMIT ?').all(matchId, limit);
    return rows.reverse();
  }

  // ---- scorecard + ask snapshot ------------------------------------------
  scorecard(matchId, game) {
    const m = this.getMatch(matchId);
    const balls = this.q.gameBalls.all(matchId, game);
    const innings = {};
    for (const b of balls) {
      const inn = (innings[b.innings] = innings[b.innings] || { batters: new Map(), bowlers: new Map(), extras: { wide: 0, noball: 0, bye: 0, legbye: 0 }, overs: new Map() });
      // batter
      const bt = inn.batters.get(b.batter) || { name: b.batter, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, dismissal: null };
      bt.runs += b.bat_runs;
      if (b.extra_type !== 'wide') bt.balls += 1;
      if (b.bat_runs === 4) bt.fours += 1;
      if (b.bat_runs === 6) bt.sixes += 1;
      inn.batters.set(b.batter, bt);
      if (b.wicket && b.dismissed) {
        const dm = inn.batters.get(b.dismissed) || { name: b.dismissed, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, dismissal: null };
        dm.out = true; dm.dismissal = b.wicket_kind === 'run out' ? 'run out' : `${b.wicket_kind} b ${b.bowler}`;
        inn.batters.set(b.dismissed, dm);
      }
      // bowler
      const bw = inn.bowlers.get(b.bowler) || { name: b.bowler, legalBalls: 0, runs: 0, wickets: 0 };
      if (b.legal) bw.legalBalls += 1;
      bw.runs += b.bat_runs + (b.extra_type === 'wide' || b.extra_type === 'noball' ? b.extras : 0);
      if (b.wicket && b.wicket_kind !== 'run out') bw.wickets += 1;
      inn.bowlers.set(b.bowler, bw);
      if (b.extra_type) inn.extras[b.extra_type] += b.extras;
      const ov = inn.overs.get(b.over) || 0;
      inn.overs.set(b.over, ov + b.bat_runs + b.extras);
    }
    const sbs = this.scoreboards(matchId, game, m.overs);
    const out = [];
    for (const sb of sbs) {
      const inn = innings[sb.innings];
      out.push({
        ...sb,
        batters: [...inn.batters.values()],
        bowlers: [...inn.bowlers.values()].map((b) => ({ ...b, overs: oversLabel(b.legalBalls) })),
        extras: { ...inn.extras, total: Object.values(inn.extras).reduce((a, c) => a + c, 0) },
        overRuns: [...inn.overs.entries()].map(([over, runs]) => ({ over, runs })),
      });
    }
    return out;
  }

  /** Everything "Ask the match" is allowed to know. Numbers in answers must come from here. */
  askSnapshot(matchId) {
    const m = this.getMatch(matchId);
    const st = this.matchState(matchId);
    if (!st || !st.lastSeq) return { empty: true, match: m && { id: m.id, title: m.title } };
    const card = this.scorecard(matchId, st.game);
    const last = this.lastBall(matchId);
    const lastWicket = this.db.prepare('SELECT * FROM balls WHERE match_id = ? AND game = ? AND wicket = 1 ORDER BY seq DESC LIMIT 1').get(matchId, st.game);
    const snap = {
      match: { id: m.id, title: m.title, teamA: m.team_a, teamB: m.team_b, oversPerInnings: m.overs, game: st.game },
      status: st.status,
      result: st.result,
      innings: card.map((c) => {
        const ballsLeft = m.overs * 6 - c.legalBalls;
        const need = c.target != null ? Math.max(c.target - c.runs, 0) : null;
        const boundaries = c.batters.reduce((a, b) => ({ fours: a.fours + b.fours, sixes: a.sixes + b.sixes }), { fours: 0, sixes: 0 });
        const bestOver = c.overRuns.reduce((a, o) => (!a || o.runs > a.runs ? o : a), null);
        return {
          innings: c.innings, battingTeam: c.battingTeam, runs: c.runs, wickets: c.wickets, overs: c.overs,
          runRate: c.runRate, target: c.target, complete: c.complete,
          runsNeeded: c.target != null && !c.complete ? need : null,
          ballsRemaining: c.target != null && !c.complete ? ballsLeft : null,
          requiredRunRate: c.target != null && !c.complete && ballsLeft > 0 ? Math.round((need / (ballsLeft / 6)) * 100) / 100 : null,
          fours: boundaries.fours, sixes: boundaries.sixes, extras: c.extras,
          bestOver: bestOver ? { over: bestOver.over, runs: bestOver.runs } : null,
          batters: c.batters.map((b) => ({ ...b })),
          bowlers: c.bowlers,
        };
      }),
      currentInnings: st.currentInnings,
      lastBall: last ? { ...ballJson(last), commentary: undefined } : null,
      lastWicket: lastWicket ? { label: `${lastWicket.over - 1}.${lastWicket.ball_in_over}`, innings: lastWicket.innings, batter: lastWicket.dismissed, kind: lastWicket.wicket_kind, bowler: lastWicket.bowler } : null,
      currentOver: st.currentOver,
    };
    return snap;
  }

  // ---- summaries -----------------------------------------------------------
  saveSummary(matchId, game, innings, summary, highlights, source) {
    this.db.prepare(`INSERT OR REPLACE INTO summaries (match_id,game,innings,summary,highlights,source,ts)
      VALUES (?,?,?,?,?,?,?)`).run(matchId, game, innings, summary, JSON.stringify(highlights), source, Date.now());
  }
  getSummaries(matchId, limit = 4) {
    return this.db.prepare('SELECT game, innings, summary, highlights, source, ts FROM summaries WHERE match_id = ? ORDER BY game DESC, innings DESC LIMIT ?')
      .all(matchId, limit).map((r) => ({ ...r, highlights: JSON.parse(r.highlights) }));
  }
}

module.exports = { Store, ballJson, BUCKETS };

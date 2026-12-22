'use strict';
const path = require('path');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { BUCKETS } = require('./engine');
const { localModeration } = require('./ai');

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const CHAT_LIMIT = 5;            // messages ...
const CHAT_WINDOW_MS = 10_000;   // ... per 10 seconds
const CHAT_ATTEMPTS = 30;        // abuse guard on attempts (protects the moderation LLM budget)

class HttpError extends Error {
  constructor(status, code, message, extra = {}) { super(message || code); this.status = status; this.code = code; this.extra = extra; }
}
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Tiny in-memory sliding-window limiter (login brute force, ask spam). */
function makeLimiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) { hits.set(key, arr); return Math.ceil((windowMs - (now - arr[0])) / 1000); }
    arr.push(now); hits.set(key, arr);
    if (hits.size > 10000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k);
    return 0;
  };
}

function createApp({ store, bus, ai, sim, hub, config }) {
  const db = store.db;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.set({
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
    });
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use(express.json({ limit: '10kb' }));

  // ---- auth helpers ----------------------------------------------------------
  const sign = (u) => jwt.sign({ sub: u.id, role: u.role, name: u.name }, config.jwtSecret, { expiresIn: '7d' });
  const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });
  const getUser = db.prepare('SELECT * FROM users WHERE id = ?');

  function authenticate(req) {
    const h = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(h);
    if (!m) return null;
    try {
      const p = jwt.verify(m[1], config.jwtSecret, { algorithms: ['HS256'] });
      // role is re-read from the database so a revoked/demoted account loses access immediately
      const u = getUser.get(p.sub);
      return u || null;
    } catch { return null; }
  }
  const optionalAuth = (req, res, next) => { req.user = authenticate(req); next(); };
  const requireAuth = (req, res, next) => {
    req.user = authenticate(req);
    if (!req.user) return next(new HttpError(401, 'unauthorized', 'Missing or invalid bearer token'));
    next();
  };
  const requireRole = (role) => (req, res, next) => {
    if (!req.user) return next(new HttpError(401, 'unauthorized', 'Missing or invalid bearer token'));
    if (req.user.role !== role) return next(new HttpError(403, 'forbidden', `Requires ${role} role`));
    next();
  };

  const loginLimiter = makeLimiter(10, 60_000);
  const askLimiter = makeLimiter(12, 60_000);

  // ---- health ------------------------------------------------------------------
  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/api/metrics', (req, res) => res.json({
    instance: bus.instanceId, bus: bus.mode, wsClients: hub ? hub.clients : 0, wsSent: hub ? hub.sent : 0,
    llm: ai.activeProvider() ? ai.activeProvider().name : 'none (deterministic fallbacks)',
    uptimeSec: Math.round(process.uptime()),
  }));

  // ---- auth --------------------------------------------------------------------
  app.post('/api/auth/signup', wrap(async (req, res) => {
    const { email, password } = req.body || {};
    let { name } = req.body || {};
    if (typeof email !== 'string' || !EMAIL_RE.test(email.trim())) throw new HttpError(400, 'invalid_email', 'A valid email is required');
    if (typeof password !== 'string' || password.length < 6 || password.length > 72) throw new HttpError(400, 'invalid_password', 'Password must be 6-72 characters');
    const em = email.trim().toLowerCase();
    name = typeof name === 'string' && name.trim() ? name.trim().replace(/\s+/g, ' ') : em.split('@')[0];
    if (name.length > 40) throw new HttpError(400, 'invalid_name', 'Name must be at most 40 characters');
    if (!localModeration(name).allowed) throw new HttpError(422, 'name_blocked', 'That display name is not allowed');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(em)) throw new HttpError(409, 'email_taken', 'An account with this email already exists');
    const hash = await bcrypt.hash(password, config.bcryptCost);
    let info;
    try {
      // role is ALWAYS fan on signup; any "role" in the body is ignored. Admins are seeded server-side.
      info = db.prepare('INSERT INTO users (email, name, pass_hash, role, created_at) VALUES (?,?,?,?,?)').run(em, name, hash, 'fan', Date.now());
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'email_taken', 'An account with this email already exists');
      throw e;
    }
    const user = getUser.get(info.lastInsertRowid);
    res.status(201).json({ token: sign(user), user: publicUser(user) });
  }));

  app.post('/api/auth/login', wrap(async (req, res) => {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string') throw new HttpError(400, 'invalid_request', 'email and password are required');
    const wait = loginLimiter(`${req.ip}|${email.toLowerCase()}`);
    if (wait) { res.set('retry-after', String(wait)); throw new HttpError(429, 'too_many_attempts', 'Too many login attempts, slow down'); }
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase());
    // constant-ish time: always run a bcrypt compare
    const ok = await bcrypt.compare(password, u ? u.pass_hash : config.dummyHash);
    if (!u || !ok) throw new HttpError(401, 'invalid_credentials', 'Incorrect email or password');
    res.json({ token: sign(u), user: publicUser(u) });
  }));

  app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

  // ---- matches -----------------------------------------------------------------
  const loadMatch = (req) => {
    const m = store.getMatch(req.params.id);
    if (!m) throw new HttpError(404, 'match_not_found', 'No such match');
    return m;
  };

  app.get('/api/matches', (req, res) => {
    res.json({ matches: store.listMatches().map((m) => store.matchState(m.id)) });
  });
  app.get('/api/matches/:id', (req, res) => { loadMatch(req); res.json(store.matchState(req.params.id)); });

  app.get('/api/matches/:id/balls', (req, res) => {
    loadMatch(req);
    const raw = req.query.since;
    const since = raw === undefined || raw === '' ? 0 : Number(raw);
    if (!Number.isInteger(since) || since < 0) throw new HttpError(400, 'invalid_since', 'since must be a non-negative integer');
    let limit = req.query.limit === undefined ? 20000 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1) throw new HttpError(400, 'invalid_limit', 'limit must be a positive integer');
    limit = Math.min(limit, 20000);
    const balls = store.ballsSince(req.params.id, since, limit);
    res.json({ balls, lastSeq: store.maxSeq(req.params.id) });
  });

  app.get('/api/matches/:id/scorecard', (req, res) => {
    loadMatch(req);
    const st = store.matchState(req.params.id);
    res.json({ matchId: req.params.id, game: st.game, result: st.result, innings: st.lastSeq ? store.scorecard(req.params.id, st.game) : [] });
  });

  app.get('/api/matches/:id/summaries', (req, res) => { loadMatch(req); res.json({ summaries: store.getSummaries(req.params.id) }); });

  // ---- predictions ---------------------------------------------------------------
  app.post('/api/matches/:id/predictions', requireAuth, (req, res) => {
    const m = loadMatch(req);
    const b = req.body || {};
    const innings = Number(b.innings); const over = Number(b.over);
    if (!Number.isInteger(innings) || ![1, 2].includes(innings)) throw new HttpError(400, 'invalid_innings', 'innings must be 1 or 2');
    if (!Number.isInteger(over) || over < 1 || over > m.overs) throw new HttpError(400, 'invalid_over', `over must be an integer from 1 to ${m.overs}`);
    if (!BUCKETS.includes(b.bucket)) throw new HttpError(400, 'invalid_bucket', `bucket must be one of ${BUCKETS.join(', ')}`);

    // check + insert atomically so a ball arriving from another instance can't slip in between
    const tx = db.transaction(() => {
      const st = store.matchState(m.id);
      const open = store.isOverOpen(st, innings, over, m.overs);
      if (!open.ok) {
        if (open.reason === 'locked') throw new HttpError(409, 'over_locked', 'That over has already started - predictions are locked');
        if (open.reason === 'match_completed') throw new HttpError(409, 'match_completed', 'The match is over');
        throw new HttpError(400, open.reason, 'Invalid over');
      }
      try {
        db.prepare('INSERT INTO predictions (match_id, user_id, game, innings, over, bucket, created_at) VALUES (?,?,?,?,?,?,?)')
          .run(m.id, req.user.id, open.game, innings, over, b.bucket, Date.now());
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'already_predicted', 'You already predicted this over');
        throw e;
      }
      return { game: open.game };
    });
    const { game } = tx.immediate();
    res.status(201).json({ prediction: { matchId: m.id, game, innings, over, bucket: b.bucket, points: 0, scored: false } });
  });

  app.get('/api/matches/:id/predictions/mine', requireAuth, (req, res) => {
    loadMatch(req);
    res.json({ predictions: store.myPredictions(req.params.id, req.user.id).map((p) => ({ ...p, scored: !!p.scored })) });
  });

  app.get('/api/matches/:id/leaderboard', (req, res) => {
    loadMatch(req);
    res.json({ leaderboard: store.leaderboard(req.params.id, 50) });
  });

  // ---- chat --------------------------------------------------------------------
  app.get('/api/matches/:id/chat', (req, res) => {
    loadMatch(req);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
    const before = parseInt(req.query.before, 10) || null;
    res.json({ messages: store.recentChat(req.params.id, limit, before) });
  });

  app.post('/api/matches/:id/chat', requireAuth, wrap(async (req, res) => {
    const m = loadMatch(req);
    let text = (req.body || {}).text;
    if (typeof text !== 'string') throw new HttpError(400, 'invalid_text', 'text is required');
    text = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 280) throw new HttpError(400, 'invalid_text', 'text must be 1-280 characters');

    const countRecent = db.prepare('SELECT COUNT(*) AS n, MIN(ts) AS first FROM chat WHERE user_id = ? AND ts > ?');
    const tooFast = () => {
      const r = countRecent.get(req.user.id, Date.now() - CHAT_WINDOW_MS);
      if (r.n >= CHAT_LIMIT) {
        const retry = Math.max(1, Math.ceil((r.first + CHAT_WINDOW_MS - Date.now()) / 1000));
        res.set('retry-after', String(retry));
        return new HttpError(429, 'rate_limited', `Max ${CHAT_LIMIT} messages per ${CHAT_WINDOW_MS / 1000} seconds`, { retryAfterSec: retry });
      }
      return null;
    };
    const early = tooFast(); if (early) throw early;
    // attempt log: blocked/abusive spam can't hammer the moderation model either
    const now = Date.now();
    db.prepare('INSERT INTO chat_log (user_id, ts) VALUES (?,?)').run(req.user.id, now);
    if (db.prepare('SELECT COUNT(*) AS n FROM chat_log WHERE user_id = ? AND ts > ?').get(req.user.id, now - CHAT_WINDOW_MS).n > CHAT_ATTEMPTS) {
      throw new HttpError(429, 'rate_limited', 'Too many attempts, slow down');
    }

    const verdict = await ai.moderate(text);
    if (!verdict.allowed) throw new HttpError(422, 'message_blocked', 'Your message was blocked by moderation', { reason: verdict.reason });

    // re-check + insert atomically: parallel requests from one user can't exceed the limit
    const saved = db.transaction(() => {
      const late = tooFast(); if (late) throw late;
      const ts = Date.now();
      const info = db.prepare('INSERT INTO chat (match_id, user_id, name, text, ts) VALUES (?,?,?,?,?)').run(m.id, req.user.id, req.user.name, text, ts);
      return { id: info.lastInsertRowid, userId: req.user.id, name: req.user.name, text, ts };
    }).immediate();
    bus.publish({ type: 'chat', matchId: m.id, message: saved });
    res.status(201).json({ message: saved });
  }));

  // ---- ask the match ---------------------------------------------------------------
  app.post('/api/matches/:id/ask', optionalAuth, wrap(async (req, res) => {
    const m = loadMatch(req);
    const q = (req.body || {}).question;
    if (typeof q !== 'string' || !q.trim()) throw new HttpError(400, 'invalid_question', 'question is required');
    if (q.length > 300) throw new HttpError(400, 'invalid_question', 'question must be at most 300 characters');
    const wait = askLimiter(req.user ? `u${req.user.id}` : `ip${req.ip}`);
    if (wait) { res.set('retry-after', String(wait)); throw new HttpError(429, 'rate_limited', 'Too many questions, try again shortly'); }
    const out = await ai.ask(q, store.askSnapshot(m.id));
    res.json({ answer: out.answer, source: out.source, refused: out.refused });
  }));

  // ---- simulate (admin only) -----------------------------------------------------------
  app.post('/api/matches/:id/simulate', requireAuth, requireRole('admin'), (req, res) => {
    const id = req.params.id;
    const b = req.body || {};
    let balls = b.balls === undefined ? 1 : Number(b.balls);
    if (!Number.isInteger(balls) || balls < 0 || balls > 300) throw new HttpError(400, 'invalid_balls', 'balls must be an integer from 0 to 300');
    let m = store.getMatch(id);
    let created = false;
    if (!m) {
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) throw new HttpError(400, 'invalid_match_id', 'Match ids are lowercase letters, digits and dashes (max 32)');
      const overs = b.overs === undefined ? 10 : Number(b.overs);
      if (!Number.isInteger(overs) || overs < 1 || overs > 50) throw new HttpError(400, 'invalid_overs', 'overs must be an integer from 1 to 50');
      store.upsertMatch({ id, title: `Simulated match: ${id}`, team_a: 'Mumbai Monsoons', team_b: 'Chennai Chargers', overs, status: 'live', mode: 'once', created_at: Date.now() });
      m = store.getMatch(id); created = true;
    }
    if (m.status === 'completed') throw new HttpError(409, 'match_completed', 'This match has finished');
    if (created && b.autoplay !== false) sim.start(id);
    let bowled = 0;
    for (let i = 0; i < balls; i += 1) { if (!sim.bowl(id)) break; bowled += 1; }
    res.status(created ? 201 : 200).json({ ok: true, created, bowled, state: store.matchState(id) });
  });

  // ---- static client + errors ------------------------------------------------------------
  app.use('/api', (req, res) => res.status(404).json({ error: 'not_found', message: 'Unknown API route' }));
  app.use(express.static(path.join(__dirname, '..', 'public'), {
    setHeaders: (res, file) => {
      if (/sw\.js$|index\.html$|manifest/.test(file)) res.set('cache-control', 'no-cache');
      else res.set('cache-control', 'public, max-age=3600');
    },
  }));
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json', message: 'Malformed JSON body' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'too_large', message: 'Body too large' });
    console.error('[error]', err);
    res.status(500).json({ error: 'internal_error', message: 'Something went wrong' });
  });

  return app;
}

module.exports = { createApp, HttpError };

'use strict';
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const bcrypt = require('bcryptjs');

const { openDb } = require('./db');
const { Store, ballJson } = require('./store');
const { Bus } = require('./bus');
const { Hub } = require('./hub');
const { Simulator } = require('./simulator');
const { createApp } = require('./app');
const ai = require('./ai');

function seedConfig(db, env, log) {
  const meta = db.prepare('SELECT value FROM meta WHERE key = ?');
  const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');

  // JWT secret: env wins; otherwise a random secret is generated once and kept in the DB,
  // so tokens survive restarts and instances sharing the DB agree.
  let jwtSecret = env.JWT_SECRET;
  if (!jwtSecret) {
    const row = meta.get('jwt_secret');
    jwtSecret = row ? row.value : crypto.randomBytes(48).toString('hex');
    if (!row) setMeta.run('jwt_secret', jwtSecret);
  }

  // Admin account (roles are enforced server-side; signup can only ever create fans).
  const email = (env.ADMIN_EMAIL || 'admin@krikbuzz.live').toLowerCase();
  const bcryptCost = Number(env.BCRYPT_COST) || 10;
  const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (env.ADMIN_PASSWORD) {
    const hash = bcrypt.hashSync(env.ADMIN_PASSWORD, bcryptCost);
    if (existing) db.prepare("UPDATE users SET pass_hash = ?, role = 'admin' WHERE id = ?").run(hash, existing.id);
    else db.prepare('INSERT INTO users (email, name, pass_hash, role, created_at) VALUES (?,?,?,?,?)').run(email, 'Admin', hash, 'admin', Date.now());
  } else if (!existing) {
    const pw = crypto.randomBytes(9).toString('base64url');
    db.prepare('INSERT INTO users (email, name, pass_hash, role, created_at) VALUES (?,?,?,?,?)')
      .run(email, 'Admin', bcrypt.hashSync(pw, bcryptCost), 'admin', Date.now());
    log.log(`[admin] created ${email} with generated password: ${pw}  (set ADMIN_PASSWORD to choose your own)`);
  }
  return { jwtSecret, bcryptCost, dummyHash: bcrypt.hashSync(crypto.randomBytes(8).toString('hex'), bcryptCost) };
}

async function createServer(opts = {}) {
  const env = { ...process.env, ...(opts.env || {}) };
  const log = opts.log || console;
  const dbFile = env.DB_PATH || path.join(__dirname, '..', 'data', 'krikbuzz.db');
  const db = openDb(dbFile);
  const store = new Store(db);
  const bus = new Bus({ redisUrl: env.REDIS_URL, log });
  await bus.start();

  const config = seedConfig(db, env, log);

  const demoOvers = Number(env.DEMO_OVERS) || 20;
  store.upsertMatch({
    id: 'demo', title: 'Krikbuzz Live Demo - Mumbai Monsoons v Chennai Chargers', team_a: 'Mumbai Monsoons', team_b: 'Chennai Chargers',
    overs: demoOvers, status: 'live', mode: 'loop', created_at: 1,
  });

  // warm the replay cache from the database (restart-safe)
  for (const m of store.listMatches()) {
    const rows = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT 600').all(m.id).reverse();
    store.ring.set(m.id, rows.map(ballJson));
  }

  const sim = new Simulator({ store, bus, ai, intervalMs: Number(env.BALL_INTERVAL_MS) || 2500, log });
  const hub = new Hub({ store, bus, log });
  const app = createApp({ store, bus, ai, sim, hub, config });
  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  hub.attach(server);

  if (env.DISABLE_SIM !== '1') {
    sim.start('demo');
    for (const m of store.listMatches()) if (m.id !== 'demo' && m.status === 'live') sim.start(m.id); // resume admin-started matches
  }

  const port = opts.port !== undefined ? opts.port : Number(env.PORT) || 3000;
  await new Promise((resolve) => server.listen(port, resolve));
  const actualPort = server.address().port;
  log.log(`Krikbuzz Live on http://localhost:${actualPort}  (bus=${bus.mode}, instance=${bus.instanceId}, llm=${ai.activeProvider() ? ai.activeProvider().name : 'fallback-only'})`);

  async function close() {
    sim.stop(); hub.close();
    await new Promise((r) => server.close(r));
    await bus.stop();
    db.close();
  }
  return { server, app, store, bus, hub, sim, db, port: actualPort, close, config };
}

module.exports = { createServer };

if (require.main === module) {
  createServer().then(({ close }) => {
    const bye = () => close().finally(() => process.exit(0));
    process.on('SIGINT', bye);
    process.on('SIGTERM', bye);
  }).catch((e) => { console.error(e); process.exit(1); });
}

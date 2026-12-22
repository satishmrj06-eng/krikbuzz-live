'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');   // built into Node >= 22.13: no native compile step, works on Windows out of the box

/** DatabaseSync + the two helpers the rest of the code uses: pragma() and transaction() (with .immediate). */
class Db extends DatabaseSync {
  pragma(text) { this.exec(`PRAGMA ${text}`); }

  transaction(fn) {
    const wrap = (mode) => (...args) => {
      this.exec(`BEGIN ${mode}`);
      try {
        const out = fn(...args);
        this.exec('COMMIT');
        return out;
      } catch (e) {
        try { this.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw e;
      }
    };
    const run = wrap('DEFERRED');
    run.immediate = wrap('IMMEDIATE');
    return run;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  pass_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  overs INTEGER NOT NULL,
  status TEXT NOT NULL,          -- live | completed
  mode TEXT NOT NULL,            -- loop | once
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS balls (
  match_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  game INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  over INTEGER NOT NULL,
  ball_in_over INTEGER NOT NULL,
  legal INTEGER NOT NULL,
  batter TEXT NOT NULL,
  bowler TEXT NOT NULL,
  bat_runs INTEGER NOT NULL,
  extras INTEGER NOT NULL,
  extra_type TEXT,
  wicket INTEGER NOT NULL,
  wicket_kind TEXT,
  dismissed TEXT,
  commentary TEXT,
  commentary_src TEXT,
  ts INTEGER NOT NULL,
  PRIMARY KEY (match_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_balls_game ON balls (match_id, game, innings, over);

CREATE TABLE IF NOT EXISTS predictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  game INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  over INTEGER NOT NULL,
  bucket TEXT NOT NULL,
  points INTEGER NOT NULL DEFAULT 0,
  scored INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (match_id, user_id, game, innings, over)
);
CREATE INDEX IF NOT EXISTS idx_pred_match ON predictions (match_id, user_id);

CREATE TABLE IF NOT EXISTS chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_match ON chat (match_id, id);

-- every attempt (allowed or blocked) is logged so the rate limit is shared by all instances
CREATE TABLE IF NOT EXISTS chat_log (user_id INTEGER NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_chat_log ON chat_log (user_id, ts);

CREATE TABLE IF NOT EXISTS summaries (
  match_id TEXT NOT NULL,
  game INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  summary TEXT NOT NULL,
  highlights TEXT NOT NULL,
  source TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (match_id, game, innings)
);

CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  match_id TEXT NOT NULL
);
`;

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Db(file);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  db.exec(SCHEMA);
  return db;
}

module.exports = { openDb };

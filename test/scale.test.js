'use strict';
// G1: two hub instances + Redis pub/sub. Skipped automatically when redis-server isn't installed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
process.env.LLM_DISABLED = '1';
const { createServer } = require('../src/server');

const hasRedis = spawnSync('redis-server', ['--version']).status === 0;
const silent = { log() {}, error() {}, warn() {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('two instances behind Redis deliver the same balls, in order, to their own fans', { skip: !hasRedis && 'redis-server not installed' }, async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const redis = spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-scale-'));
  const env = { DB_PATH: path.join(dir, 'kb.db'), REDIS_URL: `redis://127.0.0.1:${port}`, BALL_INTERVAL_MS: '150', ADMIN_PASSWORD: 'admin-pass-1', BCRYPT_COST: '4', LLM_DISABLED: '1' };
  let a; let b;
  try {
    await wait(400);
    a = await createServer({ port: 0, log: silent, env });
    b = await createServer({ port: 0, log: silent, env });
    assert.equal(a.bus.mode, 'redis');
    assert.notEqual(a.bus.instanceId, b.bus.instanceId);

    const collect = (srv) => {
      const msgs = []; const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws?matchId=demo`);
      ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
      return { ws, msgs };
    };
    const ca = collect(a); const cb = collect(b);
    const deadline = Date.now() + 8000;
    const balls = (c) => c.msgs.filter((m) => m.type === 'ball');
    while (Date.now() < deadline && (balls(ca).length < 15 || balls(cb).length < 15)) await wait(50);

    for (const c of [ca, cb]) {
      const seqs = balls(c).map((m) => m.seq);
      assert.ok(seqs.length >= 15, `got ${seqs.length} balls`);
      for (let i = 1; i < seqs.length; i += 1) assert.equal(seqs[i], seqs[i - 1] + 1, 'in order, no gaps, no duplicates');
    }
    const sa = new Set(balls(ca).map((m) => m.seq));
    const common = balls(cb).map((m) => m.seq).filter((s) => sa.has(s));
    assert.ok(common.length >= 10, 'both instances saw the same balls');

    // a client reconnecting to the OTHER instance resumes from its last seq
    const last = balls(ca).at(-1).seq;
    ca.ws.terminate();
    await wait(600);
    const resumed = []; const w = new WebSocket(`ws://127.0.0.1:${b.port}/ws?matchId=demo&since=${last}`);
    w.on('message', (d) => resumed.push(JSON.parse(d.toString())));
    await wait(700);
    const rs = resumed.filter((m) => m.type === 'ball').map((m) => m.seq);
    assert.equal(rs[0], last + 1);
    for (let i = 1; i < rs.length; i += 1) assert.equal(rs[i], rs[i - 1] + 1);
    w.close(); cb.ws.close();
  } finally {
    if (a) await a.close(); if (b) await b.close();
    redis.kill(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

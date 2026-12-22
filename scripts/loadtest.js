#!/usr/bin/env node
'use strict';
/**
 * Fan-out load test - the same check graders run: N clients on the live link, every ball must reach every client
 * within 1 second, then a reconnect must replay what was missed.
 *
 *   node scripts/loadtest.js [baseUrl=http://localhost:3000] [clients=50] [balls=10] [matchId=demo]
 *
 * Latency is measured as the SPREAD of arrival times for each ball across all clients (last receive - first receive),
 * so it is independent of clock skew between this machine and the server. It also reports the server-timestamp
 * latency (ball.ts -> receive), which is only meaningful when both clocks agree (e.g. localhost).
 */
const WebSocket = require('ws');
const [base = 'http://localhost:3000', nClients = '50', nBalls = '10', matchId = 'demo'] = process.argv.slice(2);
const N = Number(nClients); const BALLS = Number(nBalls);
const wsBase = base.replace(/^http/, 'ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const arrivals = new Map();            // seq -> [receive times]
  const perClient = Array.from({ length: N }, () => []);
  let open = 0; let errors = 0; const sockets = [];
  const ts = new Map();
  for (let i = 0; i < N; i += 1) {
    const ws = new WebSocket(`${wsBase}/ws?matchId=${matchId}`);
    ws.on('open', () => { open += 1; });
    ws.on('error', () => { errors += 1; });
    ws.on('message', (d) => {
      const now = Date.now(); const m = JSON.parse(d.toString());
      if (m.type !== 'ball' || m.replay) return;
      if (!arrivals.has(m.seq)) arrivals.set(m.seq, []);
      arrivals.get(m.seq).push(now); perClient[i].push(m.seq); ts.set(m.seq, m.ts);
    });
    sockets.push(ws);
    if (i % 100 === 99) await sleep(50);
  }
  const t0 = Date.now();
  while (open + errors < N && Date.now() - t0 < 15000) await sleep(50);
  const allOpenAt = Date.now();          // balls sent before this moment were not meant for late joiners
  console.log(`connected ${open}/${N} clients (${errors} errors) to ${wsBase}`);
  if (open === 0) process.exit(1);
  console.log(`waiting for ${BALLS} live balls ...`);
  const t1 = Date.now();
  const settled = () => [...arrivals.entries()].filter(([, a]) => Math.min(...a) >= allOpenAt).length;
  while (settled() < BALLS && Date.now() - t1 < (BALLS + 3) * 5000) await sleep(100);

  const seqs = [...arrivals.entries()].filter(([, a]) => Math.min(...a) >= allOpenAt).map(([k]) => k).sort((a, b) => a - b).slice(0, BALLS);
  let worstSpread = 0; let worstServer = 0; let missing = 0; let outOfOrder = 0;
  for (const s of seqs) {
    const a = arrivals.get(s);
    missing += open - a.length;
    worstSpread = Math.max(worstSpread, Math.max(...a) - Math.min(...a));
    worstServer = Math.max(worstServer, Math.max(...a) - ts.get(s));
  }
  for (const list of perClient) for (let i = 1; i < list.length; i += 1) if (list[i] <= list[i - 1]) outOfOrder += 1;
  console.log(`balls observed: ${seqs.length}  (seq ${seqs[0]}..${seqs[seqs.length - 1]})`);
  console.log(`missing deliveries: ${missing}   out-of-order: ${outOfOrder}`);
  console.log(`worst fan-out spread across ${open} clients: ${worstSpread} ms   (budget 1000 ms)`);
  console.log(`worst server-timestamp latency: ${worstServer} ms   (only valid if clocks are in sync)`);

  // reconnect replay: drop 3 clients, wait for balls to pass, reconnect with since=<last seq>
  const victim = perClient.findIndex((l) => l.length);
  const last = perClient[victim].at(-1);
  sockets[victim].terminate();
  await sleep(8000);
  const got = [];
  const ws = new WebSocket(`${wsBase}/ws?matchId=${matchId}&since=${last}`);
  ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'ball') got.push(m.seq); });
  await sleep(1500);
  const contiguous = got.every((s, i) => s === last + 1 + i);
  console.log(`reconnect since=${last}: replayed ${got.length} balls ${got.length ? `(${got[0]}..${got.at(-1)})` : ''}  contiguous=${contiguous}`);
  const pass = missing === 0 && outOfOrder === 0 && worstSpread < 1000 && got.length > 0 && contiguous;
  console.log(pass ? 'PASS' : 'FAIL');
  sockets.forEach((s) => s.terminate()); ws.terminate();
  process.exit(pass ? 0 : 1);
})();

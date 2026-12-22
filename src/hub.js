'use strict';
/**
 * WebSocket hub: /ws?matchId=<id>&since=<seq>
 *
 * Reconnect protocol (the answer to "how does a reconnecting fan get missed balls?"):
 *   1. Client remembers the highest `seq` it has processed and reconnects with ?since=<seq>.
 *   2. On connect the server - in ONE synchronous step, so no live ball can slip in between -
 *      sends every stored ball with seq > since, in order (flagged replay:true), then `synced`,
 *      and only then adds the socket to the live room.
 *   3. Each socket tracks lastSeq. Live balls with seq <= lastSeq are dropped (no duplicates) and a
 *      live ball with seq > lastSeq+1 (a gap, e.g. a lost Redis message) first back-fills from the store.
 *
 * Fan-out serialises each event ONCE and writes the same string to every socket.
 */
const { WebSocketServer } = require('ws');
const { URL } = require('url');

const MAX_BUFFERED = 1 << 20;     // drop sockets that fall >1MB behind instead of growing memory
const HEARTBEAT_MS = 25000;

class Hub {
  constructor({ store, bus, log = console }) {
    this.store = store;
    this.bus = bus;
    this.log = log;
    this.rooms = new Map(); // matchId -> Set<ws>
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
    this.sent = 0;
    bus.onEvent((msg, raw) => this._onEvent(msg, raw));
    this.hb = setInterval(() => this._heartbeat(), HEARTBEAT_MS);
    this.hb.unref();
  }

  get clients() { let n = 0; for (const r of this.rooms.values()) n += r.size; return n; }

  attach(server) {
    server.on('upgrade', (req, socket, head) => {
      let url;
      try { url = new URL(req.url, 'http://x'); } catch { socket.destroy(); return; }
      if (url.pathname !== '/ws') { socket.destroy(); return; }
      this.wss.handleUpgrade(req, socket, head, (ws) => this._onConnect(ws, url));
    });
  }

  _onConnect(ws, url) {
    const matchId = url.searchParams.get('matchId') || 'demo';
    const sinceRaw = url.searchParams.get('since');
    const match = this.store.getMatch(matchId);
    if (!match) {
      ws.send(JSON.stringify({ type: 'error', error: 'match_not_found' }));
      ws.close(4404, 'match_not_found');
      return;
    }
    ws.isAlive = true;
    ws.matchId = matchId;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});
    ws.on('close', () => this._leave(ws));
    ws.on('message', (data) => {
      try {
        const m = JSON.parse(data.toString());
        if (m && m.type === 'ping') ws.send('{"type":"pong"}');
      } catch { /* ignore junk */ }
    });

    const lastSeq = this.store.maxSeq(matchId);
    let cursor = lastSeq;                       // live-only unless the client asks for a catch-up
    let replayed = 0;
    if (sinceRaw !== null && sinceRaw !== '' && Number.isFinite(Number(sinceRaw))) {
      const since = Math.max(0, Math.floor(Number(sinceRaw)));
      cursor = Math.min(since, lastSeq);
      const missed = this.store.ballsSince(matchId, cursor);
      ws.send(JSON.stringify({ type: 'hello', matchId, lastSeq, since: cursor, missed: missed.length }));
      for (const b of missed) { ws.send(JSON.stringify({ ...b, replay: true })); cursor = b.seq; replayed += 1; }
    } else {
      ws.send(JSON.stringify({ type: 'hello', matchId, lastSeq, since: null, missed: 0 }));
    }
    ws.lastSeq = cursor;
    ws.send(JSON.stringify({ type: 'synced', lastSeq: cursor, replayed }));
    // join the live room AFTER the replay, in the same tick: no ball can be missed or doubled
    let room = this.rooms.get(matchId);
    if (!room) { room = new Set(); this.rooms.set(matchId, room); }
    room.add(ws);
  }

  _leave(ws) {
    const room = this.rooms.get(ws.matchId);
    if (room) { room.delete(ws); if (!room.size) this.rooms.delete(ws.matchId); }
  }

  _heartbeat() {
    for (const room of this.rooms.values()) {
      for (const ws of room) {
        if (!ws.isAlive) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch { /* ignore */ }
      }
    }
  }

  _onEvent(msg, raw) {
    // followers keep their replay cache warm from the stream
    if (msg.type === 'ball' && msg.origin !== this.bus.instanceId) {
      const { origin: _o, ...ball } = msg;
      this.store.ringIngest(msg.matchId, ball);
    }
    if (msg.type === 'commentary' && msg.origin !== this.bus.instanceId) this.store.setCommentary(msg.matchId, msg.seq, msg.text, msg.source);
    const room = this.rooms.get(msg.matchId);
    if (!room || !room.size) return;

    const { origin, ...wire } = msg;
    const payload = JSON.stringify(wire);
    const isBall = msg.type === 'ball';
    for (const ws of room) {
      if (ws.readyState !== 1) continue;
      if (ws.bufferedAmount > MAX_BUFFERED) { ws.terminate(); continue; }
      if (isBall) {
        if (msg.seq <= ws.lastSeq) continue;                       // already delivered (replay overlap)
        if (msg.seq > ws.lastSeq + 1) {                            // gap -> back-fill from the store first
          for (const b of this.store.ballsSince(msg.matchId, ws.lastSeq)) {
            if (b.seq >= msg.seq) break;
            ws.send(JSON.stringify({ ...b, replay: true }));
          }
        }
        ws.lastSeq = msg.seq;
      }
      ws.send(payload);
      this.sent += 1;
    }
  }

  close() {
    clearInterval(this.hb);
    for (const room of this.rooms.values()) for (const ws of room) ws.terminate();
    this.wss.close();
  }
}

module.exports = { Hub };

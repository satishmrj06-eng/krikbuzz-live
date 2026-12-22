'use strict';
/**
 * Event bus between the process that produces events (simulator, chat API, prediction scoring)
 * and the WebSocket hubs that deliver them.
 *
 *  - Local mode (default): publish() calls subscribers in-process, synchronously.
 *  - Redis mode (REDIS_URL set): publish() goes to Redis pub/sub and EVERY instance (including the
 *    publisher) delivers what it receives, so N hub instances all see every event (G1).
 *    A Redis lock (SET NX PX) elects one instance to drive each simulated match.
 */
const crypto = require('crypto');

const CHANNEL = 'kb:events';

class Bus {
  constructor({ redisUrl = process.env.REDIS_URL, log = console } = {}) {
    this.instanceId = crypto.randomBytes(4).toString('hex');
    this.redisUrl = redisUrl;
    this.handlers = new Set();
    this.log = log;
    this.pub = null;
    this.sub = null;
    this.ready = false;
  }

  get mode() { return this.redisUrl ? 'redis' : 'local'; }

  async start() {
    if (!this.redisUrl) { this.ready = true; return; }
    const { createClient } = require('redis');
    this.pub = createClient({ url: this.redisUrl });
    this.sub = this.pub.duplicate();
    for (const c of [this.pub, this.sub]) c.on('error', (e) => this.log.error('[redis]', e.message));
    await this.pub.connect();
    await this.sub.connect();
    await this.sub.subscribe(CHANNEL, (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      this._deliver(msg, raw);
    });
    this.ready = true;
  }

  onEvent(fn) { this.handlers.add(fn); return () => this.handlers.delete(fn); }

  _deliver(msg, raw) {
    for (const h of this.handlers) {
      try { h(msg, raw); } catch (e) { this.log.error('[bus] handler failed', e); }
    }
  }

  /** msg must carry { matchId, type }. */
  publish(msg) {
    const out = { ...msg, origin: this.instanceId };
    if (this.pub) {
      this.pub.publish(CHANNEL, JSON.stringify(out)).catch((e) => this.log.error('[redis] publish', e.message));
    } else {
      this._deliver(out, null);
    }
  }

  /** Should this instance drive the simulator for `matchId` right now? */
  async isLeader(matchId, ttlMs = 6000) {
    if (!this.pub) return true;
    const key = `kb:leader:${matchId}`;
    try {
      const got = await this.pub.set(key, this.instanceId, { NX: true, PX: ttlMs });
      if (got) return true;
      const cur = await this.pub.get(key);
      if (cur === this.instanceId) { await this.pub.pExpire(key, ttlMs); return true; }
      return false;
    } catch {
      return false;
    }
  }

  async stop() {
    try { if (this.sub) await this.sub.quit(); if (this.pub) await this.pub.quit(); } catch { /* ignore */ }
  }
}

module.exports = { Bus };

'use strict';
process.env.LLM_DISABLED = '1';       // tests never call a real model
const { createServer } = require('../src/server');

const silent = { log() {}, error() {}, warn() {} };

async function startTestServer(extraEnv = {}) {
  const s = await createServer({
    port: 0, log: silent,
    env: { DB_PATH: ':memory:', DISABLE_SIM: '1', ADMIN_PASSWORD: 'admin-pass-1', BCRYPT_COST: '4', LLM_DISABLED: '1', ...extraEnv },
  });
  const base = `http://127.0.0.1:${s.port}`;
  async function api(method, path, body, token) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* no body */ }
    return { status: res.status, body: json, headers: res.headers };
  }
  let n = 0;
  async function newFan(name) {
    n += 1;
    const r = await api('POST', '/api/auth/signup', { email: `fan${n}-${Date.now()}@test.dev`, password: 'secret123', name: name || `Fan ${n}` });
    if (r.status !== 201) throw new Error('signup failed ' + JSON.stringify(r.body));
    return { token: r.body.token, user: r.body.user };
  }
  async function admin() {
    const r = await api('POST', '/api/auth/login', { email: 'admin@krikbuzz.live', password: 'admin-pass-1' });
    return r.body.token;
  }
  return { ...s, base, api, newFan, admin, wsUrl: `ws://127.0.0.1:${s.port}/ws` };
}

module.exports = { startTestServer };

# Krikbuzz Live

A real-time cricket match centre: ball-by-ball scoreboard pushed over WebSockets, AI commentary, over-by-over
predictions with a live leaderboard, fan chat with AI moderation, and "Ask the match" grounded in stored data.
An always-live demo match (`demo`) is driven by a built-in ball simulator, one ball every 2.5 s, looping forever.

```
npm install
ADMIN_PASSWORD=choose-one npm start        # http://localhost:3000
npm test                                   # 33 tests: unit + contract + realtime + 2-instance Redis
node scripts/loadtest.js http://localhost:3000 50 10   # N clients, every ball within 1 s, then reconnect replay
```

Requires Node 22.13+ (uses the built-in `node:sqlite`, so nothing is compiled and Windows works out of the box). No build step. Works with **no API keys** (deterministic AI fallbacks); set `GROQ_API_KEY`,
`GEMINI_API_KEY` or `OPENROUTER_API_KEY` to enable the LLM paths.

## Architecture

```
 browser (PWA) ──REST──▶ Express API ──▶ SQLite via node:sqlite (users, balls, predictions, chat, summaries)
      ▲  └──WebSocket /ws?matchId&since──┐        ▲
      │                                  ▼        │
      └────────────────────────────── WS Hub ◀── Bus ◀── Simulator (demo + admin matches) ──▶ AI (commentary, summary)
                                                   ▲  (in-process, or Redis pub/sub for N instances)
                                    chat / prediction scoring / leaderboard
```

| File | Role |
|---|---|
| `src/engine.js` | Pure cricket logic: buckets, scoring, innings state machine, ball generator |
| `src/store.js` | SQL + derived views. The scoreboard is **always computed from stored balls** |
| `src/simulator.js` | Drives matches; rebuilds state from the DB after restart; never blocks on AI |
| `src/hub.js` | WebSocket rooms, replay-on-reconnect, back-pressure, heartbeat |
| `src/bus.js` | Local or Redis pub/sub; leader election for the simulator |
| `src/ai.js` | Commentary, moderation, Ask the match, innings summary + number grounding |
| `src/app.js` | REST API, auth, roles, rate limits |
| `public/` | Mobile-first client, service worker, manifest |

## API contract

Overs are **1-based** everywhere in the API (`over: 1` is the first over). A ball's `label` uses cricket notation (`0.1`).

| Endpoint | Notes |
|---|---|
| `GET /api/health` | `{ "status": "ok" }` |
| `POST /api/auth/signup` `{email,password,name}` | 201 `{token,user}`. Always creates a **fan**; a `role` in the body is ignored |
| `POST /api/auth/login` `{email,password}` | 200 `{token,user}`; 401 on bad credentials; 429 after 10 tries/min |
| `GET /api/matches`, `GET /api/matches/:id` | state: score, innings, `nextOver`, `currentOver`, `result` |
| `GET /api/matches/:id/balls?since=<seq>` | `{ balls: [...] }` every ball with `seq > since`, ascending |
| `WS /ws?matchId=<id>&since=<seq>` | every ball is `{"type":"ball","seq":N,...}`; see replay protocol below |
| `POST /api/matches/:id/predictions` `{innings,over,bucket}` | bucket `0-5` / `6-10` / `11+`. 201; 400 invalid; 409 `over_locked` or `already_predicted` |
| `GET /api/matches/:id/leaderboard` | ranked by points |
| `POST /api/matches/:id/chat` `{text}` | 201; 422 blocked by moderation; 429 over 5 msgs / 10 s |
| `POST /api/matches/:id/ask` `{question}` | `{answer, source, refused}` |
| `POST /api/matches/:id/simulate` | **admin only** (401 anonymous, 403 fan). `{balls?: 0-300, overs?, autoplay?}`. An unknown id creates a new simulated match |
| also | `GET /scorecard`, `/summaries`, `/chat`, `/predictions/mine`, `/api/auth/me`, `/api/metrics` |

WebSocket extras (besides `ball`): `hello`, `synced`, `commentary`, `over`, `leaderboard`, `chat`, `summary`, `result`, `state`.

**Admin account:** `ADMIN_EMAIL` (default `admin@krikbuzz.live`) / `ADMIN_PASSWORD`. If no password is set, a random one is
generated on first boot and printed to the log. Roles are re-read from the database on every request.

## How a reconnecting fan gets missed balls

1. The client remembers the highest `seq` it processed and reconnects to `/ws?matchId=demo&since=<seq>` (exponential backoff + jitter,
   immediately on the browser `online` event).
2. In one synchronous step the server sends `hello`, then every stored ball with `seq > since` in order (flagged `replay:true`),
   then `synced`, and only **then** adds the socket to the live room. JavaScript being single-threaded, no live ball can slip in or be duplicated.
3. Each socket tracks `lastSeq`: live balls `<= lastSeq` are dropped; a live ball with `seq > lastSeq+1` (e.g. a lost Redis message)
   first back-fills from the store. Replays are served from an in-memory ring of the last 600 balls, falling back to SQLite.
4. `GET /balls?since=` offers the same guarantee over plain HTTP. Tested in `test/realtime.test.js`, `test/scale.test.js`, `scripts/loadtest.js`.

## How the AI is stopped from inventing stats

- The model only sees structured data built from the DB (one ball row, or an "ask snapshot"). It never browses or remembers.
- **Every number in a model reply must exist in that data**, otherwise the reply is discarded and a deterministic template built
  directly from the data is used (`numbersGrounded`, unit-tested with a fake model that hallucinates).
- "Ask the match" runs a deterministic intent engine first (top scorer, wickets, target, run rate, extras, named players, ...). The LLM is
  only a fallback for unfamiliar phrasing and is told to answer `REFUSE` when the JSON can't answer.
- Out-of-scope topics (careers, weather, other matches, predictions, people not in this match) are refused before any model is called.
- Commentary is generated **after** the ball has been stored and broadcast, asynchronously with a 2.5 s timeout, then pushed as a
  `commentary` event. A slow or failing LLM cannot delay the feed.
- Chat moderation: fast local rules (English + Hinglish, leetspeak, spaced letters, tuned against false positives like "assassin") first,
  then an optional LLM second opinion. Blocked text is never stored. Rate limit is enforced inside a DB transaction, so parallel bursts can't exceed 5/10 s.

## Predictions

An over is open until its first delivery (including a wide) is bowled; fans can predict the next over or any later one. One prediction per
fan per over (`UNIQUE` constraint + atomic check). When an over ends it is scored from stored balls: 10 for the right bucket, 3 for an
adjacent bucket. An over cut short by an all-out is scored as bowled; overs that never happen are voided.

## What breaks first at 100,000 fans

Measured here: one Node process held 3,000 sockets with a 56 ms worst-case per-ball fan-out spread (load generator on the same box).
At 100k the order of failure, and the fix for each:

1. **A single process's fan-out loop** (100k `ws.send` per ball, ~1 s of CPU): shard across N instances; the Redis bus (G1, implemented)
   already delivers each event to every instance, each serialises once and writes to its own sockets. ~5-10k sockets/instance keeps latency well under 1 s.
2. **File descriptors / memory per socket** (`ulimit -n`, ~30-50 KB per connection): raise limits, per-message deflate is already off, slow sockets are dropped at 1 MB buffered.
3. **Reconnect storms** (a deploy or blip makes everyone reconnect and replay at once): jittered backoff on the client, ring-buffer replay avoids the DB, and a load balancer with connection draining.
4. **SQLite** (single writer, shared file): fine for one ball per 2.5 s, but chat/prediction writes and the shared-file multi-instance setup need Postgres at this scale. Reads for replay are cached in memory.
5. **Per-request work**: `/ask` and chat moderation hit the LLM, so both are rate limited; the scoreboard query per ball is cheap but should be cached per `seq`.
6. **LLM quota/cost**: deterministic paths mean the product still works when the provider is down or rate limited.

## Deploying

- **Render / any PaaS:** `render.yaml` and `Dockerfile` included. Set `ADMIN_PASSWORD` (and optionally `JWT_SECRET`, `GROQ_API_KEY`).
  Use a persistent disk for `DB_PATH`. The platform must support WebSockets (Render, Railway and Fly do).
- **Two instances + Redis:** `ADMIN_PASSWORD=... JWT_SECRET=... docker compose up --build`, then open `http://localhost:8080`.
  (The compose/nginx files are provided but were not run in the authoring sandbox; the same topology is covered by `test/scale.test.js` using a real Redis.)

| Env | Default | |
|---|---|---|
| `PORT` | 3000 | |
| `DB_PATH` | `./data/krikbuzz.db` | |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@krikbuzz.live` / random | |
| `JWT_SECRET` | generated once, stored in DB | set it when running several instances |
| `REDIS_URL` | unset (in-process bus) | enables multi-instance fan-out + leader election |
| `BALL_INTERVAL_MS` | 2500 | |
| `DEMO_OVERS` | 20 | |
| `GROQ_API_KEY` / `GEMINI_API_KEY` / `OPENROUTER_API_KEY`, `LLM_PROVIDER`, `LLM_MODEL` | unset | LLM features; fallbacks otherwise |
| `DISABLE_SIM=1` | | don't auto-start the simulator |

## Requirement checklist

| | |
|---|---|
| M1 Auth + roles | bcrypt, HS256 JWT (algorithm pinned), role re-read from DB, signup can't mint admins, login throttling |
| M2 Live feed | `balls` table with per-match `seq`; scoreboard derived from rows; overs from legal balls only |
| M3 Realtime | WS fan-out, replay protocol above, 50-client + 3000-client tests |
| M4 Predictions | lock on first delivery, `UNIQUE` per fan/over, 10/3/0 scoring, live leaderboard over WS |
| M5 Chat | WS fan-out, 5/10 s limit (429 + `Retry-After`), moderation 422 |
| M6 AI | per-ball grounded commentary (async), grounded Ask the match with refusals |
| M7 Quality | responsive UI, skeletons/empty/error states, tablist keyboard nav, ARIA live regions, focus styles, reduced motion, light/dark |
| G1 | Redis pub/sub bus + leader election; tested with two real instances |
| G2 | AI innings summary with 3 highlights at the end of each innings |
| Bonus | PWA (installable, offline scorecard via service worker + local cache), voice "Ask the match" (Web Speech), wicket notifications |

Honest limits: wicket alerts use the browser Notification API while the app/tab is open in the background (no server Web Push / VAPID),
and voice input depends on the browser's `SpeechRecognition` (Chromium/Safari).

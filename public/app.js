/* Krikbuzz Live client - vanilla JS, no build step. All user/AI text is inserted with textContent (no innerHTML). */
(() => {
  'use strict';

  // ---------------------------------------------------------------- helpers
  const $ = (s, r = document) => r.querySelector(s);
  const ls = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === false || v == null) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const BUCKETS = [['0-5', '0 - 5'], ['6-10', '6 - 10'], ['11+', '11+']];

  // ---------------------------------------------------------------- state
  const S = {
    matchId: ls.get('kb:match') || 'demo',
    matches: [], match: null, card: null,
    balls: new Map(), lastSeq: 0, newSeqs: new Set(),
    leaderboard: [], chat: [], myPreds: [], summaries: [], asks: [],
    token: ls.get('kb:token'), user: null,
    tab: 'feed', conn: 'wait', loaded: false, loadError: null, offline: false,
    voice: ls.get('kb:voice') === '1', alerts: ls.get('kb:alerts') === '1',
  };
  try { S.user = JSON.parse(ls.get('kb:user') || 'null'); } catch { S.user = null; }

  // ---------------------------------------------------------------- api
  async function api(path, opts = {}) {
    let res;
    try {
      res = await fetch(path, {
        method: opts.method || 'GET',
        headers: { 'content-type': 'application/json', ...(S.token ? { authorization: `Bearer ${S.token}` } : {}) },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
    } catch {
      throw Object.assign(new Error('network'), { status: 0 });
    }
    let body = null;
    try { body = await res.json(); } catch { /* empty */ }
    if (!res.ok) throw Object.assign(new Error((body && body.message) || res.statusText), { status: res.status, body, retryAfter: Number(res.headers.get('retry-after')) || 0 });
    return body;
  }
  const mp = (p = '') => `/api/matches/${encodeURIComponent(S.matchId)}${p}`;

  // ---------------------------------------------------------------- toasts / announcements
  function toast(text, kind = '') {
    const t = h('div', { class: `toast ${kind}`, text });
    $('#toasts').append(t);
    setTimeout(() => t.remove(), kind === 'wicket' ? 6000 : 3800);
  }
  let srTimer;
  function announce(text) { clearTimeout(srTimer); srTimer = setTimeout(() => { $('#sr-score').textContent = text; }, 600); }

  // ---------------------------------------------------------------- connection pill
  function setConn(c) {
    S.conn = c;
    const el = $('#conn');
    el.className = `pill pill-${c === 'live' ? 'live' : c === 'off' ? 'off' : 'wait'}`;
    $('#connText').textContent = { live: 'Live', wait: 'Connecting', retry: 'Reconnecting', off: 'Offline' }[c] || 'Connecting';
    if (c === 'retry') el.className = 'pill pill-wait';
  }
  function setOfflineBanner(text) {
    const b = $('#offlineBanner');
    b.hidden = !text;
    b.textContent = text || '';
  }

  // ---------------------------------------------------------------- ball helpers
  function chipFor(b) {
    if (b.wicket) return ['W', 'wicket', 'Wicket'];
    if (b.extraType === 'wide') return [b.runs > 1 ? `${b.runs}wd` : 'Wd', 'extra', 'Wide'];
    if (b.extraType === 'noball') return [b.batRuns ? `${b.batRuns}nb` : 'Nb', 'extra', 'No ball'];
    if (b.extraType === 'bye') return [`${b.extras}b`, 'extra', 'Bye'];
    if (b.extraType === 'legbye') return [`${b.extras}lb`, 'extra', 'Leg bye'];
    if (b.batRuns === 4) return ['4', 'four', 'Four'];
    if (b.batRuns === 6) return ['6', 'six', 'Six'];
    if (b.batRuns === 0) return ['0', 'dot', 'Dot ball'];
    return [String(b.batRuns), '', `${b.batRuns} run${b.batRuns > 1 ? 's' : ''}`];
  }
  const chip = (b) => { const [t, c, label] = chipFor(b); return h('span', { class: `chip ${c}`, 'aria-label': label, title: label, text: t }); };

  function addBall(b) {
    if (S.balls.has(b.seq)) { Object.assign(S.balls.get(b.seq), b); return false; }
    S.balls.set(b.seq, b);
    if (b.seq > S.lastSeq) S.lastSeq = b.seq;
    if (S.balls.size > 160) {
      const keys = [...S.balls.keys()].sort((x, y) => x - y);
      for (const k of keys.slice(0, S.balls.size - 160)) S.balls.delete(k);
    }
    return true;
  }
  const sortedBalls = () => [...S.balls.values()].sort((a, b) => b.seq - a.seq);

  // ---------------------------------------------------------------- rendering
  let raf = 0;
  function render() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; renderAll(); }); }
  function renderAll() {
    renderScore(); renderSummaries(); renderAuth();
    renderFeed();
    if (S.tab === 'predict') renderPredict();
    if (S.tab === 'board') renderBoard();
    if (S.tab === 'chat') renderChatList();
    if (S.tab === 'card') renderCard();
  }

  function renderScore() {
    const box = $('#scoreboard');
    box.setAttribute('aria-busy', S.loaded ? 'false' : 'true');
    if (!S.loaded) {
      if (S.loadError) clear(box).append(h('div', { class: 'errbox', role: 'alert' }, S.loadError, ' ', h('button', { class: 'link', type: 'button', onclick: () => boot() }, 'Retry')));
      return;
    }
    const m = S.match; const s = m && m.score;
    clear(box);
    if (!s) {
      box.append(h('div', { class: 'empty' }, 'Waiting for the first ball of ', m ? m.title : 'the match', '...'));
      return;
    }
    const prev = m.innings && m.innings.find((i) => i.innings === 1 && s.innings === 2);
    box.append(
      h('div', { class: 'teamline' }, h('span', { class: 'team', text: s.battingTeam }), h('span', { text: `Innings ${s.innings} · ${m.status === 'completed' ? 'Final' : 'Live'}` })),
      h('div', { class: 'big', 'aria-label': `${s.runs} for ${s.wickets}` }, `${s.runs}/${s.wickets}`, h('small', { text: `(${s.overs} ov)` })),
      h('div', { class: 'meta' }, h('span', {}, 'Run rate ', h('b', { text: s.runRate.toFixed(2) })), h('span', {}, 'Legal balls ', h('b', { text: String(s.legalBalls) }))),
    );
    if (s.target != null && !s.complete) {
      const need = s.target - s.runs; const left = m.oversPerInnings * 6 - s.legalBalls;
      box.append(h('div', { class: 'chase' }, `Need `, h('b', { text: String(need) }), ` from `, h('b', { text: String(left) }), ` balls · RRR `, h('b', { text: left ? (need / (left / 6)).toFixed(2) : '-' }), ` · target ${s.target}`));
    } else if (prev) {
      box.append(h('div', { class: 'meta' }, `${prev.battingTeam}: `, h('b', { text: `${prev.runs}/${prev.wickets}` }), ` (${prev.overs} ov)`));
    }
    if (m.result) box.append(h('div', { class: 'result', role: 'status', text: m.result }));
    // this over
    const co = m.currentOver;
    const over = h('div', { class: 'thisover', 'aria-label': 'This over' }, h('span', { class: 'lbl', text: co ? `Over ${co.over}` : 'Next over soon' }));
    if (co) {
      const mine = sortedBalls().filter((b) => b.game === s.game && b.innings === co.innings && b.over === co.over).reverse();
      for (const b of mine) over.append(chip(b));
    }
    box.append(over);
  }

  function renderSummaries() {
    const box = $('#summaries');
    box.hidden = !S.summaries.length;
    clear(box);
    for (const sm of S.summaries.slice(0, 2)) {
      box.append(h('article', { class: 'summary' },
        h('h3', { text: `Innings ${sm.innings} summary${sm.source === 'llm' ? ' · AI' : ''}` }),
        h('p', { text: sm.summary }),
        h('ul', {}, sm.highlights.map((x) => h('li', { text: x })))));
    }
  }

  function renderFeed() {
    const p = $('#panel-feed');
    if (!S.loaded) {
      clear(p);
      p.append(h('div', { class: 'skel skel-lg' }), h('div', { class: 'skel' }), h('div', { class: 'skel' }));
      return;
    }
    const balls = sortedBalls().slice(0, 90);
    clear(p);
    if (!balls.length) { p.append(h('div', { class: 'empty', text: 'No deliveries yet. The first ball will appear here the moment it is bowled.' })); return; }
    const groups = [];
    for (const b of balls) {
      const key = `${b.game}-${b.innings}-${b.over}`;
      let g = groups[groups.length - 1];
      if (!g || g.key !== key) { g = { key, game: b.game, innings: b.innings, over: b.over, balls: [] }; groups.push(g); }
      g.balls.push(b);
    }
    const cur = S.match && S.match.currentOver;
    const log = h('div', { role: 'feed', 'aria-label': 'Ball by ball', 'aria-busy': 'false', class: 'panel' });
    for (const g of groups) {
      const runs = g.balls.reduce((a, b) => a + b.runs, 0);
      const inProgress = cur && cur.over === g.over && cur.innings === g.innings && S.match.game === g.game;
      const block = h('section', { class: 'over-block', 'aria-label': `Over ${g.over}` },
        h('div', { class: 'over-head' }, h('div', { text: `Innings ${g.innings} · Over ${g.over}` }), h('span', { text: `${runs} run${runs === 1 ? '' : 's'}${inProgress ? ' · in progress' : ''}` })));
      for (const b of g.balls) {
        const isNew = S.newSeqs.has(b.seq);
        block.append(h('article', { class: `ball${b.wicket ? ' is-wicket' : ''}${isNew ? ' new' : ''}`, 'aria-label': `Ball ${b.label}` },
          chip(b),
          h('div', {},
            h('div', { class: 'who', text: `${b.label} · ${b.bowler} to ${b.batter}` }),
            b.commentary ? h('p', { class: 'txt', text: b.commentary }) : h('p', { class: 'txt pending', text: 'Commentary loading...' }))));
      }
      log.append(block);
    }
    p.append(log);
    S.newSeqs.clear();
  }

  function renderPredict() {
    const p = clear($('#panel-predict'));
    const m = S.match; const n = m && m.nextOver;
    p.append(h('h2', { text: 'Predict the next over' }));
    if (!m || !n || m.status === 'completed') { p.append(h('div', { class: 'empty', text: m && m.status === 'completed' ? 'This match is over. Predictions are closed.' : 'Predictions open when the match starts.' })); return; }
    const team = n.innings === (m.score ? m.score.innings : 1) && m.score ? m.score.battingTeam : (n.innings === 1 ? m.teamA : m.teamB);
    const mine = S.myPreds.find((x) => x.game === n.game && x.innings === n.innings && x.over === n.over);
    p.append(h('div', { class: 'card' },
      h('p', {}, h('b', { text: `Over ${n.over}` }), ` · ${team}, innings ${n.innings}`),
      h('p', { class: 'hint', text: 'How many runs will this over score? Locks the moment the over starts. 10 points for the right bucket, 3 for the next one.' }),
      h('div', { class: 'buckets', role: 'group', 'aria-label': `Runs in over ${n.over}` },
        BUCKETS.map(([val, label]) => h('button', {
          class: 'bucket', type: 'button', 'aria-pressed': mine && mine.bucket === val ? 'true' : 'false', disabled: !!mine,
          onclick: () => predict(n, val),
        }, label, h('small', { text: 'runs' })))),
      h('p', { class: 'hint', role: 'status', text: mine ? `Locked in: ${mine.bucket} runs. Good luck!` : (S.user ? 'Tap a bucket to lock in your prediction.' : 'Log in to make a prediction.') })));
    p.append(h('h2', { text: 'Your predictions' }));
    if (!S.user) { p.append(h('div', { class: 'empty' }, 'Log in to see your predictions. ', h('button', { class: 'link', type: 'button', onclick: () => openAuth('login') }, 'Log in'))); return; }
    if (!S.myPreds.length) { p.append(h('div', { class: 'empty', text: 'No predictions yet - pick a bucket above.' })); return; }
    p.append(h('ul', { class: 'list' }, S.myPreds.slice(0, 10).map((x) => h('li', {},
      h('span', { text: `Innings ${x.innings} · Over ${x.over} · ${x.bucket}` }),
      x.scored ? h('span', { class: `badge ${x.points === 10 ? 'win' : x.points ? 'part' : ''}`, text: `+${x.points}` }) : h('span', { class: 'badge', text: 'pending' })))));
  }

  async function predict(n, bucket) {
    if (!S.user) { openAuth('login'); return; }
    try {
      await api(mp('/predictions'), { method: 'POST', body: { innings: n.innings, over: n.over, bucket } });
      toast(`Locked in ${bucket} for over ${n.over}`);
      await loadMine();
    } catch (e) {
      if (e.status === 401) { logout(true); openAuth('login'); }
      else if (e.status === 409) { toast(e.body && e.body.error === 'over_locked' ? 'Too late - that over already started' : 'You already predicted this over', 'bad'); await loadMine(); }
      else toast(e.status === 0 ? 'You are offline' : (e.message || 'Could not save prediction'), 'bad');
    }
    render();
  }

  function renderBoard() {
    const p = clear($('#panel-board'));
    p.append(h('h2', { text: 'Prediction leaderboard' }));
    if (!S.leaderboard.length) { p.append(h('div', { class: 'empty', text: 'No scores yet. Predictions are scored when each over ends.' })); return; }
    p.append(h('div', { class: 'tbl-wrap' }, h('table', {},
      h('caption', { class: 'sr-only', text: 'Leaderboard' }),
      h('thead', {}, h('tr', {}, h('th', { scope: 'col', text: '#' }), h('th', { scope: 'col', text: 'Fan' }), h('th', { scope: 'col', class: 'num', text: 'Right' }), h('th', { scope: 'col', class: 'num', text: 'Points' }))),
      h('tbody', {}, S.leaderboard.slice(0, 25).map((r) => h('tr', { class: S.user && S.user.id === r.userId ? 'me' : '' },
        h('td', { text: String(r.rank) }), h('td', { text: r.name + (S.user && S.user.id === r.userId ? ' (you)' : '') }),
        h('td', { class: 'num', text: String(r.correct) }), h('td', { class: 'num' }, h('b', { text: String(r.points) }))))))));
  }

  function renderChatList(stick) {
    const p = $('#panel-chat');
    let log = $('#chatlog');
    if (!log) {
      clear(p);
      p.append(h('h2', { text: 'Fan chat' }));
      log = h('div', { id: 'chatlog', class: 'chatlog', role: 'log', 'aria-live': 'polite', 'aria-label': 'Chat messages', tabindex: '0' });
      p.append(log, h('p', { id: 'chatErr', class: 'err', role: 'alert', hidden: true }), buildComposer());
    }
    const nearBottom = stick || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    clear(log);
    if (!S.chat.length) log.append(h('div', { class: 'empty', text: 'No messages yet. Say something about that last over!' }));
    for (const m of S.chat) {
      log.append(h('div', { class: `msg${S.user && S.user.id === m.userId ? ' mine' : ''}` }, h('b', { text: m.name }), h('time', { text: fmtTime(m.ts) }), h('div', { text: m.text })));
    }
    if (nearBottom) log.scrollTop = log.scrollHeight;
  }

  function buildComposer() {
    const input = h('input', { id: 'chatIn', type: 'text', maxlength: '280', autocomplete: 'off', 'aria-label': 'Message', placeholder: S.user ? 'Message the fans...' : 'Log in to chat' });
    const btn = h('button', { class: 'btn btn-primary', type: 'submit', id: 'chatSend' }, 'Send');
    const form = h('form', { class: 'composer', id: 'chatForm', novalidate: true }, input, btn);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      if (!S.user) { openAuth('login'); return; }
      const err = $('#chatErr'); err.hidden = true;
      btn.disabled = true;
      try {
        await api(mp('/chat'), { method: 'POST', body: { text } });
        input.value = '';
      } catch (ex) {
        let msg = ex.message;
        if (ex.status === 401) { logout(true); openAuth('login'); msg = 'Please log in again.'; }
        else if (ex.status === 422) msg = 'Blocked by moderation - please keep it friendly.';
        else if (ex.status === 429) {
          const wait = (ex.body && ex.body.retryAfterSec) || ex.retryAfter || 5;
          msg = `Slow down - you can send again in ${wait}s.`;
          setTimeout(() => { err.hidden = true; }, wait * 1000);
        } else if (ex.status === 0) msg = 'You are offline.';
        err.textContent = msg; err.hidden = false;
      } finally { btn.disabled = false; input.focus(); }
    });
    return form;
  }

  function renderAsk() {
    const p = clear($('#panel-ask'));
    const input = h('input', { id: 'askIn', type: 'text', maxlength: '300', autocomplete: 'off', 'aria-label': 'Ask the match a question', placeholder: 'e.g. Who is the top scorer?' });
    const form = h('form', { class: 'composer', novalidate: true }, input, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Ask'));
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR) {
      const mic = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Ask with your voice', title: 'Ask with your voice' },
        h('span', { 'aria-hidden': 'true', text: '🎤' }));
      mic.addEventListener('click', () => {
        const rec = new SR(); rec.lang = 'en-IN'; rec.interimResults = false; rec.maxAlternatives = 1;
        mic.setAttribute('aria-pressed', 'true'); toast('Listening...');
        rec.onresult = (ev) => { input.value = ev.results[0][0].transcript; ask(input.value); };
        rec.onerror = () => toast('Could not hear that - try again', 'bad');
        rec.onend = () => mic.setAttribute('aria-pressed', 'false');
        try { rec.start(); } catch { /* already running */ }
      });
      form.insertBefore(mic, form.lastChild);
    }
    form.addEventListener('submit', (e) => { e.preventDefault(); ask(input.value); });
    p.append(h('h2', { text: 'Ask the match' }),
      h('p', { class: 'hint', text: 'Answers come only from this match\'s recorded data. If the data cannot answer, I will say so.' }),
      form,
      h('div', { class: 'chips', 'aria-label': 'Suggested questions' }, ['Who is the top scorer?', 'What is the score?', 'Who took the most wickets?', 'How many sixes so far?', 'What is the required run rate?', 'Who got out last?'].map((q) => h('button', { class: 'sugg', type: 'button', onclick: () => ask(q) }, q))),
      'speechSynthesis' in window ? h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: S.voice, onchange: (e) => { S.voice = e.target.checked; ls.set('kb:voice', S.voice ? '1' : '0'); } }), 'Read answers aloud') : null,
      h('div', { id: 'askLog', class: 'panel', role: 'log', 'aria-live': 'polite' }));
    drawAsks();
  }
  function drawAsks() {
    const log = $('#askLog'); if (!log) return;
    clear(log);
    if (!S.asks.length) { log.append(h('div', { class: 'empty', text: 'Ask anything about the scores, batters, bowlers, overs or extras.' })); return; }
    for (const a of S.asks) {
      log.append(h('div', { class: 'qa' }, h('div', { class: 'q', text: a.q }),
        a.pending ? h('div', { class: 'a', 'aria-busy': 'true', text: 'Checking the scorecard...' })
          : h('div', { class: `a${a.refused ? ' refused' : ''}` }, a.a, h('span', { class: 'src', text: a.error ? 'error' : a.refused ? "Can't answer from match data" : a.source === 'llm' ? 'AI answer, checked against match data' : 'From match data' }))));
    }
    log.scrollIntoView({ block: 'nearest' });
  }
  async function ask(question) {
    const q = String(question || '').trim();
    if (!q) return;
    const entry = { q, pending: true }; S.asks.unshift(entry); drawAsks();
    $('#askIn').value = '';
    try {
      const r = await api(mp('/ask'), { method: 'POST', body: { question: q } });
      Object.assign(entry, { pending: false, a: r.answer, refused: r.refused, source: r.source });
      if (S.voice && 'speechSynthesis' in window) { speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance(r.answer)); }
    } catch (e) {
      Object.assign(entry, { pending: false, error: true, a: e.status === 429 ? 'Too many questions - give it a moment.' : e.status === 0 ? 'You are offline.' : 'Something went wrong. Try again.' });
    }
    drawAsks();
  }

  function renderCard() {
    const p = clear($('#panel-card'));
    p.append(h('h2', { text: 'Scorecard' }));
    if (!S.card) { p.append(h('div', { class: 'empty', text: S.loaded ? 'Scorecard appears after the first ball.' : 'Loading scorecard...' })); return; }
    for (const inn of S.card.innings) {
      p.append(h('h3', { text: `${inn.battingTeam} ${inn.runs}/${inn.wickets} (${inn.overs} ov)` }));
      p.append(h('div', { class: 'tbl-wrap' }, h('table', {},
        h('caption', { class: 'sr-only', text: `${inn.battingTeam} batting` }),
        h('thead', {}, h('tr', {}, ['Batter', 'R', 'B', '4s', '6s', 'SR'].map((t, i) => h('th', { scope: 'col', class: i ? 'num' : '', text: t })))),
        h('tbody', {}, inn.batters.map((b) => h('tr', {},
          h('td', {}, b.name, h('div', { class: 'hint', text: b.out ? b.dismissal : 'not out' })),
          h('td', { class: 'num', text: String(b.runs) }), h('td', { class: 'num', text: String(b.balls) }),
          h('td', { class: 'num', text: String(b.fours) }), h('td', { class: 'num', text: String(b.sixes) }),
          h('td', { class: 'num', text: b.balls ? ((b.runs / b.balls) * 100).toFixed(1) : '-' })))),
        h('tfoot', {}, h('tr', {}, h('td', { text: 'Extras' }), h('td', { class: 'num', colspan: '5', text: `${inn.extras.total} (wd ${inn.extras.wide}, nb ${inn.extras.noball}, b ${inn.extras.bye}, lb ${inn.extras.legbye})` }))))));
      p.append(h('div', { class: 'tbl-wrap' }, h('table', {},
        h('caption', { class: 'sr-only', text: 'Bowling' }),
        h('thead', {}, h('tr', {}, ['Bowler', 'O', 'R', 'W'].map((t, i) => h('th', { scope: 'col', class: i ? 'num' : '', text: t })))),
        h('tbody', {}, inn.bowlers.map((b) => h('tr', {}, h('td', { text: b.name }), h('td', { class: 'num', text: b.overs }), h('td', { class: 'num', text: String(b.runs) }), h('td', { class: 'num', text: String(b.wickets) })))))));
    }
    if (S.offline) p.append(h('p', { class: 'hint', text: 'Showing the last scorecard saved on this device.' }));
  }

  // ---------------------------------------------------------------- auth UI
  let authMode = 'login';
  function renderAuth() {
    $('#authBtn').textContent = S.user ? `${S.user.name.split(' ')[0]} · Log out` : 'Log in';
    $('#authBtn').setAttribute('aria-label', S.user ? `Logged in as ${S.user.name}. Log out` : 'Log in');
  }
  function openAuth(mode) {
    authMode = mode;
    $('#authTitle').textContent = mode === 'login' ? 'Log in' : 'Create account';
    $('#authSubmit').textContent = mode === 'login' ? 'Log in' : 'Sign up';
    $('#authSwitch').textContent = mode === 'login' ? 'New here? Create an account' : 'Have an account? Log in';
    $('#nameRow').hidden = mode === 'login';
    $('#fPass').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
    $('#authErr').hidden = true;
    const d = $('#authDlg');
    if (!d.open) d.showModal();
    ($('#nameRow').hidden ? $('#fEmail') : $('#fName')).focus();
  }
  function logout(silent) {
    S.token = null; S.user = null; S.myPreds = [];
    ls.del('kb:token'); ls.del('kb:user');
    renderAuth(); render();
    if (!silent) toast('Logged out');
  }
  $('#authBtn').addEventListener('click', () => (S.user ? logout() : openAuth('login')));
  $('#authCancel').addEventListener('click', () => $('#authDlg').close());
  $('#authSwitch').addEventListener('click', () => openAuth(authMode === 'login' ? 'signup' : 'login'));
  $('#authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#authErr'); err.hidden = true;
    const email = $('#fEmail').value.trim(); const password = $('#fPass').value;
    if (!email || !password) { err.textContent = 'Enter your email and password.'; err.hidden = false; return; }
    const btn = $('#authSubmit'); btn.disabled = true;
    try {
      const body = authMode === 'login' ? { email, password } : { email, password, name: $('#fName').value.trim() };
      const r = await api(`/api/auth/${authMode === 'login' ? 'login' : 'signup'}`, { method: 'POST', body });
      S.token = r.token; S.user = r.user;
      ls.set('kb:token', r.token); ls.set('kb:user', JSON.stringify(r.user));
      $('#authDlg').close(); $('#fPass').value = '';
      toast(`Welcome, ${r.user.name}!`);
      await loadMine(); render();
    } catch (ex) {
      err.textContent = ex.status === 401 ? 'Incorrect email or password.' : ex.status === 409 ? 'That email is already registered - try logging in.'
        : ex.status === 429 ? 'Too many attempts. Wait a minute and try again.' : ex.status === 0 ? 'You are offline.' : (ex.message || 'Something went wrong.');
      err.hidden = false;
    } finally { btn.disabled = false; }
  });

  // ---------------------------------------------------------------- data loading
  async function loadState() {
    const st = await api(mp());
    S.match = st;
    ls.set(`kb:state:${S.matchId}`, JSON.stringify({ st, at: Date.now() }));
    return st;
  }
  async function loadCard() {
    try {
      const c = await api(mp('/scorecard'));
      S.card = c; S.offline = false;
      ls.set(`kb:card:${S.matchId}`, JSON.stringify({ c, at: Date.now() }));
    } catch { /* keep the cached one */ }
    if (S.tab === 'card') renderCard();
  }
  async function loadMine() {
    if (!S.user) { S.myPreds = []; return; }
    try { S.myPreds = (await api(mp('/predictions/mine'))).predictions; } catch (e) { if (e.status === 401) logout(true); }
  }
  async function loadSide() {
    try { S.leaderboard = (await api(mp('/leaderboard'))).leaderboard; } catch { /* ignore */ }
    try { S.chat = (await api(mp('/chat'))).messages; } catch { /* ignore */ }
    try { S.summaries = (await api(mp('/summaries'))).summaries; } catch { /* ignore */ }
    await loadMine();
  }

  let booting = 0;
  async function boot() {
    const id = ++booting;
    S.loaded = false; S.loadError = null; S.balls.clear(); S.lastSeq = 0; S.card = null; S.asks = [];
    render();
    try {
      S.matches = (await api('/api/matches')).matches;
      if (!S.matches.some((m) => m.id === S.matchId)) S.matchId = S.matches[0] ? S.matches[0].id : 'demo';
      fillPicker();
      const st = await loadState();
      const from = Math.max(0, st.lastSeq - 60);
      const { balls } = await api(mp(`/balls?since=${from}`));
      if (id !== booting) return;
      balls.forEach(addBall);
      S.lastSeq = Math.max(S.lastSeq, st.lastSeq);
      S.loaded = true; S.offline = false; setOfflineBanner('');
      render();
      loadSide().then(render); loadCard();
      connect(true);
    } catch (e) {
      if (id !== booting) return;
      // offline / server down: show the last saved scoreboard + scorecard
      let cached = null; try { cached = JSON.parse(ls.get(`kb:state:${S.matchId}`) || 'null'); } catch { /* ignore */ }
      if (cached && cached.st) {
        S.match = cached.st; S.loaded = true; S.offline = true;
        try { const c = JSON.parse(ls.get(`kb:card:${S.matchId}`) || 'null'); if (c) S.card = c.c; } catch { /* ignore */ }
        setOfflineBanner(`Offline - showing the last scoreboard saved at ${fmtTime(cached.at)}. It will refresh when you are back online.`);
        setConn('off');
      } else {
        S.loadError = e.status === 0 ? 'You are offline and nothing is saved yet.' : 'Could not load the match.';
      }
      render();
      scheduleReconnect();
    }
  }
  function fillPicker() {
    const sel = clear($('#matchPick'));
    for (const m of S.matches) sel.append(h('option', { value: m.id, selected: m.id === S.matchId, text: `${m.title}${m.status === 'completed' ? ' (final)' : ''}` }));
  }
  $('#matchPick').addEventListener('change', (e) => { S.matchId = e.target.value; ls.set('kb:match', S.matchId); closeSocket(); S.chat = []; $('#panel-chat').replaceChildren(); boot(); });

  // ---------------------------------------------------------------- websocket (with replay-on-reconnect)
  let ws = null; let retries = 0; let rtimer = 0; let pinger = 0; let lastRx = 0;
  function closeSocket() { clearTimeout(rtimer); clearInterval(pinger); if (ws) { ws.onclose = null; ws.close(); ws = null; } }
  function scheduleReconnect() {
    clearTimeout(rtimer);
    const delay = Math.min(8000, 400 * 2 ** retries) * (0.7 + Math.random() * 0.6);
    retries += 1;
    rtimer = setTimeout(() => (S.loaded && !S.offline ? connect(false) : boot()), delay);
  }
  function connect(first) {
    closeSocket();
    setConn(first ? 'wait' : 'retry');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    // "since" = the last seq this client processed: the server replays everything after it, in order, before going live
    const sock = new WebSocket(`${proto}://${location.host}/ws?matchId=${encodeURIComponent(S.matchId)}&since=${S.lastSeq}`);
    ws = sock;
    sock.onopen = () => { retries = 0; lastRx = Date.now(); setConn('live'); setOfflineBanner(''); };
    sock.onmessage = (ev) => { lastRx = Date.now(); if (S.conn !== 'live') setConn('live'); let m; try { m = JSON.parse(ev.data); } catch { return; } onMessage(m); };
    sock.onclose = () => { if (ws !== sock) return; clearInterval(pinger); setConn(navigator.onLine ? 'retry' : 'off'); scheduleReconnect(); };
    sock.onerror = () => { try { sock.close(); } catch { /* ignore */ } };
    clearInterval(pinger);
    pinger = setInterval(() => {
      if (sock.readyState !== 1) return;
      if (Date.now() - lastRx > 30000) { sock.close(); return; }      // half-open connection: force a reconnect
      sock.send('{"type":"ping"}');
    }, 10000);
  }
  // back online: always re-sync. A socket that looks open may be half-dead, and the replay protocol makes reconnecting free.
  window.addEventListener('online', () => { setOfflineBanner(''); retries = 0; if (S.loaded && !S.offline) connect(false); else boot(); });
  window.addEventListener('offline', () => setConn('off'));
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.loaded && (!ws || ws.readyState > 1)) { retries = 0; connect(false); } });

  let cardTimer = 0;
  function onMessage(m) {
    switch (m.type) {
      case 'hello':
        if (m.lastSeq < S.lastSeq) { S.balls.clear(); S.lastSeq = 0; boot(); }       // server was reset: start clean
        break;
      case 'synced':
        if (m.replayed > 0) loadState().then(() => { loadCard(); render(); }).catch(() => {});
        break;
      case 'ball': {
        const fresh = addBall(m);
        if (!m.replay) S.newSeqs.add(m.seq);
        if (S.match && m.score) {
          const changedInnings = !S.match.score || S.match.score.innings !== m.score.innings || S.match.game !== m.score.game;
          Object.assign(S.match, { score: m.score, nextOver: m.nextOver, currentOver: m.currentOver, result: m.result, lastSeq: Math.max(S.match.lastSeq || 0, m.seq), game: m.score.game, currentInnings: m.score.innings });
          if (changedInnings) loadState().then(render).catch(() => {});
          ls.set(`kb:state:${S.matchId}`, JSON.stringify({ st: S.match, at: Date.now() }));
        }
        if (fresh && !m.replay) {
          announce(m.wicket ? `Wicket! ${m.score ? `${m.score.runs} for ${m.score.wickets}` : ''}` : (m.over && m.ballInOver === 6 && m.score ? `End of over ${m.over}. ${m.score.runs} for ${m.score.wickets}` : ''));
          if (m.wicket) onWicket(m);
        }
        render();
        break;
      }
      case 'commentary': { const b = S.balls.get(m.seq); if (b) { b.commentary = m.text; b.commentarySource = m.source; render(); } break; }
      case 'over':
        loadMine().then(render); clearTimeout(cardTimer); cardTimer = setTimeout(loadCard, 400); break;
      case 'leaderboard': S.leaderboard = m.leaderboard; if (S.tab === 'board') renderBoard(); break;
      case 'chat':
        if (!S.chat.some((x) => x.id === m.message.id)) { S.chat.push(m.message); if (S.chat.length > 200) S.chat.shift(); if (S.tab === 'chat') renderChatList(); }
        break;
      case 'summary':
        S.summaries = [{ game: m.game, innings: m.innings, summary: m.summary, highlights: m.highlights, source: m.source }, ...S.summaries.filter((x) => !(x.game === m.game && x.innings === m.innings))];
        render(); break;
      case 'result': if (S.match) { S.match.result = m.result; render(); } break;
      case 'state': loadState().then(render).catch(() => {}); break;
      default: break;
    }
  }

  // ---------------------------------------------------------------- wicket alerts (bonus)
  function onWicket(m) {
    const text = `WICKET! ${m.dismissed || m.batter} ${m.wicketKind === 'run out' ? 'run out' : `${m.wicketKind} b ${m.bowler}`}${m.score ? ` - ${m.score.runs}/${m.score.wickets}` : ''}`;
    toast(text, 'wicket');
    if (S.alerts && 'Notification' in window && Notification.permission === 'granted' && document.hidden) {
      navigator.serviceWorker.ready.then((reg) => reg.showNotification('Wicket - Krikbuzz Live', { body: text, tag: `wicket-${m.seq}`, icon: '/icon-192.png', badge: '/icon-192.png', vibrate: [120, 60, 120] }))
        .catch(() => { try { new Notification('Wicket - Krikbuzz Live', { body: text }); } catch { /* ignore */ } });
    }
  }
  const alertsBtn = $('#alertsBtn');
  function paintAlerts() {
    alertsBtn.setAttribute('aria-pressed', S.alerts ? 'true' : 'false');
    alertsBtn.setAttribute('aria-label', S.alerts ? 'Wicket alerts on' : 'Wicket alerts off');
  }
  alertsBtn.addEventListener('click', async () => {
    if (!('Notification' in window)) { toast('This browser does not support notifications', 'bad'); return; }
    if (S.alerts) { S.alerts = false; ls.set('kb:alerts', '0'); paintAlerts(); toast('Wicket alerts off'); return; }
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (perm === 'granted') { S.alerts = true; ls.set('kb:alerts', '1'); toast('You will be alerted on every wicket when this tab is in the background'); }
    else toast('Notifications are blocked in your browser settings', 'bad');
    paintAlerts();
  });
  paintAlerts();

  // ---------------------------------------------------------------- tabs (roving tabindex, arrow keys)
  const tabs = [...document.querySelectorAll('[role=tab]')];
  function selectTab(name, focus) {
    S.tab = name;
    for (const t of tabs) {
      const on = t.dataset.tab === name;
      t.setAttribute('aria-selected', String(on)); t.tabIndex = on ? 0 : -1;
      $(`#panel-${t.dataset.tab}`).hidden = !on;
      if (on && focus) t.focus();
    }
    if (name === 'predict') { renderPredict(); loadMine().then(() => S.tab === 'predict' && renderPredict()); }
    if (name === 'board') { renderBoard(); api(mp('/leaderboard')).then((r) => { S.leaderboard = r.leaderboard; if (S.tab === 'board') renderBoard(); }).catch(() => {}); }
    if (name === 'chat') { clear($('#panel-chat')); renderChatList(true); }
    if (name === 'ask') renderAsk();
    if (name === 'card') { renderCard(); loadCard(); }
    if (name === 'feed') renderFeed();
  }
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => selectTab(t.dataset.tab));
    t.addEventListener('keydown', (e) => {
      const k = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (k) { e.preventDefault(); const n = tabs[(i + k + tabs.length) % tabs.length]; selectTab(n.dataset.tab, true); n.scrollIntoView({ inline: 'center', block: 'nearest' }); }
      if (e.key === 'Home') { e.preventDefault(); selectTab(tabs[0].dataset.tab, true); }
      if (e.key === 'End') { e.preventDefault(); selectTab(tabs[tabs.length - 1].dataset.tab, true); }
    });
  });

  // ---------------------------------------------------------------- PWA
  if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));

  renderAuth();
  boot();
})();

'use strict';
/**
 * AI layer: commentary, moderation, "Ask the match", innings summaries.
 *
 * Design rules (the answer to "how do you stop the AI inventing stats?"):
 *  1. The model only ever sees structured data we built from the DB (ball row / snapshot).
 *  2. Every number in a model reply must appear in that data; otherwise the reply is discarded
 *     and a deterministic template / answer built straight from the data is used instead.
 *  3. Questions are answered by a deterministic intent engine FIRST. The LLM is only a fallback
 *     for phrasings we don't recognise, and is told to reply REFUSE when data can't answer.
 *  4. Everything has a timeout and never blocks the live feed.
 *
 * Providers (OpenAI-compatible chat API, or Gemini). Set one of:
 *   GROQ_API_KEY | OPENROUTER_API_KEY | GEMINI_API_KEY   (LLM_MODEL optional)
 * With no key the whole app still works using the deterministic paths.
 */

const PROVIDERS = {
  groq: { url: 'https://api.groq.com/openai/v1/chat/completions', model: 'llama-3.1-8b-instant', key: 'GROQ_API_KEY' },
  openrouter: { url: 'https://openrouter.ai/api/v1/chat/completions', model: 'meta-llama/llama-3.1-8b-instruct', key: 'OPENROUTER_API_KEY' },
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/models', model: 'gemini-2.0-flash', key: 'GEMINI_API_KEY' },
};

function activeProvider(env = process.env) {
  if (env.LLM_DISABLED === '1') return null;
  const order = env.LLM_PROVIDER ? [env.LLM_PROVIDER] : ['groq', 'gemini', 'openrouter'];
  for (const name of order) {
    const p = PROVIDERS[name];
    if (p && env[p.key]) return { name, ...p, model: env.LLM_MODEL || p.model, apiKey: env[p.key] };
  }
  return null;
}

async function llm(system, user, { timeoutMs = 2500, maxTokens = 120, env = process.env } = {}) {
  const p = activeProvider(env);
  if (!p) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    if (p.name === 'gemini') {
      const r = await fetch(`${p.url}/${p.model}:generateContent?key=${p.apiKey}`, {
        method: 'POST', signal: ctl.signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { temperature: 0.4, maxOutputTokens: maxTokens },
        }),
      });
      if (!r.ok) return null;
      const j = await r.json();
      return (j.candidates?.[0]?.content?.parts?.[0]?.text || '').trim() || null;
    }
    const r = await fetch(p.url, {
      method: 'POST', signal: ctl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${p.apiKey}` },
      body: JSON.stringify({
        model: p.model, temperature: 0.4, max_tokens: maxTokens,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return (j.choices?.[0]?.message?.content || '').trim() || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// number grounding
// ---------------------------------------------------------------------------
function collectNumbers(value, set = new Set()) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    set.add(String(value));
    if (Number.isInteger(value)) set.add(String(value));
    else set.add(value.toFixed(2)), set.add(value.toFixed(1));
  } else if (typeof value === 'string') {
    for (const m of value.match(/\d+(?:\.\d+)?/g) || []) set.add(m);
  } else if (Array.isArray(value)) {
    value.forEach((v) => collectNumbers(v, set));
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach((v) => collectNumbers(v, set));
  }
  return set;
}

const SMALL_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

/** True when every number mentioned in `text` exists in `allowed` (words like "four"/"six" count too). */
function numbersGrounded(text, allowed) {
  for (const m of text.match(/\d+(?:\.\d+)?/g) || []) {
    if (!allowed.has(m) && !allowed.has(String(Number(m)))) return false;
  }
  // spelled-out numbers other than the cricket terms "four"/"six" must be in data
  for (const w of text.toLowerCase().match(/\b(one|two|three|five|seven|eight|nine|ten)\b/g) || []) {
    if (['one'].includes(w)) continue; // "one run", "no-one" are common & harmless in a one-ball context
    if (!allowed.has(String(SMALL_WORDS[w]))) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 1. commentary
// ---------------------------------------------------------------------------
function templateCommentary(b, score) {
  const who = b.batter; const bowl = b.bowler;
  const runsTxt = (n) => (n === 1 ? 'a single' : n === 2 ? 'two runs' : n === 3 ? 'three runs' : `${n} runs`);
  let line;
  if (b.wicket) {
    const how = { bowled: `${bowl} crashes through and bowls ${b.dismissed}!`, caught: `${b.dismissed} holes out off ${bowl}, caught!`,
      lbw: `${bowl} traps ${b.dismissed} in front, LBW!`, 'run out': `Mix-up in the middle, ${b.dismissed} is run out!` };
    line = `WICKET! ${how[b.wicketKind] || `${b.dismissed} is out.`}`;
  } else if (b.extraType === 'wide') line = `Wide from ${bowl}, a free run to the total.`;
  else if (b.extraType === 'noball') line = `No-ball from ${bowl}${b.batRuns ? `, and ${who} cashes in for ${runsTxt(b.batRuns)}` : ''}. Free hit next.`;
  else if (b.extraType === 'bye') line = `Beaten all ends, they scamper a bye.`;
  else if (b.extraType === 'legbye') line = `Off the pads for a leg bye.`;
  else if (b.batRuns === 6) line = `SIX! ${who} sends ${bowl} into the stands.`;
  else if (b.batRuns === 4) line = `FOUR! ${who} finds the gap, races away to the fence.`;
  else if (b.batRuns === 0) line = `Dot ball. ${bowl} keeps ${who} quiet.`;
  else line = `${who} works it away for ${runsTxt(b.batRuns)}.`;
  if (score) line += ` ${score.runs}/${score.wickets} after ${score.overs}.`;
  return line;
}

/** Commentary for one ball from the ball data only. Always resolves quickly; never throws. */
async function commentary(ball, score, opts = {}) {
  const fallback = templateCommentary(ball, score);
  const data = {
    over: ball.label, batter: ball.batter, bowler: ball.bowler, batRuns: ball.batRuns, extras: ball.extras,
    extraType: ball.extraType, wicket: ball.wicket, wicketKind: ball.wicketKind, dismissed: ball.dismissed,
    score: score && { runs: score.runs, wickets: score.wickets, overs: score.overs },
  };
  const out = await llm(
    'You are a lively cricket commentator. Write ONE short line (max 25 words) about this single delivery. ' +
    'Use ONLY the facts in the JSON. Do not mention any statistic, name or number that is not in the JSON. No hashtags.',
    JSON.stringify(data), { timeoutMs: opts.timeoutMs || 2500, maxTokens: 60, env: opts.env || process.env });
  if (out) {
    const line = out.replace(/\s+/g, ' ').replace(/^["']|["']$/g, '');
    if (line.length <= 200 && numbersGrounded(line, collectNumbers(data))) return { text: line, source: 'llm' };
  }
  return { text: fallback, source: 'template' };
}

// ---------------------------------------------------------------------------
// 2. moderation
// ---------------------------------------------------------------------------
const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i' };
const BAD_WORDS = [
  'fuck', 'shit', 'bitch', 'asshole', 'bastard', 'dickhead', 'cunt', 'slut', 'whore', 'retard', 'nigger', 'nigga', 'faggot',
  'motherfucker', 'bullshit', 'pussy', 'wanker',
  // Hinglish
  'madarchod', 'behenchod', 'bhenchod', 'chutiya', 'chutiye', 'gandu', 'harami', 'haramzada', 'bhosdike', 'bhosadi', 'randi',
  'kutta', 'kutiya', 'lauda', 'lund', 'gaandu', 'saala', 'saale', 'bsdk', 'mc', 'bc', 'mkc',
];
const BAD_PHRASES = [
  /\bkill (yourself|urself|him|her|them|you)\b/, /\bkys\b/, /\bgo die\b/, /\bi (will|ll|am going to) (kill|hurt|beat|rape) /,
  /\bterrorist(s)?\b.*\b(muslim|hindu|sikh|christian)/, /\b(muslim|hindu|sikh|christian|dalit)s? (are|r) (all )?(dirty|animals|trash|filth|vermin)/,
  /\bgo back to (pakistan|india|your country)\b/, /\b(you|u) (are|r) (a )?(piece of )?(shit|trash|garbage)\b/,
  /\bmaar (dunga|dalunga|denge)\b/, /\bmar ja\b/,
];

function normalize(text) {
  let t = text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  t = t.replace(/[01345@$!7]/g, (c) => LEET[c] || c);
  t = t.replace(/(.)\1{2,}/g, '$1$1'); // fuuuuck -> fuuck
  return t;
}
const squash = (t) => t.replace(/[^a-z]/g, '').replace(/(.)\1+/g, '$1'); // f.u.c.k / fuuck -> fuk

const BAD_SQUASHED = BAD_WORDS.filter((w) => w.length >= 5).map((w) => squash(w));

function localModeration(text) {
  const t = normalize(text);
  const words = t.split(/[^a-z]+/).filter(Boolean);
  for (const w of words) if (BAD_WORDS.includes(w) || BAD_WORDS.includes(w.replace(/(.)\1+/g, '$1'))) return { allowed: false, reason: 'abusive_language', by: 'rules' };
  for (const re of BAD_PHRASES) if (re.test(t)) return { allowed: false, reason: 'abusive_language', by: 'rules' };
  // spaced-out / dotted obfuscation: "f u c k", "s.h.i.t"
  const sq = squash(t);
  const sqWords = BAD_WORDS.filter((w) => w.length >= 4).map(squash);
  for (const w of sqWords) if (sq.includes(w) && /[^a-z0-9]/.test(text.toLowerCase())) {
    // only flag when the bad word is not a substring of a normal word (e.g. "scunthorpe", "assassin")
    const joined = words.join('');
    if (joined.includes(w) && !words.some((x) => x.includes(w))) return { allowed: false, reason: 'abusive_language', by: 'rules' };
  }
  for (const w of BAD_SQUASHED) if (words.some((x) => x === w)) return { allowed: false, reason: 'abusive_language', by: 'rules' };
  return { allowed: true };
}

/** Rules first (instant, offline), then the LLM as a second opinion for subtle abuse. Fails open to the rules verdict. */
async function moderate(text, opts = {}) {
  const local = localModeration(text);
  if (!local.allowed) return local;
  const out = await llm(
    'You moderate a live cricket fan chat. Reply with exactly one word: BLOCK if the message contains slurs, hate speech, ' +
    'harassment, threats, sexual content or personal attacks on a person; otherwise ALLOW. Banter about teams, players ' +
    'or umpiring ("worst shot ever", "umpire needs glasses") is ALLOW.',
    text.slice(0, 500), { timeoutMs: opts.timeoutMs || 1500, maxTokens: 5, env: opts.env || process.env });
  if (out && /^\s*block/i.test(out)) return { allowed: false, reason: 'abusive_language', by: 'llm' };
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// 3. Ask the match
// ---------------------------------------------------------------------------
const REFUSAL = "I can only answer from this match's recorded data (scores, batters, bowlers, overs, extras, wickets). I don't have that information.";

function nameMatches(question, fullName) {
  const q = ` ${question.toLowerCase().replace(/[^a-z\s]/g, ' ')} `;
  const parts = fullName.toLowerCase().split(' ');
  if (q.includes(` ${fullName.toLowerCase()} `)) return 2;
  // match on first or last name (>=4 letters to avoid noise)
  return parts.some((p) => p.length >= 4 && q.includes(` ${p} `)) ? 1 : 0;
}

function allPlayers(snap) {
  const rows = [];
  for (const inn of snap.innings) {
    for (const b of inn.batters) rows.push({ kind: 'bat', innings: inn.innings, team: inn.battingTeam, ...b });
    for (const b of inn.bowlers) rows.push({ kind: 'bowl', innings: inn.innings, ...b });
  }
  return rows;
}

function inningsPick(q, snap) {
  const m = q.match(/\b(first|1st|second|2nd)\s+innings\b/);
  if (m) return snap.innings.filter((i) => i.innings === (/first|1st/.test(m[1]) ? 1 : 2));
  if (/\b(this|current)\s+innings\b/.test(q)) return snap.innings.filter((i) => i.innings === snap.currentInnings);
  return snap.innings;
}

function strikeRate(b) { return b.balls ? Math.round((b.runs / b.balls) * 10000) / 100 : 0; }

// topics the stored data never contains: careers, other matches, weather, coaches, money ...
const OUT_OF_SCOPE = /\b(career|centur(?:y|ies)|hundreds?|fifties|half[- ]centur\w*|ipl|world cup|odi|t20i|test (?:match|cricket)|batting average|bowling average|average|born|age|salary|net worth|weather|rain|forecast|temperature|stadium|venue|ticket|price|news|yesterday|last (?:year|season|week|match)|history|all[- ]time|captain|coach|umpire|referee|injur\w*|rank(?:ing)?s?|wife|girlfriend|capital|president|prime minister)\b/;

/** Capitalised names in the question that are not part of this match (e.g. "Kohli", "Sachin"). */
function unknownPeople(question, snap) {
  const known = new Set();
  const add = (s) => String(s || '').toLowerCase().split(/[^a-z]+/).filter(Boolean).forEach((w) => known.add(w));
  add(snap.match && snap.match.title); add(snap.match && snap.match.teamA); add(snap.match && snap.match.teamB);
  for (const inn of snap.innings || []) {
    add(inn.battingTeam);
    (inn.batters || []).forEach((b) => add(b.name));
    (inn.bowlers || []).forEach((b) => add(b.name));
  }
  const words = question.replace(/[^A-Za-z\s'-]/g, ' ').split(/\s+/).filter(Boolean);
  return words.slice(1).filter((w) => /^[A-Z][a-z]{2,}$/.test(w) && !known.has(w.toLowerCase())
    && !['Krikbuzz', 'Live', 'Demo', 'India', 'Indian'].includes(w));
}

/** Deterministic intent engine. Returns {answer} or null when the question isn't recognised. */
function answerFromData(question, snap) {
  const q = question.toLowerCase().trim();
  if (!q) return { answer: REFUSAL, refused: true };
  if (OUT_OF_SCOPE.test(q) || (!snap.empty && unknownPeople(question, snap).length)) return { answer: REFUSAL, refused: true };
  if (snap.empty) return { answer: 'The match has no recorded deliveries yet, so there is nothing to report.', refused: false };

  const scope = inningsPick(q, snap);
  const scopeLabel = scope.length === 1 ? ` in the ${scope[0].innings === 1 ? 'first' : 'second'} innings` : '';
  const inn = snap.innings;
  const cur = inn.find((i) => i.innings === snap.currentInnings) || inn[inn.length - 1];

  // predictions about the future are not answerable from stored data
  if (/\b(will|would|going to|gonna|chance|likely|predict|who wins|who will win|forecast|odds)\b/.test(q) && !/\bwill (be|have)\b/.test(q)) {
    return { answer: "I can't predict what happens next - I only report what has already happened in this match. Try the predictions tab for over-by-over guesses!", refused: true };
  }

  // a named player
  const players = allPlayers(snap);
  const named = new Map();
  for (const p of players) {
    const s = nameMatches(q, p.name);
    if (s && (!named.has(p.name) || named.get(p.name).s < s)) named.set(p.name, { s, name: p.name });
  }
  if (named.size) {
    const best = [...named.values()].sort((a, b) => b.s - a.s)[0].name;
    const bat = players.filter((p) => p.kind === 'bat' && p.name === best);
    const bowl = players.filter((p) => p.kind === 'bowl' && p.name === best);
    const wantsBowl = /\b(bowl|bowling|wicket|wickets|figures|economy|overs)\b/.test(q);
    if (wantsBowl && bowl.length) {
      const b = bowl.reduce((a, c) => ({ ...a, legalBalls: a.legalBalls + c.legalBalls, runs: a.runs + c.runs, wickets: a.wickets + c.wickets }));
      const overs = `${Math.floor(b.legalBalls / 6)}.${b.legalBalls % 6}`;
      return { answer: `${best} has bowled ${overs} overs, conceding ${b.runs} runs and taking ${b.wickets} wicket${b.wickets === 1 ? '' : 's'}.` };
    }
    if (bat.length) {
      const b = bat[0];
      const status = b.out ? `out (${b.dismissal})` : 'not out';
      return { answer: `${best} has scored ${b.runs} off ${b.balls} balls (${b.fours} fours, ${b.sixes} sixes), strike rate ${strikeRate(b).toFixed(2)}, ${status}.` };
    }
    if (bowl.length) {
      const b = bowl[0];
      return { answer: `${best} has bowled ${Math.floor(b.legalBalls / 6)}.${b.legalBalls % 6} overs, conceding ${b.runs} runs and taking ${b.wickets} wicket${b.wickets === 1 ? '' : 's'}.` };
    }
  }

  // top scorer / most runs
  if (/\b(top scorer|highest scorer|most runs|top run|leading run|best batter|best batsman|who scored the most|highest score)\b/.test(q)) {
    const bats = scope.flatMap((i) => i.batters.map((b) => ({ ...b, team: i.battingTeam }))).filter((b) => b.balls > 0 || b.runs > 0);
    if (!bats.length) return { answer: 'No runs have been scored yet.' };
    const max = Math.max(...bats.map((b) => b.runs));
    const tops = bats.filter((b) => b.runs === max);
    const desc = tops.map((b) => `${b.name} (${b.team}) with ${b.runs} off ${b.balls} balls`).join(' and ');
    return { answer: `${tops.length > 1 ? 'Joint top scorers' : 'Top scorer'}${scopeLabel}: ${desc}.` };
  }

  // most sixes / fours
  const bdy = q.match(/\bmost (sixes|fours)\b/);
  if (bdy) {
    const key = bdy[1];
    const bats = scope.flatMap((i) => i.batters);
    const max = Math.max(0, ...bats.map((b) => b[key]));
    if (!max) return { answer: `No ${key} have been hit${scopeLabel} yet.` };
    const tops = bats.filter((b) => b[key] === max).map((b) => b.name);
    return { answer: `${tops.join(' and ')} ${tops.length > 1 ? 'lead' : 'leads'} with ${max} ${key}${scopeLabel}.` };
  }
  if (/\b(how many|total|number of)\b.*\b(sixes|fours|boundaries)\b/.test(q)) {
    const f = scope.reduce((a, i) => a + i.fours, 0); const s = scope.reduce((a, i) => a + i.sixes, 0);
    if (/sixes/.test(q) && !/fours|boundaries/.test(q)) return { answer: `${s} sixes have been hit${scopeLabel}.` };
    if (/fours/.test(q) && !/sixes|boundaries/.test(q)) return { answer: `${f} fours have been hit${scopeLabel}.` };
    return { answer: `${f} fours and ${s} sixes have been hit${scopeLabel}.` };
  }

  // best bowler / most wickets
  if (/\b(most wickets|top wicket|best bowler|leading wicket|who took the most wickets|highest wicket)/.test(q)) {
    const bowls = scope.flatMap((i) => i.bowlers);
    const max = Math.max(0, ...bowls.map((b) => b.wickets));
    if (!max) return { answer: `No wickets have fallen${scopeLabel} yet.` };
    const tops = bowls.filter((b) => b.wickets === max);
    return { answer: `${tops.map((b) => `${b.name} (${b.wickets}/${b.runs} in ${b.overs} overs)`).join(' and ')} ${tops.length > 1 ? 'lead' : 'leads'} the wicket-takers${scopeLabel}.` };
  }

  // last wicket
  if (/\b(last wicket|latest wicket|recent wicket|who got out last|last dismissal|who was out last)\b/.test(q)) {
    const w = snap.lastWicket;
    if (!w) return { answer: 'No wickets have fallen yet.' };
    return { answer: `The last wicket was ${w.batter}, ${w.kind === 'run out' ? 'run out' : `${w.kind} b ${w.bowler}`}, in over ${w.label} of the ${w.innings === 1 ? 'first' : 'second'} innings.` };
  }

  // required / target / need
  if (/\b(target|need|required|chase|chasing|to win|runs left|runs required)\b/.test(q)) {
    const second = inn.find((i) => i.innings === 2);
    if (!second) return { answer: 'The first innings is still in progress, so there is no target yet.' };
    if (second.complete) return { answer: snap.result ? `The chase is over: ${snap.result}.` : 'The chase is over.' };
    return { answer: `${second.battingTeam} need ${second.runsNeeded} more run${second.runsNeeded === 1 ? '' : 's'} from ${second.ballsRemaining} balls (target ${second.target}, required rate ${second.requiredRunRate}).` };
  }

  // result
  if (/\b(result|who won|winner|won the match|match over)\b/.test(q)) {
    if (snap.result) return { answer: `${snap.result}.` };
    return { answer: 'The match is still in progress, so there is no result yet.' };
  }

  // run rate
  if (/\b(run rate|runrate|rr|economy)\b/.test(q)) {
    const parts = scope.map((i) => `${i.battingTeam}: ${i.runRate}${i.requiredRunRate != null ? ` (required ${i.requiredRunRate})` : ''}`);
    return { answer: `Run rate${scopeLabel} - ${parts.join('; ')}.` };
  }

  // extras
  if (/\b(extras|wides|no balls|noballs|byes|leg byes)\b/.test(q)) {
    const parts = scope.map((i) => `${i.battingTeam}: ${i.extras.total} (wides ${i.extras.wide}, no-balls ${i.extras.noball}, byes ${i.extras.bye}, leg byes ${i.extras.legbye})`);
    return { answer: `Extras${scopeLabel} - ${parts.join('; ')}.` };
  }

  // wickets count
  if (/\bhow many wickets\b/.test(q) || /\bwickets (down|fallen|lost)\b/.test(q)) {
    return { answer: scope.map((i) => `${i.battingTeam} have lost ${i.wickets} wicket${i.wickets === 1 ? '' : 's'}`).join('; ') + '.' };
  }

  // best over
  if (/\b(best over|most expensive over|biggest over|costliest over)\b/.test(q)) {
    const bos = scope.filter((i) => i.bestOver).map((i) => `over ${i.bestOver.over} of the ${i.innings === 1 ? 'first' : 'second'} innings (${i.bestOver.runs} runs)`);
    return { answer: bos.length ? `The highest-scoring over${scopeLabel}: ${bos.join('; ')}.` : 'No overs have been completed yet.' };
  }

  // score / overs / status
  if (/\b(score|scoreboard|how many runs|runs scored|total|status|how are|how is|update|overs)\b/.test(q)) {
    const parts = scope.map((i) => `${i.battingTeam} ${i.runs}/${i.wickets} (${i.overs} ov, RR ${i.runRate})`);
    return { answer: `${parts.join(' | ')}${snap.result ? ` - ${snap.result}.` : '.'}` };
  }

  return null;
}

async function ask(question, snap, opts = {}) {
  const text = String(question || '').slice(0, 300);
  const det = answerFromData(text, snap);
  if (det) return { answer: det.answer, source: 'data', refused: !!det.refused };

  // fallback to the LLM for unfamiliar phrasings - strictly grounded and verified
  const allowed = collectNumbers(snap);
  const out = await llm(
    'You answer questions about ONE cricket match using ONLY the JSON data given. If the data cannot answer the question ' +
    '(other matches, player history, opinions, predictions, anything not in the JSON) reply with exactly: REFUSE. ' +
    'Never invent or compute new statistics - quote numbers exactly as they appear in the JSON. Answer in at most two sentences.',
    `DATA:\n${JSON.stringify(snap)}\n\nQUESTION: ${text}`, { timeoutMs: opts.timeoutMs || 4000, maxTokens: 160, env: opts.env || process.env });
  if (out && !/^\s*refuse/i.test(out) && numbersGrounded(out, allowed)) return { answer: out.replace(/\s+/g, ' '), source: 'llm', refused: false };
  return { answer: REFUSAL, source: 'guardrail', refused: true };
}

// ---------------------------------------------------------------------------
// 4. innings summary (G2)
// ---------------------------------------------------------------------------
function templateSummary(card) {
  const bats = [...card.batters].sort((a, b) => b.runs - a.runs);
  const bowls = [...card.bowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
  const bestOver = card.overRuns.reduce((a, o) => (!a || o.runs > a.runs ? o : a), null);
  const fours = card.batters.reduce((a, b) => a + b.fours, 0); const sixes = card.batters.reduce((a, b) => a + b.sixes, 0);
  const highlights = [];
  if (bats[0]) highlights.push(`${bats[0].name} top-scored with ${bats[0].runs} off ${bats[0].balls} balls (${bats[0].fours} fours, ${bats[0].sixes} sixes).`);
  if (bowls[0]) highlights.push(`${bowls[0].name} was the pick of the bowlers with ${bowls[0].wickets}/${bowls[0].runs} in ${bowls[0].overs} overs.`);
  if (bestOver) highlights.push(`The biggest over went for ${bestOver.runs} runs (over ${bestOver.over}); the innings had ${fours} fours and ${sixes} sixes in all.`);
  const summary = `${card.battingTeam} finished on ${card.runs}/${card.wickets} in ${card.overs} overs at a run rate of ${card.runRate}.`;
  return { summary, highlights: highlights.slice(0, 3) };
}

async function inningsSummary(card, opts = {}) {
  const base = templateSummary(card);
  const facts = { summary: base.summary, highlights: base.highlights };
  const out = await llm(
    'Rewrite these verified innings facts as a punchy 2-sentence summary. Use ONLY the facts given; every number you write must appear in them.',
    JSON.stringify(facts), { timeoutMs: opts.timeoutMs || 4000, maxTokens: 120, env: opts.env || process.env });
  if (out && numbersGrounded(out, collectNumbers(facts))) return { summary: out.replace(/\s+/g, ' '), highlights: base.highlights, source: 'llm' };
  return { ...base, source: 'template' };
}

module.exports = {
  activeProvider, llm, collectNumbers, numbersGrounded, templateCommentary, commentary,
  localModeration, moderate, answerFromData, ask, REFUSAL, templateSummary, inningsSummary,
};

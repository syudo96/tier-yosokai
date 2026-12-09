'use strict';
/*
 * ティア予想会 サーバー
 * 追加パッケージなし(Node.js 18以上)。部屋の状態はメモリ上に持ちます。
 * 通信は「画面 → サーバー: fetch(POST /api)」「サーバー → 画面: Server-Sent Events(GET /events)」です。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normal: NORMAL_PROMPTS, sync: SYNC_PROMPTS } = require('./prompts.js');

const PORT = Number(process.env.PORT) || 3000;
const MAX_PLAYERS = 10;
const MAX_ROOMS = 500;
const MAX_CUSTOM_PROMPTS = 30;
const IDLE_MS = 3 * 60 * 60 * 1000; // 3時間操作がない部屋は閉じる
const INDEX = path.join(__dirname, 'public', 'index.html');
const VALID_LIMITS = [0, 60, 120, 180];

const rooms = new Map();

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function fail(status, message) { throw new HttpError(status, message); }

/* ---------- 小さな道具 ---------- */
function shuffle(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function rid(bytes) { return crypto.randomBytes(bytes).toString('hex'); }
function genCode() {
  const al = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    let s = '';
    for (let i = 0; i < 4; i++) s += al[crypto.randomInt(al.length)];
    if (!rooms.has(s)) return s;
  }
}
function cleanText(s, maxLen) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, maxLen).join('');
}
function cleanName(s) { return cleanText(s, 12); }

function pickNormalPrompt(room) {
  // 自作お題（未使用）を優先的に出題する
  const unusedCustom = room.customPrompts.filter(cp => cp.mode === 'guess' && !room.usedCustom.includes(cp.id));
  if (unusedCustom.length) {
    const cp = unusedCustom[crypto.randomInt(unusedCustom.length)];
    room.usedCustom.push(cp.id);
    return { prompt: cp.prompt, words: shuffle(cp.words).slice(0, 5), author: cp.authorName };
  }
  let idx = [];
  for (let i = 0; i < NORMAL_PROMPTS.length; i++) if (room.used.indexOf(i) < 0) idx.push(i);
  if (!idx.length) { idx = NORMAL_PROMPTS.map((_, i) => i); room.used = []; }
  const k = idx[crypto.randomInt(idx.length)];
  room.used.push(k);
  return { prompt: NORMAL_PROMPTS[k][0], words: shuffle(NORMAL_PROMPTS[k][1]).slice(0, 5), author: '' };
}

function pickSyncPrompt(room) {
  const unusedCustom = room.customPrompts.filter(cp => cp.mode === 'sync' && !room.usedCustom.includes(cp.id));
  if (unusedCustom.length) {
    const cp = unusedCustom[crypto.randomInt(unusedCustom.length)];
    room.usedCustom.push(cp.id);
    return { prompt: cp.prompt, author: cp.authorName };
  }
  let idx = [];
  for (let i = 0; i < SYNC_PROMPTS.length; i++) if (room.usedSync.indexOf(i) < 0) idx.push(i);
  if (!idx.length) { idx = SYNC_PROMPTS.map((_, i) => i); room.usedSync = []; }
  const k = idx[crypto.randomInt(idx.length)];
  room.usedSync.push(k);
  return { prompt: SYNC_PROMPTS[k], author: '' };
}

/* ---------- 部屋 ---------- */
function makeRoom() {
  return {
    code: genCode(), host: null, phase: 'lobby',
    mode: 'guess',      // 'guess'(並び当て) | 'sync'(全員一致)
    fixedStar: false,   // 並び当てモードで主役をホストに固定
    fixedRounds: 5,     // 主役固定時のラウンド数
    timeLimit: 0,       // 0=なし, 60, 120, 180(秒)
    deadline: 0,
    round: 0, gid: '',
    order: [], players: new Map(),
    scores: {}, starSum: {}, starCnt: {},
    pairScores: {}, pairCounts: {},
    contrarianSum: {}, contrarianCnt: {},
    used: [], usedSync: [],
    customPrompts: [], usedCustom: [],
    prompt: '', promptAuthor: '', words: [],
    picks: {}, lastGains: {},
    syncStreak: 0, syncBestStreak: 0, syncClears: 0,
    syncLastMatch: false, syncUnanimous: [], syncHistory: [],
    clients: new Set(), touched: Date.now()
  };
}
function addPlayer(room, name) {
  const id = rid(4), token = rid(16);
  room.players.set(id, { name, joinedAt: Date.now(), left: false, token });
  return { id, token };
}
function findByToken(room, t) {
  if (typeof t !== 'string' || !t) return null;
  for (const [id, p] of room.players) if (p.token === t) return id;
  return null;
}
function starOf(room) { return room.mode === 'guess' ? (room.order[room.round - 1] || null) : null; }
function activePlayers(room) {
  const ids = room.phase === 'lobby' ? [...room.players.keys()] : room.order;
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const p = room.players.get(id);
    if (p && !p.left) out.push(id);
  }
  return out;
}
function activeGuessers(room) {
  const s = starOf(room);
  return [...room.players.keys()].filter(id => id !== s && !room.players.get(id).left);
}
function activeCount(room) {
  let n = 0;
  for (const p of room.players.values()) if (!p.left) n++;
  return n;
}
function firstActive(room) {
  const ids = room.phase === 'lobby' ? [...room.players.keys()] : [...room.players.keys()];
  return ids.find(id => !room.players.get(id).left) || null;
}
function setTimer(room) {
  room.deadline = room.timeLimit > 0 ? Date.now() + room.timeLimit * 1000 : 0;
}

/* ---------- ゲームの進行 ---------- */
function startRound(room) {
  while (room.round <= room.order.length) {
    const sid = room.order[room.round - 1];
    if (room.players.get(sid) && !room.players.get(sid).left) break;
    room.round++; // 主役が退出していたら飛ばす
  }
  if (room.round > room.order.length || activeCount(room) < 2) {
    room.phase = 'final';
    room.deadline = 0;
    return;
  }
  const p = pickNormalPrompt(room);
  room.prompt = p.prompt; room.promptAuthor = p.author; room.words = p.words;
  room.picks = {}; room.lastGains = {}; room.phase = 'star';
  setTimer(room);
}

function startSyncRound(room) {
  const act = activePlayers(room);
  if (act.length < 2) {
    room.phase = 'final';
    room.deadline = 0;
    return;
  }
  const p = pickSyncPrompt(room);
  room.prompt = p.prompt; room.promptAuthor = p.author;
  const targets = shuffle(act).slice(0, 5);
  room.words = targets.map(id => room.players.get(id).name);
  room.picks = {}; room.lastGains = {}; room.syncUnanimous = []; room.syncLastMatch = false;
  room.phase = 'sync';
  setTimer(room);
}

function reveal(room) {
  const s = starOf(room), sp = room.picks[s];
  const gains = {};
  let sum = 0, cnt = 0;
  const guessers = [...room.players.keys()].filter(id => id !== s);
  for (const g of guessers) {
    const pk = room.picks[g];
    let gain = 0;
    if (pk && sp) {
      let n = 0;
      for (let i = 0; i < 5; i++) if (pk[i] === sp[i]) n++;
      gain = n + (n === 5 ? 2 : 0);
    }
    gains[g] = gain;
    room.scores[g] = (room.scores[g] || 0) + gain;
    if (!room.players.get(g).left) {
      sum += gain; cnt++;
      if (!room.pairScores[g]) room.pairScores[g] = {};
      if (!room.pairCounts[g]) room.pairCounts[g] = {};
      room.pairScores[g][s] = (room.pairScores[g][s] || 0) + gain;
      room.pairCounts[g][s] = (room.pairCounts[g][s] || 0) + 1;
    }
  }
  if (cnt > 0) {
    room.starSum[s] = (room.starSum[s] || 0) + sum;
    room.starCnt[s] = (room.starCnt[s] || 0) + cnt;
  }
  // あまのじゃく度（ほかの予想者とどれだけ違う並びを付けたか）
  const submittedGuessers = guessers.filter(g => !room.players.get(g).left && room.picks[g]);
  if (submittedGuessers.length >= 2) {
    for (const g of submittedGuessers) {
      let diffSum = 0;
      for (const h of submittedGuessers) {
        if (h === g) continue;
        let diff = 0;
        for (let i = 0; i < 5; i++) if (room.picks[g][i] !== room.picks[h][i]) diff++;
        diffSum += diff;
      }
      room.contrarianSum[g] = (room.contrarianSum[g] || 0) + (diffSum / (submittedGuessers.length - 1));
      room.contrarianCnt[g] = (room.contrarianCnt[g] || 0) + 1;
    }
  }
  room.lastGains = gains;
  room.phase = 'reveal';
  room.deadline = 0;
}

function revealSync(room) {
  const act = activePlayers(room);
  const sub = act.filter(id => room.picks[id]);
  const k = room.words.length;
  const unanimous = [];
  for (let i = 0; i < k; i++) {
    if (sub.length < 2) { unanimous.push(false); continue; }
    const v0 = room.picks[sub[0]][i];
    unanimous.push(sub.every(id => room.picks[id][i] === v0));
  }
  const matched = sub.length >= 2 && unanimous.every(Boolean);
  if (matched) {
    room.syncStreak++;
    room.syncClears++;
    if (room.syncStreak > room.syncBestStreak) room.syncBestStreak = room.syncStreak;
  } else {
    room.syncStreak = 0;
  }
  room.syncLastMatch = matched;
  room.syncUnanimous = unanimous;
  room.syncHistory.push({
    round: room.round,
    prompt: room.prompt,
    matched,
    unanimous: unanimous.filter(Boolean).length,
    total: k
  });
  room.phase = 'reveal';
  room.deadline = 0;
}

function advance(room) {
  if (room.mode === 'sync') {
    if (room.phase === 'sync' && activePlayers(room).every(id => room.picks[id])) revealSync(room);
    return;
  }
  if (room.phase === 'star' && room.picks[starOf(room)]) {
    room.phase = 'guess';
    setTimer(room);
  }
  if (room.phase === 'guess' && activeGuessers(room).every(g => room.picks[g])) reveal(room);
}

function closeRoom(room) {
  for (const c of room.clients) { try { c.res.end(); } catch (e) { /* 切断済み */ } }
  room.clients.clear();
  rooms.delete(room.code);
}

function leave(room, me) {
  if (room.phase === 'lobby') room.players.delete(me);
  else room.players.get(me).left = true;
  if (activeCount(room) === 0) { closeRoom(room); return; }
  if (room.host === me) {
    room.host = firstActive(room);
    if (room.mode === 'guess' && room.fixedStar && room.phase !== 'lobby' && room.phase !== 'final') {
      for (let i = Math.max(0, room.round - 1); i < room.order.length; i++) room.order[i] = room.host;
    }
  }
  if (room.mode === 'sync') {
    if (room.phase === 'sync') {
      if (activeCount(room) < 2) { room.phase = 'final'; room.deadline = 0; }
      else advance(room);
    }
    return;
  }
  if (room.phase === 'star' && starOf(room) === me) { room.round++; startRound(room); }
  else if (room.phase === 'guess') {
    if (activeCount(room) < 2) { room.phase = 'final'; room.deadline = 0; }
    else advance(room);
  }
}

/* ---------- 画面に送る状態(他人の予想は結果発表まで含めない) ---------- */
function computeStarAvg(room) {
  const out = {};
  for (const id of room.players.keys()) {
    out[id] = room.starCnt[id] ? room.starSum[id] / room.starCnt[id] : 0;
  }
  return out;
}
function computeContrarianAvg(room) {
  const out = {};
  for (const id of room.players.keys()) {
    out[id] = room.contrarianCnt[id] ? room.contrarianSum[id] / room.contrarianCnt[id] : 0;
  }
  return out;
}
function view(room, me) {
  const lobby = room.phase === 'lobby';
  const ids = [...room.players.keys()];
  const v = {
    code: room.code, me, host: room.host, phase: room.phase,
    mode: room.mode, fixedStar: room.fixedStar, fixedRounds: room.fixedRounds,
    timeLimit: room.timeLimit, deadline: room.deadline,
    round: room.round, total: room.mode === 'sync' ? 0 : room.order.length,
    prompt: room.prompt, promptAuthor: room.promptAuthor, words: room.words,
    star: lobby || room.mode === 'sync' ? null : starOf(room),
    players: ids.map(id => {
      const p = room.players.get(id);
      return { id, name: p.name, left: p.left, score: room.scores[id] || 0, submitted: !!room.picks[id] };
    }),
    myPick: room.picks[me] || null,
    scores: room.scores,
    customPrompts: lobby ? room.customPrompts.map(cp => ({
      id: cp.id, mode: cp.mode, prompt: cp.prompt, words: cp.words || [],
      authorId: cp.authorId, authorName: cp.authorName
    })) : [],
    sync: {
      streak: room.syncStreak,
      bestStreak: room.syncBestStreak,
      clears: room.syncClears,
      history: room.phase === 'final' ? room.syncHistory : []
    },
    starAvg: room.phase === 'final' ? computeStarAvg(room) : null,
    contrarianAvg: room.phase === 'final' ? computeContrarianAvg(room) : null,
    pairScores: room.phase === 'final' ? room.pairScores : null,
    pairCounts: room.phase === 'final' ? room.pairCounts : null,
    reveal: null
  };
  if (room.phase === 'reveal') {
    if (room.mode === 'sync') {
      v.reveal = {
        picks: room.picks,
        matched: room.syncLastMatch,
        unanimous: room.syncUnanimous,
        streak: room.syncStreak,
        bestStreak: room.syncBestStreak
      };
    } else {
      v.reveal = { picks: room.picks, gains: room.lastGains };
    }
  }
  return v;
}
function send(c, room) { c.res.write('data: ' + JSON.stringify(view(room, c.me)) + '\n\n'); }
function broadcast(room) {
  room.touched = Date.now();
  for (const c of [...room.clients]) {
    if (!room.players.has(c.me)) { try { c.res.end(); } catch (e) { /* 切断済み */ } room.clients.delete(c); continue; }
    try { send(c, room); } catch (e) { room.clients.delete(c); }
  }
}

/* ---------- 操作 ---------- */
function getRoom(code) {
  const room = rooms.get(String(code || '').toUpperCase());
  if (!room) fail(404, 'その部屋は見つかりません。コードを確認してください。');
  return room;
}
function authed(b) {
  const room = getRoom(b.code);
  const me = findByToken(room, b.token);
  if (!me) fail(403, 'この部屋の参加者として確認できませんでした。');
  if (room.players.get(me).left) fail(409, 'この部屋から退出済みです。');
  return { room, me };
}
function validRanking(r, len) {
  if (!Array.isArray(r) || r.length !== len) return false;
  const seen = new Set();
  for (const x of r) {
    if (!Number.isInteger(x) || x < 0 || x >= len || seen.has(x)) return false;
    seen.add(x);
  }
  return true;
}

const actions = {
  create(b) {
    if (rooms.size >= MAX_ROOMS) fail(503, 'いま部屋が混み合っています。しばらくしてからもう一度試してください。');
    const name = cleanName(b.name);
    if (!name) fail(400, 'ニックネームを入力してください。');
    const room = makeRoom();
    const { id, token } = addPlayer(room, name);
    room.host = id;
    rooms.set(room.code, room);
    return { code: room.code, token };
  },
  join(b) {
    const room = getRoom(b.code);
    const me = findByToken(room, b.token);
    if (me) {
      const p = room.players.get(me);
      if (p.left) fail(409, 'この部屋から退出済みです。');
      const nm = cleanName(b.name);
      if (room.phase === 'lobby' && nm) p.name = nm;
      broadcast(room);
      return { code: room.code, token: p.token };
    }
    if (room.phase !== 'lobby') fail(409, 'この部屋はすでにゲームが始まっています。');
    const name = cleanName(b.name);
    if (!name) fail(400, 'ニックネームを入力してください。');
    if (room.players.size >= MAX_PLAYERS) fail(409, 'この部屋は満員です(最大10人)。');
    const { token } = addPlayer(room, name);
    broadcast(room);
    return { code: room.code, token };
  },
  config(b) {
    const { room, me } = authed(b);
    if (room.host !== me) fail(403, 'ルールを変更できるのはホストだけです。');
    if (room.phase !== 'lobby') fail(409, 'ゲーム中はルールを変更できません。');
    if (b.mode !== undefined) {
      if (b.mode !== 'guess' && b.mode !== 'sync') fail(400, '不明なモードです。');
      room.mode = b.mode;
    }
    if (b.fixedStar !== undefined) room.fixedStar = !!b.fixedStar;
    if (b.fixedRounds !== undefined) {
      const n = Number(b.fixedRounds);
      if (!Number.isInteger(n) || n < 1 || n > 10) fail(400, 'ラウンド数は1〜10で指定してください。');
      room.fixedRounds = n;
    }
    if (b.timeLimit !== undefined) {
      const tl = Number(b.timeLimit);
      if (!VALID_LIMITS.includes(tl)) fail(400, '制限時間の指定が正しくありません。');
      room.timeLimit = tl;
    }
    broadcast(room);
    return {};
  },
  addPrompt(b) {
    const { room, me } = authed(b);
    if (room.phase !== 'lobby') fail(409, '自作お題は待機中だけ追加できます。');
    if (room.customPrompts.length >= MAX_CUSTOM_PROMPTS) fail(409, '自作お題は1部屋30個までです。');
    const mode = b.mode === 'sync' ? 'sync' : 'guess';
    const prompt = cleanText(b.prompt, 40);
    if (!prompt) fail(400, 'お題を入力してください。');
    let words = [];
    if (mode === 'guess') {
      if (!Array.isArray(b.words)) fail(400, '言葉を5つ以上入力してください。');
      const seen = new Set();
      for (const raw of b.words) {
        const w = cleanText(raw, 16);
        if (w && !seen.has(w)) { seen.add(w); words.push(w); }
      }
      if (words.length < 5 || words.length > 8) fail(400, '重複しない言葉を5〜8個入力してください。');
    }
    const id = rid(4);
    room.customPrompts.push({
      id, mode, prompt, words,
      authorId: me, authorName: room.players.get(me).name
    });
    broadcast(room);
    return { id };
  },
  delPrompt(b) {
    const { room, me } = authed(b);
    if (room.phase !== 'lobby') fail(409, '待機中だけ削除できます。');
    const idx = room.customPrompts.findIndex(cp => cp.id === b.id);
    if (idx < 0) fail(404, 'お題が見つかりません。');
    if (room.host !== me && room.customPrompts[idx].authorId !== me) fail(403, '作成した人かホストだけが削除できます。');
    room.customPrompts.splice(idx, 1);
    broadcast(room);
    return {};
  },
  start(b) {
    const { room, me } = authed(b);
    if (room.host !== me) fail(403, 'ゲームを始められるのはホストだけです。');
    if (room.phase !== 'lobby') fail(409, 'すでに始まっています。');
    if (activeCount(room) < 2) fail(409, '2人以上で始められます。');
    room.gid = rid(3); room.round = 1;
    room.scores = {}; room.starSum = {}; room.starCnt = {};
    room.pairScores = {}; room.pairCounts = {};
    room.contrarianSum = {}; room.contrarianCnt = {};
    room.used = []; room.usedSync = []; room.usedCustom = [];
    room.syncStreak = 0; room.syncBestStreak = 0; room.syncClears = 0;
    room.syncLastMatch = false; room.syncUnanimous = []; room.syncHistory = [];
    if (room.mode === 'sync') {
      room.order = [...room.players.keys()];
      startSyncRound(room);
    } else {
      room.order = room.fixedStar
        ? Array.from({ length: room.fixedRounds || 5 }, () => room.host)
        : shuffle([...room.players.keys()]);
      startRound(room);
    }
    broadcast(room);
    return {};
  },
  pick(b) {
    const { room, me } = authed(b);
    if (!validRanking(b.ranking, room.words.length)) fail(400, '順位の形式が正しくありません。');
    const ok = (room.mode === 'sync' && room.phase === 'sync') ||
               (room.mode === 'guess' && room.phase === 'star' && starOf(room) === me) ||
               (room.mode === 'guess' && room.phase === 'guess' && activeGuessers(room).includes(me));
    if (!ok) fail(409, 'いまは送信できません。');
    if (room.picks[me]) fail(409, 'すでに送信しています。');
    room.picks[me] = b.ranking.slice();
    advance(room);
    broadcast(room);
    return {};
  },
  skip(b) {
    const { room, me } = authed(b);
    if (room.host !== me) fail(403, 'スキップできるのはホストだけです。');
    if (room.mode !== 'guess' || room.phase !== 'star') fail(409, 'いまはスキップできません。');
    room.round++;
    startRound(room);
    broadcast(room);
    return {};
  },
  close(b) {
    const { room, me } = authed(b);
    if (room.host !== me) fail(403, '締め切れるのはホストだけです。');
    if (room.mode === 'sync' && room.phase === 'sync') {
      revealSync(room);
      broadcast(room);
      return {};
    }
    if (room.mode === 'guess' && room.phase === 'guess') {
      reveal(room);
      broadcast(room);
      return {};
    }
    fail(409, 'いまは締め切れません。');
  },
  next(b) {
    const { room, me } = authed(b);
    if (room.host !== me) fail(403, '進められるのはホストだけです。');
    if (room.phase !== 'reveal') fail(409, 'いまは次へ進めません。');
    room.round++;
    if (room.mode === 'sync') startSyncRound(room);
    else startRound(room);
    broadcast(room);
    return {};
  },
  finish(b) {
    const { room, me } = authed(b);
    if (room.host !== me) fail(403, '終了できるのはホストだけです。');
    if (room.mode !== 'sync' || (room.phase !== 'reveal' && room.phase !== 'sync')) fail(409, 'いまは終了できません。');
    room.phase = 'final';
    room.deadline = 0;
    broadcast(room);
    return {};
  },
  again(b) {
    const { room, me } = authed(b);
    if (room.host !== me) fail(403, 'やり直せるのはホストだけです。');
    if (room.phase !== 'final') fail(409, 'まだゲームの途中です。');
    for (const [id, p] of [...room.players]) if (p.left) room.players.delete(id);
    room.order = []; room.round = 0; room.gid = ''; room.phase = 'lobby'; room.deadline = 0;
    room.scores = {}; room.starSum = {}; room.starCnt = {};
    room.pairScores = {}; room.pairCounts = {};
    room.contrarianSum = {}; room.contrarianCnt = {};
    room.used = []; room.usedSync = []; room.usedCustom = [];
    room.prompt = ''; room.promptAuthor = ''; room.words = []; room.picks = {}; room.lastGains = {};
    room.syncStreak = 0; room.syncBestStreak = 0; room.syncClears = 0;
    room.syncLastMatch = false; room.syncUnanimous = []; room.syncHistory = [];
    broadcast(room);
    return {};
  },
  leave(b) {
    const { room, me } = authed(b);
    leave(room, me);
    if (rooms.has(room.code)) broadcast(room);
    return {};
  }
};

/* ---------- HTTP ---------- */
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
};
function json(res, status, obj) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, SECURITY));
  res.end(JSON.stringify(obj));
}
const hits = new Map();
function limited(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const t = Date.now();
  let h = hits.get(ip);
  if (!h || t > h.reset) { h = { n: 0, reset: t + 60000 }; hits.set(ip, h); }
  return ++h.n > 240;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 4096) { reject(new HttpError(413, '送信データが大きすぎます。')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
async function api(req, res) {
  try {
    if (limited(req)) fail(429, '操作が多すぎます。少し待ってからもう一度試してください。');
    let b;
    try { b = JSON.parse(await readBody(req)); } catch (e) {
      if (e instanceof HttpError) throw e;
      fail(400, '送信データを読み取れませんでした。');
    }
    if (!b || typeof b !== 'object' || !Object.prototype.hasOwnProperty.call(actions, b.action)) fail(400, '不明な操作です。');
    json(res, 200, actions[b.action](b));
  } catch (e) {
    if (e instanceof HttpError) return json(res, e.status, { error: e.message });
    console.error(e);
    json(res, 500, { error: 'サーバーでエラーが起きました。' });
  }
}
function events(req, res, url) {
  const room = rooms.get(String(url.searchParams.get('code') || '').toUpperCase());
  if (!room) return json(res, 404, { error: 'その部屋は見つかりません。' });
  const me = findByToken(room, url.searchParams.get('t'));
  if (!me) return json(res, 403, { error: '参加者として確認できませんでした。' });
  res.writeHead(200, Object.assign({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  }, SECURITY));
  res.write('retry: 2000\n\n');
  const c = { res, me };
  room.clients.add(c);
  room.touched = Date.now();
  send(c, room);
  req.on('close', () => { room.clients.delete(c); });
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const readOnly = req.method === 'GET' || req.method === 'HEAD';
  if (readOnly && (url.pathname === '/' || url.pathname === '/index.html')) {
    fs.readFile(INDEX, (err, data) => {
      if (err) return json(res, 500, { error: 'index.html が見つかりません。' });
      res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }, SECURITY));
      res.end(data);
    });
  } else if (readOnly && url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok');
  } else if (req.method === 'GET' && url.pathname === '/events') {
    events(req, res, url);
  } else if (req.method === 'POST' && url.pathname === '/api') {
    api(req, res);
  } else if (url.pathname === '/favicon.ico') {
    res.writeHead(204); res.end();
  } else {
    json(res, 404, { error: 'not found' });
  }
});

/* 制限時間チェック・接続維持・古い部屋の掃除 */
setInterval(() => {
  const t = Date.now();
  for (const room of rooms.values()) {
    if (!room.deadline || t < room.deadline) continue;
    if (room.mode === 'sync' && room.phase === 'sync') {
      revealSync(room); broadcast(room);
    } else if (room.mode === 'guess' && room.phase === 'guess') {
      reveal(room); broadcast(room);
    } else if (room.mode === 'guess' && room.phase === 'star') {
      room.round++; startRound(room); broadcast(room);
    }
  }
}, 1000).unref();

setInterval(() => {
  for (const room of rooms.values()) {
    for (const c of room.clients) { try { c.res.write(': ping\n\n'); } catch (e) { room.clients.delete(c); } }
  }
}, 25000).unref();

setInterval(() => {
  const t = Date.now();
  for (const room of [...rooms.values()]) if (t - room.touched > IDLE_MS) closeRoom(room);
  for (const [ip, h] of hits) if (t > h.reset) hits.delete(ip);
}, 10 * 60 * 1000).unref();

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => console.log('ティア予想会 http://localhost:' + PORT));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
module.exports = { server };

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
const PROMPTS = require('./prompts.js');

const PORT = Number(process.env.PORT) || 3000;
const MAX_PLAYERS = 10;
const MAX_ROOMS = 500;
const IDLE_MS = 3 * 60 * 60 * 1000; // 3時間操作がない部屋は閉じる
const INDEX = path.join(__dirname, 'public', 'index.html');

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
function cleanName(s) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, 12).join('');
}
function newPrompt(used) {
  let idx = [];
  for (let i = 0; i < PROMPTS.length; i++) if (used.indexOf(i) < 0) idx.push(i);
  if (!idx.length) { idx = PROMPTS.map((_, i) => i); used = []; }
  const k = idx[crypto.randomInt(idx.length)];
  return { prompt: PROMPTS[k][0], words: shuffle(PROMPTS[k][1]).slice(0, 5), used: used.concat([k]) };
}

/* ---------- 部屋 ---------- */
function makeRoom() {
  return {
    code: genCode(), host: null, phase: 'lobby', round: 0, gid: '',
    order: [], players: new Map(), scores: {}, starAvg: {}, used: [],
    prompt: '', words: [], picks: {}, lastGains: {}, clients: new Set(), touched: Date.now()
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
function starOf(room) { return room.order[room.round - 1] || null; }
function activeGuessers(room) {
  const s = starOf(room);
  return room.order.filter(id => id !== s && !room.players.get(id).left);
}
function activeCount(room) {
  let n = 0;
  for (const p of room.players.values()) if (!p.left) n++;
  return n;
}
function firstActive(room) {
  const ids = room.phase === 'lobby' ? [...room.players.keys()] : room.order;
  return ids.find(id => !room.players.get(id).left) || null;
}

/* ---------- ゲームの進行 ---------- */
function startRound(room) {
  while (room.round <= room.order.length) {
    if (!room.players.get(room.order[room.round - 1]).left) break;
    room.round++; // 主役が退出していたら飛ばす
  }
  if (room.round > room.order.length) { room.phase = 'final'; return; }
  const p = newPrompt(room.used);
  room.prompt = p.prompt; room.words = p.words; room.used = p.used;
  room.picks = {}; room.lastGains = {}; room.phase = 'star';
}
function reveal(room) {
  const s = starOf(room), sp = room.picks[s];
  const gains = {};
  let sum = 0, cnt = 0;
  for (const g of room.order) {
    if (g === s) continue;
    const pk = room.picks[g];
    let gain = 0;
    if (pk && sp) {
      let n = 0;
      for (let i = 0; i < 5; i++) if (pk[i] === sp[i]) n++;
      gain = n + (n === 5 ? 2 : 0);
    }
    gains[g] = gain;
    room.scores[g] = (room.scores[g] || 0) + gain;
    if (!room.players.get(g).left) { sum += gain; cnt++; }
  }
  room.starAvg[s] = cnt ? sum / cnt : 0;
  room.lastGains = gains;
  room.phase = 'reveal';
}
function advance(room) {
  if (room.phase === 'star' && room.picks[starOf(room)]) room.phase = 'guess';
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
  if (room.host === me) room.host = firstActive(room);
  if (room.phase === 'star' && starOf(room) === me) { room.round++; startRound(room); }
  else if (room.phase === 'guess') advance(room);
}

/* ---------- 画面に送る状態(他人の予想は結果発表まで含めない) ---------- */
function view(room, me) {
  const lobby = room.phase === 'lobby';
  const ids = lobby ? [...room.players.keys()] : room.order;
  const v = {
    code: room.code, me, host: room.host, phase: room.phase,
    round: room.round, total: room.order.length,
    prompt: room.prompt, words: room.words, star: lobby ? null : starOf(room),
    players: ids.map(id => {
      const p = room.players.get(id);
      return { id, name: p.name, left: p.left, score: room.scores[id] || 0, submitted: !!room.picks[id] };
    }),
    myPick: room.picks[me] || null,
    scores: room.scores,
    starAvg: room.phase === 'final' ? room.starAvg : null,
    reveal: null
  };
  if (room.phase === 'reveal') v.reveal = { picks: room.picks, gains: room.lastGains };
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
function validRanking(r) {
  if (!Array.isArray(r) || r.length !== 5) return false;
  const seen = new Set();
  for (const x of r) {
    if (!Number.isInteger(x) || x < 0 || x > 4 || seen.has(x)) return false;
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
  start(b) {
    const { room, me } = authed(b);
    if (room.host !== me) fail(403, 'ゲームを始められるのはホストだけです。');
    if (room.phase !== 'lobby') fail(409, 'すでに始まっています。');
    if (activeCount(room) < 2) fail(409, '2人以上で始められます。');
    room.order = shuffle([...room.players.keys()]);
    room.gid = rid(3); room.round = 1;
    room.scores = {}; room.starAvg = {}; room.used = [];
    startRound(room);
    broadcast(room);
    return {};
  },
  pick(b) {
    const { room, me } = authed(b);
    if (!validRanking(b.ranking)) fail(400, '順位の形式が正しくありません。');
    const ok = (room.phase === 'star' && starOf(room) === me) ||
               (room.phase === 'guess' && activeGuessers(room).includes(me));
    if (!ok) fail(409, 'いまは送信できません。');
    if (room.picks[me]) fail(409, 'すでに送信しています。');
    room.picks[me] = b.ranking.slice();
    advance(room);
    broadcast(room);
    return {};
  },
  close(b) {
    const { room, me } = authed(b);
    if (room.host !== me) fail(403, '締め切れるのはホストだけです。');
    if (room.phase !== 'guess') fail(409, 'いまは締め切れません。');
    reveal(room);
    broadcast(room);
    return {};
  },
  next(b) {
    const { room, me } = authed(b);
    if (room.host !== me) fail(403, '進められるのはホストだけです。');
    if (room.phase !== 'reveal') fail(409, 'いまは次へ進めません。');
    room.round++;
    startRound(room);
    broadcast(room);
    return {};
  },
  again(b) {
    const { room, me } = authed(b);
    if (room.host !== me) fail(403, 'やり直せるのはホストだけです。');
    if (room.phase !== 'final') fail(409, 'まだゲームの途中です。');
    for (const [id, p] of [...room.players]) if (p.left) room.players.delete(id);
    room.order = []; room.round = 0; room.gid = ''; room.phase = 'lobby';
    room.scores = {}; room.starAvg = {}; room.used = [];
    room.prompt = ''; room.words = []; room.picks = {}; room.lastGains = {};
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

/* 接続維持と古い部屋の掃除 */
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

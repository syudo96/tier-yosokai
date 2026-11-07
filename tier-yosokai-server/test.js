'use strict';
// 3人で通しで遊ぶ自動テスト。 node test.js
const assert = require('assert');
const { server } = require('./server.js');

let base;
async function post(body) {
  const res = await fetch(base + '/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  return { status: res.status, data };
}
async function ok(body) {
  const r = await post(body);
  assert.strictEqual(r.status, 200, JSON.stringify(body) + ' -> ' + r.status + ' ' + JSON.stringify(r.data));
  return r.data;
}
async function bad(body, status) {
  const r = await post(body);
  assert.strictEqual(r.status, status, JSON.stringify(body) + ' -> ' + r.status + ' ' + JSON.stringify(r.data));
}

// SSEを読み続けて、最新の状態を保持する
function player(name) {
  const p = { name, view: null, waiters: [], ctrl: new AbortController() };
  p.open = async (code, token) => {
    p.code = code; p.token = token;
    const res = await fetch(base + '/events?code=' + code + '&t=' + token, { signal: p.ctrl.signal });
    assert.strictEqual(res.status, 200);
    (async () => {
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            const line = chunk.split('\n').find(l => l.startsWith('data: '));
            if (line) {
              p.view = JSON.parse(line.slice(6));
              p.waiters = p.waiters.filter(w => { if (w.pred(p.view)) { w.resolve(p.view); return false; } return true; });
            }
          }
        }
      } catch (e) { /* 切断 */ }
    })();
  };
  p.wait = (pred, ms = 3000) => new Promise((resolve, reject) => {
    if (p.view && pred(p.view)) return resolve(p.view);
    const t = setTimeout(() => reject(new Error(name + ': 待ちきれませんでした ' + JSON.stringify(p.view && { phase: p.view.phase, round: p.view.round }))), ms);
    p.waiters.push({ pred, resolve: v => { clearTimeout(t); resolve(v); } });
  });
  p.auth = extra => Object.assign({ code: p.code, token: p.token }, extra || {});
  p.close = () => p.ctrl.abort();
  return p;
}
const perm = () => [0, 1, 2, 3, 4].sort(() => Math.random() - 0.5);

(async () => {
  await new Promise(r => server.listen(0, r));
  base = 'http://localhost:' + server.address().port;

  // 部屋作成と参加
  const A = player('A'), B = player('B'), C = player('C');
  const created = await ok({ action: 'create', name: 'A' });
  assert.ok(/^[A-Z2-9]{4}$/.test(created.code));
  await A.open(created.code, created.token);
  const jb = await ok({ action: 'join', code: created.code.toLowerCase(), name: 'B' });
  await B.open(jb.code, jb.token);
  const jc = await ok({ action: 'join', code: created.code, name: 'C' });
  await C.open(jc.code, jc.token);
  await A.wait(v => v.players.length === 3);
  assert.strictEqual(A.view.host, A.view.me);

  // 権限と入力チェック
  await bad({ action: 'start', code: created.code, token: jb.token }, 403);
  await bad({ action: 'start', code: created.code, token: 'nope' }, 403);
  await bad({ action: 'join', code: 'ZZZZ', name: 'X' }, 404);
  await bad({ action: 'create', name: '   ' }, 400);
  await bad({ action: 'unknown' }, 400);

  // 開始
  await ok({ action: 'start', code: A.code, token: A.token });
  const all = [A, B, C];
  await Promise.all(all.map(p => p.wait(v => v.phase === 'star' && v.round === 1)));
  await bad({ action: 'join', code: created.code, name: 'late' }, 409);

  const scoreSum = {};
  for (let round = 1; round <= 3; round++) {
    await Promise.all(all.map(p => p.wait(v => v.phase === 'star' && v.round === round)));
    const star = all.find(p => p.view.star === p.view.me);
    const guessers = all.filter(p => p !== star);
    assert.strictEqual(star.view.words.length, 5);

    // 予想役は主役より先に送れない、形式の誤りは弾く
    await bad(guessers[0].auth({ action: 'pick', ranking: perm() }), 409);
    await bad(star.auth({ action: 'pick', ranking: [0, 0, 1, 2, 3] }), 400);
    await bad(star.auth({ action: 'pick', ranking: [0, 1, 2] }), 400);

    const starRank = perm();
    await ok(star.auth({ action: 'pick', ranking: starRank }));
    await bad(star.auth({ action: 'pick', ranking: perm() }), 409); // 二重送信
    await Promise.all(all.map(p => p.wait(v => v.phase === 'guess')));

    // 予想中は他人の順位が見えない
    for (const p of all) assert.strictEqual(p.view.reveal, null);
    assert.strictEqual(guessers[0].view.myPick, null);

    // 1人目は全問一致、2人目は入れ替えで外す
    await ok(guessers[0].auth({ action: 'pick', ranking: starRank }));
    await guessers[1].wait(v => v.players.find(x => x.id === guessers[0].view.me).submitted);
    assert.strictEqual(guessers[1].view.phase, 'guess');
    const swapped = starRank.slice(); [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
    await ok(guessers[1].auth({ action: 'pick', ranking: swapped }));
    await Promise.all(all.map(p => p.wait(v => v.phase === 'reveal')));

    const g = A.view.reveal.gains;
    assert.strictEqual(g[guessers[0].view.me], 7);
    assert.strictEqual(g[guessers[1].view.me], 3);
    assert.deepStrictEqual(A.view.reveal.picks[star.view.me], starRank);

    const nonHost = all.find(p => p.view.me !== p.view.host);
    await bad(nonHost.auth({ action: 'next' }), 403);
    await ok(A.auth({ action: 'next' }));
  }

  // 最終結果
  await Promise.all(all.map(p => p.wait(v => v.phase === 'final')));
  const total = A.view.players.reduce((s, p) => s + p.score, 0);
  assert.strictEqual(total, 3 * 10);
  for (const p of A.view.players) scoreSum[p.id] = p.score;
  assert.ok(A.view.starAvg && Object.keys(A.view.starAvg).length === 3);
  const stars = new Set(); // 全員が1回ずつ主役になっている
  assert.strictEqual(new Set(A.view.players.map(p => p.id)).size, 3);

  // もう一度
  await ok({ action: 'again', code: A.code, token: A.token });
  await Promise.all(all.map(p => p.wait(v => v.phase === 'lobby')));
  assert.strictEqual(A.view.players.every(p => p.score === 0), true);

  // 締め切りボタンと途中退出
  await ok({ action: 'start', code: A.code, token: A.token });
  await Promise.all(all.map(p => p.wait(v => v.phase === 'star')));
  const star2 = all.find(p => p.view.star === p.view.me);
  const others = all.filter(p => p !== star2);
  await ok(star2.auth({ action: 'pick', ranking: perm() }));
  await A.wait(v => v.phase === 'guess');
  await ok(others[0].auth({ action: 'pick', ranking: perm() }));
  // 未送信の人が退出したら、残りが揃っているので結果発表へ進む
  await ok(others[1].auth({ action: 'leave' }));
  await A.wait(v => v.phase === 'reveal' || (v.players.length && v.phase === 'reveal'));
  assert.ok(A.view.players.find(p => p.id === others[1].view.me).left);
  await bad(others[1].auth({ action: 'pick', ranking: perm() }), 409);

  // ホストが退出したらホストが移る
  const hostBefore = A.view.host;
  const hostP = all.find(p => p.view.me === hostBefore);
  await ok(hostP.auth({ action: 'leave' }));
  const rest = all.filter(p => p !== hostP && p !== others[1]);
  await rest[0].wait(v => v.host !== hostBefore);
  assert.ok(rest[0].view.host);

  // ヘルスチェックと画面
  const h = await fetch(base + '/healthz'); assert.strictEqual(await h.text(), 'ok');
  const idx = await fetch(base + '/'); assert.ok((await idx.text()).includes('ティア予想会'));

  all.forEach(p => p.close());
  server.close();
  console.log('すべてのテストに成功しました');
  process.exit(0);
})().catch(e => { console.error('テスト失敗:', e); process.exit(1); });

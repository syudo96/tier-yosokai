'use strict';
// 自動テスト（並び当て・全員一致・自作お題・主役スキップ・主役固定・途中退出・ホスト交代）。 node test.js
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
    const t = setTimeout(() => reject(new Error(name + ': 待ちきれませんでした ' + JSON.stringify(p.view && { phase: p.view.phase, round: p.view.round, mode: p.view.mode }))), ms);
    p.waiters.push({ pred, resolve: v => { clearTimeout(t); resolve(v); } });
  });
  p.auth = extra => Object.assign({ code: p.code, token: p.token }, extra || {});
  p.close = () => p.ctrl.abort();
  return p;
}
const perm = (n = 5) => Array.from({ length: n }, (_, i) => i).sort(() => Math.random() - 0.5);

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
  await bad(B.auth({ action: 'config', mode: 'sync' }), 403);

  // 自作お題の追加と削除チェック
  await bad(B.auth({ action: 'addPrompt', mode: 'guess', prompt: 'テスト', words: ['1', '2', '3'] }), 400);
  const cp1 = await ok(B.auth({ action: 'addPrompt', mode: 'guess', prompt: '自作ラーメン', words: ['塩', '醤油', '味噌', '豚骨', '家系'] }));
  const cp2 = await ok(C.auth({ action: 'addPrompt', mode: 'guess', prompt: '消すお題', words: ['a', 'b', 'c', 'd', 'e'] }));
  await A.wait(v => v.customPrompts.length === 2);
  await bad(B.auth({ action: 'delPrompt', id: cp2.id }), 403); // 他人のは消せない
  await ok(C.auth({ action: 'delPrompt', id: cp2.id }));
  await A.wait(v => v.customPrompts.length === 1 && v.customPrompts[0].id === cp1.id);

  // 1. 並び当てモード（通常）
  await ok(A.auth({ action: 'start' }));
  const all = [A, B, C];
  await Promise.all(all.map(p => p.wait(v => v.phase === 'star' && v.round === 1)));
  assert.strictEqual(A.view.prompt, '自作ラーメン'); // 自作お題が優先出題される
  assert.strictEqual(A.view.promptAuthor, 'B');
  await bad({ action: 'join', code: created.code, name: 'late' }, 409);

  for (let round = 1; round <= 3; round++) {
    await Promise.all(all.map(p => p.wait(v => v.phase === 'star' && v.round === round)));
    const star = all.find(p => p.view.star === p.view.me);
    const guessers = all.filter(p => p !== star);
    assert.strictEqual(star.view.words.length, 5);

    await bad(guessers[0].auth({ action: 'pick', ranking: perm() }), 409);
    await bad(star.auth({ action: 'pick', ranking: [0, 0, 1, 2, 3] }), 400);
    await bad(star.auth({ action: 'pick', ranking: [0, 1, 2] }), 400);

    const starRank = perm();
    await ok(star.auth({ action: 'pick', ranking: starRank }));
    await bad(star.auth({ action: 'pick', ranking: perm() }), 409);
    await Promise.all(all.map(p => p.wait(v => v.phase === 'guess')));

    for (const p of all) assert.strictEqual(p.view.reveal, null);
    assert.strictEqual(guessers[0].view.myPick, null);

    await ok(guessers[0].auth({ action: 'pick', ranking: starRank }));
    await guessers[1].wait(v => v.players.find(x => x.id === guessers[0].view.me).submitted);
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

  // 最終結果（相性・あまのじゃく度を含む）
  await Promise.all(all.map(p => p.wait(v => v.phase === 'final')));
  const total = A.view.players.reduce((s, p) => s + p.score, 0);
  assert.strictEqual(total, 3 * 10);
  assert.ok(A.view.starAvg && Object.keys(A.view.starAvg).length === 3);
  assert.ok(A.view.contrarianAvg && Object.keys(A.view.contrarianAvg).length === 3);
  assert.ok(A.view.pairScores && A.view.pairCounts);

  // ロビーに戻る
  await ok(A.auth({ action: 'again' }));
  await Promise.all(all.map(p => p.wait(v => v.phase === 'lobby')));
  assert.strictEqual(A.view.players.every(p => p.score === 0), true);

  // 2. 全員一致モード（sync）＋ 制限時間設定
  await ok(A.auth({ action: 'config', mode: 'sync', timeLimit: 180 }));
  await ok(A.auth({ action: 'addPrompt', mode: 'sync', prompt: 'キャンプで頼りになりそうな人' }));
  await A.wait(v => v.mode === 'sync' && v.timeLimit === 180);

  await ok(A.auth({ action: 'start' }));
  await Promise.all(all.map(p => p.wait(v => v.phase === 'sync' && v.round === 1)));
  assert.strictEqual(A.view.words.length, 3); // 3人なので3人分
  assert.strictEqual(A.view.prompt, 'キャンプで頼りになりそうな人');
  assert.ok(A.view.deadline > Date.now());

  // 全員同じ並びを送る → 全員一致クリア！
  await Promise.all(all.map(p => ok(p.auth({ action: 'pick', ranking: [0, 1, 2] }))));
  await Promise.all(all.map(p => p.wait(v => v.phase === 'reveal')));
  assert.strictEqual(A.view.reveal.matched, true);
  assert.strictEqual(A.view.reveal.streak, 1);
  assert.strictEqual(A.view.reveal.bestStreak, 1);

  // 第2問：わざと1人だけ変える → 不一致で連勝リセット
  await ok(A.auth({ action: 'next' }));
  await Promise.all(all.map(p => p.wait(v => v.phase === 'sync' && v.round === 2)));
  await ok(A.auth({ action: 'pick', ranking: [0, 1, 2] }));
  await ok(B.auth({ action: 'pick', ranking: [0, 1, 2] }));
  await ok(C.auth({ action: 'pick', ranking: [1, 0, 2] }));
  await Promise.all(all.map(p => p.wait(v => v.phase === 'reveal')));
  assert.strictEqual(A.view.reveal.matched, false);
  assert.strictEqual(A.view.reveal.streak, 0);
  assert.strictEqual(A.view.reveal.bestStreak, 1);
  assert.deepStrictEqual(A.view.reveal.unanimous, [false, false, true]);

  // 結果を見て終わる
  await ok(A.auth({ action: 'finish' }));
  await Promise.all(all.map(p => p.wait(v => v.phase === 'final')));
  assert.strictEqual(A.view.sync.clears, 1);
  assert.strictEqual(A.view.sync.bestStreak, 1);
  assert.strictEqual(A.view.sync.history.length, 2);

  await ok(A.auth({ action: 'again' }));
  await Promise.all(all.map(p => p.wait(v => v.phase === 'lobby')));

  // 3. 主役固定モード・主役スキップ・途中退出・ホスト交代
  await ok(A.auth({ action: 'config', mode: 'guess', fixedStar: true, fixedRounds: 3, timeLimit: 0 }));
  await ok(A.auth({ action: 'start' }));
  await Promise.all(all.map(p => p.wait(v => v.phase === 'star' && v.round === 1)));
  assert.strictEqual(A.view.star, A.view.me);
  assert.strictEqual(A.view.total, 3);

  // 主役スキップで第2ラウンドへ
  await bad(B.auth({ action: 'skip' }), 403);
  await ok(A.auth({ action: 'skip' }));
  await Promise.all(all.map(p => p.wait(v => v.phase === 'star' && v.round === 2)));

  // 予想中に1人が退出したら残りで結果発表へ
  await ok(A.auth({ action: 'pick', ranking: perm() }));
  await A.wait(v => v.phase === 'guess');
  await ok(B.auth({ action: 'pick', ranking: perm() }));
  await ok(C.auth({ action: 'leave' }));
  await A.wait(v => v.phase === 'reveal');
  assert.ok(A.view.players.find(p => p.id === C.view.me).left);
  await bad(C.auth({ action: 'pick', ranking: perm() }), 409);

  // ホストが退出したらホストがBに移る
  await ok(A.auth({ action: 'leave' }));
  await B.wait(v => v.host === B.view.me);

  // ヘルスチェックと画面
  const h = await fetch(base + '/healthz'); assert.strictEqual(await h.text(), 'ok');
  const idx = await fetch(base + '/'); assert.ok((await idx.text()).includes('ティア予想会'));

  all.forEach(p => p.close());
  server.close();
  console.log('すべてのテストに成功しました');
  process.exit(0);
})().catch(e => { console.error('テスト失敗:', e); process.exit(1); });

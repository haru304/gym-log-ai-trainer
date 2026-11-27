// index.html を jsdom（Node上のブラウザの模型）で開いて、画面の操作と保存を確かめるテスト。
// 実行： npm install のあと npm test
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

// stored: 前回の localStorage の中身（ページを開き直すとき用）／claudeDb: claude.ai のデータベースの模型
function open({ stored = {}, claudeDb = null } = {}) {
  const dom = new JSDOM(HTML, {
    url: 'https://example.github.io/gym-log-ai-trainer/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(w) {
      for (const [k, v] of Object.entries(stored)) w.localStorage.setItem(k, v);
      w.HTMLElement.prototype.scrollIntoView = function () {};
      if (claudeDb) w.claude = { use: () => Promise.resolve(claudeDb) };
    },
  });
  const w = dom.window, d = w.document;
  const $ = sel => d.querySelector(sel);
  const click = sel => { const el = $(sel); assert.ok(el, 'ボタンが無い: ' + sel); el.click(); };
  const text = () => d.getElementById('main').textContent;
  const storage = () => { const o = {}; for (let i = 0; i < w.localStorage.length; i++) { const k = w.localStorage.key(i); o[k] = w.localStorage.getItem(k); } return o; };
  const get = key => JSON.parse(w.localStorage.getItem('gymlog:' + key));
  return { dom, w, d, $, click, text, storage, get };
}
// テストの中の「今日」はページと同じく日本時間
const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (s, n) => { const t = new Date(s + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

// claude.ai のデータベースの模型（doc / collection / onSnapshot だけ）
function fakeClaudeDb() {
  const store = {}, subs = [];
  const notify = () => subs.forEach(f => f());
  return {
    store,
    doc: p => ({
      set: v => { store[p] = JSON.parse(JSON.stringify(v)); notify(); return Promise.resolve(); },
      onSnapshot: cb => { const f = () => cb({ exists: p in store, data: () => store[p] }); subs.push(f); f(); },
    }),
    collection: c => {
      const api = {
        orderBy: () => api, limit: () => api,
        onSnapshot: cb => {
          const f = () => cb({ docs: Object.keys(store).filter(k => k.startsWith(c + '/')).map(k => ({ id: k.slice(c.length + 1), data: () => store[k] })) });
          subs.push(f); f();
        },
      };
      return api;
    },
  };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('ブラウザ版で開くと、記録が無ければサンプルデータのボタンが出る', async () => {
  const p = open();
  await wait(20);
  assert.ok(p.$('[data-demo]'), 'サンプルデータのボタン');
  p.click('#t-hist');
  assert.ok(p.text().includes('記録を書き出す'), '書き出しのボタン（履歴タブ）');
});

test('サンプルデータを入れると、今日のメニュー（必須・できれば・繰越・理由）が出る', async () => {
  const p = open();
  await wait(20);
  p.click('[data-demo]');
  await wait(20);
  assert.ok(p.get('plan/schedule').days.length >= 3);
  assert.strictEqual(Object.keys(p.storage()).filter(k => k.startsWith('gymlog:sessions/')).length, 3);
  const t = p.text();
  for (const s of ['今日のメニュー', '必須（ここまでできれば合格）', 'できれば', '繰越', '持ち越し中', 'デッドリフト']) assert.ok(t.includes(s), s);
  assert.ok(!p.$('[data-demo]'), 'データが入ったらボタンは消える');
});

test('✓を押すと、目標のセット数ぶん入って保存される', async () => {
  const p = open();
  await wait(20);
  p.click('[data-demo]');
  await wait(20);
  p.click('[data-chk="shpress"]');
  await wait(900); // 保存は0.7秒待ってからまとめて
  const s = p.get('sessions/' + today());
  assert.strictEqual(s.items.shpress.done, true);
  assert.strictEqual(s.items.shpress.sets.length, 3);
  assert.strictEqual(s.items.shpress.r, '10');
});

test('前回の重さと、AIが決めた目標の重さが並んで出る', async () => {
  const p = open();
  await wait(20);
  p.click('[data-demo]');
  await wait(20);
  p.click('#next'); p.click('#next'); // 2日後＝背中の日
  await wait(20);
  const t = p.text();
  assert.ok(t.includes('目標 32.5kg×10×3'), '目標');
  assert.ok(t.includes('前回 30kg×10×3セット'), '前回');
  assert.ok(t.includes('+2.5kg'), '理由');
});

test('＋ボタンで重さが2.5kgずつ上がり、保存される', async () => {
  const p = open();
  await wait(20);
  p.click('[data-demo]');
  await wait(20);
  p.click('#next'); p.click('#next');
  await wait(20);
  p.click('.tg[data-open="seatedrow"]');
  await wait(20);
  p.click('[data-ex="seatedrow"] [data-set="0"] [data-step="w:1"]');
  await wait(900);
  const s = p.get('sessions/' + addDays(today(), 2));
  assert.strictEqual(s.items.seatedrow.sets[0].w, '35');
  assert.strictEqual(s.items.seatedrow.sets[1].w, '32.5');
  assert.strictEqual(s.items.seatedrow.done, true);
});

test('開き直しても記録が残り、履歴と月に出る', async () => {
  const a = open();
  await wait(20);
  a.click('[data-demo]');
  await wait(20);
  a.click('[data-chk="shpress"]');
  await wait(900);
  const b = open({ stored: a.storage() });
  await wait(20);
  assert.strictEqual(b.$('[data-chk="shpress"]').getAttribute('aria-pressed'), 'true');
  b.click('#t-hist');
  assert.ok(b.text().includes('直近7日の回数'));
  assert.strictEqual(b.d.querySelectorAll('#main details.card').length, 4, '4日分（サンプル3日＋今日）');
  b.click('#t-month');
  assert.ok(b.text().includes('行った日'));
});

test('月の表示は、いちばん古い記録の月までさかのぼれる', async () => {
  const old = addDays(today(), -100);
  const stored = { ['gymlog:sessions/' + old]: JSON.stringify({ date: old, parts: ['legs'], items: { legpress: { done: true, w: '80', r: '10', s: '3' } } }) };
  const p = open({ stored });
  await wait(20);
  p.click('#t-month');
  for (let i = 0; i < 6 && !p.$('[data-mon="-1"]').disabled; i++) p.click('[data-mon="-1"]');
  assert.ok(p.$('.mbar h2').textContent.includes(String(+old.slice(5, 7)) + '月'), '古い記録の月まで戻れた');
  assert.ok(p.$('[data-mon="-1"]').disabled, 'それより前には行かない');
});

test('予定のJSONを読み込める（AIが作った予定を貼る想定）', async () => {
  const p = open();
  await wait(20);
  const plan = { days: [{ date: today(), title: '脚', parts: ['legs'], menu: [{ id: 'legpress', w: '100', r: '10', s: '3', tier: 'must' }], reason: 'テストの理由' }] };
  p.w.HTMLInputElement.prototype.click = function () {
    Object.defineProperty(this, 'files', { value: [new p.w.File([JSON.stringify({ plan })], 'plan.json', { type: 'application/json' })] });
    this.onchange();
  };
  p.click('#t-hist');
  p.click('[data-import]');
  await wait(50);
  p.click('#t-today');
  assert.strictEqual(p.get('plan/schedule').days[0].title, '脚');
  assert.ok(p.text().includes('テストの理由'));
  assert.ok(p.text().includes('100kg×10×3'));
});

test('記録を書き出すと、記録と予定がJSONで出てくる', async () => {
  const p = open();
  await wait(20);
  p.click('[data-demo]');
  await wait(20);
  let blob = null;
  p.w.URL.createObjectURL = b => { blob = b; return 'blob:x'; };
  p.w.HTMLAnchorElement.prototype.click = function () {};
  p.click('#t-hist');
  p.click('[data-export]');
  const txt = await new Promise(r => { const fr = new p.w.FileReader(); fr.onload = () => r(fr.result); fr.readAsText(blob); });
  const o = JSON.parse(txt);
  assert.strictEqual(Object.keys(o.sessions).length, 3);
  assert.ok(o.plan.days.length >= 3);
});

test('claude.ai で開いたときは、そのデータベースに保存する（ブラウザには書かない）', async () => {
  const db = fakeClaudeDb();
  db.store['plan/schedule'] = { days: [{ date: today(), title: '胸', parts: ['chest'], menu: [{ id: 'smith', w: '40', r: '10', s: '3', tier: 'must' }] }] };
  const p = open({ claudeDb: db });
  await wait(20);
  assert.ok(!p.$('[data-demo]'), 'サンプルデータのボタンは出さない');
  p.click('#t-hist');
  assert.ok(!p.text().includes('記録を書き出す'), '書き出しも出さない');
  p.click('#t-today');
  p.click('[data-chk="smith"]');
  await wait(900);
  assert.strictEqual(db.store['sessions/' + today()].items.smith.done, true);
  assert.strictEqual(Object.keys(p.storage()).length, 0, 'localStorage は空のまま');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log('OK   ' + t.name); }
    catch (e) { failed++; console.log('FAIL ' + t.name + '\n     ' + e.message); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} 件合格`);
  process.exit(failed ? 1 : 0);
})();

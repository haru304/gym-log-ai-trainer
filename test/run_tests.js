// index.html を jsdom（Node上のブラウザの模型）で開いて、画面の操作と保存を確かめるテスト。
// 実行： npm install のあと npm test
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));

// stored: 前回の localStorage の中身（ページを開き直すとき用）／claudeDb: claude.ai のデータベースの模型
// clock: { t: ミリ秒 } を渡すと、ページの Date.now() がその値を返す（ジムの時刻を進めるテスト用）
function open({ stored = {}, claudeDb = null, clock = null, fetch = null } = {}) {
  const dom = new JSDOM(HTML, {
    url: 'https://example.github.io/gym-log-ai-trainer/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(w) {
      for (const [k, v] of Object.entries(stored)) w.localStorage.setItem(k, v);
      w.HTMLElement.prototype.scrollIntoView = function () {};
      if (claudeDb) w.claude = { use: () => Promise.resolve(claudeDb) };
      w.Effort = require('../src/effort.js'); // 本番は <script src="src/effort.js"> で読む
      if (clock) w.Date.now = () => clock.t;
      if (fetch) w.fetch = fetch;      // サーバー（Apps Script）への通信の模型
      w.confirm = () => { throw new Error('window.confirm は使わない（埋め込み画面で出ないため）'); };
    },
  });
  const w = dom.window, d = w.document;
  const $ = sel => d.querySelector(sel);
  // ページの中の確認（#ask）が出たら、setAsk で決めた答え（true=OK）をその場で押す
  let auto = null;
  const setAsk = f => { auto = f; };
  const click = sel => {
    const el = $(sel); assert.ok(el, 'ボタンが無い: ' + sel); el.click();
    const a = d.getElementById('ask');
    if (auto && a && !a.hidden) a.querySelector(auto(a.querySelector('.msg').textContent) ? '[data-askok]' : '[data-askno]').click();
  };
  const text = () => d.getElementById('main').textContent;
  const storage = () => { const o = {}; for (let i = 0; i < w.localStorage.length; i++) { const k = w.localStorage.key(i); o[k] = w.localStorage.getItem(k); } return o; };
  const get = key => JSON.parse(w.localStorage.getItem('gymlog:' + key));
  return { dom, w, d, $, click, setAsk, text, storage, get };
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

test('サンプルデータを入れると、今日のメニュー（必須・できれば）が出る。理由・持ち越しのカードは出さない', async () => {
  const p = open();
  await wait(20);
  p.click('[data-demo]');
  await wait(20);
  assert.ok(p.get('plan/schedule').days.length >= 3);
  assert.strictEqual(Object.keys(p.storage()).filter(k => k.startsWith('gymlog:sessions/')).length, 3);
  const t = p.text();
  for (const s of ['今日のメニュー', '必須', 'できれば']) assert.ok(t.includes(s), s);
  for (const s of ['持ち越し中', '必須（ここまでできれば合格）', 'メニュー全部✅にする']) assert.ok(!t.includes(s), '出さない: ' + s);
  assert.ok(!p.$('[data-demo]'), 'データが入ったらボタンは消える');
});

test('始める→種目終了で、目標のセット数ぶん入って保存される', async () => {
  const p = open();
  await wait(20);
  p.click('[data-demo]');
  await wait(20);
  p.click('[data-start="shpress"]'); p.click('.gym [data-stop]');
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
  assert.ok(!s.items.seatedrow.done, '入力しただけでは✓は付かない');
});

test('開き直しても記録が残り、履歴と月に出る', async () => {
  const a = open();
  await wait(20);
  a.click('[data-demo]');
  await wait(20);
  a.click('[data-start="shpress"]'); a.click('.gym [data-stop]');
  await wait(900);
  const b = open({ stored: a.storage() });
  await wait(20);
  assert.ok(b.$('.ex.done[data-ex="shpress"]'), '✓が付いたまま');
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
  assert.ok(!p.text().includes('テストの理由'), '理由の文は出さない');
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
  p.click('[data-start="smith"]'); p.click('.gym [data-stop]');
  await wait(900);
  assert.strictEqual(db.store['sessions/' + today()].items.smith.done, true);
  assert.strictEqual(Object.keys(p.storage()).length, 0, 'localStorage は空のまま');
});

// ---- ジム中の画面（種目ごとに 始める・種目終了／押し忘れ／心拍の取り込み） ----
const gymPlan = () => ({ ['gymlog:plan/schedule']: JSON.stringify({ days: [{ date: today(), title: '背中', parts: ['back'], menu: [
  { id: 'seatedrow', w: '30', r: '10', s: '3', tier: 'must' }, { id: 'lat', w: '40', r: '10', s: '2', tier: 'must' },
  { id: 'plank', w: '60秒×3', tier: 'can' }, { id: 'bike', w: '10分', tier: 'can' }] }] }) });
// 作り物の心拍（2秒おき）：ふだん80、各セットの40秒で peak まで上がり、終わって10秒後から戻る
function fakeHr(from, to, sets) {
  const a = [];
  for (let t = from; t <= to; t += 2000) {
    let bpm = 80;
    for (const { end, peak = 115, tau = 40000 } of sets) {
      const s = end - 40000;
      if (t >= s && t <= end + 10000) bpm = Math.max(bpm, 80 + (peak - 80) * Math.min(1, (t - s) / 40000));
      else if (t > end + 10000) bpm = Math.max(bpm, 80 + (peak - 80) * Math.exp(-(t - end - 10000) / tau));
    }
    a.push({ t, bpm: Math.round(bpm) });
  }
  return a;
}
const pickFile = (p, obj) => {
  p.w.HTMLInputElement.prototype.click = function () {
    Object.defineProperty(this, 'files', { value: [new p.w.File([JSON.stringify(obj)], 'hr.json', { type: 'application/json' })] });
    this.onchange();
  };
};
const sessOf = p => p.get('sessions/' + today());

test('始める→種目終了で、種目の時刻と目標の重さ×回数が入る', async () => {
  const T = Date.now(), clock = { t: T };
  const p = open({ stored: gymPlan(), clock });
  await wait(20);
  p.click('[data-start="seatedrow"]');
  assert.ok(p.text().includes('シーテッドロー'), 'いまの種目が上に出る');
  assert.ok(p.$('[data-ex="seatedrow"] .sets'), '始めると入力欄が開く');
  clock.t = T + 420e3; p.click('.gym [data-stop]');
  await wait(900);
  const it = sessOf(p).items.seatedrow;
  assert.deepStrictEqual([it.t0, it.t1, it.endedBy], [T, T + 420e3, 'button']);
  assert.strictEqual(it.sets.length, 3);
  assert.strictEqual(it.sets[0].w, '30');
  assert.ok(!sessOf(p).active);
  assert.ok(!p.$('[data-hr]'), '記録の画面に「心拍を取り込む」の大きい欄は出さない');
  p.click('#t-hist');
  assert.ok(p.$('[data-hr]'), '心拍の読み込みは履歴タブのデータの所');
  assert.ok(p.text().includes('医療の判断には使えません'), '読み込む前に何を読むかを書く');
});

test('種目中は、終わるまでその種目だけの画面になる（ほかの種目・体組成・ジム終わりは出ない）', async () => {
  const T = Date.now(), clock = { t: T };
  const p = open({ stored: gymPlan(), clock });
  await wait(20);
  p.click('[data-start="seatedrow"]');
  assert.ok(p.$('[data-ex="seatedrow"] .sets'), 'その種目の入力欄');
  assert.ok(p.$('.gym [data-stop]'), '種目終了');
  assert.ok(!p.$('[data-ex="lat"]') && !p.$('[data-start]'), 'ほかの種目は出さない');
  assert.ok(!p.$('details.bodycard') && !p.$('[data-part]') && !p.$('[data-gymend]'), '体組成・部位・ジム終わりも出さない');
  const ex = p.$('[data-ex="seatedrow"]'), stop = p.$('.gym [data-stop]');
  assert.ok(ex.compareDocumentPosition(stop) & p.w.Node.DOCUMENT_POSITION_FOLLOWING, '種目終了は入力欄の下');
  clock.t = T + 60e3; p.click('.gym [data-stop]');
  assert.ok(p.$('[data-start="lat"]'), '終えたら一覧に戻る');
});

test('今日の✓は手では付けられず、種目終了で付く。始める前は入力できず、入力しても✓は付かない', async () => {
  const T = Date.now(), clock = { t: T };
  const p = open({ stored: gymPlan(), clock });
  await wait(20);
  assert.ok(!p.$('button[data-chk]'), '今日の✓はボタンではない');
  assert.ok(!p.$('[data-ex="seatedrow"] .tg') && !p.$('[data-ex="seatedrow"] [data-open]'), '始める前は「入力」が無い');
  p.click('[data-start="seatedrow"]');
  p.click('[data-ex="seatedrow"] [data-set="0"] [data-step="w:1"]');
  const inp = p.$('[data-ex="seatedrow"] [data-set="1"] [data-sf="r"]');
  inp.value = '8'; inp.dispatchEvent(new p.w.Event('input', { bubbles: true }));
  await wait(900);
  let it = sessOf(p).items.seatedrow;
  assert.ok(!it.done, '種目中は✓が付かない');
  assert.deepStrictEqual([it.sets[0].w, it.sets[1].r], ['32.5', '8']);
  clock.t = T + 60e3; p.click('.gym [data-stop]');
  await wait(900);
  it = sessOf(p).items.seatedrow;
  assert.strictEqual(it.done, true, '種目終了で✓');
  assert.ok(p.$('.ex.done[data-ex="seatedrow"] .tg'), '終えた種目は「直す」で開ける');
});

test('前の日の記録は、手で✓を付けられる（心拍の区間は取れないので）', async () => {
  const p = open({ stored: gymPlan() });
  await wait(20);
  p.click('#prev');
  p.click('[data-part="shoulder"]');
  p.click('[data-chk="shpress"]');
  await wait(900);
  assert.strictEqual(p.get('sessions/' + addDays(today(), -1)).items.shpress.done, true);
});

test('ジム終わりは、種目の一覧より下（ページの一番下）', async () => {
  const T = Date.now(), clock = { t: T };
  const p = open({ stored: Object.assign(gymPlan(), srvStored()), clock, fetch: () => Promise.reject(new TypeError('x')) });
  await wait(20);
  p.click('[data-start="seatedrow"]');
  clock.t = T + 60e3; p.click('.gym [data-stop]');
  const end = p.$('[data-gymend]');
  assert.ok(end, 'ジム終わりがある');
  for (const sel of ['[data-ex="bike"]', '#note']) assert.ok(p.$(sel).compareDocumentPosition(end) & p.w.Node.DOCUMENT_POSITION_FOLLOWING, sel + 'より下');
});

test('体組成は 体重→筋肉量→体脂肪率 の順', async () => {
  const p = open({ stored: gymPlan() });
  await wait(20);
  assert.deepStrictEqual([...p.d.querySelectorAll('[data-b]')].slice(0, 3).map(x => x.dataset.b), ['weight', 'muscle', 'fat']);
});

test('終了を押し忘れたら、最後に触ってから30分で「最後に触った時刻」で終わる', async () => {
  const T = Date.now(), clock = { t: T };
  const p = open({ stored: gymPlan(), clock });
  await wait(20);
  p.click('[data-start="seatedrow"]');
  clock.t = T + 200e3; p.click('[data-ex="seatedrow"] [data-set="2"] [data-step="r:-1"]'); // 3セット目は9回だった
  clock.t = T + 200e3 + 29 * 60e3; p.click('#t-hist'); p.click('#t-today');
  assert.ok(p.$('.gym [data-stop]'), '29分ではまだ種目中');
  clock.t = T + 200e3 + 30 * 60e3; p.click('#t-hist'); p.click('#t-today');
  await wait(900);
  const it = sessOf(p).items.seatedrow;
  assert.deepStrictEqual([it.t1, it.endedBy], [T + 200e3, 'auto']);
  assert.strictEqual(it.sets[2].r, '9');
  assert.ok(p.text().includes('終了の押し忘れ'));
});

test('ページを閉じていても、次に開いたときに押し忘れを直す', async () => {
  const T = Date.now() - 3 * 3600e3;
  const sess = { date: today(), active: 'seatedrow', lastTouch: T + 60e3, items: { seatedrow: { done: true, t0: T, sets: [{ w: '30', r: '10' }] } } };
  const p = open({ stored: Object.assign(gymPlan(), { ['gymlog:sessions/' + today()]: JSON.stringify(sess) }) });
  await wait(900);
  const s = sessOf(p);
  assert.deepStrictEqual([s.items.seatedrow.t1, s.items.seatedrow.endedBy, s.active], [T + 60e3, 'auto', undefined]);
});

test('有酸素・腹筋も同じ「始める／種目終了」。腹筋の内容の文字はそのまま', async () => {
  const T = Date.now(), clock = { t: T };
  const p = open({ stored: gymPlan(), clock });
  await wait(20);
  p.setAsk(() => true);
  p.click('[data-start="plank"]');
  clock.t = T + 300e3; p.click('.gym [data-stop]'); p.click('[data-start="bike"]');
  clock.t = T + 900e3; p.click('.gym [data-stop]');
  await wait(900);
  const s = sessOf(p);
  assert.strictEqual(s.items.plank.w, '60秒×3');
  assert.deepStrictEqual([s.items.bike.t0, s.items.bike.t1], [T + 300e3, T + 900e3]);
});

test('間違えて始めた種目は取り消せる（何も残らず一覧に戻る）', async () => {
  const T = Date.now(), clock = { t: T };
  const p = open({ stored: gymPlan(), clock });
  await wait(20);
  p.click('[data-start="seatedrow"]');
  clock.t = T + 300e3; p.click('.gym [data-stop]');
  p.click('[data-start="lat"]');   // 押し間違い
  clock.t = T + 305e3; p.click('[data-cancel]');
  await wait(900);
  const s = sessOf(p);
  assert.ok(!s.active, '種目中ではなくなる');
  assert.strictEqual(s.items.seatedrow.t1, T + 300e3, '前の種目の記録はそのまま');
  assert.ok(!s.items.lat, '間違えて始めた種目は何も残らない');
  assert.ok(p.$('[data-start="lat"]'), '一覧に戻る');
  assert.ok(!p.$('[data-cancel]'), '取り消したらボタンは消える');
});

test('記録した種目は「やり直す」で上書きでき、それも取り消せる', async () => {
  const T = Date.now(), clock = { t: T };
  const p = open({ stored: gymPlan(), clock });
  await wait(20);
  let asked = '';
  p.setAsk(m => { asked = m; return true; });
  p.click('[data-start="seatedrow"]');
  clock.t = T + 30e3; p.click('[data-ex="seatedrow"] [data-set="0"] [data-step="w:1"]');
  clock.t = T + 60e3; p.click('.gym [data-stop]');
  assert.ok(p.$('[data-redo="seatedrow"]'), '終わった種目に「やり直す」');
  clock.t = T + 100e3; p.click('[data-redo="seatedrow"]');
  assert.ok(asked.includes('やり直しますか'), asked);
  await wait(900);
  let it = sessOf(p).items.seatedrow;
  assert.deepStrictEqual([it.t0, it.t1, it.sets[0].w], [T + 100e3, undefined, '30'], '時刻も重さも目標から');
  p.click('[data-cancel]');
  await wait(900);
  it = sessOf(p).items.seatedrow;
  assert.deepStrictEqual([it.t0, it.t1, it.sets[0].w], [T, T + 60e3, '32.5'], '取り消すと前の記録に戻る');
});

test('やり直しの確認でキャンセルしたら、記録はそのまま', async () => {
  const T = Date.now(), clock = { t: T };
  const p = open({ stored: gymPlan(), clock });
  await wait(20);
  p.click('[data-start="seatedrow"]');
  clock.t = T + 60e3; p.click('.gym [data-stop]');
  p.setAsk(() => false);
  p.click('[data-redo="seatedrow"]');
  await wait(900);
  const it = sessOf(p).items.seatedrow;
  assert.deepStrictEqual([it.t0, it.t1], [T, T + 60e3]);
});

test('体組成（InBody）は初めは閉じていて、開けたら操作しても閉じない', async () => {
  const p = open({ stored: gymPlan() });
  await wait(20);
  const card = () => p.$('details.bodycard');
  assert.strictEqual(card().open, false, '初めは閉じる');
  card().open = true; card().dispatchEvent(new p.w.Event('toggle'));
  p.click('[data-meal="before"]');
  assert.strictEqual(card().open, true, '食前を押しても開いたまま');
  card().open = false; card().dispatchEvent(new p.w.Event('toggle'));
  p.click('[data-part="chest"]');
  assert.strictEqual(card().open, false, '閉じたら閉じたまま');
});

test('心拍を取り込むと、種目ごとにセット数ぶんの山が出て、心拍そのものは保存しない', async () => {
  const T = Date.now(), clock = { t: T };
  const p = open({ stored: gymPlan(), clock });
  await wait(20);
  p.setAsk(() => true);
  p.click('[data-start="seatedrow"]');                      // 3セット：2,5,8分ごろに終わる
  clock.t = T + 560e3; p.click('.gym [data-stop]'); p.click('[data-start="lat"]');      // 2セット：11,14分ごろ
  clock.t = T + 880e3; p.click('.gym [data-stop]');
  const sets = [{ end: T + 120e3, peak: 110 }, { end: T + 300e3, peak: 118 }, { end: T + 480e3, peak: 125, tau: 70000 },
    { end: T + 660e3, peak: 112 }, { end: T + 840e3, peak: 114 }];
  // Google Health API の dataPoints の形で渡す
  const dp = fakeHr(T - 60e3, T + 1200e3, sets).map(x => ({ heartRate: { beatsPerMinute: x.bpm, sampleTime: { physicalTime: new Date(x.t).toISOString() } } }));
  pickFile(p, { dataPoints: dp });
  p.click('#t-hist'); p.click('[data-hr]'); p.click('#t-today');
  await wait(900);
  const s = sessOf(p);
  assert.strictEqual(s.effort.sum.matched, 2);
  assert.strictEqual(s.effort.sum.peaks, 5);
  assert.strictEqual(s.effort.sum.volume, 900 + 800);
  assert.deepStrictEqual(s.effort.rows.map(r => r.peaks.map(x => x.bpm)), [[110, 118, 125], [112, 114]]);
  const js = JSON.stringify(s);
  // 残るのは種目ごとのまとめと山5つだけ（取り込んだ心拍は600点超）
  assert.ok(!js.includes('beatsPerMinute') && !js.includes('physicalTime'), '心拍の生データは残さない');
  assert.ok(dp.length > 600 && js.length < 3000, '保存の大きさ ' + js.length);
  const t = p.text();
  assert.ok(t.includes('5/5'), '見つかった山');
  assert.ok(t.includes('判定') && t.includes('○ 使える'), '種目ごとの判定が出る');
  assert.ok(t.includes('判定が○の種目'), 'その日のまとめに○の種目数');
  assert.ok(t.includes('比べる日が足りません'), '過去が無い日は点数を出さない');
  assert.ok(t.includes('山3') && t.includes('125（+45）'), t.slice(0, 600));
});

test('過去の追い込み度が3回あれば、点数が出る', async () => {
  const T = Date.now(), clock = { t: T };
  const stored = gymPlan();
  for (let i = 1; i <= 3; i++) {
    const d = addDays(today(), -i * 2);
    stored['gymlog:sessions/' + d] = JSON.stringify({ date: d, items: { seatedrow: { done: true, w: '30', r: '10', s: '3' } },
      effort: { sum: { riseAvg: 20, recPctAvg: 80, cycleAvg: 200, volume: 600 } } });
  }
  const p = open({ stored, clock });
  await wait(20);
  p.click('[data-start="seatedrow"]');
  clock.t = T + 400e3; p.click('.gym [data-stop]');
  pickFile(p, fakeHr(T - 60e3, T + 1000e3, [{ end: T + 100e3 }, { end: T + 230e3 }, { end: T + 360e3 }]));
  p.click('#t-hist'); p.click('[data-hr]'); p.click('#t-today');
  await wait(50);
  assert.ok(p.$('.score'), '点数が出る');
  assert.ok(+p.$('.score').textContent >= 75, 'いつもより上がり幅が大きく間隔が短い日は高い: ' + p.$('.score').textContent);
});

test('ジムの時間帯の心拍が無ければ、計算せずに知らせる', async () => {
  const T = Date.now(), clock = { t: T };
  const p = open({ stored: gymPlan(), clock });
  await wait(20);
  p.click('[data-start="seatedrow"]');
  clock.t = T + 120e3; p.click('.gym [data-stop]');
  pickFile(p, fakeHr(T - 86400e3, T - 86000e3, []));
  p.click('#t-hist'); p.click('[data-hr]');
  await wait(50);
  assert.ok(p.d.body.textContent.includes('ジムの時間帯の心拍がありません'));
  await wait(900);
  assert.ok(!sessOf(p).effort);
});

test('日付の切り替えはタブの下にあり、月・履歴では出さない', async () => {
  const p = open();
  await wait(20);
  const hd = p.d.querySelector('header');
  assert.ok(hd.querySelector('.tabs').compareDocumentPosition(p.$('#datebar')) & p.w.Node.DOCUMENT_POSITION_FOLLOWING, 'タブの下');
  assert.strictEqual(p.$('#datebar').hidden, false, '記録では出す');
  p.click('#t-month');
  assert.strictEqual(p.$('#datebar').hidden, true, '月では出さない');
  p.click('#t-hist');
  assert.strictEqual(p.$('#datebar').hidden, true, '履歴では出さない');
  p.click('#t-today');
  assert.strictEqual(p.$('#datebar').hidden, false);
});

test('前の日の記録には「始める」を出さない'
, async () => {
  const p = open({ stored: gymPlan() });
  await wait(20);
  p.click('#prev');
  assert.ok(!p.$('[data-start]'));
});

test('お試しのデータを入れると上に「作り物のデータ」の帯が出て、消すと帯も消える', async () => {
  const p = open();
  await wait(20);
  assert.strictEqual(p.$('#demobar').hidden, true, '最初は出さない');
  p.click('[data-demo]');
  await wait(20);
  assert.strictEqual(p.$('#demobar').hidden, false, 'お試しでは出す');
  assert.ok(p.$('#demobar').textContent.includes('作り物'));
  p.setAsk(() => true);
  p.click('#demobar [data-wipe]');
  await wait(900);
  assert.strictEqual(p.$('#demobar').hidden, true, '消したら出さない');
});

test('本物の記録だけのブラウザでは、お試しの帯は出さない', async () => {
  const p = open({ stored: { 'gymlog:sessions/2026-12-01': JSON.stringify({ date: '2026-12-01', parts: ['legs'], items: {} }) } });
  await wait(20);
  assert.strictEqual(p.$('#demobar').hidden, true);
});

test('「このブラウザの記録を全部消す」で、保存したものが全部消える', async () => {
  const p = open();
  await wait(20);
  p.click('[data-demo]');
  await wait(900);
  assert.ok(Object.keys(p.storage()).length > 0);
  p.setAsk(() => true);
  p.click('#t-hist');
  p.click('[data-wipe]');
  await wait(900);
  assert.deepStrictEqual(Object.keys(p.storage()).filter(k => k.startsWith('gymlog:')), []);
});

// ---- サーバー（Apps Script）とつなぐ：ページの通信を、本物のサーバーのコード（模型の上で動かす）につなぐ ----
const { load: loadGas, KEY: GKEY } = require('./gas_fake');
const SURL = 'https://script.google.com/macros/s/AKfycbTEST-abc_123/exec';
const srvStored = () => ({ 'gymlog:server': JSON.stringify({ url: SURL, key: GKEY }) });
function gasFetch(g) {
  const f = (url, opt) => {
    assert.strictEqual(url, SURL);
    assert.strictEqual(opt.method, 'POST');
    assert.ok(!opt.headers, 'ヘッダーを付けない（ブラウザの事前確認を避ける）');
    const b = JSON.parse(opt.body); f.calls.push(b);
    if (f.down) return Promise.reject(new TypeError('Failed to fetch'));
    const r = JSON.parse(g.ctx.doPost({ postData: { contents: opt.body } }).text);
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(r) });
  };
  f.calls = []; f.down = false;
  return f;
}
// 背中の日：シーテッドロー3セット・ラット2セットを「始める」で記録。Googleに届いている心拍は T+arrived まで
async function gymWithServer(arrived) {
  const T = Date.now(), clock = { t: T };
  const sets = [{ end: T + 120e3, peak: 110 }, { end: T + 300e3, peak: 118 }, { end: T + 480e3, peak: 125, tau: 70000 },
    { end: T + 660e3, peak: 112 }, { end: T + 840e3, peak: 114 }];
  const g = loadGas({ hr: fakeHr(T - 300e3, T + 1500e3, sets), arrivedUntil: T + arrived, clock });
  const fetch = gasFetch(g);
  const p = open({ stored: Object.assign(gymPlan(), srvStored()), clock, fetch });
  await wait(20);
  p.setAsk(() => true);
  p.click('[data-start="seatedrow"]');
  clock.t = T + 560e3; p.click('.gym [data-stop]'); p.click('[data-start="lat"]');
  clock.t = T + 880e3; p.click('.gym [data-stop]');
  return { p, g, fetch, clock, T };
}
const outboxOf = p => JSON.parse(p.w.localStorage.getItem('gymlog:outbox') || '[]');

test('サーバーのURLと合言葉は形を確かめてから、このブラウザにだけ保存し、つないだら記録を全部送る', async () => {
  const clock = { t: Date.now() };
  const g = loadGas({ clock }), fetch = gasFetch(g);
  const p = open({ clock, fetch });
  await wait(20);
  p.click('[data-demo]');
  await wait(900);
  p.click('#t-hist');
  const st = () => p.d.getElementById('status').textContent;
  p.$('#srvurl').value = 'https://example.com/macros/s/abc/exec'; p.$('#srvkey').value = GKEY; p.click('[data-srv]');
  assert.ok(st().includes('URLの形が違います'), st());
  p.$('#srvurl').value = SURL; p.$('#srvkey').value = 'short'; p.click('[data-srv]');
  assert.ok(st().includes('16文字以上'), st());
  assert.strictEqual(p.w.localStorage.getItem('gymlog:server'), null);
  assert.strictEqual(fetch.calls.length, 0, '形が違うときは送らない');
  p.$('#srvkey').value = 'wrong-key-0123456789'; p.click('[data-srv]');
  await wait(50);
  assert.ok(st().includes('合言葉が違います'), st());
  p.$('#srvurl').value = SURL; p.$('#srvkey').value = GKEY; p.click('[data-srv]');
  await wait(300);
  assert.strictEqual(JSON.parse(p.w.localStorage.getItem('gymlog:server')).url, SURL);
  assert.strictEqual(Object.keys(g.files).filter(k => k.startsWith('F/sessions/')).length, 3, 'このブラウザの3日分を送った');
  assert.deepStrictEqual(outboxOf(p), []);
  assert.ok(!/script\.google\.com\/macros\/s\/[\w-]{20,}/.test(HTML), 'コードに自分のサーバーのURLを書いていない');
});

test('ジム終わりを押すと、サーバーが心拍を待って計算する → 開き直すと種目ごとの結果が出る（ページは閉じてよい）', async () => {
  const r = await gymWithServer(600e3);   // スマホがまだ同期していない
  r.clock.t = r.T + 900e3; r.p.click('[data-gymend]');
  await wait(900);
  const f = r.g.file(today());
  assert.ok(f.gymEnd && !f.effort);
  assert.deepStrictEqual(f.blocks.map(b => [b.id, b.n]), [['seatedrow', 3], ['lat', 2]]);
  // ノートにそのまま出す要約：名前・重さ×回数・メニューにあってやらなかった種目（AIが写さなくて済む）
  assert.strictEqual(f.log.title, '背中');
  assert.deepStrictEqual(f.log.rows.map(x => x.id), ['seatedrow', 'lat']);
  assert.ok(f.log.rows.every(x => x.name && /kg×10/.test(x.val)), JSON.stringify(f.log.rows));
  assert.strictEqual(f.log.missed.length, 2);
  assert.ok(r.p.text().includes('スマホのFitbitアプリを1回開いて'), r.p.text().slice(0, 200));
  assert.ok(r.p.text().includes('サーバーは心拍を待っています'));
  r.g.ctx.tick();
  assert.ok(!r.g.file(today()).effort, '届くまで計算しない');
  r.g.net.arrivedUntil = Infinity;        // スマホのアプリを開いた
  r.g.ctx.tick();
  const pushes = r.fetch.calls.filter(c => c.type === 'session').length;
  const p2 = open({ stored: r.p.storage(), clock: r.clock, fetch: r.fetch });   // あとで開き直す
  await wait(100);
  const s = sessOf(p2);
  assert.deepStrictEqual(s.effort.rows.map(x => x.peaks.map(y => y.bpm)), [[110, 118, 125], [112, 114]]);
  assert.ok(p2.text().includes('この種目の点数') && p2.text().includes('同じ種目が3回たまると出ます'));
  assert.ok(!p2.$('[data-gymend]'), 'ジム終わりは押したあと');
  assert.strictEqual(r.fetch.calls.filter(c => c.type === 'session').length, pushes, '受け取った結果は送り返さない');
  assert.ok(r.fetch.calls.every(c => c.key === GKEY));
  const all = JSON.stringify(p2.storage());
  assert.ok(!all.includes('beatsPerMinute') && !all.includes('"pts"'), '心拍そのものは保存しない');
});

test('ジム終わりのあとに種目を始めたら、ジム終わりは取り消し', async () => {
  const r = await gymWithServer(Infinity);
  r.clock.t = r.T + 900e3; r.p.click('[data-start="plank"]');
  r.clock.t = r.T + 960e3; r.p.click('.gym [data-stop]'); r.p.click('[data-gymend]');
  await wait(900);
  let s = sessOf(r.p);
  assert.deepStrictEqual([s.items.plank.t1, s.gymEnd, s.active], [r.T + 960e3, r.T + 960e3, undefined]);
  r.clock.t = r.T + 1000e3; r.p.click('[data-start="bike"]');
  await wait(900);
  s = sessOf(r.p);
  assert.ok(!s.gymEnd && s.active === 'bike');
  assert.ok(!r.g.file(today()).gymEnd, 'サーバーの待ちも外れる');
  assert.deepStrictEqual(r.g.get({ type: 'data' }).pending, []);
});

test('サーバーに送れないときは「送信待ち」に残し、つながったら送る', async () => {
  const r = await gymWithServer(Infinity);
  r.fetch.down = true;
  r.clock.t = r.T + 900e3; r.p.click('[data-gymend]');
  await wait(900);
  assert.deepStrictEqual(outboxOf(r.p), [today()]);
  assert.ok(r.p.d.getElementById('status').textContent.includes('送れません'));
  assert.ok(r.p.text().includes('まだサーバーに送れていません'));
  r.fetch.down = false;
  r.p.w.dispatchEvent(new r.p.w.Event('online'));
  await wait(100);
  assert.deepStrictEqual(outboxOf(r.p), []);
  assert.ok(r.g.file(today()).gymEnd);
});

test('画面に戻ると結果を受け取る。心拍の推移は見るときに受け取って種目ごとに描き、保存しない', async () => {
  const r = await gymWithServer(Infinity);
  r.clock.t = r.T + 900e3; r.p.click('[data-gymend]');
  await wait(900);
  r.g.ctx.tick();
  r.p.d.dispatchEvent(new r.p.w.Event('visibilitychange'));
  await wait(100);
  assert.ok(sessOf(r.p).effort, '画面に戻ると結果を受け取る');
  r.p.click('[data-series]');
  await wait(100);
  assert.strictEqual(r.p.d.querySelectorAll('.gym svg').length, 2);
  assert.strictEqual(r.p.d.querySelectorAll('.gym svg circle').length, 5, '見つかった山に●');
  assert.ok(!JSON.stringify(r.p.storage()).includes('"pts"'));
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

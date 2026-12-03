// Apps Script（dist/gym_server.gs）を、Googleの部品（ドライブ・設定・通信・時計）を模型に差し替えて丸ごと動かすテスト。
// 実行： node build.js && node test/test_gas.js
const assert = require('assert');

const { load: loadRaw, KEY } = require('./gas_fake');
const T0 = Date.UTC(2030, 0, 10, 9, 0, 0);
const sec = s => T0 + s * 1000;

// 心拍の模型（2秒おき）：ふだん80、各セットで peak まで上がって戻る
function makeHr(sets, until) {
  const a = [];
  for (let s = -900; s <= until; s += 2) {
    let bpm = 80;
    for (const x of sets) {
      const st = x.end - 40;
      if (s >= st && s <= x.end + 10) bpm = Math.max(bpm, 80 + (x.peak - 80) * Math.min(1, (s - st) / 40));
      else if (s > x.end + 10) bpm = Math.max(bpm, 80 + (x.peak - 80) * Math.exp(-(s - x.end - 10) / (x.tau || 40)));
    }
    a.push({ t: sec(s), bpm: Math.round(bpm) });
  }
  return a;
}
const SETS = [{ end: 200, peak: 110 }, { end: 360, peak: 118 }, { end: 520, peak: 125, tau: 70 }, { end: 800, peak: 112 }, { end: 960, peak: 114 }];
const BLOCKS = [{ id: 'seatedrow', t0: sec(100), t1: sec(540), auto: false, n: 3, volume: 900 }, { id: 'lat', t0: sec(700), t1: sec(980), auto: false, n: 2, volume: 800 }];

const load = (o = {}) => loadRaw(Object.assign({ now: sec(1000) }, o));
const session = (date, extra) => Object.assign({ date, items: { seatedrow: { done: true } }, blocks: BLOCKS, gymEnd: sec(990) }, extra);

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('ok', n, name); };

ok('合言葉が違えば読めない・書けない', () => {
  const g = load();
  assert.deepStrictEqual(g.get({ key: 'x' }), { error: 'key' });
  assert.deepStrictEqual(JSON.parse(g.ctx.doPost({ postData: { contents: JSON.stringify({ key: 'x', type: 'session', session: session('2030-01-10') }) } }).text), { error: 'key' });
  assert.deepStrictEqual(Object.keys(g.files), []);
});

ok('URLを開いただけ（GET）では記録を返さない', () => {
  const g = load();
  g.post({ type: 'session', session: session('2030-01-10') });
  assert.deepStrictEqual(JSON.parse(g.ctx.doGet({ parameter: { key: KEY, type: 'data' } }).text), { ok: true, app: 'gym-log' });
});

ok('ジム終わりの記録を受け取ると、ドライブに置いて「待ち」に入る（結果はページから書けない）', () => {
  const g = load();
  const r = g.post({ type: 'session', session: session('2030-01-10', { effort: { sum: { score: 100 } } }) });
  assert.deepStrictEqual(r, { ok: true, effort: null, pending: true });
  assert.ok(!g.file('2030-01-10').effort);
  assert.deepStrictEqual(g.get({ type: 'data' }).pending, ['2030-01-10']);
});

ok('ジム終わりを押していない日は待たない', () => {
  const g = load();
  assert.strictEqual(g.post({ type: 'session', session: session('2030-01-10', { gymEnd: undefined }) }).pending, false);
});

ok('最後の種目のぶんまで心拍が届くまでは計算しない → 届いたら計算して、心拍そのものは残さない', () => {
  const hr = makeHr(SETS, 3000);
  const g = load({ hr, arrivedUntil: sec(900) });   // スマホが同期していない（15分ぶんしか届いていない）
  g.post({ type: 'session', session: session('2030-01-10') });
  g.ctx.tick();
  assert.ok(!g.file('2030-01-10').effort, 'まだ計算しない');
  const g2 = load({ hr });                          // 同期した
  Object.assign(g2.files, g.files); g2.props.pending = g.props.pending;
  g2.ctx.tick();
  const e = g2.file('2030-01-10').effort;
  assert.deepStrictEqual(e.rows.map(r => r.peaks.map(p => p.bpm)), [[110, 118, 125], [112, 114]]);
  assert.strictEqual(e.sum.peaks, 5);
  assert.ok(!e.partial);
  assert.deepStrictEqual(g2.get({ type: 'data' }).pending, []);
  const txt = g2.files['F/sessions/2030-01-10.json'];
  assert.ok(!txt.includes('beatsPerMinute') && txt.length < 4000, '心拍そのものは残さない ' + txt.length);
});

ok('24時間たっても届かなければ、届いた分で計算して「一部」と印を付ける', () => {
  const g = load({ hr: makeHr(SETS, 3000), arrivedUntil: sec(600) });
  g.post({ type: 'session', session: session('2030-01-10') });
  g.clock.t += 25 * 3600e3;
  g.ctx.tick();
  const e = g.file('2030-01-10').effort;
  assert.ok(e && e.partial);
  assert.deepStrictEqual(e.rows.map(r => r.ok), [true, false]);
});

ok('種目ごとの点数は、同じ種目の過去3回以上と比べる', () => {
  const g = load({ hr: makeHr(SETS, 3000) });
  const easy = { id: 'seatedrow', ok: true, riseAvg: 10, recPctAvg: 95, cycleSec: 300, volume: 500, peaks: [] };
  ['2030-01-01', '2030-01-03', '2030-01-05'].forEach(d => {
    g.files['F/sessions/' + d + '.json'] = JSON.stringify({ date: d, blocks: [], effort: { rows: [easy], sum: { riseAvg: 10, recPctAvg: 95, cycleAvg: 300, volume: 500 } } });
  });
  g.post({ type: 'session', session: session('2030-01-10') });
  g.ctx.tick();
  const e = g.file('2030-01-10').effort;
  assert.strictEqual(e.rows[0].score, 100, 'シーテッドローは過去3回より明らかにきつい');
  assert.strictEqual(e.rows[1].score, null, 'ラットは過去が無い');
  assert.strictEqual(e.sum.score, 100);
});

ok('同じ記録を送り直しても結果は消えない。種目の時刻を直したら計算し直す', () => {
  const g = load({ hr: makeHr(SETS, 3000) });
  g.post({ type: 'session', session: session('2030-01-10') });
  g.ctx.tick();
  assert.ok(g.post({ type: 'session', session: session('2030-01-10', { note: 'メモ' }) }).effort);
  const moved = BLOCKS.map((b, i) => i ? Object.assign({}, b, { t1: b.t1 + 5000 }) : b);
  const r = g.post({ type: 'session', session: session('2030-01-10', { blocks: moved }) });
  assert.strictEqual(r.effort, null);
  assert.strictEqual(r.pending, true);
});

ok('推移のグラフは、見るときに取り直して5秒ごとに返す（どこにも残さない）', () => {
  const g = load({ hr: makeHr(SETS, 3000) });
  g.post({ type: 'session', session: session('2030-01-10') });
  const before = JSON.stringify(g.files);
  const s = g.get({ type: 'series', date: '2030-01-10' });
  assert.deepStrictEqual(s.rows.map(r => r.id), ['seatedrow', 'lat']);
  assert.ok(s.rows[0].pts.length > 80);
  assert.strictEqual(JSON.stringify(g.files), before);
  assert.deepStrictEqual(g.get({ type: 'series', date: '2030-02-01' }), { error: 'no_session' });
});

ok('予定（AIが組んだメニュー）を受け取って返す', () => {
  const g = load();
  assert.deepStrictEqual(g.post({ type: 'plan', plan: { days: [{ date: '2030-01-11', title: '胸' }] } }), { ok: true });
  assert.strictEqual(g.get({ type: 'data' }).plan.days[0].title, '胸');
  assert.deepStrictEqual(g.post({ type: 'plan', plan: {} }), { error: 'bad_plan' });
});

console.log(`\n${n}件すべて通過`);

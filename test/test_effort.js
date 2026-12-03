// 追い込み度の計算（src/effort.js）のテスト。心拍は作り物（2秒おき）。
// 実行： node test/test_effort.js
const assert = require('assert');
const E = require('../src/effort.js');

const T0 = Date.UTC(2030, 0, 10, 9, 0, 0);
const sec = s => T0 + s * 1000;

// 心拍の模型：ふだん base、セット中に peak まで上がり、終わって10秒後から tau 秒で戻る
function makeHr(sets, { base = 80, step = 2, until = 3000, gaps = [] } = {}) {
  const hr = [];
  for (let s = 0; s <= until; s += step) {
    if (gaps.some(([a, b]) => s >= a && s < b)) continue;
    let bpm = base;
    for (const x of sets) {
      const start = x.end - x.len;
      if (s >= start && s <= x.end + 10) bpm = Math.max(bpm, base + (x.peak - base) * Math.min(1, (s - start) / x.len));
      else if (s > x.end + 10) bpm = Math.max(bpm, base + (x.peak - base) * Math.exp(-(s - x.end - 10) / x.tau));
    }
    hr.push({ t: sec(s), bpm: Math.round(bpm) });
  }
  return hr;
}

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('ok', n, name); };

// 種目A（3セット、休み約2分、山は110→118→125、戻りはだんだん遅く）と種目B（2セット）
const A = [
  { end: 200, len: 40, peak: 110, tau: 30 },
  { end: 360, len: 40, peak: 118, tau: 45 },
  { end: 520, len: 40, peak: 125, tau: 70 },
];
const B = [
  { end: 800, len: 40, peak: 112, tau: 30 },
  { end: 960, len: 40, peak: 114, tau: 30 },
];
const hr = makeHr(A.concat(B));
// 押すのは種目の始めと終わりだけ（始めてから1分後に1セット目、最後のセットの20秒後に終了）
const blocks = [
  { id: 'seatedrow', t0: sec(100), t1: sec(540), n: 3, volume: 900 },
  { id: 'lat', t0: sec(700), t1: sec(980), n: 2, volume: 800 },
];

ok('種目の区間から、セット数ぶんの山が見つかる', () => {
  const rows = E.perExercise(hr, blocks);
  assert.strictEqual(rows.length, 2);
  rows.forEach(r => assert.ok(r.ok));
  assert.deepStrictEqual(rows[0].peaks.map(p => p.bpm), [110, 118, 125]);
  assert.deepStrictEqual(rows[1].peaks.map(p => p.bpm), [112, 114]);
  assert.ok(rows[0].base >= 79 && rows[0].base <= 81, '始まりの心拍 ' + rows[0].base);
  assert.strictEqual(rows[0].max, 125);
});

ok('山の時刻は、セットの終わりの近く（終わって10秒以内）', () => {
  const rows = E.perExercise(hr, blocks);
  rows[0].peaks.forEach((p, i) => { const d = (p.t - sec(A[i].end)) / 1000; assert.ok(d >= -6 && d <= 12, 'ずれ ' + d + '秒'); });
});

ok('戻りが遅いセットほど、上がった分のうち戻った割合（recPct）が小さい', () => {
  const r = E.perExercise(hr, blocks)[0];
  const rp = r.peaks.map(p => p.recPct);
  assert.ok(rp[0] > rp[1] && rp[1] > rp[2], JSON.stringify(rp));
});

ok('山の間隔（セット＋休み）が出る', () => {
  const r = E.perExercise(hr, blocks)[0];
  assert.ok(Math.abs(r.cycleSec - 160) <= 4, r.cycleSec);
});

ok('セット数より山が多く見えても、セット数ぶんだけ取る（目立つ順）', () => {
  const r = E.perExercise(hr, [{ id: 'x', t0: sec(100), t1: sec(540), n: 2 }])[0];
  assert.deepStrictEqual(r.peaks.map(p => p.bpm), [118, 125]);
});

ok('有酸素（n=0）は山を探さず、平均と最高だけ', () => {
  const r = E.perExercise(hr, [{ id: 'bike', t0: sec(100), t1: sec(540), n: 0 }])[0];
  assert.ok(r.ok);
  assert.deepStrictEqual(r.peaks, []);
  assert.strictEqual(r.max, 125);
  assert.ok(r.avg > 80 && r.avg < 125);
});

ok('種目の所で心拍が抜けていたら、その種目は測らない', () => {
  const rows = E.perExercise(makeHr(A.concat(B), { gaps: [[250, 450]] }), blocks);
  assert.deepStrictEqual(rows.map(r => r.ok), [false, true]);
});

ok('終了を押し忘れて「始めた時刻」で閉じた種目も、セット数×5分まで山を探し、早い順に取る', () => {
  const r = E.perExercise(hr, [{ id: 'seatedrow', t0: sec(100), t1: sec(100), auto: true, n: 3 }])[0];
  assert.ok(r.ok);
  assert.deepStrictEqual(r.peaks.map(p => p.bpm), [110, 118, 125]);
});

ok('過去が3回未満なら点数は出ない', () => {
  const s = E.summarize(E.perExercise(hr, blocks), []);
  assert.strictEqual(s.score, null);
  assert.strictEqual(s.matched, 2);
  assert.strictEqual(s.peaks, 5);
  assert.strictEqual(s.volume, 1700);
});

ok('いつもよりきつい日は点数が高く、楽な日は低い', () => {
  const history = [
    { riseAvg: 20, recPctAvg: 80, cycleAvg: 200, volume: 800 },
    { riseAvg: 22, recPctAvg: 78, cycleAvg: 190, volume: 850 },
    { riseAvg: 25, recPctAvg: 70, cycleAvg: 180, volume: 900 },
    { riseAvg: 24, recPctAvg: 74, cycleAvg: 185, volume: 880 },
  ];
  assert.strictEqual(E.score({ riseAvg: 40, recPctAvg: 40, cycleAvg: 120, volume: 1200 }, history), 100);
  assert.strictEqual(E.score({ riseAvg: 10, recPctAvg: 95, cycleAvg: 260, volume: 500 }, history), 0);
});

ok('終了の押し忘れ：最後に触ってから30分で、終わり＝最後に触った時刻', () => {
  assert.strictEqual(E.autoEnd(sec(3000), sec(3000 + 29 * 60), 30), null);
  assert.strictEqual(E.autoEnd(sec(3000), sec(3000 + 30 * 60), 30), sec(3000));
});

ok('種目ごとの点数は、同じ種目の過去3回以上と比べて出る（足りなければ null）', () => {
  const r = E.perExercise(hr, blocks)[0];
  const easy = { ok: true, riseAvg: 10, recPctAvg: 95, cycleSec: 300, volume: 500 };
  assert.strictEqual(E.scoreExercise(r, [easy, easy]), null);
  assert.strictEqual(E.scoreExercise(r, [easy, easy, easy]), 100);
  assert.strictEqual(E.scoreExercise({ ok: false }, [easy, easy, easy]), null);
});

ok('推移のグラフ用に、種目の区間を5秒ごとの平均にする', () => {
  const s = E.series(hr, blocks[0], 5);
  assert.ok(s.length > 80 && s.length <= Math.ceil((570 - 40) / 5) + 1, s.length);
  assert.ok(s[0][0] >= sec(40) && s[s.length - 1][0] <= sec(570));
  assert.ok(Math.max(...s.map(x => x[1])) >= 120);
});

ok('判定：上がり幅が小さい種目は「使えない」、戻りが0〜100%の外の山は計算外れ', () => {
  const good = { ok: true, n: 3, peaks: [{ rise: 30, recPct: 60 }, { rise: 25, recPct: 120 }, { rise: 28, recPct: 50 }] };
  const small = { ok: true, n: 3, peaks: [{ rise: 8, recPct: 140 }, { rise: 18, recPct: 90 }, { rise: 12, recPct: -100 }] };
  const oneLow = { ok: true, n: 2, peaks: [{ rise: 30, recPct: 50 }, { rise: 9, recPct: 50 }] };
  assert.deepStrictEqual(E.judge(good), { use: true, label: '○ 使える', bad: [1] });
  assert.deepStrictEqual(E.judge(small), { use: false, label: '✕ 山が小さく使えない', bad: [0, 2] });
  assert.strictEqual(E.judge(oneLow).use, false);
  assert.strictEqual(E.judge({ ok: false, peaks: [] }).label, '心拍なし');
  const cs = E.cleanSummary([good, small, { ok: false, peaks: [] }]);
  assert.deepStrictEqual(cs, { usable: 1, total: 3, riseAvg: 27.7, recPctAvg: 55 });
});

console.log(`\n${n}件すべて通過`);

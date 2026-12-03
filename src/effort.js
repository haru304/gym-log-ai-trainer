/* 追い込み度の計算（ページとNodeの両方で使う。画面やGoogleへの接続は持たない）
 *
 * 押すのは種目の「始める」と「終了」だけ。セットの区切りは押さないので、
 * 種目の区間の心拍から、記録したセット数ぶんの山を探す。
 *
 * 入力
 *   hr     : 心拍 [{t: ミリ秒, bpm: 数}]（順不同でよい）
 *   blocks : 種目 [{id, t0: 始めた時刻, t1: 終えた時刻, auto: 終了を押し忘れて自動で閉じたか,
 *                   n: セット数（山を探す数。有酸素は0）, volume: 重さ×回数の合計}]
 * 出力
 *   種目ごと: 始まりの心拍・平均・最高・山（セット）ごとの上がり幅と戻り・山の間隔
 *   その日  : 自分の過去の記録（history）と比べた点数 0〜100
 */
(function (root) {
  'use strict';

  var CFG = {
    baseSec: 20,       // 始まりの心拍＝始めるを押す直前この秒数の平均
    afterSec: 30,      // 終了を押してからこの秒数まで山を探す（最後のセットの山は押したあとに来る）
    autoSecPerSet: 300,// 終了を押し忘れた種目は、始めてから「セット数×この秒数」まで山を探す
    smoothSec: 5,      // 山を探す前に、前後この秒数でならす
    peakHalfSec: 20,   // 山＝前後この秒数の中でいちばん高い所
    ctxSec: 600,       // 山の目立ちを測るとき、区間の前後この秒数まで見る
    minProm: 5,        // 目立ちがこれより小さい山はセットとみなさない
    recSec: 60,        // 戻り＝山からこの秒数で何bpm下がったか
    minCover: 0.8,     // 区間の15秒ごとに心拍がある割合がこれ未満なら測らない
    minHistory: 3,     // これより少ないと「比べる相手が少ない」
    judgeRiseAvg: 15,  // 判定：種目の上がり幅の平均がこれ未満なら「山が小さく使えない」
    judgeRiseMin: 10   // 判定：上がり幅がこれ未満の山が1つでもあれば「山が小さく使えない」
  };

  function sortHr(hr) {
    return (hr || []).filter(function (p) { return p && isFinite(p.t) && isFinite(p.bpm); })
      .slice().sort(function (a, b) { return a.t - b.t; });
  }
  function range(hr, from, to) {
    var out = [];
    for (var i = 0; i < hr.length; i++) { if (hr[i].t >= from && hr[i].t < to) out.push(hr[i]); }
    return out;
  }
  function mean(a) { if (!a.length) return null; var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return s / a.length; }
  function bpms(a) { return a.map(function (p) { return p.bpm; }); }
  function r1(v) { return v === null ? null : Math.round(v * 10) / 10; }

  // 15秒ごとに区切って、心拍がある区切りの割合
  function cover(pts, from, to) {
    var n = Math.max(1, Math.ceil((to - from) / 15000)), has = {};
    pts.forEach(function (p) { has[Math.floor((p.t - from) / 15000)] = 1; });
    return Object.keys(has).length / n;
  }

  // 種目の区間の終わり（ここまで山を探す）
  function searchEnd(b) {
    if (b.auto) return Math.max(b.t1, b.t0 + Math.max(1, b.n || 1) * CFG.autoSecPerSet * 1000);
    return b.t1 + CFG.afterSec * 1000;
  }

  /* [from, to) の中から、目立つ順に最大 n 個の山。時刻の順に並べて返す。
     目立ち＝山から左右それぞれ「もっと高い所」に当たるまでの谷のうち、高いほうの谷からの高さ
     （地形の「プロミネンス」。区間の外の心拍も使うので、最後のセットの戻りが切れても低く見積もらない） */
  function findPeaks(hrAll, from, to, n, earliest) {
    if (!n) return [];
    var ctx = range(hrAll, from - CFG.ctxSec * 1000, to + CFG.ctxSec * 1000);
    if (ctx.length < 3) return [];
    var h = CFG.smoothSec * 1000, lo = 0, hi = 0, sum = 0, sm = [];
    for (var i = 0; i < ctx.length; i++) {   // ならす（前後 smoothSec の平均）
      while (hi < ctx.length && ctx[hi].t <= ctx[i].t + h) { sum += ctx[hi].bpm; hi++; }
      while (ctx[lo].t < ctx[i].t - h) { sum -= ctx[lo].bpm; lo++; }
      sm.push({ t: ctx[i].t, v: sum / (hi - lo) });
    }
    var cands = [];
    for (i = 0; i < sm.length; i++) {
      var t = sm[i].t, v = sm[i].v, j, top = true;
      if (t < from || t >= to) continue;
      for (j = i - 1; j >= 0 && t - sm[j].t <= CFG.peakHalfSec * 1000; j--) if (sm[j].v >= v) { top = false; break; }
      if (top) for (j = i + 1; j < sm.length && sm[j].t - t <= CFG.peakHalfSec * 1000; j++) if (sm[j].v > v) { top = false; break; }
      if (!top) continue;
      var minL = v, minR = v;
      for (j = i - 1; j >= 0 && sm[j].v <= v; j--) minL = Math.min(minL, sm[j].v);
      for (j = i + 1; j < sm.length && sm[j].v <= v; j++) minR = Math.min(minR, sm[j].v);
      var prom = v - Math.max(minL, minR);
      if (prom < CFG.minProm) continue;
      var raw = range(ctx, t - h, t + h + 1), pk = raw[0];   // 山の値は、ならす前のその近くの最大
      raw.forEach(function (p) { if (p.bpm > pk.bpm) pk = p; });
      cands.push({ t: pk.t, bpm: pk.bpm, prom: prom });
    }
    // 押し忘れた種目は区間を長めに取るので、あとの山（帰り道など）より先の山を取る
    if (!earliest) cands.sort(function (a, b) { return b.prom - a.prom; });
    return cands.slice(0, n).sort(function (a, b) { return a.t - b.t; });
  }

  /* 種目ごとの指標。始めた時刻の順に並べて返す */
  function perExercise(hrIn, blocksIn) {
    var hr = sortHr(hrIn);
    var blocks = (blocksIn || []).filter(function (b) { return b && isFinite(b.t0) && isFinite(b.t1); })
      .slice().sort(function (a, b) { return a.t0 - b.t0; });
    return blocks.map(function (b, k) {
      var next = blocks[k + 1], end = searchEnd(b);
      var row = { id: b.id, t0: b.t0, t1: b.t1, auto: !!b.auto, n: b.n || 0, volume: b.volume || 0,
        base: null, avg: null, max: null, peaks: [], riseAvg: null, recPctAvg: null, cycleSec: null, ok: false };
      var pts = range(hr, b.t0, end);
      if (!pts.length || cover(pts, b.t0, end) < CFG.minCover) return row;
      var basePts = range(hr, b.t0 - CFG.baseSec * 1000, b.t0);
      var inner = range(hr, b.t0, b.auto ? end : b.t1);
      if (!inner.length) inner = pts;
      row.base = Math.round(basePts.length ? mean(bpms(basePts)) : Math.min.apply(null, bpms(range(pts, b.t0, b.t0 + 30000)).concat([pts[0].bpm])));
      row.avg = Math.round(mean(bpms(inner)));
      row.max = Math.max.apply(null, bpms(inner));
      var pk = findPeaks(hr, b.t0, end, row.n, b.auto);
      // 戻りを測ってよい限り：次の山（そのセットの前に少し余裕）／次の種目が始まって30秒まで
      var limit = next ? next.t0 + 30000 : Infinity;
      row.peaks = pk.map(function (p, i) {
        var o = { t: p.t, bpm: p.bpm, rise: p.bpm - row.base, rec60: null, recPct: null };
        var at = p.t + CFG.recSec * 1000, stop = pk[i + 1] ? pk[i + 1].t - 20000 : limit;
        if (at + 5000 <= stop) {
          var after = range(hr, at - 5000, at + 5000);
          if (after.length) {
            o.rec60 = Math.round(p.bpm - mean(bpms(after)));
            if (o.rise >= 5) o.recPct = Math.round(o.rec60 / o.rise * 100);
          }
        }
        return o;
      });
      var rises = row.peaks.map(function (p) { return p.rise; });
      var recs = row.peaks.filter(function (p) { return p.recPct !== null; }).map(function (p) { return p.recPct; });
      row.riseAvg = rises.length ? r1(mean(rises)) : null;
      row.recPctAvg = recs.length ? Math.round(mean(recs)) : null;
      if (pk.length >= 2) row.cycleSec = Math.round((pk[pk.length - 1].t - pk[0].t) / 1000 / (pk.length - 1));
      row.ok = true;
      return row;
    });
  }

  /* その日のまとめ。history＝過去の日の summary の配列 */
  function summarize(rows, history) {
    var ok = rows.filter(function (r) { return r.ok; });
    var peaks = [];
    ok.forEach(function (r) { peaks = peaks.concat(r.peaks); });
    var rises = peaks.map(function (p) { return p.rise; });
    var recs = peaks.filter(function (p) { return p.recPct !== null; }).map(function (p) { return p.recPct; });
    var cyc = ok.filter(function (r) { return r.cycleSec !== null; }).map(function (r) { return r.cycleSec; });
    var vol = 0;
    rows.forEach(function (r) { vol += r.volume || 0; });
    var sum = { exercises: rows.length, matched: ok.length, peaks: peaks.length,
      sets: rows.reduce(function (a, r) { return a + (r.n || 0); }, 0),
      riseAvg: rises.length ? r1(mean(rises)) : null,
      recPctAvg: recs.length ? Math.round(mean(recs)) : null,
      cycleAvg: cyc.length ? Math.round(mean(cyc)) : null,
      volume: Math.round(vol) };
    sum.score = score(sum, history || []);
    return sum;
  }

  // 過去の中での位置（0〜1）。高いほど「いつもよりきつい」
  function pct(v, arr, higherIsHarder) {
    if (v === null || v === undefined) return null;
    var a = arr.filter(function (x) { return x !== null && x !== undefined && isFinite(x); });
    if (a.length < CFG.minHistory) return null;
    var below = 0;
    a.forEach(function (x) { if (higherIsHarder ? x < v : x > v) below++; else if (x === v) below += 0.5; });
    return below / a.length;
  }

  /* 点数：上がり幅（高いほどきつい）・戻り（小さいほどきつい）・山の間隔＝セット＋休み（短いほどきつい）・量（多いほどきつい）
     の過去比を平均。比べる相手が足りない項目は使わない。どれも使えなければ null */
  function score(sum, history) {
    var parts = [
      pct(sum.riseAvg, history.map(function (h) { return h.riseAvg; }), true),
      pct(sum.recPctAvg, history.map(function (h) { return h.recPctAvg; }), false),
      pct(sum.cycleAvg, history.map(function (h) { return h.cycleAvg; }), false),
      pct(sum.volume, history.map(function (h) { return h.volume; }), true)
    ].filter(function (p) { return p !== null; });
    if (!parts.length) return null;
    return Math.round(mean(parts) * 100);
  }

  /* 種目ごとの点数：同じ種目の自分の過去（past＝過去の日の行）と比べる。行の形は perExercise の出力 */
  function scoreExercise(row, past) {
    if (!row || !row.ok) return null;
    var f = function (r) { return { riseAvg: r.riseAvg, recPctAvg: r.recPctAvg, cycleAvg: r.cycleSec, volume: r.volume }; };
    return score(f(row), (past || []).filter(function (r) { return r && r.ok; }).map(f));
  }

  /* 推移のグラフ用：種目の区間（始める1分前〜山を探す終わり）を stepSec 秒ごとの平均にする。[[時刻, bpm], ...] */
  function series(hrIn, b, stepSec) {
    var st = (stepSec || 5) * 1000, from = b.t0 - 60000, to = searchEnd(b), out = [], hr = range(sortHr(hrIn), from, to);
    var i = 0;
    for (var t = from; t < to; t += st) {
      var s = 0, n = 0;
      while (i < hr.length && hr[i].t < t + st) { s += hr[i].bpm; n++; i++; }
      if (n) out.push([t + st / 2, Math.round(s / n)]);
    }
    return out;
  }

  /* 終了の押し忘れ：最後に触ってから idleMin 分たっていたら、終わり＝最後に触った時刻。まだなら null */
  function autoEnd(lastTouch, now, idleMin) {
    return now - lastTouch >= (idleMin || 30) * 60000 ? lastTouch : null;
  }

  /* 判定：保存した種目のまとめ（row）だけから、決まった基準で付ける（ページで表示する用）。
   * 握る種目などは山が小さく、普段の揺れと見分けられないので「使えない」と出す。
   * 戻りが0〜100%の外の山は、始まりより下がった・ジム後に歩き出した等の計算外れとして印を付ける。 */
  function badRec(p) { return p.recPct !== null && p.recPct !== undefined && (p.recPct < 0 || p.recPct > 100); }
  function judge(row) {
    var pk = (row && row.peaks) || [];
    var bad = [];
    pk.forEach(function (p, i) { if (badRec(p)) bad.push(i); });
    if (!row || !row.ok) return { use: false, label: '心拍なし', bad: bad };
    if (!pk.length) return { use: false, label: '✕ 山が見つからない', bad: bad };
    var rises = pk.map(function (p) { return p.rise; });
    if (mean(rises) < CFG.judgeRiseAvg || Math.min.apply(null, rises) < CFG.judgeRiseMin) return { use: false, label: '✕ 山が小さく使えない', bad: bad };
    return { use: true, label: '○ 使える', bad: bad };
  }
  /* 使える種目・計算外れでない戻りだけで出し直した平均（その日のまとめの表示用） */
  function cleanSummary(rows) {
    var rises = [], recs = [], n = 0;
    (rows || []).forEach(function (r) {
      if (!judge(r).use) return;
      n++;
      r.peaks.forEach(function (p) { rises.push(p.rise); if (p.recPct !== null && p.recPct !== undefined && !badRec(p)) recs.push(p.recPct); });
    });
    return { usable: n, total: (rows || []).length,
      riseAvg: r1(mean(rises)), recPctAvg: recs.length ? Math.round(mean(recs)) : null };
  }

  var api = { CFG: CFG, perExercise: perExercise, findPeaks: findPeaks, summarize: summarize, score: score, scoreExercise: scoreExercise, series: series, autoEnd: autoEnd, searchEnd: searchEnd, judge: judge, cleanSummary: cleanSummary };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Effort = api;
})(this);

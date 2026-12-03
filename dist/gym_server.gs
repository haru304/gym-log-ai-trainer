// 自動生成：build.js（直すのは src/gas_main.js と src/effort.js）。ジム記録のサーバー

/* ジム記録のサーバー（Google Apps Script）。ページを閉じても、ジムのあとに心拍を取りに行って追い込み度を出す。
 *
 * しくみ
 *   ページ ──記録（種目の時刻・重さ×回数）──▶ doPost ──▶ Googleドライブのフォルダに sessions/日付.json
 *   「今日のジム終わり」を押した日は「待ち」に入り、5分おきの tick が心拍を見に行く。
 *   最後の種目のぶんまで心拍が届いたら（スマホのFitbitアプリが同期したら）計算して、同じファイルに effort を書く。
 *   ページは開いたときに doPost（type=data）で記録・予定・結果を受け取る。推移のグラフは、見るときに心拍を取り直して返す（どこにも残さない）。
 *
 * スクリプト プロパティ（プロジェクトの設定）
 *   FITBIT_AUTH   : {client_id, client_secret, refresh_token} のJSON（起床検知と同じ。tools/copy_for_gas.py で作る）
 *   GYM_FOLDER_ID : 記録を置くドライブのフォルダのID
 *   GYM_KEY       : 合言葉（ページの設定にも同じものを入れる。URLを知っていても、これが無いと読めない）
 */
var CONFIG = {
  giveUpHours: 24,  // ジム終わりからこの時間たっても心拍が届かなければ、届いた分だけで計算する
  historyDays: 120, // 過去と比べるとき・ページに返すときに見る日数
  stepSec: 5        // 推移のグラフの細かさ（この秒数ごとの平均）
};
var HR_API = 'https://health.googleapis.com/v4/users/me/dataTypes/heart-rate/dataPoints';

/** 最初に1回だけ手で実行する：設定を確かめ、5分おきの自動実行を登録する */
function setup() {
  if (Session.getScriptTimeZone() !== 'Asia/Tokyo') throw new Error('プロジェクトの設定でタイムゾーンを東京にしてください');
  if (!(PropertiesService.getScriptProperties().getProperty('GYM_KEY') || '').match(/^.{16,}$/)) throw new Error('スクリプト プロパティ GYM_KEY（16文字以上の合言葉）を入れてください');
  accessToken_();
  var f = folder_();
  ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'tick'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(5).create();
  console.log('フォルダ: ' + f.getName() + '。5分おきの自動実行を登録しました');
}

// ─────────────── ページとのやりとり ───────────────

/** ページとのやりとりは全部 POST（合言葉をURLに載せないため）。本文は text/plain の JSON（ブラウザの事前確認を避けるため）
 *  type=session：記録を受け取る／type=plan：予定を受け取る
 *  type=data：予定と直近の記録（結果つき）を返す／type=series（date）：その日の種目ごとの心拍の推移を返す */
function doPost(e) {
  var body;
  try { body = JSON.parse(e.postData.contents); } catch (x) { return out_({ error: 'bad_json' }); }
  if (!keyOk_(body.key)) return out_({ error: 'key' });
  if (body.type === 'data') return out_({ plan: readJson_(folder_(), 'plan.json'), sessions: recentSessions_(), pending: pendingDates_() });
  if (body.type === 'series') return out_(seriesOf_(body.date));
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (body.type === 'session') return out_(saveSession_(body.session));
    if (body.type === 'plan') {
      if (!body.plan || !Array.isArray(body.plan.days)) return out_({ error: 'bad_plan' });
      writeJson_(folder_(), 'plan.json', body.plan);
      return out_({ ok: true });
    }
    return out_({ error: 'bad_type' });
  } finally { lock.releaseLock(); }
}

/** URLを開いただけでは何も返さない（動いているかの確認だけ） */
function doGet() {
  return out_({ ok: true, app: 'gym-log' });
}

function saveSession_(s) {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s.date)) return { error: 'bad_session' };
  var dir = sessionsDir_(), old = readJson_(dir, s.date + '.json') || {};
  delete s.effort;                       // 結果を書くのはサーバーだけ
  var sig = sigOf_(s.blocks);
  if (old.effort && old.effort.sig === sig) s.effort = old.effort; // 種目の時刻・セットが同じなら結果は使い回す
  writeJson_(dir, s.date + '.json', s);
  var pend = pending_();
  if (s.gymEnd && (s.blocks || []).length && !s.effort) pend[s.date] = pend[s.date] || Date.now();
  else delete pend[s.date];
  setPending_(pend);
  return { ok: true, effort: s.effort || null, pending: !!pend[s.date] };
}

// ─────────────── 5分おき：心拍が届いた日を計算する ───────────────

function tick() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  try {
    var pend = pending_(), dates = Object.keys(pend);
    if (!dates.length) return;
    var token = accessToken_(), dir = sessionsDir_();
    dates.forEach(function (d) {
      var s = readJson_(dir, d + '.json');
      if (!s || !s.gymEnd || !(s.blocks || []).length) { delete pend[d]; return; }
      var w = windowOf_(s.blocks), hr = fetchHr_(token, w.from, w.to);
      var last = hr.length ? hr[hr.length - 1].t : 0;
      var late = Date.now() - pend[d] > CONFIG.giveUpHours * 3600000;
      if (last < w.need && !late) return; // まだ最後の種目のぶんが届いていない（スマホが同期していない）
      s.effort = compute_(s, hr, dir);
      if (last < w.need) s.effort.partial = true;
      writeJson_(dir, d + '.json', s);
      delete pend[d];
      console.log(d + ': 心拍' + hr.length + '点で計算');
    });
    setPending_(pend);
  } finally { lock.releaseLock(); }
}

/** 計算：種目ごとの指標と点数（同じ種目の過去と比べる）、その日のまとめ（過去の日と比べる） */
function compute_(s, hr, dir) {
  var past = recentSessions_().filter(function (x) { return x.date < s.date && x.effort && x.effort.rows; });
  var rows = Effort.perExercise(hr, s.blocks);
  rows.forEach(function (r) {
    var same = [];
    past.forEach(function (x) { x.effort.rows.forEach(function (q) { if (q.id === r.id) same.push(q); }); });
    r.score = Effort.scoreExercise(r, same.slice(-10));
  });
  var sum = Effort.summarize(rows, past.slice(-10).map(function (x) { return x.effort.sum; }));
  return {
    sig: sigOf_(s.blocks), at: Date.now(), points: hr.length, sum: sum,
    // 残すのはまとめだけ（心拍そのものは残さない）
    rows: rows.map(function (r) {
      return { id: r.id, t0: r.t0, t1: r.t1, auto: r.auto, n: r.n, volume: r.volume, base: r.base, avg: r.avg, max: r.max,
        riseAvg: r.riseAvg, recPctAvg: r.recPctAvg, cycleSec: r.cycleSec, ok: r.ok, score: r.score,
        peaks: r.peaks.map(function (p) { return { t: p.t, bpm: p.bpm, rise: p.rise, recPct: p.recPct }; }) };
    })
  };
}

/** 推移のグラフ：見るたびに取り直す（残さない） */
function seriesOf_(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return { error: 'bad_date' };
  var s = readJson_(sessionsDir_(), date + '.json');
  if (!s || !(s.blocks || []).length) return { error: 'no_session' };
  var w = windowOf_(s.blocks), hr = fetchHr_(accessToken_(), w.from, w.to);
  return { date: date, points: hr.length, rows: s.blocks.map(function (b) { return { id: b.id, t0: b.t0, t1: b.t1, pts: Effort.series(hr, b, CONFIG.stepSec) }; }) };
}

/** 取りに行く範囲と「ここまで届けば計算してよい」時刻 */
function windowOf_(blocks) {
  var from = Infinity, need = 0;
  blocks.forEach(function (b) { from = Math.min(from, b.t0); need = Math.max(need, Effort.searchEnd(b)); });
  var pad = Effort.CFG.ctxSec * 1000;
  return { from: from - pad, to: need + pad, need: need };
}

function sigOf_(blocks) {
  return JSON.stringify((blocks || []).map(function (b) { return [b.id, b.t0, b.t1, !!b.auto, b.n, b.volume]; }));
}

// ─────────────── Google Health API ───────────────

/** スクリプト プロパティ FITBIT_AUTH を使ってアクセストークンを取る */
function accessToken_() {
  var raw = PropertiesService.getScriptProperties().getProperty('FITBIT_AUTH');
  if (!raw) throw new Error('スクリプト プロパティ FITBIT_AUTH が未設定です');
  var a = JSON.parse(raw), j = {};
  var res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post', muteHttpExceptions: true,
    payload: { client_id: a.client_id, client_secret: a.client_secret, refresh_token: a.refresh_token, grant_type: 'refresh_token' }
  });
  try { j = JSON.parse(res.getContentText()); } catch (e) { j = {}; }
  if (res.getResponseCode() !== 200) throw new Error('許可を更新できません: HTTP ' + res.getResponseCode() + ' ' + (j.error || ''));
  return j.access_token;
}

/** [from, to) の心拍を全部 → [{t, bpm}]（時刻の順） */
function fetchHr_(token, from, to) {
  var iso = function (ms) { return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'); };
  var filter = 'heart_rate.sample_time.physical_time >= "' + iso(from) + '" AND heart_rate.sample_time.physical_time < "' + iso(to) + '"';
  var out = [], page = '';
  for (var i = 0; i < 40; i++) {
    var res = UrlFetchApp.fetch(HR_API + '?pageSize=1000&filter=' + encodeURIComponent(filter) + (page ? '&pageToken=' + encodeURIComponent(page) : ''),
      { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) throw new Error('心拍を取れません: HTTP ' + res.getResponseCode());
    var j = JSON.parse(res.getContentText());
    (j.dataPoints || []).forEach(function (p) {
      var h = p.heartRate || {}, t = Date.parse((h.sampleTime || {}).physicalTime), v = +h.beatsPerMinute;
      if (isFinite(t) && isFinite(v)) out.push({ t: t, bpm: v });
    });
    page = j.nextPageToken;
    if (!page) break;
  }
  return out.sort(function (a, b) { return a.t - b.t; });
}

// ─────────────── ドライブ・設定 ───────────────

function keyOk_(k) {
  var want = PropertiesService.getScriptProperties().getProperty('GYM_KEY') || '';
  return want.length >= 16 && k === want;
}
function folder_() {
  var id = PropertiesService.getScriptProperties().getProperty('GYM_FOLDER_ID');
  if (!id) throw new Error('スクリプト プロパティ GYM_FOLDER_ID が未設定です');
  return DriveApp.getFolderById(id);
}
function sessionsDir_() {
  var f = folder_(), it = f.getFoldersByName('sessions');
  return it.hasNext() ? it.next() : f.createFolder('sessions');
}
function readJson_(dir, name) {
  var it = dir.getFilesByName(name);
  if (!it.hasNext()) return null;
  try { return JSON.parse(it.next().getBlob().getDataAsString('UTF-8')); } catch (e) { return null; }
}
function writeJson_(dir, name, obj) {
  var text = JSON.stringify(obj, null, 1), it = dir.getFilesByName(name);
  if (it.hasNext()) it.next().setContent(text);
  else dir.createFile(name, text, 'application/json');
}
function recentSessions_() {
  var dir = sessionsDir_(), it = dir.getFiles(), out = [];
  var since = Utilities.formatDate(new Date(Date.now() - CONFIG.historyDays * 86400000), 'Asia/Tokyo', 'yyyy-MM-dd');
  while (it.hasNext()) {
    var f = it.next(), m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(f.getName());
    if (!m || m[1] < since) continue;
    try { out.push(JSON.parse(f.getBlob().getDataAsString('UTF-8'))); } catch (e) { /* 壊れたファイルは飛ばす */ }
  }
  return out.sort(function (a, b) { return a.date < b.date ? -1 : 1; });
}
function pending_() { return JSON.parse(PropertiesService.getScriptProperties().getProperty('pending') || '{}'); }
function setPending_(p) { PropertiesService.getScriptProperties().setProperty('pending', JSON.stringify(p)); }
function pendingDates_() { return Object.keys(pending_()); }
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// ══════════════════════════════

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
})(globalThis);

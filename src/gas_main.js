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

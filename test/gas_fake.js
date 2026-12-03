// Apps Script（dist/gym_server.gs）を、Googleの部品（ドライブ・設定・通信・時計）を模型に差し替えて動かす。
// test_gas.js（サーバー単体）と run_tests.js（ページ→サーバーのつながり）の両方で使う。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const CODE = fs.readFileSync(path.join(__dirname, '..', 'dist', 'gym_server.gs'), 'utf8');
const KEY = 'test-key-0123456789abcdef';

// hr: [{t, bpm}]（Googleにある心拍）／net.arrivedUntil：この時刻までの心拍しかGoogleに届いていない（スマホ未同期）
function load({ hr = [], arrivedUntil = Infinity, now = Date.now(), clock = null } = {}) {
  const files = {}; // 'dir/name' -> text
  const props = { FITBIT_AUTH: JSON.stringify({ client_id: 'c', client_secret: 's', refresh_token: 'r' }), GYM_FOLDER_ID: 'F', GYM_KEY: KEY };
  clock = clock || { t: now };
  const calls = [], net = { arrivedUntil };
  const iter = a => { let i = 0; return { hasNext: () => i < a.length, next: () => a[i++] }; };
  const fileObj = key => ({ getName: () => key.split('/').pop(), setContent: t => { files[key] = t; }, getBlob: () => ({ getDataAsString: () => files[key] }) });
  const folder = name => ({
    getName: () => name,
    getFilesByName: n => iter(files[name + '/' + n] !== undefined ? [fileObj(name + '/' + n)] : []),
    getFiles: () => iter(Object.keys(files).filter(k => k.startsWith(name + '/') && !k.slice(name.length + 1).includes('/')).map(fileObj)),
    createFile: (n, t) => { files[name + '/' + n] = t; return fileObj(name + '/' + n); },
    getFoldersByName: n => iter([folder(name + '/' + n)]),
    createFolder: n => folder(name + '/' + n),
  });
  const ctx = {
    console: { log() {} },
    Date: class extends Date { static now() { return clock.t; } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; } }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, tryLock: () => true, releaseLock() {} }) },
    DriveApp: { getFolderById: () => folder('F') },
    Utilities: { formatDate: d => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: t => ({ text: t, setMimeType() { return this; } }) },
    UrlFetchApp: {
      fetch(url, opt) {
        calls.push(url);
        if (url.includes('oauth2')) return { getResponseCode: () => 200, getContentText: () => '{"access_token":"tok"}' };
        assert.strictEqual(opt.headers.Authorization, 'Bearer tok');
        const f = decodeURIComponent(url.split('filter=')[1].split('&')[0]);
        const m = f.match(/>= "([^"]+)" AND .*< "([^"]+)"/), a = Date.parse(m[1]), b = Date.parse(m[2]);
        const pts = hr.filter(p => p.t >= a && p.t < b && p.t <= net.arrivedUntil);
        const pg = /pageToken=(\d+)/.exec(url), i = pg ? +pg[1] : 0;
        const body = { dataPoints: pts.slice(i, i + 1000).map(p => ({ heartRate: { beatsPerMinute: p.bpm, sampleTime: { physicalTime: new Date(p.t).toISOString() } } })) };
        if (i + 1000 < pts.length) body.nextPageToken = String(i + 1000);
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify(body) };
      },
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(CODE, ctx);
  const post = body => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(Object.assign({ key: KEY }, body)) } }).text);
  const get = q => post(q); // 読むのも POST（合言葉をURLに載せない）
  const file = d => JSON.parse(files['F/sessions/' + d + '.json']);
  return { ctx, files, props, clock, calls, net, post, get, file };
}
module.exports = { load, KEY };

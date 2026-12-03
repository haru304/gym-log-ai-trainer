// src の2つを、Apps Scriptに貼る1つのファイル dist/gym_server.gs にまとめる。実行: node build.js
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, 'src', f), 'utf8').replace(/\r\n/g, '\n').trimEnd();
fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
fs.writeFileSync(path.join(__dirname, 'dist', 'gym_server.gs'),
  '// 自動生成：build.js（直すのは src/gas_main.js と src/effort.js）。ジム記録のサーバー\n\n'
  + read('gas_main.js') + '\n\n// ══════════════════════════════\n\n' + read('effort.js').replace(/\}\)\(this\);$/, '})(globalThis);') + '\n');
console.log('dist/gym_server.gs を作りました');

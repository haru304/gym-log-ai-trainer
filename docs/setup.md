# 使い方（3つの形）

[README](../README.md) に戻る

## A. ブラウザだけで使う（AIなし・お試し）

[`index.html`](../index.html) を開くだけです（GitHub Pages でも、手元のファイルでも）。記録はそのブラウザの localStorage に保存され、どこにも送りません。

AIにメニューを組ませたいときは、「履歴」タブの下の **記録を書き出す（JSON）** で出したファイルをAIに渡し、返ってきた予定（[データの形](data.md)の `plan`）を **予定を読み込む** で入れます。

## B. claude.ai ＋ Claude Code の定期タスク（2026年11月の作者の使い方）

1. claude.ai で、`index.html` をアーティファクトとして公開する（データベースの機能をオンにする）。スマホではホーム画面に追加する。
2. Claude Code の定期タスクを2つ作り、[`trainer/daily.md`](../trainer/daily.md)（毎朝）と [`trainer/weekly.md`](../trainer/weekly.md)（毎週月曜）を貼る。【設定】の欄を自分の環境に書き換える。
3. 初回は各タスクを手で1回動かし、書き込み（Edit・ArtifactData）に「常に許可」を押しておく。許可待ちのまま止まっても一覧には「成功」と出るので、初回は最後まで見届ける（作者はこれで約10日気づかなかった）。

ページは、claude.ai で開いたときはそのデータベースを、それ以外ではブラウザの保存を使います（同じページのまま切り替わります）。claude.ai のページは外のサーバーへ通信できないので、追い込み度はCの形でだけ使えます。

## C. 心拍から追い込み度を出す（自分のGoogleアカウントにサーバーを置く・今の作者の使い方）

必要なもの：Fitbit（心拍がGoogle Healthに届いているもの）、Googleアカウント、Google Health API の OAuth クライアント（自分で作ったもの）とその refresh token。

1. Googleドライブに記録用のフォルダを作り、URLの末尾のIDを控える。
2. [script.google.com](https://script.google.com) で新しいプロジェクトを作り、`npm test` でできた `dist/gym_server.gs` の中身を貼る。
3. プロジェクトの設定で、タイムゾーンを自分の地域にし（コードは `Asia/Tokyo` を前提にしています）、スクリプト プロパティを3つ入れる。
   - `FITBIT_AUTH`：`{"client_id":…, "client_secret":…, "refresh_token":…}` のJSON
   - `GYM_FOLDER_ID`：1のフォルダのID
   - `GYM_KEY`：自分で決めた16文字以上の合言葉
4. エディタで `setup` を1回実行し、許可の画面で許可する（5分おきの自動実行が登録されます）。
5. デプロイ → 新しいデプロイ → ウェブアプリ（実行するユーザー：自分／アクセスできるユーザー：全員）。出てきたURLを控える。
6. ページの「履歴」タブの下の **サーバーにつなぐ** に、5のURLと3の合言葉を入れる。

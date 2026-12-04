# データの形

[README](../README.md) に戻る

`sessions/<日付>`（1日1件。ページが書く）

```json
{
  "date": "2030-01-10",
  "parts": ["back", "arms"],
  "items": {
    "seatedrow": { "done": true, "sets": [{"w":"32.5","r":"10"},{"w":"30","r":"9"},{"w":"30","r":"9"}], "w":"32.5/30", "r":"10/9", "s":"3" }
  },
  "note": "最後のセットは9回",
  "body": { "weight":"65.0", "fat":"19.5", "muscle":"29.8", "meal":"after", "mealHours":"2", "alcohol":"no" },
  "updated": 1893456000000,
  "log": { "title": "背中＋腕", "rows": [{ "id": "seatedrow", "name": "シーテッドロー", "val": "32.5kg×10、30kg×9×2セット" }], "missed": ["ラット/ロングプル"], "note": "最後のセットは9回" }
}
```

`log` は、サーバーに送るときにページが作る、その日の記録の要約です（種目名・重さ×回数・メニューにあってやらなかった種目）。ノートアプリ（ObsidianのDataviewなど）でそのまま表にできるので、AIに書き写させる必要がありません。

`plan/schedule`（1件。AIが書く）

```json
{
  "carry": [{ "label": "腹筋（ケーブルクランチ）", "from": "2030-01-06" }],
  "days": [
    { "date": "2030-01-10", "title": "背中＋腕", "parts": ["back","arms"], "time": "18:00〜19:15",
      "menu": [{ "id":"seatedrow", "w":"32.5", "r":"10", "s":"3", "tier":"must", "note":"前回30kgで10×3できたので+2.5kg" }],
      "reason": "脚の日から中3日あいたので背中に戻す。" },
    { "date": "2030-01-11", "title": "ジムなし（予定あり）", "off": true }
  ]
}
```

- 部位：`back` 背中／`chest` 胸／`shoulder` 肩／`legs` 脚／`arms` 腕／`abs` 腹筋／`cardio` 有酸素
- 種目IDは `index.html` の `EX` にあります（背中12・胸11・肩10・脚15・腕15・腹筋8・有酸素2）。

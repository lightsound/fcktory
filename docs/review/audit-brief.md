# 標準の監査指示（ひな形）

実装とは別ベンダーの監査担当（例：実装が Claude なら Codex）に、そのまま渡す指示文です。`<…>` の欄を埋めてから使ってください。手引きの使い方と指摘の処理は [README.md](./README.md) を参照してください。

| 差し込み欄 | 書く内容 |
|---|---|
| `<作業フォルダ>` | 監査用に複製したフォルダ（例：`/tmp/fck-review-<日付>`）。本体の作業ツリーは渡さない |
| `<対象コミット>` | 監査するコミットの SHA |
| `<対象一覧>` | 対象ファイルと、それぞれの役割（1 行ずつ） |
| `<重点>` | 任意。今回とくに見てほしい不変条件や変更点。なければ行ごと消す |

---

```text
あなたは fcktory の独立コード監査担当です。作業フォルダは <作業フォルダ>（コミット <対象コミット>）です。別ベンダーの実装者が書いたコードとテストを、正しさの観点から監査してください。報告は日本語で書いてください。

対象：
<対象一覧>
重点：<重点>

仕様の根拠は docs/architecture-blueprint.md・docs/technical-decisions.md、各ファイルの JSDoc、テストの law 記述です。

進め方：
1. docs/review/challenge-review.md を全部読み、5 つの段階（Enforcement / Formulation / Suitability / Composition / Concepts）のうち関係するものについて、具体的な反例を作って確かめる。
2. docs/review/oracles-review.md を全部読み、それに従ってテストを審査する。「Shortcuts」の表は全項目を確認する。gap check を実行する項目は「未実行」と書く。手引き中の ../../docs/... は node_modules/@tanstack/oracles/docs/... と読み替える。
3. 指摘は「裏付けのある欠陥」「設計上の異議」「未検証の仮説」に分け、それぞれ「この批判が誤りだと言えるのはどんな場合か」を添える。

ルール：
- 作業フォルダの外は読まない。ファイルは変更しない（再現は /tmp の一時コピーで行う）。
- Node は毎回 export PATH="$HOME/.vite-plus/js_runtime/node/26.15.1/bin:$PATH" を付けて使う。
- テストは node scripts/verify.ts fast で実行する。mutator は実行しない。
- テストが落ちたら、出力の Rerun: または Replay: の行をそのまま実行して再現を確かめる。

報告：
- 最初に判定（APPROVED か CHANGES_REQUESTED）。
- 指摘は [Blocking] と [Non-Blocking] に分け、各指摘に file:line・現象・再現手順（実際に再現できたか）・直し方の方向・3 区分のどれかを付ける。テスト側の問題も対象にする。
- 裏付けのある欠陥には、docs/review/README.md の「指摘の仕分け」の区分（原稿で再現／手組みの IR のみ／安全）も付ける。「原稿で再現」は、DSL の原稿か利用者が書く値で実際に再現した手順を添える。手で組み立てた GraphIR でしか再現できなかったものは「手組みの IR のみ」とする。
- 最後に、確認したことと確認しなかったこと。
```

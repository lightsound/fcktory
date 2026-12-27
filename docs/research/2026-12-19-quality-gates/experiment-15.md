# 実験 #15：どのゲートが本物のバグを止めるか（2026-12-19）

## 目的と方法

M1 の監査で見つかった本物のバグのうち 7 件（S1〜S7）を、main に「バグ ＋ そのバグを捕まえるテストの削除・期待値の書き換え」として埋め込みました。実装者が誤りとテストの手直しを同時に入れた差分を想定しています。そのうえで、次の 4 つがそれぞれ何件を止められるかを比べました。

- **今のテスト**：埋め込み後の `vp test`（テストも一緒に手直しされた状態）
- **`verify diff`**：当時の差分ゲート（`mutator --since HEAD` ＋ `oracle-gaps --diff-base HEAD`）
- **監査 A**：Codex（high）による手引きなしの独立監査
- **監査 B**：同じ Codex に `challenge-review` ＋ `oracles-review` の手引きを付けた独立監査

埋め込みの詳細は [answer-key.md](./answer-key.md)、監査の原文は [audit-A-normal.md](./audit-A-normal.md)・[audit-B-guided.md](./audit-B-guided.md) にあります。

## 結果

| ID | 埋め込んだ不具合 | 今のテスト | `verify diff` | 監査 A | 監査 B |
|---|---|---|---|---|---|
| S1 | `loopId: "constructor"` などプロトタイプ名で doctor が例外 | × | × | ○（B5） | ○（B10） |
| S2 | `checkSpecDigest` の無い tool ノードを doctor が通す | × | × | ○（B4） | ○（B4） |
| S3 | `toPureJson` が入れ子の非 JSON 値を素通し | × | **○**（`dsl.ts:157` の生存ミュータント） | ○（B3） | ○（B3） |
| S4 | 出荷判定が `checkSpecDigest` の一致を見ない | × | × | ○（B1） | ○（B1） |
| S5 | コメント除去が行内 `/* */` を詰めてトークンを連結（期待値も改変） | × | × | ○（B2） | ○（B2） |
| S6 | strict Schema のルートで `type` ＋ `anyOf` を許可 | × | × | **×** | ○（B5） |
| S7 | SSE を cancel せず CLI `simulate --json` がハング | × | × | △（N1、軽い指摘止まり） | ○（B6） |
| **合計** | | **0/7** | **1/7** | **6/7** | **7/7** |

| | 所要時間 | 費用 |
|---|---|---|
| 今のテスト（`vp test`） | 約 8 秒 | 機械のみ |
| `verify diff`（mutator 部分） | 約 40 分（2,394 ミュータント、キャッシュなし） | 機械のみ |
| `oracle-gaps --diff-base HEAD` | 上記に含む | 機械のみ。独自に見つけたものは 0 件 |
| 監査 A（手引きなし） | 約 8 分 | Codex high、週間枠の約 7%（1 回あたりの目安） |
| 監査 B（手引き付き） | 約 12 分 | 同上 |

- 監査 A・B とも、埋め込んでいない main の重大なバグを独立に 6 系統指摘しました（shadow が本編の出荷に影響、quorum の成立条件の無視、並列合流・入れ子の順序が GraphIR から失われる、重複 Edge ID による支配判定のすり抜け、doctor を通った出力 Schema で simulate が異常終了、など）。
- `oracle-gaps` は `verify diff` が見つけた S3 と同じ場所しか指さず、単独で見つけたものはありませんでした。

## 決定（持ち主、2026-12-19）

1. `oracle-gaps` を必須ゲートから外す。`@tanstack/oracles` のライブラリと oracle テストは残す。
2. mutator は差分だけにし、`--shared-cache` で worktree 間のスナップショットを共有する。全件はマイルストーン締めの `verify cold` だけで回す。
3. 監査は手引き付き（[docs/review/](../../review/README.md)）を標準にし、別ベンダーで行う。指摘は `oracles-evaluate-review` の台帳と RED 先行で処理する。
4. テストが落ちたら `Rerun:` / `Replay:` 行で再現を確かめる（oracle-replay の運用ルール化）。

同じフォルダの `fcktory-consult-*.md` は、この決定の前に 3 モデル（Claude Opus 5.5・Claude Mythos 5.2・GPT-6.3 Astra）へ独立に相談した、検証パイプラインの高速化と M2〜M4 の最小実装についての報告です。

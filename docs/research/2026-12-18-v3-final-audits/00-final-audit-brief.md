# fcktory v3 最終設計案に対する 5 モデル最終監査 ＆「より良い方法」探索ブリーフ（2026-12-18）

## 1. 背景とあなたの役割
持ち主の次世代・自作カスタムパイプライン×ヘッドレス・マルチビュー配信ソフトウェアファクトリ **`fcktory`**（`/Users/me/ghq/github.com/lightsound/fcktory`）は、競合調査（第1ラウンド）と技術設計レッドチーム批判（第2ラウンド：Claude/Gemini 4モデル、第3ラウンド：GPT 6.3 Astra）を経て、現在 **v3 確定技術設計案** に到達しています。

今回、持ち主から **「Claude（Opus 5.5 / Mythos 5.2）・Gemini（Neon / Carbon）・OpenAI（GPT 6.3 Astra）の 5 モデル全員に、今回決まった最終案（v3）で問題がないか、またより良い方法はないかをもう一度調べさせてほしい」** という依頼がありました。

あなたの役割は、**忖度ゼロの最終設計監査役（兼・よりシンプルで強い代替案の提案者）** として、現在の v3 設計書 2 本を隅々まで読み込み、実機・一次情報と照らし合わせて **「① まだ残っている致命傷・矛盾・エッジケースはないか」「② 逆にレビューを重ねた結果、過剰設計（Over-engineering）になっている箇所をよりシンプルで強い方法に置き換えられないか」** を検証することです。

## 2. 必ず読むファイル（読み取り専用）
1. `/Users/me/ghq/github.com/lightsound/fcktory/docs/technical-decisions.md`（**今回の主監査対象：v3 技術設計書**）
2. `/Users/me/ghq/github.com/lightsound/fcktory/docs/architecture-blueprint.md`（**全体ブループリント・型定義・イベント封筒・7 コンビネータ・6 マイルストーン**）
3. `/Users/me/ghq/github.com/lightsound/fcktory/README.md`

### 独立性と安全境界の厳守ルール
- **他モデルの過去個別レポート（`docs/research/` 配下の `01-*`〜`05-*`）は読まないでください**（先入観なしの独立監査にするため）。
- **完全読み取り専用**：`fcktory` や `other-project` など既存リポジトリの編集・git 操作・本番 VM（`archon-tokyo`）への SSH・各 CLI のログイン状態の変更は**一切禁止**です。
- **サブエージェントの大量起動は禁止**：クォータ節約と深い一貫思考のため、サブエージェントは極力使わずあなた自身が直接コード・CLI `--help`・`npm view`・一次ドキュメントを照合して思考してください。

## 3. 徹底チェックしてほしい重点監査ポイント

1. **二文書間（`architecture-blueprint.md` vs `technical-decisions.md` v3）の不整合・仕様の穴**：
   - 型定義・イベント名・キャッシュ規則・セキュリティ境界・マイルストーン順序（M0〜M6）に食い違いや曖昧さが残っていないか？
2. **TypeScript 7 コンビネータ → 静的 `GraphIR`（上限付きループ付き決定論グラフ）＋ Human Gate の相互作用**：
   - パイプラインは YAML ではなく TypeScript の 7 関数（`step, seq, on, par, map, loop, shadow`）から静的 JSON `GraphIR` を出力する設計です。
   - ここで **Human Gate（N択選択・微修正メモ付き承認 `amend`・指定した上流工程への差し戻し `pushback`）** が発動したとき、`GraphIR` のエッジ表現・`loop` の上限カウンタ・**`step_cache`（同じ入力ならスキップするキャッシュ機構）**・3 画面（Chat / Canvas / Game）の `reduceRun` 投影はどう動くべきか？（例：上流に `pushback` したのに `step_cache` がヒットして素通りするバグや、任意ノードへのジャンプで `GraphIR` の静的検査保証が壊れる問題は起きないか？ 最も美しい表現方法は何か？）
3. **特権分離 MCP 実行ブローカー ＋ 証跡 TOCTOU 防止 ＋ 出力ポート別 `submit_<port>` の実運用エッジケース**：
   - 「AI ターン内の `run_check` / `exec_sandbox` は助言専用、公式証跡（`machineProofs`）は `submit_<port>` 先着 `Sealing`＆CLI プロセス終了後の不変スナップショットに対してのみエンジンが発行する」という v3 方式に、**まだ破れる穴やデッドロック**（例：`submit_pass` に `{ accepted: true }` を返した直後に CLI プロセスをいつ・どう終了させるのか？ 即 `SIGTERM` すると CLI が異常終了扱いにならないか、自然終了を待つとハングや追加ツール呼び出しが起きないか？）はないか？
   - 4 CLI（`claude`, `codex`, `agy --no-server acp ...`, `devin --config ... --sandbox acp ...`）および `effect@4.2.1` `McpServer`（`Schema.String` 応答）の組み合わせにまだ未発見の罠や、**もっとスマートな方法**はないか？
4. **Effect v4 (`effect@4.2.1`) + `@typeonce/effect-machine@0.48.0` + `bun:sqlite` 単一正本 + 非ブロック起床ベル PubSub**：
   - `Machine.toStep(machine, { self })`・SQLite `outbox`・クラッシュリカバリ・SSE 再接続／タイムトラベル再生・`Seg` スコープ設計に穴や改善余地はないか？
5. **並列ワークスペース・`.git` 非公開下の差分検査（`ast-grep` / `fallow --diff-file` / `StrykerJS --mutate`）・XFS `reflink=always` / APFS `clonefile`・将来拡張口**：
   - 普段は東京 Linux VM（＋開発時は手元 Mac）で動かしつつ、将来オプションとして「重い無認証 Tool Box だけを Fly Sprites 2 等の瞬間 Fork microVM に逃がす」「外側のタスク受付・実況窓口として Vercel Board 等のヘッドレス掲示板アダプタを挿す」ことも視野に入れたとき、現在の抽象境界（Effect `Service` / `Layer` とイベント設計）は本当に綺麗に切れているか？
6. **「より良い方法・引き算の提案（Simplification & Upgrade）」**：
   - レビューを 3 周重ねた結果、**「安全性を盛ろうとして逆に複雑になりすぎている箇所（同じ保証をもっと単純・エレガントな仕組みで達成できる箇所）」** はないか？ もしあれば遠慮なく「ここは削れる／こう変えるともっとシンプルで強い」と提案してください。

## 4. 出力構成と終了手順
1. 詳細監査レポート全文を指定のファイル（自分の会話の scratch フォルダ、または `/Users/me/.gemini/antigravity-cli/brain/76706151-849c-4d86-b714-56976e8f8215/scratch/final_review_<model>.md` ／ `/tmp/final_review_<model>.md`）に保存し、**保存先フルパスを最終返答の 1 行目に明記**する。
2. レポートおよび最終返答（**2,000 文字以内の濃い日本語要約**）には必ず以下を含める：
   - **総合判定**：`GO` / `CONDITIONAL GO` / `NO-GO` とその理由
   - **v3 でまだ残っている問題点・矛盾・エッジケース**（重大度順）
   - **より良い方法・シンプル化の具体提案**（コード・型・状態遷移の改善案）
3. サブエージェントを残さず、必ず `end_turn(needs: "nothing", archive: true)` で終了する。

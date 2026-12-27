# fcktory ツールチェーン深掘り調査ブリーフ：Bun 1.5 AoT/内蔵ツール vs Vite Plus (`vp`)・`bun test` vs `vitest`・`ast-grep` 代替検証（2026-12-18）

## 1. 背景と調査目的
`fcktory`（Bun + Effect v4 `4.2.1` + `@typeonce/effect-machine@0.48.0` + `bun:sqlite` によるカスタムパイプライン×ヘッドレス工場）の採用技術について、以下が新たに確定しました：
- **`fallow` (`3.59.0`)** を `fcktory` 自身の開発にも導入確定。
- **Effect 系機能のフル採用方針**（`Graph`, `Brand`, `Redacted`, `PartitionedSemaphore`, `Arbitrary`, `TestClock`, `effect/cli`, `effect/http-api`, `effect/jose` 等も積極採用）。
- **`@tanstack/oracles` (`0.0.7`)** の導入方針 OK。
- **工場パイプラインが対象リポジトリを検査する「標準プリセット」は `Vite Plus (vp)`（`oxlint`, `oxfmt`, `tsrs`, `vitest` 等同梱）を採用**（持ち主の保有プロジェクトがほぼ Vite Plus 構成のため）。
- DB は `bun:sqlite` 確定（Turso 不採用）、Git は現行 2.54+ 系確定、マルチビュー描画 UI の選定は後回し確定。

その上で、持ち主から **以下の論点 `a`・`b`（および `e` の `ast-grep` 代替有無）について、複数モデルで徹底調査・実機確認した上でベストな結論を出してほしい** という依頼がありました。

## 2. 安全境界（厳守）
- **既存リポジトリ完全読み取り専用**：`/Users/me/ghq/github.com/lightsound/fcktory` や `other-project` 等のファイル変更・git 操作・VM への SSH・CLI ログイン変更は一切禁止。
- `/Users/me/ghq/github.com/lightsound/fcktory/docs/tech-stack.md` と `docs/technical-decisions.md` は読み取り専用で参照してよい。
- **`/tmp/fck-probe-<自分のモデル名>` 等の一時ディレクトリを作って、手元の実機 `bun`（`1.4.6-canary.1`）や `vp`（`v1.8.0`）や npm パッケージで無害な小規模実測実験を行うことは大歓迎**（推測ではなく実測事実で語ること！終わったら `/tmp` の一時フォルダは掃除すること）。サブエージェントの大量起動は避け、あなた自身が直接検証してください。

## 3. 徹底調査・検証してほしい 3 つの論点

### 論点 a：Bun 1.5 の AoT コンパイル導入 ＆ `fcktory` 自身の `lint / fmt / typecheck` 選定
1. **Bun 1.5 AoT コンパイル（`bun compile` = `bun build --compile --aot` / `bun --aot`）の評価**：
   - 手元の `bun`（`1.4.6-canary.1`、すでに `bun compile` と `--aot` と `bun check --aot --explain` が搭載済み）で、**Effect v4 (`effect@4.2.1`) + `@typeonce/effect-machine@0.48.0` + `bun:sqlite` を使うコードや、TypeScript で書かれたカスタムパイプライン定義を扱う `fcktory`** に AoT コンパイルを導入すべきか？
   - AoT の強みと制約（動的 `import()` への制限、Effect の内部構造との相性、ビルド時間、バイナリサイズ、設定変更時の再コンパイル要否）を実測・一次情報で検証し、「エンジン本体に使うべきか／MCP ブリッジ等の小バイナリだけに使うべきか／使わない方が良いか」を明確に結論せよ。
2. **`fcktory` 自身の `lint / fmt / typecheck` は「Bun 内蔵（`bun lint` / `bun fmt` / `bun check`）」vs「Vite Plus（`vp check` = `oxlint` + `oxfmt` + `tsrs`）」のどちらにすべきか？**
   - 持ち主は「Bun 付属の lint/format/ts-check を使うのが良いのでは」と考えつつ、他方で普段のプロダクトは「Vite Plus (`vp`)」で統一している。
   - **実機検証せよ**：`fcktory` は `bun:sqlite` や `Bun.spawn` / `Bun.serve`（`@types/bun`）と **Effect v4 (`effect@4.2.1` の高度な型推論)** を使う。この組み合わせに対して、① **`bun check` + `bun lint --type-aware` + `bun fmt`** と、② **`vp check`（`tsrs` + `oxlint` + `oxfmt`）** はそれぞれ実際にエラーなく正確に動くか？（特に `tsrs` や `bun check` が Effect v4 の複雑な型と `@types/bun` を 100% 正しく型検査できるか、それとも `tsc` / `tsgo` との乖離があるかは超重要！）

### 論点 b：`fcktory` のテストランナーは `bun test` vs `vitest`（`vp test`）のどちら（またはハイブリッド）にすべきか？
- **悩ましいトレードオフの核心**：
  - 持ち主は過去に **`@mizchi/mutator`**（最新 `0.5.9`：`@mizchi/mutator-vitest` 安定版 ＋ `@mizchi/mutator-bun` experimental 同梱）が便利だったため活かしたいと考えており、さらに **`@tanstack/oracles`**（最新 `0.0.7`：`peerDependencies` が `vitest: "^4.1.0 || ^5.0.0"` かつ `fast-check: "^4.0.0"`）の採用も決まっている。
  - 一方で `fcktory` の I/O 層は **`bun:sqlite`** と **`Bun.spawn`**（Node.js ランタイムには存在しない Bun ネイティブ API）を使う。
- **検証してほしい選択肢（実測またはパッケージ内部コード精査で裏取りすること！）**：
  1. **`vitest`（`vp test`）に完全統一**できるか？（たとえば Vitest を Bun ランタイム上で動かして `bun:sqlite` を直接叩けるのか？ そのとき `@mizchi/mutator` のカバレッジ計装や `@tanstack/oracles` の `oracle-gaps` 子プロセス計装 `child-schemata.cjs` は壊れずに動くのか？）
  2. **`bun test` に完全統一**すべきか？（その場合 `@mizchi/mutator-bun` はどこまで実用的か？ `@tanstack/oracles` は Vitest 無しでも使えるのか、それとも使えなくなるのか？）
  3. **パッケージ分割による二刀流（純粋コア層 `ir`/`kernel`/`reducer` は `vitest` + `@mizchi/mutator` + `@tanstack/oracles`、薄い Bun I/O 層 `store-bun`/`harness-bun` だけ `bun test`）** が一番筋が良いのか、それとも設定が二重になって微妙なのか？
  - 忖度なしに **「これが一番後悔しないベスト構成だ」という明確な推奨解** を出してください。

### 論点 e 補足（小問）：2026年12月現在、`ast-grep` 以上に良いツールは出ていないか？
- パイプラインの決定論コード衛生ステップ（特に **「コメントアウトされたコードや不要コメントの安全な除去」**［ただしライセンス表記や `@ts-expect-error` / `oxlint-disable` 等の意味のあるディレクティブコメントは壊さないこと！］、および **「プロジェクト固有の禁止構文パターンの検査・自動修正」**）において、
- **`ast-grep`（`0.51.4` / `jssg`）** より優れたツール・手法（例：**`GritQL`**、**`Oxlint` の `jsPlugins` カスタムルール**、**`oxc-parser` / MagicString による数行の専用スクリプト**、**`Biome` Grit プラグイン**、**`ts-morph`** 等）が出ていないか比較し、Vite Plus (`vp`) 標準プリセットと組み合わせるベストな選択を提示してください。

## 4. 出力手順
1. 詳細調査レポート全文（実測コマンド結果・一次情報根拠つき）を自身の会話の scratch フォルダ（または `/Users/me/.gemini/antigravity-cli/brain/76706151-849c-4d86-b714-56976e8f8215/scratch/toolchain_<model>.md` ／ `/tmp/toolchain_<model>.md`）に保存し、**保存先フルパスを最終返答の 1 行目に明記**する（`/tmp` に作った検証用一時フォルダは削除し、レポートファイルだけ残すこと）。
2. 最終返答には **1,800 文字以内の明確な日本語要約（① AoT 判定、② `bun check/lint/fmt` vs `vp check` 判定、③ `bun test` vs `vitest` 判定、④ `ast-grep` vs 代替ツール判定）** を書く。
3. サブエージェントを残さず、必ず `end_turn(needs: "nothing", archive: true)` で終了する。

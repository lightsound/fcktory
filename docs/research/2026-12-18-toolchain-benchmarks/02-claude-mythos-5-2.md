# fcktory ツールチェーン独立実機調査レポート（Claude Mythos 5.2 / 2026-12-18）

対象：論点 a（Bun AoT、`bun check/lint/fmt` vs `vp check`）、論点 b（`bun test` vs `vitest`）、論点 e 補足（`ast-grep` 代替）。
すべて `/tmp/fck-probe-mythos`（検証後に削除済み）で実測した。既存リポジトリは読み取りのみで、変更・git 操作・SSH・認証変更は行っていない。サブエージェントは使っていない。

## 0. 結論

| 論点 | 判定 |
|---|---|
| ① AoT | **エンジン本体には使わない。** MCP ブリッジ等の小バイナリも「Bun 1.5 安定版が出て、Linux VM 上でビルドできるようになってからの任意の最適化」に留める。今は `bun run` で始める |
| ② lint / fmt / typecheck | **`vp check`（tsrs + oxlint + oxfmt）を fcktory 自身の正ゲートにする。** `bun check` は正しい Effect v4 コードに 62 件の誤検出を出した。`bun lint` は canary にしか存在しない |
| ③ テストランナー | **パッケージ境界で分ける二刀流。** 純粋コアは Vitest（Node）＋ `@effect/vitest` ＋ `@mizchi/mutator` ＋ `@tanstack/oracles`、Bun I/O 層は `bun test`（`bun:test` API）＋ `mutator --runner bun` |
| ④ ast-grep | **ast-grep を超える単一ツールは出ていない。継続採用。** ただし「コメントアウト除去」だけは ast-grep の正規表現ルールだと散文コメントを誤削除するので、`oxc-parser` + `magic-string` の専用スクリプト（パース判定）に置き換える |

## 1. 検証環境と、最初に踏んだ落とし穴

| 項目 | 実測値 |
|---|---|
| Bun canary | `1.4.6-canary.1+fdefac451`（`~/.vite-plus/package_manager/bun/1.4.5-canary.20261210.1/`） |
| Bun 安定版 | `1.4.5+a7733435c`（npm の `latest` は 1.4.5、`canary` は `1.4.5-canary.20261216.1`。**1.5 は未リリース**） |
| vp | グローバル `v1.8.0`（tsrs `7.1.0-beta.tsrs4` / oxlint 1.94.0 / oxfmt 0.79.0 / vitest 5.1.1）。npm 最新は `vite-plus@1.11.0`（tsrs `7.1.0-rc.5` / oxlint 1.98.0 / oxfmt 0.83.0 / vitest 5.1.2）。両方で検証 |
| 基準の型検査器 | `typescript@7.1.2`（`tsc`） |
| 対象パッケージ | `effect@4.2.1`、`@effect/platform-bun@4.2.1`、`@effect/sql-sqlite-bun@4.2.1`、`@typeonce/effect-machine@0.48.0`、`@types/bun@1.4.5`、`vitest@5.1.2`、`@effect/vitest@4.2.1`、`@mizchi/mutator@0.5.9`、`@tanstack/oracles@0.0.7`、`fast-check@4.11.1`、`@ast-grep/cli@0.51.4`、`@biomejs/biome@2.6.11`、`oxc-parser@0.163.0`、`magic-string@1.5.1`、`ts-morph@28.0.0` |

**落とし穴 1：`bun` は vp のシムで、ディレクトリによって別バージョンに切り替わる。**
`~` では canary（1.4.6-canary.1）だが、`bun.lock` のあるプロジェクト内では `vp env which bun` が `bun@1.4.5`（Source: lockfile or config）を返した。その結果、プロジェクト内で `bun lint` は `error: Script not found "lint"` になった。

**落とし穴 2：機能の有無がバージョンで違う。**

| サブコマンド | 安定版 1.4.5 | canary 1.4.6-canary.1 |
|---|---|---|
| `bun check` | あり | あり |
| `bun fmt` | あり | あり |
| `bun lint` | **なし** | あり |
| `bun compile` / `--aot` | **なし** | あり |

つまり 2026-12-18 時点で `bun lint` と AoT は canary 専用。以降、canary はフルパスで直接呼んで測った。

検証用コード：Effect v4 の `Schema.Class` / `Schema.TaggedError` / `Brand.nominal` / `Schema.brand` / `Redacted` / `Graph` / `Context.Service` + `Layer` / `Effect.fn` / `Effect.acquireRelease`、`Machine.make().handle()` + `Machine.plan` / `planInitial` / `encodeSnapshot` / `decodeSnapshot`、`bun:sqlite`（WAL + FULL）と `@effect/sql-sqlite-bun`、`Bun.spawn`、`Bun.serve`（routes）、パイプライン定義 `.ts` の動的 `import(path)`。`bun run` で正常動作を確認済み。

## 2. 論点 a-1：AoT コンパイル

### 2.1 実測

`bun compile` は `bun build --compile --aot` の短縮形（ヘルプに明記）。

| ビルド | 時間 | サイズ | 動的 import したパイプライン `.ts` |
|---|---|---|---|
| `bun compile`（AoT） | 約 15.8 秒（bundle 0.6 / check 4.1 / compile 11.0） | 72.0 MB | **実行時エラー** |
| `bun compile --aot-allow-code-from-disk` | 約 22.1 秒（2 回目 7.7 秒） | 73.1 MB | 読めるが別モジュールグラフ（後述） |
| `bun compile --trim` | 約 16.1 秒 | 67.4 MB | 実行時エラー |
| `bun compile --no-aot`（従来の `bun build --compile`） | 0.37 秒 | 138.2 MB | `Cannot find package 'effect'` で失敗 |
| ブリッジ（Effect なし、約 20 行）AoT | 1.5 秒 | 54.4 MB | — |
| ブリッジ AoT + `--trim` | 1.6 秒 | 37.4 MB（16.8 MB 削減） | — |
| ブリッジ `--no-aot` | 0.12 秒 | 137.7 MB | — |

起動時間と処理速度（ウォームアップ後。同じ Mac で他の検証も並走していたためばらつきあり）：

| 対象 | `bun run`（JIT） | `--no-aot` バイナリ | AoT バイナリ |
|---|---|---|---|
| Effect + effect-machine を読み込んで終了 | 最小 272 ms / 中央 453 ms | 52 / 91 ms | **23 / 41 ms** |
| ブリッジが ping に 1 回応答 | 52 / 96 ms | 28 / 48 ms | **18 / 34 ms**（trim 付き 28 / 42 ms） |
| 状態機械の plan 6 万回 + Schema decode 2 万回 | 最小 3223 ms / 中央 5579 ms | 1871 / 2165 ms | **1151 / 1308 ms** |
| 起動直後の常駐メモリ | 50.7 MB | 21.5 MB | 25.1 MB |

### 2.2 制約（一次情報）

1. **動的 `import()` が塞がる。** `bun check --aot` の時点で
   `warn: TS100064: this import path isn't a constant, so it throws at run time if the file isn't in the executable.`
   が出て、AoT バイナリは実行時に
   `Error: Cannot load '.../pipelines/default.ts': it isn't in this executable, which only runs code that was compiled into it.`
   で落ちた。
2. **`--aot-allow-code-from-disk` はモジュールが二重になる。** ディスクから読んだパイプライン定義は実行ファイル内とは別のモジュールグラフになり、`mod.default instanceof PipelineSpec` が **`false`**（`bun run` では `true`）。`node_modules` のない場所に置いたパイプラインが `import "effect"` すると `Cannot find package 'effect'` で失敗した。パイプライン定義が fcktory の SDK や Effect を import する設計とは相性が悪い。
3. **クロスコンパイル不可。** `--target=bun-linux-x64` を付けると
   `error: bun compile can't cross-compile. It only builds for the platform it runs on`。
   Mac で作ったバイナリは東京の Linux VM で動かない。VM 上か Linux CI でのビルドが必須。
4. **Effect には `--trim` がほとんど効かない。** レポートは「kept APIs your code doesn't call」として、`effect/dist/Redactable.js:110`（eval 相当と判定）、`effect/dist/internal/effect.js:328`（動的 require と判定）、`Bun.serve` を理由に挙げた。72.0 → 67.4 MB。
5. **`--explain` は Effect では行動に移しにくい。** 「29.7% of property accesses in packages run at full speed (4,741 of 15,920)」「25.5% ... in your code (22 of 86)」と出るが、指摘の大半は `effect` 4,780 箇所・`effect-machine` 235 箇所のパッケージ内部。
6. 設定変更のたびに再コンパイルが要る（エンジン規模で 8〜22 秒）。`bun run` は 0 秒。
7. `eval` / `new Function` / 組み込みプロトタイプの書き換え / ディスク上 JSON の `require` は AoT バイナリでも動いた（塞がるのはコードの読み込みだけ）。
8. Effect + effect-machine + `bun:sqlite` + `@effect/sql-sqlite-bun` + `Bun.spawn` + `Bun.serve` 自体は AoT バイナリで正しく動いた（`--aot-allow-code-from-disk` 版で全経路の出力一致）。

### 2.3 判定

- **エンジン本体：使わない（`bun run` の JIT）。** 制約 1〜3 と 6 が、TypeScript のパイプライン定義を読む常駐エンジンの設計と正面からぶつかる。得られるのは起動 250 ms 短縮と CPU 処理の高速化だが、エンジンは常駐プロセスで、所要時間は AI CLI の待ちが支配する。
- **MCP ブリッジ等の小バイナリ：今は見送り、条件が揃えば任意で。** 起動短縮は 1 回あたり 25〜35 ms、サイズは 37 MB。価値は速度より「`node_modules` もソースも AI Box に置かずに済む単一ファイル」「`--disallow-code-generation-from-strings` を付けられる」点にある。条件は (a) Bun 1.5 安定版に AoT が入る、(b) Linux VM 上のビルド手順ができる、の 2 つ。それまでは依存ゼロの単一 `.ts` を `bun run` で動かせば足りる。
- **`bun check --aot --explain`：CI ゲートに入れない。** 手元の調査用に留める。

## 3. 論点 a-2：`bun check / lint / fmt` vs `vp check`

### 3.1 型検査の正確さ

**テスト A：fcktory 相当コード + 意図的な型エラー 15 種**（依存未提供の `runPromise`、`Brand` の取り違え、`catchTag` の存在しないタグ、`Schema.Class` のフィールド欠落、状態機械イベントの型違い、`bun:sqlite` の引数型、`Bun.spawn` の誤オプション、`Layer` の要求漏れ、エラーチャネル不一致、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes` など）

| 検査器 | 結果 |
|---|---|
| `tsc` 7.1.2 | 15 件（基準） |
| `bun check`（1.4.5 / canary） | 15 件、**メッセージ全文まで一致** |
| `tsrs` 7.1.0-beta.tsrs4（vp 1.8.0） | 15 件、全文一致 |
| `tsrs` 7.1.0-rc.5（vp 1.11.0） | 15 件、全文一致 |
| `vp check`（`typeCheck: true`） | 15 件 |

エラーのないコードは 4 つとも 0 件。fcktory が今使う範囲では差が出なかった。

**テスト B：Effect 公式サンプル 140 ファイル / 11,714 行**（`effect@4.2.1` 同梱の `ai-docs/src`。依存を入れて解決可能にした、正しいコード）

| 検査器 | エラー数 | 時間 |
|---|---|---|
| `tsc` 7.1.2 | **0** | 1.30〜1.34 秒 |
| `tsrs` beta.tsrs4 | **0** | 0.66〜0.70 秒 |
| `tsrs` rc.5 | **0** | 0.53〜0.55 秒 |
| `vp lint`（typeAware + typeCheck、vp 1.11.0） | TS 診断 **0** | 2.2 秒（lint 込み） |
| `bun check` canary | **62（誤検出）** | 0.29〜0.31 秒 |
| `bun check` 1.4.5 | **62（誤検出）** | 0.32〜0.35 秒 |
| `bun lint --type-aware --type-check` canary | 同じ 62 件 | — |

62 件はすべて `src/90_ui/`（`effect/ui`）の 12 ファイル。内訳は TS18046 ×15、TS7006 ×11、TS2375 / TS2345 / TS2339 / TS2322 各 6、TS7031 ×5、TS2769 ×4、TS2353 ×2、TS2684 ×1。代表例：

- `40_command-results.ts(51,53): TS2769 No overload matches this call ... Type '{}' is not assignable to type 'undefined'`（`queries: { notes: { query: ListNotes, args: () => ({}) } }` の推論）
- `10_testing/70_headless.ts(48,5): TS2375 Type 'Effect<void, StepError, unknown>' is not assignable to type 'Effect<void, StepError, ListNotes | Renderer | Scope | TestHost>'`
- `08_routing/10_routing.ts(52,25): TS2345 ... Type 'Effect<never, never, unknown>' is not assignable to type 'Effect<never, never, never>'`

後ろ 2 つは Effect の要求型 `R` が `unknown` に落ちる誤りで、Effect の中心的な型引数に関わる。fcktory は今 `effect/ui` を使わないが、Effect 系機能をフル採用する方針なので、同種の推論に当たる可能性は残る。

**テスト C：壊れたコードでの一致度**（同じ 140 ファイルを依存なしで検査、基準 405 件）：`tsrs` は 2 版とも位置とコードが 405 件一致（rc.5 は全文一致）。`bun check` は 428 件（23 件多い）。

### 3.2 lint と fmt

| 観点 | Bun 内蔵 | Vite Plus |
|---|---|---|
| 入手性 | `lint` は canary のみ | 安定リリース |
| 既定で有効なルール | 75（eslint 49 / typescript-eslint 19 / bun:test 6 / react 1）。内蔵は全 1,048 | oxlint の既定（correctness 中心） |
| 型情報つき lint | `--type-aware`（8 ファイル 1.3 秒） | `lint.options.typeAware: true` |
| 同じコードでの差 | `no-explicit-any` を既定で警告 | 既定では警告しない |
| fmt | `bun fmt`。`vp fmt`（oxfmt）で整形したツリーは `bun fmt --check` でも **そのまま合格** | `vp fmt` |
| 相互運用 | `bun lint --doctor` が `Using vite.config.ts (oxlint config)` と表示し、Vite Plus の設定と JS プラグインをそのまま読んだ | — |

`vp check` の注意点（実測）：

- **設定なしでは型検査が走らない。** `vite.config.ts` が無い状態では、型エラー 15 件入りのファイルに `pass: Found no warnings or lint errors` と出た。`lint.options.typeCheck: true` が必須。
- **`.gitignore` が無いと `node_modules` まで lint する**（6,276 ファイル、警告 16,593 件）。
- `vp check` は整形エラーで止まる。全部見るには `--continue-on-error`。

速度はどれも 1 秒未満（fcktory 規模で `tsc` 0.15〜0.23 秒、`tsrs` 0.08〜0.17 秒、`bun check` 0.07〜0.09 秒）で、選定の決め手にならない。

### 3.3 判定

**`vp check`（tsrs + oxlint type-aware + oxfmt）を fcktory 自身の正ゲートにする。**

1. `bun check` は正しい Effect v4 コードに誤検出を出す（テスト B）。`tsrs` は検証した全ケースで `tsc` 7.1.2 と一致した。
2. `bun lint` は安定版に無い。CI を canary に固定することになる。
3. 持ち主の他プロダクトと工場の標準プリセットが `vp` なので、設定・独自ルール・習熟を 1 系統で共有できる。
4. Bun 側が Vite Plus の設定を読むので、後から Bun 内蔵に乗り換える費用は小さい。再評価の条件は「Bun 1.5 安定版に `lint` が入る」かつ「Effect 公式サンプルで `bun check` が 0 件になる」。

付帯事項：

- `vite.config.ts` に `lint.options: { typeAware: true, typeCheck: true }` を必ず入れる。
- `tsrs` 自体も rc 段階なので、依存更新時だけ `tsc -p .`（`typescript@7.1.2`、1.3 秒）を照合用に走らせると安心。
- `package.json` の `packageManager` などで Bun の版を固定する（落とし穴 1 の対策）。
- `docs/tech-stack.md` の「Bun 内蔵 `check` / `lint` / `fmt`」という記述は、この結果に合わせて見直しが必要（今回は読み取り専用のため未変更）。

## 4. 論点 b：テストランナー

### 4.1 実測一覧

| # | 構成 | 結果 |
|---|---|---|
| A | Vitest 5.1.2（Node）で純粋コア（`@effect/vitest` の `it.effect`、`TestClock`、fast-check） | 6 件合格 |
| B | Vitest（Node）で `bun:sqlite` を使うテスト | `Cannot find package 'bun:sqlite'` で読み込み失敗 |
| C | `bun --bun vitest run`（Bun ランタイム上の Vitest）で `bun:sqlite` / `Bun.spawn` | 3 件合格（既定プール、`--pool=threads` とも） |
| T1 | `bun test`（canary）で `vitest` / `@effect/vitest` を import したテスト | 9 件合格（216 ms） |
| T2 | `bun test`（**安定版 1.4.5**）で `@effect/vitest` | **失敗**：`V.TestRunner.getCurrentSuite` が undefined |
| T3 | `bun test`（**安定版 1.4.5**）で `@tanstack/oracles` | **失敗**：`expect.getState is not a function` |
| T4 | `bun test`（canary）で `@tanstack/oracles` のオラクルファイル | 6 件合格 |
| M1 | `mutator --runner vitest`（Node）で純粋 reducer | 41 ミュータント、Killed 10 / Survived 12 / CompileError 19、6.1 秒 |
| M2a | `mutator --runner vitest`（Node）で `bun:sqlite` 層 | ベースライン失敗（`bun:sqlite` を読めない） |
| M2b | `bun --bun mutator --runner vitest` | **即クラッシュ**：`SyntaxError: Export named 'findPackageJSON' not found in module 'node:module'`（`@mizchi/mutator-vitest/dist/runtime.js:1`） |
| M3 | `mutator --runner bun`（canary）で純粋 reducer | 41 ミュータント、**Vitest と同じ判定**（10 / 12 / 19）、4.4 秒 |
| M4 | `mutator --runner bun` で `bun:sqlite` 層（canary / 安定版 1.4.5 とも） | 50 ミュータント、Killed 4 / Survived 7 / NoCoverage 10 / CompileError 29、5.3〜5.7 秒 |
| O1 | `oracle-gaps`（Node）で純粋 reducer | 完走、12 ギャップ、1.6 秒 |
| O2 | `bun --bun oracle-gaps` で純粋 reducer | 完走、同じ 12 ギャップ |
| O3 | `oracle-gaps`（Node）、本番コードを**子プロセス**で実行（`.js`） | 9 ミュータント中 **7 件を法則で検出** |
| O4 | `bun --bun oracle-gaps`、同じ子プロセス構成 | **0 件検出、9 件すべて `unreached`**（エラーも出ず `done completed`、終了コード 0） |
| O5 | `bun --bun oracle-gaps` で `bun:sqlite` 層（同一プロセス内） | 完走、57 ミュータントを判定 |
| O6 | `oracle-gaps`（Node）で `bun:sqlite` 層 | `blocked`（オラクルファイルを読めない） |

補足：

- `@tanstack/oracles` の配布コードに Bun への言及はゼロ。ライブラリ本体が `vitest` を import し、`oracle-gaps` は Vitest のプログラム API と `node:module` の `register()`、`NODE_OPTIONS --import`、`node:v8`、`node:vm`、`worker_threads` に依存する。`engines` は `node >=20`。
- 同梱の `skills/oracles-setup/SKILL.md` は「The framework runs on Vitest 4.1 or later, with fast-check 4. If the package uses another runner, oracles run in a separate Vitest config beside it. Do not change the existing suite.」と明記。別ランナー併用は上流の想定どおり。
- O3 を `.ts` の子プロセスで試すと Node でも 9 件すべて `unreached` だった。**TypeScript の本番コードはオラクルの driver から同一プロセス内で呼ぶこと。**
- `@mizchi/mutator-bun` は「experimental」表記。毎回 `bun test` を別プロセスで起動し、`--isolate` と preload で計装する方式（`src/session.ts` 冒頭コメント）。親が Bun でなければ PATH 上の `bun` を使うので、vp シムの版切り替え（落とし穴 1）の影響を受ける。
- `@mizchi/mutator-vitest` は `vite-plus/test` を特別扱いするコードを持つ（`runtime.js:28`）。標準プリセット（vp）の対象リポでもそのまま使える。
- 1 回だけ Vitest 側の判定が 9 / 13 になった。原因は fast-check の乱数シード未固定。ミューテーション対象のプロパティテストは `seed` を固定する。
- `fast-check` は `@tanstack/oracles@0.0.7` の peer 条件で `^4`（導入されたのは 4.11.1、5.0.1 は不可）。
- `@effect/bun-test` というパッケージは npm に存在しない（404）。`@effect/vitest@4.2.1` の peer は `vitest >=5.0.0 <6.0.0`。

### 4.2 選択肢の評価

**1. Vitest に完全統一（Bun ランタイム上で実行）：不可。**
テスト自体は動く（C）が、`@mizchi/mutator-vitest` が Bun 上で即クラッシュし（M2b）、Node 上では `bun:sqlite` を読めない（M2a）。I/O 層のミューテーションテストが成立しない。`oracle-gaps` は同一プロセス内なら動くが、子プロセス計装が黙って無効になる（O4）。エラーにならず「ギャップ 9 件」と報告される点が危険。

**2. `bun test` に完全統一：今は不可。**
canary では `vitest` 互換 API が動く（T1、T4）が、安定版 1.4.5 では `@effect/vitest` と `@tanstack/oracles` が両方落ちる（T2、T3）。さらに `oracle-gaps` は Vitest そのものを起動するので、`bun test` に寄せても Vitest と Node は残る。`@mizchi/mutator-bun` の判定は Vitest 版と一致したが、表記は experimental。

**3. パッケージ分割の二刀流：推奨。**

| 層 | ランナー | 付随ツール |
|---|---|---|
| 純粋コア（`ir` / `kernel` / `reducer`） | Vitest 5（Node、`vp test`） | `@effect/vitest`、`@mizchi/mutator`（vitest）、`@tanstack/oracles` + `oracle-gaps`、`fast-check@^4` |
| Bun I/O 層（`store-bun` / `harness-bun`） | `bun test`（`bun:test` を直接 import） | `mutator --runner bun --bun-config <I/O 層用 bunfig>` |

設定の二重化は小さい。必要なのは「コアだけを `include` する `vitest.config.ts`」と「I/O 層だけを `root` にする `bunfig.toml`」の 2 つ。守るルールは次の 3 つ。

- コアのパッケージでは `bun:*` の import と `Bun.` グローバルを lint で禁止する。境界が機械的に保たれ、コアが Node で動くことが保証される。
- I/O 層のテストは `bun:test` から import し、`@effect/vitest` に依存しない（安定版で落ちるため）。仮想時刻が要るなら `effect/testing` の `TestClock` を直接使う。
- オラクルは純粋コアに置き、本番コードは同一プロセス内で呼ぶ。

再評価の条件：Bun 1.5 安定版で T2・T3 が通り、`@mizchi/mutator-bun` の experimental 表記が外れたら、コアも `bun test` に寄せる案を検討できる。その場合も `oracle-gaps` 用に Vitest と Node は残る。

## 5. 論点 e：`ast-grep` と代替

### 5.1 課題 1：コメントアウトされたコードの安全な除去

テスト用ファイル：ライセンス表記、`/* eslint-disable */`、`/// <reference>`、`// @ts-check`、`// @ts-expect-error`、`// oxlint-disable-next-line`、`// biome-ignore`、`// prettier-ignore`、`// mutator-critical`、`// fallow-ignore-next-line`、`// #region`、`/*#__PURE__*/`、`/* istanbul ignore next */`、TODO、URL、説明文コメント、コードに見える散文（`// retry(3) then give up`、`// run(cmd) spawns the vendor CLI`、`// e.g. foo(bar) is called twice`、`// seq, run_id, payload`、`// expected: { ok: true }`）、文字列・正規表現・テンプレート内の `//`、そしてコメントアウトされたコード 11 行。

| 手法 | 正しく除去 | 誤削除 | ディレクティブ破壊 | 備考 |
|---|---|---|---|---|
| ast-grep YAML ルール（`kind: comment` + 正規表現） | 11 / 11 | **2**（`// retry(3) then give up`、`// run(cmd) spawns the vendor CLI`） | 0 | 空行が残る。200 ファイルで 0.11 秒 |
| `oxc-parser` + `magic-string` 専用スクリプト（約 60 行） | 11 / 11 | **0** | 0 | コメント本文を実際にパースして文の種類で判定。200 ファイルで 0.20 秒 |
| Oxlint `jsPlugins` カスタムルール（同じ判定 + autofix） | 11 / 11 | 0 | 0 | oxlint 1.98.0、`vp lint`（1.11.0）、`bun lint`（canary）の 3 つで動作。200 ファイルで 0.22 秒 |
| Biome 2.6.11 Grit プラグイン | — | — | — | `comment()` パターンは `Failed to compile the Grit plugin`。試した範囲では `=>` の書き換えも適用されなかった（`--write --unsafe` でも `No fixes applied`） |

- 組み込みの「コメントアウトコード禁止」ルールはどのツールにも無い（oxlint 1.98.0、Biome 2.6.11、`bun lint` の 1,048 ルールを確認。あるのは `no-commented-out-tests` だけ）。
- パース判定の要点：`VariableDeclaration`、`IfStatement`、`ReturnStatement`、`ImportDeclaration` などの文と、`CallExpression`、`AssignmentExpression`、`AwaitExpression`、`YieldExpression` の式文だけをコードと見なす。`LabeledStatement`（`expected: {...}`）、`SequenceExpression`（`seq, run_id, payload`）、単独の識別子は散文として残す。
- `@ast-grep/napi` でも同じ判定は書ける（tree-sitter は散文に `ERROR` ノードを返すことを確認）。ただし YAML ルールだけでは不可能で、結局スクリプトが要る。

### 5.2 課題 2：プロジェクト固有の禁止構文の検査・自動修正

| 手法 | 結果 |
|---|---|
| ast-grep YAML | `Effect.$M($$$ARGS)` + `constraints` + `ignores` で禁止検査、`inside: { kind: generator_function }` + `fix` で `console.log(...)` → `yield* Effect.log(...)` の書き換えまで宣言的に書けた。0.29 秒 |
| Oxlint `jsPlugins` | esquery セレクタで同じ検査が書けた。`vp lint` と `bun lint` の両方で同じ結果 |
| Biome Grit プラグイン | `register_diagnostic` による検査は動いた。書き換えは上記のとおり適用されず |

### 5.3 各候補の状態

| 候補 | 状態（一次情報） |
|---|---|
| `@ast-grep/cli` 0.51.4 | npm 最終更新 2026-12-12、活発。postinstall でバイナリを入れるため、Bun では `bun pm trust @ast-grep/cli`（`trustedDependencies`）が要る。未許可でも動くが毎回警告と遅延あり |
| Oxlint `jsPlugins` | 3 つのホストで動いたが、設定スキーマに **「JS plugins are in alpha and not subject to semver」** と明記。oxlint 1.98.0 にネイティブの `no-restricted-syntax` は無い |
| GritQL CLI（`@getgrit/cli`） | npm 最終公開は **2025-03-26** の alpha。21 か月更新なし |
| Biome Grit プラグイン | 検査のみ実用。コメント照合と書き換えは不可。vp 構成に 2 つ目の linter を足すことになる |
| `ts-morph` 28.0.0 | TypeScript 6.0 の JS API を同梱（12 MB）。この用途には過剰 |

### 5.4 判定

**ast-grep を超える単一ツールは出ていない。標準プリセットは次の役割分担にする。**

| 役割 | 採用 |
|---|---|
| コメントアウトコードの除去 | **`oxc-parser` + `magic-string` の専用スクリプト**（工場所有の決定論ステップ）。対象リポの linter が何であっても動き、alpha の API に依存しない |
| 禁止構文の検査・構造的な自動書き換え | **ast-grep（継続）**。YAML で宣言的に書け、JS/TS 以外の言語にも使える |
| 将来の統合先 | Oxlint `jsPlugins`。同じ判定を `vp check --fix` に載せられることは実証済み。alpha が外れたら移す |
| 不採用 | GritQL CLI、Biome Grit プラグイン、ts-morph |

## 6. 検証しなかったこと・限界

- Linux（東京 VM）上での AoT ビルドと実行は未検証（SSH 禁止のため）。数値はすべて macOS arm64。
- 計測中は同じ Mac で他モデルの検証が並走しており、時間の絶対値にはばらつきがある。順位は複数回の最小値・中央値で確認した。
- `bun check` の誤検出 62 件は最小再現まで切り詰めていない（再現元は `effect@4.2.1` 同梱 `ai-docs/src/90_ui/` の 12 ファイル）。
- `@tanstack/oracles` は最小のオラクル 4 本での確認。`--daemon` や evidence store は未検証。
- `fallow` は今回の論点外のため未検証。

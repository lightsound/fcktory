# fcktory ツールチェーン選定・実機検証レポート（Gemini 4 Neon / 2026-12-18）

## 0. 検証環境と一次ソース対象（実測条件）

- **マシン**: macOS arm64（`/tmp/fck-probe-neon` にて独立検証後、一時ディレクトリは削除済み。既存リポジトリは完全読み取り専用）
- **実機ツールバージョン**:
  - `bun`: `1.4.6-canary.1+fdefac451`（`$HOME/.vite-plus/package_manager/bun/1.4.5-canary.20261210.1/bun/bin/bun`）および `1.4.5+a7733435c`
  - `vp`: `v1.8.0` / `vite-plus@1.11.0`（同梱: `vite@8.4.4`, `rolldown@1.5.0`, `vitest@5.1.2`, `oxfmt@0.83.0`, `oxlint@1.98.0`, `tsrs@7.1.0-rc.5`, `tsdown@0.23.10`）
  - `node`: `v26.15.1`（Vite+ 管理ランタイム、SQLite `3.54.1` 内蔵）
  - `typescript`: `7.1.2`（比較用リファレンス `tsc`）
- **対象パッケージ（Exact Pin 相当）**:
  - `effect@4.2.1`, `@effect/platform-bun@4.2.1`, `@effect/sql-sqlite-bun@4.2.1`, `@typeonce/effect-machine@0.48.0`, `@types/bun@1.4.5`
  - `@mizchi/mutator@0.5.9`（`@mizchi/mutator-vitest@0.5.9`, `@mizchi/mutator-bun@0.5.9`）, `@tanstack/oracles@0.0.7`, `fast-check@4.11.1`
  - `oxc-parser@0.163.0`, `magic-string@1.5.1`, `@ast-grep/cli@0.51.4`, `@biomejs/biome@2.6.11`, `@getgrit/cli@0.1.0-alpha.1743007075`

---

## 最終結論マトリクス（TL;DR）

| 論点 | 推奨結論 | 決定的根拠（実測・一次コード） |
|---|---|---|
| **① Bun 1.5 AoT コンパイル** | **エンジン本体＝不採用（`bun run` JIT）**<br>**AI Box 向け軽量ゼロ依存ヘルパーのみ `bun compile --trim` 採用** | ① `effect@4.2.1` 内部の `Redactable.js`（`eval`/`Function`）と `internal/effect.js`（動的 `process.getBuiltinModule`）が `--trim` をブロックし **67.7 MB（1.9 MB しか削れず）**。<br>② `effect/dist/Function.js:97`（`dual`/`pipe`）が AoT 特化を阻害し `Effect.gen` が slow lookup 化、9〜10 秒ビルド。<br>③ デフォルト AoT は動的 `import(pipeline.ts)` で即死、`--aot-allow-code-from-disk` は**バイナリ内蔵 `effect` とディスク側 `effect` が二重インスタンス化（`sameRef: false`）**し危険。<br>④ 一方ゼロ依存 `mcp-bridge.ts` は **0.56 秒ビルド・25.2 MB（`--no-aot` 131 MB 比 81% 減）** と劇的に有効。 |
| **② `bun check/lint/fmt` vs `vp check`** | **`vp check`（Vite+）を主軸に採用**<br>（手元の爆速型検査ショートカットとして `bun check --no-script` の補助併用は可） | ① `tsc 7.1.2` / `bun check` / `vp check`（`tsrs 7.1.0-rc.5` + `oxlint 1.98.0`）は Effect v4 全主要モジュール＋`effect-machine`＋`@types/bun` の 6 型エラー＋5 型付き Lint 警告で **100% 完全一致（乖離ゼロ）**。<br>② `bun lint` は未発売 1.5 canary（`1.4.6-canary.1`）限定で安定版 `1.4.5` に未搭載（`vp` シム配下では `1.4.5` フォールバックで `Script not found "lint"` を実機確認）。<br>③ `bun fmt --help --all` 明記の通り **`--lsp Not supported`**（IDE 統合不可）。<br>④ 論点 b の `vp test` と `vite.config.ts` 1 本に統一でき、持ち主の他リポ＆工場標準プリセットと完全一致。 |
| **③ `bun test` vs `vitest` (`vp test`)** | **パッケージ分離による二刀流ハイブリッド一択**<br>・純粋コア（`packages/core` 約 8 割）＝ **`vp test` (Node) ＋ `mutator-vitest` ＋ `@tanstack/oracles`**<br>・Bun I/O 層（`packages/bun-io` 約 2 割）＝ **`bun test`**（必要時 `mutator --runner bun`） | ① **Vitest on Node 統一は不可**：`bun:sqlite` が `Cannot find package 'bun:sqlite'` で失敗。<br>② **Vitest on Bun (`bun --bun vitest`) 統一も破綻**：テスト本体と `oracle-gaps` は動いたが、**`@mizchi/mutator-vitest/src/runtime.ts:1` が `node:module` の `findPackageJSON` を import しており、Bun `1.4.6-canary.1` で `SyntaxError` 即クラッシュ**。さらに `vp test` は常に Node `26.15.1` で起動、`effect-machine-devtools` も Node `>=22.22` 専用。<br>③ **`bun test` 統一も不可**：`oracleProperty` 単体は Bun の vitest シムで動くが、本命の **`oracle-gaps` / `oracle-replay` は `vitest/node` + `vite/vitest.config` 必須**で `bun test` 単独では動かない。<br>④ 二刀流＋モノレポ分離なら「純粋コアへの `bun:*` 誤混入」を Vitest(Node) が自動検知し、`vite.config.ts` を `mutator`・`oracle-gaps` 双方そのまま読める（実証済み）。 |
| **④ `ast-grep` vs 代替ツール** | **JS/TS 標準プリセットは Oxc ネイティブ構成へ置換**<br>・禁止構文＆自動修正＝ **`vp lint`（組み込みルール ＋ `jsPlugins`）**<br>・コメントアウトコード安全除去＝ **`oxc-parser` ＋ `magic-string`（約 60 行専用ステップ）**<br>※ `ast-grep`（`0.51.4`）は非 JS/TS（Go/Rust/Python/SQL 等）向けオプションへ降格 | ① `ast-grep`（Tree-sitter）はコメントを不透明テキストとしてしか扱えず、説明コメント vs コード片の判別が脆い正規表現頼みになる。<br>② **`oxc-parser@0.163.0` ＋ `magic-string`** なら、コメント本文を `async function __probe__() { ... }` で TS 再パースして AST 文レベルでコード片だけを識別可能。実測でライセンス・JSDoc・日英説明文・`@ts-expect-error`・`oxlint-disable`・`@__PURE__` を 100% 保護しつつコメントアウトコードのみを **30ms で誤爆ゼロ除去**。<br>③ `vp lint` の `jsPlugins` で ESLint v9 互換のカスタム禁止構文ルール＋`context.sourceCode.getAllComments()` が実働確認済み（720ms）。<br>④ `@getgrit/cli` は `0.1.0-alpha`（2025 年春で停滞）、Biome GritQL は `vp` と Linter 二重化、`ts-morph` は重すぎる。 |

---

## 1. 論点 a-1：Bun 1.5 AoT コンパイル実測評価

### 1.1 実験コード構成
- **`src/core-engine.ts`**: `effect@4.2.1`（`Effect.gen`, `Schema`, `Brand`, `Redacted`, `Graph`, `Match`, `Effect.scoped`）＋ `@typeonce/effect-machine@0.48.0`（`Machine.make`, `LocalMachine.start`, `Machine.encodeSnapshot`）＋ `bun:sqlite`（WAL + `PRAGMA synchronous = FULL`、Write/Read 分離）＋ `Bun.spawnSync` ＋ 環境変数 `FCK_PIPELINE_PATH` 経由の動的 `import(dynamicPath)`。
- **`src/mcp-bridge.ts`**: 外部依存ゼロ（`Bun.stdin` / `process.env` のみ）の軽量 MCP ブリッジ想定ヘルパー（11 行）。

### 1.2 ビルド時間・バイナリサイズ・実行挙動 実測表（Bun `1.4.6-canary.1`）

| 対象 / モード | ビルド時間 | バイナリサイズ | 静的実行時間 (2回目 warm) | 動的 `import(pipeline.ts)` | 備考（一次ログ） |
|---|---:|---:|---:|---|---|
| `core-engine.ts` / **`bun run` (JIT)** | 0s | — | 0.53s (処理 61.7ms) | **成功**（`effect` 含む TS 可、`sameRef: true`） | 設定変更即反映 |
| `core-engine.ts` / **`bun compile` (AoT)** | **8.93s** | **72.4 MB** (`69M`) | 0.37s (処理 23.9ms) | **クラッシュ** (`ERR_MODULE_NOT_FOUND`) | 303 modules / 190,172 lines コンパイル |
| `core-engine.ts` / **`bun compile --trim`** | **9.30s** | **67.7 MB** (`65M`) | 0.81s (初回) | **クラッシュ** (`ERR_MODULE_NOT_FOUND`) | **わずか 1.9 MB 削減のみ**（Effect 内部が trim 阻害） |
| `core-engine.ts` / **`bun compile --aot-allow-code-from-disk`** | **9.94s** | **73.5 MB** (`70M`) | 0.39s (処理 29.2ms) | 実行可だが **致命的欠陥：`sameRef: false`**（処理 347.2ms） | ディスク側 `import "effect"` が**別インスタンス化** |
| `core-engine.ts` / **`bun compile --no-aot`** | **0.19s** | 132 MB | 1.98s (初回) | **成功** (処理 65.5ms) | 50 倍速いビルドだが 132 MB |
| `mcp-bridge.ts` / **`bun compile` (AoT)** | 0.64s | 52.8 MB (`50M`) | — | N/A | 警告ゼロ |
| `mcp-bridge.ts` / **`bun compile --trim`** | **0.56s** | **25.2 MB** (`24M`) | **0.13s** | N/A | **27.4 MB 削減（`--no-aot` 131M 比 -81%）** |
| `mcp-bridge.ts` / **`bun compile --no-aot`** | 0.16s | 131 MB | — | N/A | ランタイム丸ごと同梱 |

### 1.3 実機ログから判明した 3 つの致命的制約（エンジン本体に AoT を使うべきでない理由）

1. **Effect v4 自身が `--trim` をブロックする**（`bun check --aot --explain=trim src/core-engine.ts` 実測）：
   ```text
   trim  kept APIs your code doesn't call:
         the program calls eval() or new Function()
           node_modules/effect/dist/Redactable.js:110:39
         the program calls import() or require() with a dynamic path
           node_modules/effect/dist/internal/effect.js:328:32
           src/core-engine.ts:27:30
   ```
   これにより `Bun.ModuleGraph`, `Bun.build`, `Bun.plugin`, `Bun.serve`, `bun:ffi` 等まで強制保持され、1.9 MB しか削れない。

2. **Effect v4 の多相 `dual` / `pipe` が AoT 型特化を壊す**（`bun check --aot --explain=text` 実測）：
   ```text
   note: The compiler can't tell what kind of value this is
      at node_modules/effect/dist/Function.js:97:20
   slow: This read does a slow lookup on every iteration of a loop
      at src/pure-kernel.ts:99:23
   ```
   `SourceLinesOfPackages 189,968`・`FunctionsLowered 16,622` を 9〜10 秒かけて AoT コンパイルしても、Effect コア経路が動的フォールバックになる。しかも `fcktory` 本体は長期常駐デーモンであり、起動 150ms の短縮は運用上無価値。

3. **`--aot-allow-code-from-disk` の `effect` 二重インスタンス問題**（`aot-dual-check.ts` 実測）：
   ```json
   // JIT (bun run):
   {"isEffect":true,"sameRef":true}
   // AoT (--aot-allow-code-from-disk):
   {"isEffect":true,"sameRef":false}
   ```
   カスタムパイプライン定義 `.ts` が `import { Schema, Effect } from "effect"` を行うと、バイナリ内の事前バンドル `effect` とは**別の `effect` モジュールがディスクから再ロード**され、起動時間も 347ms へ悪化（JIT は 117ms）。`Context.Service` / `Layer` / `FiberRef` の同一性事故を招くため、エンジン本体での採用は明確に NG。

4. **採用すべき唯一の適所**：`bwrap` 内（AI Box / Hook）へ置くゼロ依存の軽量バイナリ（MCP stdio ブリッジ、Hook 判定ラッパー等）に **`bun compile --trim`** を適用すると、**0.56 秒ビルド・25.2 MB 単体バイナリ**で `node_modules` 非依存配置ができ非常に有用。

---

## 2. 論点 a-2：`fcktory` 自身の `lint / fmt / typecheck`（Bun 内蔵 vs Vite Plus `vp check`）

### 2.1 型検査・型付き Lint の精度検証（Effect v4 全モジュール ＋ `effect-machine` ＋ `@types/bun`）

2 種類のテストベッドを作成し、`tsc 7.1.2`（基準）、`bun check`、`bun lint --type-aware`、`vp check`（`tsrs 7.1.0-rc.5` + `oxlint 1.98.0`）を同一条件で実測した。

#### A. 意図的エラー注入プローブ（`probe-errors/cases.ts`：6 型エラー + 5 型付き Lint 警告）
1. `Brand` 取り違え（`RunId` → `TreeSha`）：`TS2345`
2. Effect `Context.Service` 未提供（`Effect<string, never, MyStore>` → `Effect.runPromise`）：`TS2379`
3. `Match.exhaustive` 網羅漏れ（`"c"` 欠落）：`TS2345`
4. `@typeonce/effect-machine` イベント引数型不一致（`by: "not-a-number"`）：`TS2322`
5. `bun:sqlite` `db.query<Row, [string, number]>` の引数順ミス：`TS2345`
6. `if (doAsync())` の Promise 真偽判定：`TS2801`
7. Lint 警告 5 件：`no-unused-vars`, `unicorn/no-unnecessary-await`, `no-floating-promises`, `await-thenable`, `no-base-to-string`（`String(Redacted.make("token"))`）

#### B. Effect v4 フル機能正常系プローブ（`probe-effect-full/effect-full.ts`）
`effect/ai`（`McpServer.registerToolSource`）, `effect/cli`（`Command.make`）, `effect/http-api`（`HttpApi` / `HttpApiGroup` / `HttpApiEndpoint`）, `effect/testing`（`TestClock`）, `PartitionedSemaphore`, `Schema.brand` を網羅。

#### 実測比較表

| 評価項目 | `tsc 7.1.2` | `bun check` + `bun lint --type-aware` + `bun fmt` (`1.4.6-canary.1`) | `vp check` (`vite-plus@1.11.0`: `tsrs 7.1.0-rc.5` + `oxlint 1.98.0` + `oxfmt 0.83.0`) |
|---|---|---|---|
| **6 種の Effect/`effect-machine`/`bun:sqlite` 型エラー検出** | **6 / 6 一致** | **6 / 6 完全一致**（`bun check` および `bun lint --type-aware` 双方） | **6 / 6 完全一致**（`tsrs` が `TS2345`/`TS2379`/`TS2322`/`TS2801` を完全再現） |
| **5 種の型付き Lint 警告検出** | — | **5 / 5 完全一致** | **5 / 5 完全一致** |
| **Effect v4 フル機能正常系（偽陽性チェック）** | 0 errors (1.94s) | `bun check` 0 errors (**169ms**, 642 files) | `vp check --no-fmt` 0 errors / 0 warnings (**1.4s** / total 2.22s) |
| **基本 5 ファイル (`src/`) 実行時間** | 1.73s | `check` **0.40〜0.78s** / `lint --type-aware` **0.97〜2.44s** / `fmt` **0.63s** | `vp check`（fmt + lint + typecheck 一括）**1.7〜3.1s** |
| **組み込みルール数 / プラグイン** | — | **1,048 ルール**（`bun/*`, `bun:test/*`, `eslint/no-restricted-syntax` 含む）＋ `--plugin` 対応 | **926 ルール**＋ `jsPlugins`（ESLint v9 互換）公式対応 |
| **安定性・配布チャネル** | 安定版 | ⚠️ **`bun lint` は未発売 `1.4.6-canary.1` 限定**（安定版 `1.4.5` では `Script not found "lint"`） | ✅ **安定版**（`vite-plus@1.11.0` / `vp v1.8.0`） |
| **エディタ LSP 統合** | あり | ❌ **`bun fmt --help --all` 明記: `--lsp Not supported`**（`bun lint` も非対応） | ✅ **Oxlint / Oxfmt / Vite+ 公式 LSP 対応** |
| **設定ファイル・OWNER 他リポ統一性** | `tsconfig.json` | `bunfig.toml`（別管理が必要） | ✅ **`vite.config.ts` 1 本で lint / fmt / typecheck / test / git staged を統合** |

### 2.2 判定と運用上の落とし穴（実機で発見）
- **実機で見つけた重大な落とし穴**：持ち主の Mac では `bun` が `$HOME/.vite-plus/bin/bun -> vp` シム経由になっているため、`package.json` に canary の `packageManager` を明記しないディレクトリでは **`vp` シムが安定版 `bun 1.4.5` を自動選択し、`bun lint --no-script` が `error: Script not found "lint"` で失敗する**。
- **`tsrs 7.1.0-rc.5` の懸念は完全に払拭された**：Effect v4 + `@typeonce/effect-machine` + `@types/bun` に対する `tsrs` の型検査は `tsc 7.1.2` と **100% 乖離ゼロ** だった。
- **推奨**：`fcktory` 自身の CI・Git hooks・エディタ・パイプライン標準プリセットすべてを **`vp check`（`vite.config.ts` に `lint.options: { typeAware: true, typeCheck: true }`）で統一**するのが後悔しない最善手。ローカル開発で 200ms 台の超高速型検査を回したいときだけ `bun check --no-script` を補助コマンドとして叩ける。

---

## 3. 論点 b：テストランナー選定（`bun test` vs `vitest` / `vp test` vs 二刀流）

### 3.1 パッケージ内部コード精査（一次ソース確認結果）
1. **`@tanstack/oracles@0.0.7`**:
   - `src/oracle-property.ts:305-306, 2932`: `import * as vitestApi from 'vitest'` / `import { describe, expect, it, vi } from 'vitest'` / `vitestApi.getCurrentSuite()`。
   - `oracle-gaps/check.mjs:704, 792, 1069`: `requireTarget.resolve('vitest/node')`, `import { mergeConfig } from 'vitest/config'`, `vite` を直接駆動。
   - `oracle-gaps/child-schemata.cjs:4, 22`: `node:module` の `register()` で ESM Loader Hook (`child-schemata-loader.mjs`) を注入。
   - `oracle-gaps/evidence.mjs:123`: 永続キャッシュに `node:sqlite` を使用（なお実機確認で Node 26.15.1・Bun 1.4.6-canary.1 ともに `node:sqlite` は利用可能）。
2. **`@mizchi/mutator@0.5.9`**:
   - **`@mizchi/mutator-vitest/src/runtime.ts:1, 34-38`**:
     ```ts
     import { createRequire, findPackageJSON } from 'node:module';
     ...
     for (const setup of ['vite-plus/test', 'vitest'] as const) {
       const manifest = findPackageJSON(setup === 'vite-plus/test' ? 'vite-plus' : 'vitest', parent);
     ```
     **`vite-plus/test` を第一優先でネイティブサポート**する一方、Node 22.8+/24+ 専用 API の **`node:module#findPackageJSON` にハード依存**。
   - **`@mizchi/mutator-bun/src/preload.js` & `session.ts`**（`experimental` 扱い）:
     - Bun にプログラマティック Runner API が無いため、**ミュータントごとに `bun test --isolate --preload preload.js --reporter=junit` を別プロセス起動**。
     - Bun フックがテストコンテキストを受け取らないため、`test.concurrent` 併用時は `overlap = true` となりファイル単位の粗い帰属へフォールバック。
     - JUnit XML＋正規表現 `--test-name-pattern` でテストを絞り込み、制御文字欠落や `--bail` 誤停止時はファイル全体再実行にフォールバック。

### 3.2 実機マトリクス検証結果（全パターン実測）

| 検証パターン | 実行コマンド | 結果 | 実測詳細 |
|---|---|---|---|
| **Vitest (Node / `vp test`) → 純粋コア + `@tanstack/oracles`** | `vp test run` | ✅ **完全動作** | `vp test` は Node `v26.15.1` で実行。2 files / 8 tests 全 pass |
| **Vitest (Node / `vp test`) → `bun:sqlite` / `Bun.spawn`** | `vitest run tests/vitest-on-bun/` | ❌ **不可** | `Error: Cannot find package 'bun:sqlite'` |
| **`mutator --runner vitest` (Node) ＋ `vite.config.ts` (`vite-plus`)** | `mutator --runner vitest --config vite.config.ts --include src/tiny-pure.ts` | ✅ **完全動作** | `vite-plus/test` 自動検出。12 mutants (10 Killed / 2 Survived, 12.0s)。`--typecheck`（TS 7.1.2）並列動作も確認 |
| **`oracle-gaps` (Node) ＋ `vite.config.ts` (`vite-plus`)** | `oracle-gaps --package . --config vite.config.ts --source src/tiny-pure.ts` | ✅ **完全動作** | 9 mutants (7 killed / 2 gaps, 5.4s)。`pure-kernel.ts` 90 mutants も 11.4s で完走 |
| **`bun --bun vitest run` → 純粋 + oracle + `bun:sqlite` + `Bun.spawn`** | `bun --bun vitest run --config vitest.all.config.ts` | ✅ **動作** | 3 files / 10 tests 全 pass (1.24s, forks & threads 両対応) |
| **`bun --bun oracle-gaps` → `pure-kernel.ts`** | `bun --bun oracle-gaps --package . --config vitest.pure.config.ts ...` | ✅ **動作** | 90 mutants (2 killed / 3 gaps, 10.4s) で Node と同一結果 |
| **`bun --bun mutator --runner vitest` → ALL** | `bun --bun mutator --runner vitest --config vitest.all.config.ts ...` | ❌ **即クラッシュ** | **`SyntaxError: Export named 'findPackageJSON' not found in module 'node:module'`**（Bun 1.4.6-canary.1 未実装） |
| **`bun test` → `bun:sqlite` + `Bun.spawn` + 純粋コア** | `bun test tests/bun-io/ tests/bun-pure/` | ✅ **完全動作** | 5 tests 全 pass (1.0s) |
| **`bun test` → `@tanstack/oracles` (`oracleProperty`)** | `bun test tests/pure/kernel.oracle.test.ts` | ⚠️ **部分動作** | テスト本体＆失敗時の `OracleViolation`・縮小は Bun の vitest シムで動くが、**`oracle-gaps` / `oracle-replay` は `vitest` 必須で `bun test` 単独不可** |
| **`mutator --runner bun` → `src/bun-store.ts` (`bun:sqlite` + `Bun.spawnSync`)** | `mutator --runner bun --include src/bun-store.ts --mutants-per-line 1` | ✅ **動作（実験的）** | 17 mutants 実行、Killed 13 / Survived 4（4.1s）。`PRAGMA journal_mode = WAL;` や `PRAGMA synchronous = FULL;` の変異も正確に kill |

### 3.3 最終判定：なぜ「パッケージ分割ハイブリッド」が一番後悔しないベスト構成か
1. **案 1（Vitest 完全統一）の却下理由**：`vp test` は Node 固定で `bun:sqlite` を叩けず、`bun --bun` 経路は **`@mizchi/mutator-vitest` が `node:module#findPackageJSON` 欠如で即死**し、`@typeonce/effect-machine-devtools`（Node `>=22.22`）とも噛み合わない。
2. **案 2（`bun test` 完全統一）の却下理由**：`@tanstack/oracles` の核心である `oracle-gaps` が `vitest/node` 依存であり、`mutator-bun` もプロセス毎再起動・`test.concurrent` 非対応等の実験的制約が残る。
3. **案 3（モノレポ境界による二刀流ハイブリッド）が圧倒的に筋が良い理由**：
   - **`packages/core`**（`GraphIR` / `doctor` / `Decider` / `effect-machine` / `reduceRun` / `McpServer` 契約 ＝ 工場ロジックの約 8 割）：**`vp test`（Node + Vitest 5）＋ `@mizchi/mutator`（`vite-plus/test` 安定版）＋ `@tanstack/oracles`（`oracle-gaps` 含む）＋ `effect-machine-devtools`**。
   - **`packages/bun-io`**（`bun:sqlite` / `@effect/sql-sqlite-bun` / `Bun.spawn` / `Bun.serve` ＝ 薄い I/O 層約 2 割）：**`bun test`**（重要箇所のみ `mutator --runner bun` をスポット適用可能）。
   - **設定二重化の回避と副次効果**：`vite.config.ts` の `test.include: ["packages/core/**/*.test.ts"]` と `bunfig.toml` の `[test] root = "packages/bun-io"` でファイル空間も型空間（`vitest` vs `bun:test`）も完全に分離され二重管理感がない。さらに **「純粋コア層が誤って `bun:sqlite` / `Bun.*` に依存したら `vp test`（Node）が即座に赤になって建築境界を守ってくれる」** という強力なアーキテクチャ・ガードレールが手に入る。

---

## 4. 論点 e 補足：2026 年 12 月現在、`ast-grep`（`0.51.4` / `jssg`）以上に良いツールはあるか？

持ち主の用途は **①「コメントアウトされたコード・不要コメントの安全除去（ライセンス・`@ts-expect-error`・`oxlint-disable`・JSDoc 保護）」** と **②「プロジェクト固有の禁止構文パターン検査・自動修正」** の 2 つ。Vite+（`vp`）標準プリセットとの組み合わせを前提に比較・実機検証した。

### 4.1 ツール比較表（2026-12 実測・最新調査）

| ツール / 手法 | バージョン (2026-12) | ① コメントアウトコード安全除去 | ② 禁止構文検査＆自動修正 | `vp` 標準プリセットとの相性 |
|---|---|---|---|---|
| **`vp lint` (`oxlint` 組み込み ＋ `jsPlugins`)** | `oxlint@1.98.0` (`vp` 同梱) | △〜○（`sourceCode.getAllComments()` が実働。単体でも書けるが連続行コメントの再パース除去は専用スクリプトの方が明快） | **◎ 最強**（`no-restricted-imports/properties/globals/types` ＋ ESLint v9 互換 `jsPlugins` で AST 検査＆`fixer` 自動修正。実測 **720ms**） | **◎ 追加バイナリゼロ**（`vite.config.ts` 統合・同一プラグインが `bun lint --plugin` でも動作） |
| **`oxc-parser` ＋ `magic-string` 専用衛生スクリプト** | `oxc-parser@0.163.0` | **◎ 圧倒的最強**（コメント本文を `async function __probe__() { ... }` で TS 再パースし、**AST 文として構文成立するものだけ除去**。実測 **30ms・誤爆ゼロ**） | △（手書き AST 走査が必要。②は Oxlint に任せるべき） | **◎ Oxc 同一パーサ**（Vite+ とパーサ挙動完全一致、約 60 行で完結） |
| **`@ast-grep/cli` (`sg`) / `jssg`** | `0.51.4` | **△ 脆い**（Tree-sitter はコメントを不透明テキスト扱い→正規表現フィルタ頼みで日英説明文の誤削除や見逃しが起きやすい） | ○（YAML パターンは書きやすいが、JS/TS 向けは Oxlint と AST パースが二重化） | △（別バイナリ追加・設定別管理。**非 JS/TS ポリグロット用途では依然トップ**） |
| **`Biome` GritQL プラグイン** | `@biomejs/biome@2.6.11` | △（同上、コメント内容の TS 再パース不可） | ○（`.grit` クエリは簡潔だが Biome 採用リポ専用） | ❌ **`vp`（Oxlint/Oxfmt）とツールチェーンが全面衝突** |
| **`GritQL` 単体 (`@getgrit/cli`)** | `0.1.0-alpha.1743007075` | △ | △（2025 年春以降 alpha のまま停滞、Biome 側へ吸収） | ❌ **不採用** |
| **`ts-morph`** | — | ○（TS AST 取得可だが遅い） | ○（型情報付き可だが数秒〜十数秒と重い） | ❌（型付き禁止構文は `vp lint --type-aware` で代替済み） |

### 4.2 実機検証エビデンス（`probe-hygiene/`）
1. **`oxlint` `jsPlugins`（`vp lint`）**：`fcktory-plugin.mjs` で `CallExpression`（禁止構文）と `context.sourceCode.getAllComments()` の両方を実装し、`vp lint sample.ts` で **720ms・エラー/警告と正確なソーススパン出力を確認**（同じプラグインを `bun lint --plugin` に渡しても 100% 同一動作）。
2. **`oxc-parser` ＋ `magic-string`（`strip-comments.ts`）**：
   - 入力：`SPDX-License-Identifier`、`Copyright`、JSDoc (`/** ... */`)、英語説明コメント、日本語説明コメント、`// const legacyDelay = ...; // if (...) return 5000;`（連続行コメントアウトコード）、`/* function oldBackoff(...) { ... } */`（ブロックコメントアウトコード）、`@ts-expect-error`、`oxlint-disable-next-line`、`/* @__PURE__ */`。
   - 実測結果（**30.18ms**）：保護対象 7 種を **100% 無傷で保持**し、コメントアウトされたコード 2 ブロックのみを正確に除去（直後に `vp fmt` を流せば空行も正規化される）。

### 4.3 最終推奨（論点 e）
- **Vite+ (`vp`) 標準プリセット（JS/TS プロジェクト）**：`@ast-grep/cli` を必須同梱から外し、
  1. **禁止構文パターン検査・自動修正** → **`vp lint`（組み込みルール ＋ `jsPlugins`）**（`vite.config.ts` 一元管理）
  2. **コメントアウトコード安全除去** → **`fcktory` 組み込みの `oxc-parser` ＋ `magic-string` 決定論衛生ステップ**（再パース AST 判定＋ディレクティブ完全保護＋直後に `vp fmt` で空行整形）
  の **Oxc ネイティブ 2 段構成**を標準とするのが、依存最小・速度最速・誤爆最小のベスト解。
- **`ast-grep`（`0.51.4` / `jssg`）の位置づけ**：Go / Rust / Python / SQL / YAML 等の非 JS/TS リポや大規模言語横断リファクタを扱う際の**オプションレシピ**として残す。

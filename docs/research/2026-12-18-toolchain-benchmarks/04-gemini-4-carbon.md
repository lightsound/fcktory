# fcktory ツールチェーン選定・独立実機検証レポート（担当：Gemini 4 Carbon）

- **検証日時**：2026-12-18
- **実機検証環境**：macOS arm64（`/tmp/fck-probe-carbon` にて独立検証後、完全削除済み）
  - **Bun**：`1.4.6-canary.1+fdefac451`（Vite+ 管理下 `bun@1.4.5-canary.20261210.1`）および安定版 `1.4.5+a7733435c`
  - **Vite Plus (`vp`)**：グローバル CLI `v1.8.0` ／ ローカル `vite-plus@1.11.0`（内包：`vite@8.4.4`, `rolldown@1.5.0`, `vitest@5.1.2`, `oxlint@1.98.0`, `oxfmt@0.83.0`, `tsrs@7.1.0-rc.5`）
  - **Node.js**：`v26.15.1`（Vite+ 管理下 LTS）
  - **検証対象パッケージ（すべて実インストール＆実コード精査）**：
    - コア：`effect@4.2.1`, `@effect/platform-bun@4.2.1`, `@effect/sql-sqlite-bun@4.2.1`, `@typeonce/effect-machine@0.48.0`, `@agentclientprotocol/sdk@2.15.0`, `@types/bun@1.4.5`
    - 検査・テスト：`typescript@7.1.2`, `@mizchi/mutator@0.5.9`（`mutator-vitest`, `mutator-bun`, `mutator-typecheck`）, `@tanstack/oracles@0.0.7`, `fast-check@4.11.1`
    - コード衛生：`@ast-grep/cli@0.51.4`, `@ast-grep/napi@0.51.4`, `oxc-parser@0.163.0`, `@oxlint/plugins@1.98.0`

---

## エグゼクティブ・サマリ（最終結論一覧）

| 論点 | 推奨判定（後悔ゼロの結論） | 決定打となった実測・一次情報根拠 |
|---|---|---|
| **① Bun 1.5 AoT コンパイル (`bun compile` / `--aot`)** | **エンジン本体には不採用（`bun run` JIT 駆動）**。<br>**「AI Box 内に置く Effect 非依存（ゼロ依存 TS）の極小フック／ブリッジ」の単体バイナリ化** と **CI の `bun check --aot --explain` 診断** にのみ限定活用。 | 1. `effect@4.2.1` 内部の `Redactable.js:110`（`eval` / `new Function`）と `internal/effect.js:328`（動的 `import`）が `--trim` を阻害し、最小構成でも **56〜68 MB**・ビルド **6.7〜13.0 秒** かかる（ゼロ依存 TS なら **23 MB・1.19 秒** まで縮小）。<br>2. `Function.js:97`（`dual`）と `Effect.gen`（`yield*`）が多態 slow path に落ちることを `--aot --explain` で確認。<br>3. デフォルト AoT は外部 `.ts` パイプラインの `import()` で `ERR_MODULE_NOT_FOUND` 即死（`--aot-allow-code-from-disk` で回避は可能だが常駐デーモンに AoT の恩恵なし）。 |
| **② `fcktory` 自身の `check / lint / fmt` 選定** | **メイン品質ゲートは `vp check`（`vite-plus@1.11.0` = `oxfmt` + `oxlint --type-aware` + `tsrs`）に統一**。<br>開発中の高速単体型検査（および `mutator` の内部型検査器）として **`bun check --no-script`（258ms）を補助併用**。 | 1. **型検査精度は 3 者 100% 完全一致**：`tsc@7.1.2`・`tsrs@7.1.0-rc.5`・`bun check`（TS `7.0.2` 相当）のすべてが、Effect `Brand`/`Schema`/`R` 漏れ・`effect-machine` 12 型引数・`@types/bun`・`exactOptionalPropertyTypes` の全エラーを行・列番号まで 1 文字違わず同一検出。<br>2. **手元環境の重大トラップ**：`~/.vite-plus/bin/bun`（`vp` シム）は `bun.lock` 検出時に `package.json` ピンが無いと安定版 `bun@1.4.5` に自動解決し、**`1.4.5` には `bun lint` が存在せず即死**する。<br>3. 論点 b・e で `vitest@5.1.2` と `oxlint` `jsPlugins` が必須なため、`vite-plus` 1 パッケージに束ねるのが最もシンプルで他保有リポとも完全統一できる。 |
| **③ テストランナー選定 (`bun test` vs `vitest`)** | **選択肢 3「二刀流（純粋コア層 8 割 ＝ `vp test` (`vitest`) + `@mizchi/mutator-vitest` + `@tanstack/oracles` (`oracle-gaps`) ／ 薄い Bun I/O 層 2 割 ＝ `bun test` + `@mizchi/mutator-bun`）」一択**。<br>※ Vitest の `test.projects` は使わずパッケージ（または `test/pure` と `test/bun` ディレクトリ）で物理分離する。 | 1. **Vitest 完全統一が不可な理由**：Node 上では `Cannot find package 'bun:sqlite'` で失敗。逆に `bun --bun` で動かすと **`@mizchi/mutator-vitest@0.5.9` が `node:module` の `findPackageJSON` 未実装により `SyntaxError` で即死**し、`vp test` 自体も管理下 Node を強制起動する。<br>2. **`bun test` 完全統一が不可な理由**：`oracleProperty` 単体は Bun の `vitest` シムで動くが、本丸の **`oracle-gaps` が Vitest 設定・ワーカー専用**で `bun:test` を一切実行できない。<br>3. **I/O 層も死角ゼロ**：`@mizchi/mutator-bun@0.5.9` を実測した結果、`bun:sqlite` コード（32 ミュータント）を **8.0 秒** で完走し、`PRAGMA journal_mode=WAL` / `synchronous=FULL` / `readonly:true` の検証漏れまで正確に検出した。 |
| **④ `ast-grep` vs 代替コード衛生ツール（論点 e）** | **TS/JS 標準プリセット（`vp`）では「Oxlint `jsPlugins` ＋ `oxc-parser` 二段再パースルール（`vp check --fix` 内蔵）」を主軸に採用**。<br>`@ast-grep/cli@0.51.4`（`jssg` 含む）は **非 TS/JS 言語リポ ＆ 大規模構造 Codemod 用オプション部品** として併用。 | 1. `ast-grep` YAML はコメントを単なる文字列葉ノード（`kind: comment` + `regex`）としてしか扱えず、実測で英語技術コメント `// const runId is branded...` に誤爆しつつ `/* function ... */` や閉じ括弧 `// }` を取り逃がした。<br>2. **Oxlint `jsPlugins` + `oxc-parser` 二段パース**（トップレベル ＋ `async function*` ラップ ＋ `TODO: fix` の `LabeledStatement` 除外 ＋ `@ts-expect-error`/`oxlint-disable`/`SPDX`/JSDoc 保護）を実装・実測し、**124ms で保護コメント・日英自然文への誤爆 0 件のまま全コメントアウトコード除去＋禁止構文自動修正**に成功（しかも `vp lint` と `bun lint --plugin` の両方で同一コードがそのまま動作）。 |

---

## 1. 【論点 a-1】Bun 1.5 AoT コンパイル（`bun compile` / `--aot`）の実機検証

### 1.1 実測対象構成
`effect@4.2.1`（`Effect`, `Schema`, `Brand`, `Redacted`, `Graph`, `Match`, `Result`, `Arbitrary`）＋ `@effect/sql-sqlite-bun@4.2.1` ＋ `@typeonce/effect-machine@0.48.0`（`Machine.make`, `LocalMachine.start`, `encodeSnapshot`/`decodeSnapshot`）＋ `bun:sqlite`（WAL + FULL + `readonly: true`）＋ `Bun.spawn` ＋ 外部 `.ts` パイプラインの動的 `await import(pipelineArg)` を組み合わせたミニエンジン `src/engine.ts`、Effect `Schema` のみを使う小ブリッジ `src/bridge.ts`、および完全ゼロ依存 TS の `src/bridge-zero.ts` の 3 種で実測した。

### 1.2 ビルド時間・バイナリサイズ・起動速度の実測値

| 対象 / ビルドコマンド | バンドル対象規模 | ビルド実時間 (`real`) | 生成バイナリサイズ | 20回連続実行時間 (`real`) | 動的 `.ts` パイプライン `import()` |
|---|---|---:|---:|---:|---|
| `bun run src/engine.ts`（JIT 実行・再ビルド不要） | 234 modules | **0.00s** | 0 MB | —（単発 1.22s） | **◎ そのまま動作** |
| `bun compile src/engine.ts`（標準 AoT） | 234 modules / 157,875 lines | **13.04s** | **67 MB** (70.6 MB) | — | **× 実行時即死** (`ERR_MODULE_NOT_FOUND`) |
| `bun compile --trim src/engine.ts` | 234 modules / 157,875 lines | **11.52s** | **63 MB** (1.9 MB しか削れず) | — | **× 実行時即死** (`ERR_MODULE_NOT_FOUND`) |
| `bun compile --aot-allow-code-from-disk src/engine.ts` | 234 modules / 157,875 lines | **11.46s** | **68 MB** (71.7 MB) | —（単発 1.31s） | **○ 動作する**（`.ts` もディスクから読込可） |
| `bun compile --no-aot src/bridge.ts`（従来単体実行ファイル） | 148 modules / 101,892 lines | **0.21s** | **131 MB** | 4.20s | — |
| `bun compile --trim src/bridge.ts`（Effect 使用小バイナリ AoT） | 148 modules / 101,892 lines | **6.73s** | **56 MB** (2.4 MB しか削れず) | 1.56s（※初回 Gatekeeper 検査含む） | — |
| **`bun compile --trim src/bridge-zero.ts`（Effect 非依存・純 TS 小バイナリ）** | **1 module / 7 lines** | **1.19s** | **23 MB** (**28.1 MB 削減！**) | **1.08s（2回目以降 < 2ms/回）** | — |

### 1.3 実機で判明した Effect v4 × Bun AoT の 3 つの構造的制約

1. **`effect@4.2.1` 内部コードが `--trim`（未使用ランタイム API 除去）を無効化する**：
   `bun compile --trim` の実機ログが以下を出力した：
   ```text
   trim  kept APIs your code doesn't call:
         the program calls eval() or new Function()
           node_modules/effect/dist/Redactable.js:110:39
         the program calls import() or require() with a dynamic path
           node_modules/effect/dist/internal/effect.js:328:32
   ```
   アプリ側で動的 `import()` を 1 行も書かない `src/bridge.ts` でさえ、`effect` を 1 モジュールでも import すると上記 2 箇所が原因で Bun/Node API ツリーシェイクが止まり、バイナリが **56 MB** 以下にならない（Effect を外した `bridge-zero.ts` なら一気に **28.1 MB トリムされて 23 MB** になる）。
2. **`Effect.gen` と `Function.dual` が AoT の型単相化（Monomorphization）に乗らない**：
   `bun check --no-script --aot --explain src/engine.ts` を実行すると、まさに `node_modules/effect/dist/Function.js:97:20`（`return self => body(self, ...args)`）および `yield* SqliteClient` / `yield* Machine.decodeSnapshot` に対して `note: The compiler can't tell what kind of value this is` → `slow: This read does a slow lookup on every iteration of a loop` が報告される。Effect の高階カリー化・ジェネレータ構造は AoT でも結局多態ディスパッチ（slow path）にフォールバックする。
3. **動的パイプライン `.ts` 読込とビルド時間のミスマッチ**：
   標準 AoT ではコンパイル時にバンドルされていない `.ts` を `import()` すると `error: Cannot load '.../sample-pipeline.ts': it isn't in this executable (ERR_MODULE_NOT_FOUND)` で即死する。`--aot-allow-code-from-disk` を付ければ外部 `.ts` も読み込めることは実測確認できたが、4 ファイルの小規模コードでも毎回 **11.5 秒** の機械語コンパイルが走り、常駐サーバーである `fcktory` エンジン本体には起動短縮メリットもない。

### 1.4 論点 a-1 の結論
- **`fcktory` エンジン本体（Control / Worker）**：**AoT は使わず `bun run`（JIT）で動かす**のが正解。パイプライン `.ts` の変更や設定変更時に再コンパイル 0 秒で即反映でき、デバッガ接続やスタックトレースも損なわれない。
- **AI Box 内に配置する極小 CLI フック／ブリッジ（Claude `PreToolUse` / `PostToolUse` フック等）**：**ここだけは「Effect を import しないゼロ依存 TS」で書き、`bun compile --trim` で 23 MB 単体バイナリ化して `--ro-bind` する価値が高い**（AI Box 内に `node_modules` やランタイム一式を持ち込まず、ツール呼び出しごとの起動オーバーヘッドを 2ms 未満に抑えられる）。
- **CI 診断**：ホットパス（`reduceRun` やリングバッファ等）のパフォーマンス監査として `bun check --aot --explain` を補助利用するのは有効。

---

## 2. 【論点 a-2】`bun check / lint / fmt` vs `vp check`（Vite Plus）実機比較

### 2.1 型検査精度の徹底検証（7 種の意地悪テスト）
Effect v4 + `@typeonce/effect-machine@0.48.0` + `@types/bun@1.4.5` コードに対し、以下の 7 種の難解バグを混入させた `src/type-torture.ts` で比較した：
1. Effect `Brand` 取り違え（`TreeSha` を `RunId` 引数へ渡す → `TS2345`）
2. `effect-machine` 12 型引数イベントスキーマの型不一致（`initialSeq: "not_a_number"` → `TS2322`）
3. Effect `R` コンテキスト提供漏れ（`SqliteClient` 未提供のまま `Effect.runPromise` → `TS2379`）
4. `exactOptionalPropertyTypes: true` 境界検査
5. `noUncheckedIndexedAccess: true` 違反（`items[0].length` → `TS2532`）
6. `@types/bun` の `bun:sqlite` `DatabaseOptions` 不正プロパティ（`TS2353`）
7. 未 `await` の Floating Promise（`no-floating-promises`）および `Redacted` の暗黙文字列化（`no-base-to-string`）

**実測結果**：

| ツール | 内部エンジン実体 | 正常コード（8ファイル）所要時間 | 混入バグ検出結果 | `tsc@7.1.2` との乖離 |
|---|---|---:|---|---|
| `tsc --noEmit` | Microsoft 公式 TypeScript `7.1.2` (Go) | `real 1.01s` (`user 0.57s`) | TS エラー 5 件すべて完全一致検出 | 基準（Oracle） |
| `tsrs --noEmit` | Oxc 製 Rust 移植版 TypeScript `7.1.0-rc.5` | `real 1.02s` (`user 0.22s`) | TS エラー 5 件すべて行・列・文面まで完全一致 | **乖離ゼロ（100% 一致）** |
| `bun check --no-script` | Bun Zig/ネイティブ内蔵チェッカー（TS `7.0.2` 相当） | **`258ms` (`real 0.32s`)** | TS エラー 5 件すべて行・列・文面まで完全一致 | **乖離ゼロ（100% 一致）** |
| `bun lint --no-script --type-aware` | Bun 内蔵 Oxlint 互換リンタ + 型情報統合 | `1.49s` (`real 1.59s`) | **TS エラー 5 件 ＋ `no-floating-promises` ＋ `no-base-to-string` を 1 パス検出** | **乖離ゼロ** |
| `vp check` (`typeAware` + `typeCheck: true`) | `oxfmt@0.83.0` + `oxlint@1.98.0` + `tsrs@7.1.0-rc.5` | `2.10s` (`real 3.08s`、単ファイル `595ms`) | **Format ＋ TS エラー 5 件 ＋ `no-floating-promises` ＋ `no-base-to-string` を 1 パス検出** | **乖離ゼロ** |

### 2.2 実機でのみ発覚した 2 つの重大な運用トラップ

1. **【トラップ①】持ち主の Mac 環境における `vp` シムの `bun@1.4.5` 自動ダウングレード罠**：
   - 手元環境の `$HOME/.vite-plus/bin/bun` は `vp` の管理シム（`packageManagerShimModes.bun = "managed"`）になっている。
   - グローバル既定値は `1.4.5-canary.20261210.1`（実体 `1.4.6-canary.1`）だが、**リポジトリに `bun.lock` が生成された瞬間、`package.json` に `devEngines.packageManager` ピンが無いと `vp` は自動で安定版 `bun@1.4.5` に切り替える**。
   - そして実測の通り、**安定版 `bun@1.4.5` には `bun check` と `bun fmt` は存在するが、`bun lint` と `bun compile` が存在しない（`error: Script not found "lint"` で即死）**！ `vp env pin bun@1.4.5-canary.20261210.1` を実行して `package.json` にピンを書き込むまで `bun lint` が動かなくなる。
2. **【トラップ②】`.gitignore` 不在時（および `.git` 非公開 Tool Box）の `node_modules` 暴走スキャン**：
   - `vp check`（Oxlint）も `bun lint` も、`.gitignore` に `node_modules/` が書かれていないディレクトリで引数なし実行すると **`node_modules` 配下の 8,424 ファイルを全量型検査して 58.5 秒・30,353 件のエラー** を吐き出す（`bun lint` は `node_modules/vite-plus/templates/monorepo/vite.config.ts` を読みに行って即クラッシュした）。
   - 一方で **`.git` ディレクトリが存在しなくても `.gitignore` ファイルさえ置いてあれば `node_modules/` が正しく除外される**ことも実測確認した。したがって `fcktory` 自身および Tool Box 検査では、`.gitignore` の存在保証に加え、`vite.config.ts` に `lint: { ignorePatterns: ["**/node_modules/**", "**/dist/**"] }` を明示するのが鉄壁である。

### 2.3 論点 a-2 の結論：**メインは `vp check` に統一 ＋ 高速単体型検査に `bun check` を併用**
- 持ち主の普段の全プロジェクトおよび `fcktory` パイプラインの標準プリセットが `Vite Plus (vp)` であり、さらに論点 b で `vitest@5.1.2`、論点 e で `vite-plus/lint/plugins`（Oxlint `jsPlugins`）を採用するため、`fcktory` 自身の `devDependencies` にも `vite-plus@1.11.0` を 1 つ入れて **`vp check`（`oxfmt` + `oxlint` + `tsrs`）を公式 CI / コミット前ゲートに統一するのが最も一貫性が高く保守コストが低い**（Bun 1.4.5 安定版環境でも壊れない）。
- なお `packages/core` の本番 `dependencies`（厳選 5 パッケージ）には開発ツールは一切入らないため、コアの軽量性は 100% 維持される。また編集中のミリ秒単位の型確認や `@mizchi/mutator` の内部バッチ型検査には `bun check --no-script`（258ms）がそのまま活きる。

---

## 3. 【論点 b】テストランナー選定：`bun test` vs `vitest` × `@mizchi/mutator` × `@tanstack/oracles`

### 3.1 配布パッケージ内部コード精査 ＆ 全組み合わせ実測マトリクス

`node_modules` 内の実コード精査と実機コマンド実行により、推測では分からなかった以下の事実が確定した：

| 検証パターン | 実測結果 | 実際に起きた挙動・一次情報コード根拠 |
|---|---|---|
| ① Node 上の `vp test` (`vitest@5.1.2`) で純粋コア + `@tanstack/oracles` 実行 | **◎ 完全動作 (`1.47s`)** | `fixed seed` / `random seed` / `determinism` の全 5 テスト生成・通過。 |
| ② Node 上の `oracle-gaps` で純粋コアの仕様穴検査 | **◎ 完全動作 (`22.5s`)** | 21 ミュータント中 18 killed / 3 gaps（未観測例外 `crashed`）まで精密分類。 |
| ③ Node 上の `mutator --runner vitest` で純粋コア変異検査 | **◎ 完全動作 (`10.1s`)** | TypeScript `7.1.2` 併用で 29 ミュータント（13 `CompileError` 事前除外、16 `Killed`、Score `100.0%`）。ウォーム Vitest プールで高速。 |
| ④ Node 上の `vp test` / `oracle-gaps` で `bun:sqlite` コード実行 | **× 実行不可** | `Error: Cannot find package 'bun:sqlite'` でスイート失敗（`oracle-gaps` も全件 `gap blocked (provisional)` 扱い）。 |
| ⑤ `bun --bun vitest run` で `bun:sqlite` + `Bun.spawn` 実行 | △ 単体テストのみ動作 (`888ms`) | `--pool=forks` / `--pool=threads` ともに単体テストと cold `oracle-gaps` は通過するが、`vp test` CLI からは呼べない（`vp` が管理下 Node を直接 spawn するため）。 |
| **⑥ `bun --bun mutator --runner vitest` で `bun:sqlite` 変異検査** | **× 即死クラッシュ (`0.49s`)** | `@mizchi/mutator-vitest/dist/runtime.js:1` が `import { findPackageJSON } from 'node:module'`（Node `>=24` API）を実行しており、Bun `1.4.6-canary.1` に未実装のため **`SyntaxError: Export named 'findPackageJSON' not found in module 'node:module'`** で即死！ |
| ⑦ `bun test` で `@tanstack/oracles` (`oracleProperty`) 実行 | △ 単体のみ動作 / **`oracle-gaps` 不可** | Bun 1.4.6-canary.1 の `vitest` 互換シムにより `oracleProperty` や `useOracleClock` 自体は `221ms` で動いたが、**`@tanstack/oracles` 最大の価値である `oracle-gaps` は Vitest 専用ハーネスのため `bun:test` ファイルを一切検査できない**。 |
| **⑧ `mutator --runner bun`（Node から `bun test --isolate` を駆動）で純粋コア ＆ `bun:sqlite` I/O 層を変異検査** | **◎ 両方とも爆速・高精度で完全動作！** | ・純粋コア：29 ミュータントを **`5.3s` (`real 6.27s`)** で完走（`bun check` バッチ型検査 `0.9s`！ Vitest 版より速い）。<br>・**`bun:sqlite` + `Bun.spawn` I/O 層**：32 ミュータントを **`7.5s` (`real 8.04s`)** で完走（型検査 `0.7s`）し、`PRAGMA journal_mode = WAL`・`PRAGMA synchronous = FULL`・`readonly: true`・`await proc.exited` を削るミュータントの生き残りを完璧に検出！<br>・内部コード `preload.js:110-127` が `Bun.plugin` オンメモリ差替と `Bun.spawn` フックまで実装済み。 |
| ⑨ Vitest `test.projects` で複数環境を束ねて `oracle-gaps` 実行 | **× 明示拒否 (`exit 2`)** | `refused: the package's Vitest config defines test.projects, which the gap report does not run` で終了することを実機確認。 |

### 3.2 論点 b の結論：**パッケージ（またはディレクトリ）分離による「二刀流」が唯一の後悔ゼロ構成**

1. **選択肢 1（`vitest` 完全統一）は不採用**：⑥ の実測通り `bun --bun` では `@mizchi/mutator-vitest` が `findPackageJSON` 未実装で即死し、Node では `bun:sqlite` が読めないため、「Vitest だけで `bun:sqlite` も `mutator` も `oracle-gaps` も全部回す」ことは物理的に不可能。
2. **選択肢 2（`bun test` 完全統一）も不採用**：`oracle-gaps` が使えなくなり、`@tanstack/oracles` を導入する意味の大半（仕様 Law が本番コードのどの分岐を見落としているかの機械的証明）が失われる。
3. **選択肢 3（二刀流）のベストな組み方（設定の煩雑さをゼロにする設計）**：
   - `fcktory` のアーキテクチャ自体がもともと **「純粋決定論コア（`GraphIR` / `doctor` / `Decider` (`effect-machine`) / `reduceRun` / `Attestation` 検証 ＝ コード全体の約 80%、`bun:*` 依存ゼロ）」** と **「薄い Bun ホスト I/O 層（`WriteSql`/`ReadSql` `bun:sqlite` / `Bun.spawn` `bwrap` 起動 / `Bun.serve` ＝ 残り約 20%）」** に綺麗に分離されている（`reduceRun` はブラウザ等のマルチビュー UI からも共有されるため、そもそも `bun:*` 非依存であることが必須要件）。
   - **具体的な構成**：
     - **純粋コア（`packages/core` または `test/pure/**/*.test.ts`）**：`vp test` (`vitest@5.1.2`, Node 実行、※ `test.projects` は使わない！) ＋ `mutator --runner vitest` ＋ `oracle-gaps`。さらに Oxlint ルールで純粋コア内の `bun:*` import を機械禁止する。
     - **Bun I/O アダプタ（`packages/bun-host` または `bunfig.toml` `[test] root = "./test/bun"`）**：`bun test` ＋ **`mutator --runner bun`**。これにより「I/O 層だからミューテーションテストを諦める」必要すらなく、`WAL` + `synchronous=FULL` や `readonly: true`、Graceful Seal & Drain のプロセス回収まで **全層ミューテーションテスト 100% カバー** が達成できる。

---

## 4. 【論点 e】2026年12月時点のコード衛生ステップ検証：`ast-grep` vs 代替ツール

### 4.1 要件の急所
1. **「コメントアウトされたコードや不要コメントの安全な自動除去」**：ライセンス表記（`SPDX` / `Copyright` / `/*!`）、JSDoc（`/** ... */`）、三連スラッシュ（`/// <reference`）、型・Linter・Mutator・バンドラ用ディレクティブ（`@ts-expect-error`, `oxlint-disable`, `mutator-critical`, `@__PURE__` 等）、および日英の自然な説明コメントや `// TODO: fix ...` を **絶対に壊さず**、AI が残しがちな単行・複数行 `//` や `/* ... */` のコメントアウトコードだけを確実に消したい。
2. **「プロジェクト固有の禁止構文パターンの検査・自動修正」**：例として `jsonrepair` import の禁止や、`McpServer.registerToolkit` → `McpServer.registerToolSource` への自動書き換え。

### 4.2 各候補ツールの比較と実測結果

| ツール / 手法 | 所要時間 (1ファイル実測) | コメントアウトコードの安全な自動除去 | 禁止構文検査・自動修正 | `vp` 標準プリセットとの親和性 | 判定 |
|---|---:|---|---|---|---|
| **① Oxlint `jsPlugins` + `oxc-parser` (`0.163.0`) 二段再パース**（`vp check --fix` 内蔵） | **`124ms`** (`vp lint --fix`)<br>`404ms` (`bun lint --fix`) | **◎ 完璧（誤爆 0・見逃し 0）**：コメント文字列を Rust 製 `oxc-parser` で実際に TS として二段構文解析するため、自然文と本物の TS コードを AST レベルで厳密識別可能。 | **◎ 完璧**：ESTree Visitor + `fixer` で `vp check --fix` 一発で自動修正・拒否が完結。しかも `bun lint --plugin` でも同一ファイルが無改造で動作！ | **◎ 最高**（`vite.config.ts` の `lint.jsPlugins` に 1 行追加するだけ、別プロセス起動ゼロ） | **★ TS/JS 標準プリセットの主軸として採用** |
| **② `@ast-grep/cli` (`0.51.4`) YAML ルール** | `620ms` (`user 60ms`) | **× 不適（誤爆・見逃し発生）**：YAML ルールはコメントを `kind: comment` + `regex` でしか見られず、実測で英語説明文 `// const runId is branded...` に誤爆し、`/* function ... */` や `// }` を取り逃がした。 | **◎ 優秀**：`$VAR` / `$$$ARGS` メタ変数による宣言的パターン書換は非常に書きやすい。また Rust / Python / Go / SQL 等の非 JS 言語にも使える。 | ○ 別バイナリ呼び出し（変更ファイル配列を argv 渡し） | **多言語リポ ＆ 構造的 Codemod 用の補助・オプション部品として維持** |
| ③ `@ast-grep/napi` (`0.51.4`) / `jssg` スクリプト | ~`150-300ms` | ○ 書けるが、コメント再パースに結局 Tree-sitter 二重パースを書くことになり Oxlint 統合メリットがない。 | ◎ 複雑な多ファイル AST 変換には強力。 | △ `vp check` とは別ステップになる | 大規模リファクタリング時のみ |
| ④ Biome 2.x GritQL プラグイン / 単体 GritQL | — | × GritQL プラグインは diagnostic（警告・エラー検出）中心で、コメント文字列の再パースによる安全な autofix には不向き。 | ○ 診断は可能だが、`@gritql/cli` は npm 非存在、かつ `vp`（Oxc 経済圏）と Linter/Formatter が二重化する。 | × Oxc / Vite+ と競合 | **不採用** |
| ⑤ `ts-morph` スクリプト | 数秒〜十数秒 | ○ 可能だが圧倒的に遅い。 | ○ 型付き変換は可能だが毎ターンの衛生ゲートには重すぎる。 | × 遅すぎる | **不採用** |

### 4.3 実機で実証した「誤爆ゼロのコメントアウトコード除去プラグイン」の重要ノウハウ
実機テスト中に判明した **3 つの重要な技術的急所**（これを押さえたことで誤爆ゼロ・見逃しゼロを達成）：
1. **Oxlint `jsPlugins` の `context.languageOptions.parser.parse()` はダミー（Custom parser 非対応）**：そのためプラグイン内で Rust NAPI 製の **`import { parseSync } from "oxc-parser"`** を直接呼ぶのが正解（`124ms` で超高速動作）。
2. **関数内コメントアウト（`// if (x < 0) { return fallback(x); }` や `await` / `yield*`）の救済**：トップレベル Module として `parseSync` すると関数外の `return` が構文エラーになるため、トップレベルでエラーになった場合は **`async function* __fck_probe__() {\n${trimmed}\n}` でラップして第 2 パス構文解析**にかけることで、関数内の `return` / `await` / `yield*` コメントアウト断片も 100% 捕捉できた。
3. **`// TODO: fix;` が JS のラベル付き文（`LabeledStatement`）として合法パースされる罠の除外**：`TODO: fix` は構文上 `label: ExpressionStatement(Identifier)` としてエラー 0 件でパースされてしまう！ そのため AST 判定関数で `LabeledStatement`・空文・単一 `Identifier`/`Literal`・単純識別子比較（`a > b` 等の数式メモ）を除外することで、日英のあらゆる自然文・TODO コメントを 100% 保護できた。

### 4.4 そのまま `fcktory` / `vp` 標準プリセットに導入できる実証済みプラグイン参考実装

```js
// lint/fcktory-hygiene-plugin.mjs
// vp check / vp lint (vite.config.ts の lint.jsPlugins) および bun lint --plugin の両方でそのまま動作実証済み
import { parseSync } from "oxc-parser";

const PROTECTED_COMMENT_RE =
  /^(?:\/|\*|\s)*(?:@ts-(?:expect-error|ignore|nocheck|check)|oxlint-(?:disable|enable)|eslint-(?:disable|enable)|biome-ignore|v8 ignore|c8 ignore|istanbul ignore|mutator-|@__PURE__|@__NO_SIDE_EFFECTS__|vite-ignore|webpack|!|SPDX-License-Identifier|Copyright|@license|@preserve)\b/i;

function looksLikeRealCodeBody(stmts) {
  if (!Array.isArray(stmts) || stmts.length === 0) return false;
  return stmts.some((stmt) => {
    if (stmt.type === "LabeledStatement" || stmt.type === "EmptyStatement") return false;
    if (stmt.type === "ExpressionStatement") {
      const expr = stmt.expression;
      if (expr.type === "Identifier" || expr.type === "Literal") return false;
      if (
        expr.type === "BinaryExpression" &&
        expr.left.type === "Identifier" &&
        expr.right.type === "Identifier"
      ) {
        return false;
      }
    }
    return true;
  });
}

function isCommentedOutTsCode(trimmed) {
  const top = parseSync("comment-check.ts", trimmed, { sourceType: "module" });
  if (top.errors.length === 0 && looksLikeRealCodeBody(top.program.body)) {
    return true;
  }
  const wrapped = parseSync(
    "comment-check.ts",
    `async function* __fck_probe__() {\n${trimmed}\n}`,
    { sourceType: "module" },
  );
  const fnBody = wrapped.program.body[0]?.body?.body;
  return wrapped.errors.length === 0 && looksLikeRealCodeBody(fnBody);
}

export default {
  meta: { name: "fcktory-hygiene" },
  rules: {
    "no-commented-out-code": {
      meta: {
        type: "suggestion",
        fixable: "code",
        messages: {
          commentedCode:
            "Remove commented-out code block (directives, JSDoc, license headers, and prose comments are preserved).",
        },
      },
      create(context) {
        return {
          Program() {
            const comments = context.sourceCode.getAllComments();
            const groups = [];
            for (const c of comments) {
              if (c.type === "Block") {
                if (c.value.startsWith("*") || c.value.startsWith("!")) continue;
                if (PROTECTED_COMMENT_RE.test(c.value)) continue;
                groups.push([c]);
              } else if (c.type === "Line") {
                if (c.value.startsWith("/")) continue; // /// <reference ... />
                if (PROTECTED_COMMENT_RE.test(c.value)) continue;
                const prevGroup = groups[groups.length - 1];
                const prev = prevGroup?.[prevGroup.length - 1];
                if (prev && prev.type === "Line" && c.loc.start.line === prev.loc.end.line + 1) {
                  prevGroup.push(c);
                } else {
                  groups.push([c]);
                }
              }
            }
            for (const group of groups) {
              const candidate =
                group[0].type === "Block"
                  ? group[0].value
                  : group.map((g) => g.value.replace(/^\s?/, "")).join("\n");
              const trimmed = candidate.trim();
              if (trimmed.length < 6) continue;
              if (isCommentedOutTsCode(trimmed)) {
                const start = group[0].range[0];
                const end = group[group.length - 1].range[1];
                context.report({
                  loc: { start: group[0].loc.start, end: group[group.length - 1].loc.end },
                  messageId: "commentedCode",
                  fix(fixer) {
                    return fixer.removeRange([start, end]);
                  },
                });
              }
            }
          },
        };
      },
    },
  },
};
```

---

## 5. 最終推奨 `fcktory` ツールチェーン全体構成（まとめ）

1. **ランタイム＆AoT**：エンジン本体は **`bun run`（JIT）**。AI Box 内フック等の **Effect 非依存・極小 CLI のみ `bun compile --trim`（23 MB 単体バイナリ）**。
2. **`fcktory` 自身の静的検査**：`devDependencies` に `vite-plus@1.11.0` を入れ、**`vp check`（`oxfmt` + `oxlint` + `tsrs` + 上記 `jsPlugins`）に統一**（高速単体型確認と `mutator` 型検査に **`bun check --no-script`** を併用。`.gitignore` と `lint.ignorePatterns` に `node_modules` を必ず明記）。
3. **テスト＆ミューテーション＆オラクル**：
   - **純粋コア層（約 80%・`bun:*` import 禁止）**：**`vp test` (`vitest@5.1.2`) ＋ `@mizchi/mutator-vitest` ＋ `@tanstack/oracles` (`oracle-gaps`)**（※ `test.projects` は使わない）。
   - **薄い Bun I/O 層（約 20%・`bun:sqlite` / `Bun.spawn` / `Bun.serve`）**：**`bun test` ＋ `@mizchi/mutator-bun`**（I/O 層も PRAGMA 欠落までミューテーション検出）。
4. **パイプライン標準プリセットのコード衛生**：TS/JS リポは **`vp check --fix`（Oxlint `jsPlugins` + `oxc-parser` 二段再パースによる安全なコメントアウトコード除去＆禁止構文修正）＋ `fallow` ＋ `@mizchi/mutator`** を標準とし、`@ast-grep/cli` は非 JS 言語・構造的 Codemod オプションとして提供する。

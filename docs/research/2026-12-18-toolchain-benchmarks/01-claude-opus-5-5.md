# fcktory ツールチェーン実機検証レポート（Claude Opus 5.5 / 2026-12-18）

対象ブリーフ: `brain/76706151-.../scratch/toolchain_ab_brief.md`
検証場所: `/tmp/fck-probe-opus`（検証後に削除済み）。既存リポジトリは読み取りのみ（`fcktory/docs/*.md`、`sample-app-d` の設定ファイルを参照しただけ）。

---

## 0. 結論サマリ

| 論点 | 判定 |
|---|---|
| ① AoT | **エンジン本体には使わない（JIT `bun run` のまま）**。AoT が効くのは「Effect を含まない、短命で頻繁に起動する小バイナリ」だけ。ただし fcktory の現設計（HTTP Capability URL の MCP）ではそういうバイナリ自体が要らない可能性が高いので、**M1〜M4 では導入しない。`bun check --aot` を CI に入れる必要もない** |
| ② `fcktory` 自身の lint / fmt / typecheck | **`effect-tsgo vp check`（Vite+ ＋ `@effect/tsgo` の Effect ルール）**。型検査の正確さは `bun check` と同じ（実測で完全一致）。差が出るのは **Effect 専用の検査（Effect を走らせ忘れる、`yield*` を `yield` と書く）が Vite+ 経路でしか動かない点**。Vite+ のバージョンは `@effect/tsgo` が対応するものに固定する |
| ③ テストランナー | **テストはすべて Vitest API（`vitest` / `@effect/vitest`）で書き、`bun:test` は import しない。普段の実行は Bun ランタイム上の Vitest（`bun --bun vitest run`）1 本**。ミューテーションだけ層で分ける：純粋コアは `mutator`（vitest ランナー）と `oracle-gaps`、Bun I/O 層は `mutator`（bun ランナー） |
| ④ ast-grep | **ast-grep を超える単一ツールは出ていない**。ただし**コメントアウトされたコードの除去は ast-grep の YAML 正規表現ルールでは精度が出ない**（実測で適合率 2/5）。この工程は **oxc-parser ＋ MagicString の専用スクリプト**（同じロジックを oxlint の jsPlugin としても配る）に置き換える。**禁止構文の検査は ast-grep のまま**。Vite+ のリポには oxlint jsPlugins も併用する |

---

## 1. 環境（実測）

- `bun` は vp のシム（`~/.vite-plus/bin/bun → vp`）。**`package.json` と `bun.lock` があるディレクトリでは lockfile/config から解決して `1.4.5` 安定版になり、ないディレクトリでは default の `1.4.6-canary.1+fdefac451` になる**。今回は canary を絶対パス（`~/.vite-plus/package_manager/bun/1.4.5-canary.20261210.1/bun/bin/bun`。`--revision` は `1.4.6-canary.1+fdefac451`）で固定して検証した
  - **安定版 1.4.5 には `bun lint` と `bun compile`（AoT）がない**（`Script not found "lint"` / `"compile"`）。`bun check` と `bun fmt` はある
  - → fcktory 側で `vp env pin` か `packageManager` を使って Bun のバージョンを明示的に固定しないと、ディレクトリによって別の Bun で動く
- 主な版：`effect@4.2.1` / `@effect/platform-bun@4.2.1` / `@effect/sql-sqlite-bun@4.2.1` / `@typeonce/effect-machine@0.48.0` / `typescript@7.1.2`（Go 製の native 版）/ `@typescript/native-preview@7.0.0-dev.20260707.2` / `vitest@5.1.2` / `@mizchi/mutator@0.5.9` / `@tanstack/oracles@0.0.7` / `fast-check@4.11.1` / `@effect/vitest@4.2.1` / `@ast-grep/cli@0.51.4` / `@ast-grep/napi@0.51.4` / `oxc-parser@0.163.0` / `magic-string@1.5.1`
- Vite+：`vite-plus@1.11.0`（oxlint 1.98.0 / oxfmt 0.83.0 / tsrs 7.1.0-rc.5）と `vite-plus@1.10.0`（oxlint 1.97.0 / oxfmt 0.82.0 / tsrs 7.1.0-rc.1）、`@effect/tsgo@0.78.0`
- 注意：計測中はマシンの load average が 56〜156（8 コア）だった（並行して別の調査エージェントも動いていた）。**所要時間の絶対値はぶれる。相対比較として読むこと**

検証用コード（`/tmp/fck-probe-opus/src`）：Effect v4 の `Schema.Union/TaggedStruct`、`Brand`、`Redacted`、`Graph`、`Context.Service`、`Layer`、`Schema.TaggedError`、`@typeonce/effect-machine` の状態機械（`planInitial → encodeSnapshot → decodeSnapshot`）、`bun:sqlite`（WAL＋`synchronous=FULL`、`transaction().immediate`）、`@effect/sql-sqlite-bun` の読み取り専用 layer、`Bun.spawn`、`Bun.serve`、パイプライン `.ts` の動的 `import()`。`bun run src/main.ts` は正常に動いた。

> 副産物：ブリーフやこれまでのメモにある `Schema.TaggedErrorClass` は **4.2.1 には存在しない**（実行時は `TypeError`、型検査では TS2551 "Did you mean 'TaggedClass'?"）。4.2.1 で正しいのは `Schema.TaggedError<Self>()("Tag", {...})`。

---

## 2. 論点 a-1：AoT コンパイル

### 2.1 実測

| 項目 | 結果 |
|---|---|
| `bun check --aot src/main.ts` | 306 ファイル・188,235 行を約 20 秒で検査。**動的 import に `TS100064: this import path isn't a constant, so it throws at run time if the file isn't in the executable` の警告** |
| `bun compile src/main.ts`（AoT 既定） | ビルド 15.8 秒、**72.0 MB**。実行すると **`Cannot load '/…/pipelines/default.ts': it isn't in this executable`** で失敗 |
| `bun compile --aot-allow-code-from-disk` | ビルド 20.0 秒、73.1 MB。実行は成功 |
| `bun compile --no-aot`（従来型） | ビルド 0.33 秒、**138 MB**。実行は成功 |
| **モジュールの同一性**（パイプラインの `.ts` が `../src/ids.ts` と `effect` を import した場合） | JIT：`sameNodeIR: true, sameEffectSchemaModule: true`／**AoT＋disk：両方 `false`（ディスクから読んだ側は fcktory の DSL と effect の「別インスタンス」を持つ）**／従来型 compile：`Cannot find package 'effect'` で読み込み自体に失敗 |
| 別インスタンスどうしの相互運用（AoT＋disk） | `Schema.isSchema`、decode の成功と失敗、`Effect.isEffect`、パイプライン側の `Context.Service` に本体の `Layer.succeed` を渡して実行、はいずれも動いた（Effect は TypeId が文字列や `Symbol.for` 系のため）。ただし **`instanceof`、モジュール単位の状態、DSL 側クラスの同一性は壊れる** |
| 起動時間（10 回平均を 2 巡） | JIT `bun run src/main.ts` 305〜353 ms／`bun build --target bun` で 1 ファイルにした JS 131〜187 ms／**AoT＋disk 50〜73 ms**／従来型 compile 111〜136 ms（空ファイルの `bun run` が 69〜75 ms という高負荷下での値） |
| CPU スループット（同じコード） | `fold`（イベント 30 万件）：JIT 32〜35 ms / AoT 28〜36 ms（差なし）。**`Schema.decodeUnknownSync(GraphIR)` 5,000 回：JIT 54〜57 ms / AoT 87〜90 ms（AoT のほうが約 1.6 倍遅い）** |
| `--explain` | Effect の `yield* Service`、`Machine.make(...).handle`、`WriteDb.of`、`sql\`...\`` などが「型が分からない／ループ内で遅い探索」として列挙された。Effect の動的なジェネレータ中心の書き方は、AoT の得意な形と相性が悪い |
| 小さなブリッジ（npm 依存なしの stdio→HTTP 中継） | AoT＋`--trim`：ビルド 1.8 秒、**40.1 MB**、`--version` 起動 約 54 ms／`--no-aot`：138 MB、約 120 ms／`--no-aot --trim`：71 MB、約 70 ms |

`bun compile --help` で確認したこと：AoT は「built-in objects read-only」で動く。`--aot-harden`（「コンパイラのバグをメモリ破壊バグにしにくくする」）というフラグがある。つまり**ネイティブコンパイラ自体がまだ新しく、そのバグが安全性に関わりうることを Bun 自身が想定している**。

### 2.2 判定

- **エンジン本体（JIT のまま）**：
  1. パイプライン定義の `.ts` は実行時に読む設計なので、AoT では `--aot-allow-code-from-disk` が必須になる。すると 1 ファイルで配れる利点が消え、**DSL と effect を二重に読み込む状態が実際に起きる**（上の実測）
  2. Effect 中心のコードでは AoT のほうがスループットが落ちる（Schema decode で 1.6 倍遅い）
  3. 起動が 250 ms 程度速くなるだけで、常駐するデーモンには意味がない
  4. 1 回のビルドに 15〜20 秒・72 MB かかる。パイプラインや設定を変えるたびに再コンパイルが必要
  5. canary 限定の新しいネイティブコンパイラを、秘密鍵と SQLite の正本を持つ Control Plane に入れるのはリスクのほうが大きい
- **小さなバイナリ（任意）**：Effect を含まない短命のバイナリなら、40 MB・起動 54 ms と効果はある。ただし fcktory の MCP は Capability URL（HTTP）か Unix ソケットで、claude / codex は HTTP の MCP に直接つながる。**ブリッジ用バイナリが必要になるのは、stdio の MCP しか話せない CLI が出てきた場合だけ**。それまでは作らない
- **`bun check --aot` を CI に入れるか**：エンジンを AoT にしないなら、動的 import の警告が毎回出るだけになる。不要
- tech-stack.md の「エンジンは JIT」という結論は正しい。ただし「`bun compile --trim` を AI Box 内のブリッジに活用」は、**必要になったら使う任意項目**に格下げするのがよい

---

## 3. 論点 a-2：`bun check / lint / fmt` と `vp check`

### 3.1 型検査が正確か（最重要）

**意図的に入れた型エラー 16 件**（Effect v4 と `@types/bun` と effect-machine の組み合わせで、取りこぼされやすいもの）を 4 つのチェッカーで比べた：

| # | 内容 |
|---|---|
| e01 | 存在しない API（`Schema.TaggedErrorClass`） |
| e02 | `Effect.runPromise` に必要なサービス（R=WriteDb）が残っている |
| e03 | `Brand` の取り違え（ただの string を RunId として渡す） |
| e04 | エラーチャネル（`DoctorError | SchemaError`）を `never` と宣言 |
| e05 | effect-machine で存在しない遷移先 `"Nope"` |
| e06 | effect-machine の状態データの型違い（string を number へ） |
| e07 | `bun:sqlite` の `query<…, [string, number, string]>` に違う型の引数 |
| e08 | `Bun.spawn({stdout:"inherit"})` の `stdout.getReader()` |
| e09 | `NodeIR` 判別共用体の網羅漏れ（`never` 代入） |
| e10 | `Effect.catchTag` にエラー共用体にないタグ |
| e11 | `Redacted` を string に代入 |
| e12 | `Bun.serve` の routes に不正な値 |
| e13 | Schema の decode 結果にない項目へのアクセス |
| e14 | `Layer` の依存（SqlClient）が足りない |
| e15 | `exactOptionalPropertyTypes` で `undefined` を渡す |
| e16 | `Effect.gen` が返す値の型違い |

**結果：`tsc 7.1.2` / `tsgo 7.0.0-dev` / `bun check` / `tsrs 7.1.0-rc.1`（`vp check` の型検査部分）の 4 つが、15 件で同じエラーコードを同じ行・同じ列に出した**（e15 はどれも検出しない。`@types/bun` 側の型定義が `undefined` を許すため）。`tsc` と `bun check` の出力の違いは、長い型の途中を `...` で省略する位置だけ。誤検知はどれもゼロ（正常なコードはすべて通った）。
→ **「`bun check` や `tsrs` が Effect v4 や `@types/bun` を取りこぼす」という懸念は、今回の範囲では当たらない。**

速度（Effect を多用したファイル 300 本を合成したもの）：`tsc` 13.0〜15.6 秒 / **`bun check` 3.5〜3.7 秒**（2 回目以降はキャッシュが効いて 0.6〜0.8 秒）/ `tsrs` 5.8〜6.5 秒。

### 3.2 lint と fmt

- `bun lint --type-aware` と oxlint（vp）は、検証コードに対して**同じ文面の診断**を出した（`no-unused-vars`、`typescript/no-base-to-string`、`no-floating-promises`、`require-yield`）
- **`bun lint` は `vite.config.ts` の `lint` ブロックを読む**（`--print-config` で確かめた。`vite.config.ts` を外すと plugins が既定の 3 つに戻る）。**`bun fmt` も `vite.config.ts` の `fmt` を読み、oxfmt（`vp fmt`）と 11 ファイルで出力が完全に一致した**（`semi:false` の設定も両方に効いた）
- 共通の誤検知：`String(Redacted)` に `no-base-to-string` が出る（実行時には `<redacted>` になるが、型に toString がないため）。どちらの経路でも同じ

### 3.3 決め手：Effect 専用の検査

Effect 特有の事故を並べた `hyg/h1.ts` で比べた：

| ケース | tsc / `bun check` | `bun lint --type-aware` | **`effect-tsgo vp check`** | `effect-tsgo tsc@7.1.1-rc`（tsconfig に plugin を設定） |
|---|---|---|---|---|
| H1 `w.append(...)`（Effect を作っただけで実行しない） | 検出なし | 検出なし | **error floating-effect** | **error TS377001** |
| H2 `Effect.log(...)` を同じく実行し忘れ | 検出なし | 検出なし | **error floating-effect** | **error TS377001** |
| H3 `yield Effect.succeed(1)`（`*` を付け忘れ） | 検出なし | 検出なし（`require-yield` だけ） | **error missing-star-in-yield-effect-gen** | **error TS377008** |
| H4 `Effect.map` の中で Effect を返す | 検出なし | 検出なし | 検出なし（correctness プリセットの対象外） | 検出なし |
| H5 Effect の中で `Effect.runSync` | 検出なし | 検出なし | 検出なし | suggestion TS377024 |
| H6 Promise を await し忘れ | 検出なし | warning | warning | — |

- `bun check` は tsconfig の `plugins: [{ name: "@effect/language-service" }]` を**無視する**（実測：エラー 0 件）
- `bun lint` は、`vite.config.ts` に `effecttsgo` プラグインが書いてあると **`Unknown plugin: 'effecttsgo'` で止まる**（`--allow-unsupported` を付けても同じ）。つまり **Effect ルールを入れた Vite+ 設定を `bun lint` と共有することはできない**
- 持ち主の既存リポ `sample-app-d` は、すでに `effect-tsgo --tsrs-lint=7.1.0-beta.tsrs7 vp check` で同じ Effect の検査を運用している（`vite.config.ts` のコメントにも「floating Effect や yield* 忘れは型検査では見えない」と書かれている）
- **運用上の注意（実測）**：`@effect/tsgo@0.78.0` が対応する oxlint は 1.96 と 1.97 だけ。`vite-plus@1.11.0`（oxlint 1.98）は「`Installed oxlint version 1.98.0 is not supported`」で**拒否された**。`vite-plus@1.10.0`（oxlint 1.97）にすると動いた。黙って検査を飛ばすのではなく大きなエラーで止まるので安全だが、**`vite-plus` と `@effect/tsgo` は対応表どおりの組み合わせで固定し、上げるときは一緒に上げる**必要がある
- 速度（同じ 300 ファイル）：`effect-tsgo vp check --no-fmt`（lint＋tsrs 型検査＋Effect ルール）2.0〜2.7 秒／`bun lint --type-aware` 1.3〜1.7 秒＋`bun check` 0.6〜3.6 秒。**どちらも数秒で、決め手にならない**

### 3.4 判定

**fcktory 自身は `effect-tsgo vp check`（fmt＋lint＋型検査＋Effect ルールを 1 回で）にする。**
1. 型検査の正確さは同じ（15/15 が一致）。だから Effect の検査ができる側を選んで損はない
2. fcktory は Effect を全面的に採用するので、Effect を走らせ忘れる事故（イベントが書き込まれないまま成功扱いになる）は、工場の正本の整合性に直結する
3. 工場が対象リポに使う標準プリセット（vp）と同じ道具になり、**fcktory 自身のリポを工場の標準プリセットでそのまま流せる**（自分で自分を作れる）
4. 持ち主の他のリポ（sample-app-d など）と設定・運用・エディタ環境がそろう
5. Bun 内蔵の lint と fmt は中身も出力もほぼ oxc 系と同等で、乗り換えても得るものがない

Bun 内蔵ツールで組む場合は「`bun check` + `bun lint` + `bun fmt` + `effect-tsgo tsc@7.1.1-rc`（Effect 診断用に型検査をもう 1 回）」の 4 段になる。動作は確認したが、vp の 1 コマンドより複雑になる。
→ tech-stack.md ②の「Bun 内蔵: bun check / bun lint --type-aware / bun fmt」は、「`effect-tsgo vp check`（`vite-plus` と `@effect/tsgo` は対応表どおりに完全一致で固定）」に差し替えるのを推奨する。`bun check` は、手元で速く回したいときに任意で使う程度でよい。

---

## 4. 論点 b：`bun test` と Vitest

### 4.1 実測の一覧

| 組み合わせ | 純粋コア（fast-check ＋ `oracleProperty` ＋ `@effect/vitest` の `it.effect` と `TestClock`） | Bun I/O（`bun:sqlite`、`Bun.spawn`） |
|---|---|---|
| `vitest run` / `vp test run`（Node 上） | ✅ | ❌ `Cannot find package 'bun:sqlite'` |
| **`bun --bun vitest run`（Bun 上の Vitest）** canary | ✅ | ✅ |
| **`bun --bun vitest run`** 安定版 1.4.5 | ✅ | ✅ |
| `bun test` canary（1.4.6） | ✅（`vitest` の import をそのまま解釈する。**vitest パッケージを消しても動いた**） | ✅ |
| `bun test` 安定版 1.4.5 | ❌ oracles：`expect.getState is not a function`／`@effect/vitest`：`TestRunner.getCurrentSuite` が undefined | ✅（`test` と `expect` だけのファイル） |

ミューテーションとギャップ検査：

| ツール | 結果 |
|---|---|
| `mutator --runner vitest`（Node）× 純粋コア `src/reducer.ts` | ✅ 25 体中 Killed 14 ・ CompileError 11、スコア 100%、10.3 秒 |
| `mutator --runner vitest`（Node）× `bun:sqlite` のコード | ❌ ミュータントなしでもテストが落ちる（`bun:sqlite` が見つからない） |
| `bun --bun mutator ...` | ❌ `Export named 'findPackageJSON' not found in module 'node:module'`（CLI は Node 24 以上が前提） |
| **`mutator --runner bun`（experimental）× `bun:sqlite` のコード** | ✅ 31 体中 Killed 4 ・ Survived 6 ・ NoCoverage 12 ・ CompileError 9。**`PRAGMA synchronous=FULL` を消すミュータントが生き残る**という、実際に意味のある指摘が出た（メモリ DB では既定値が 2 で見分けられない） |
| `mutator --runner bun` × 純粋コア（vitest 記法のファイルを bun test で実行） | ✅ 判定は vitest ランナーとまったく同じ（Killed 14 ・ CE 11）で **2.8 秒**（vitest ランナーは 10.3 秒） |
| `mutator --runner bun`、安定版 1.4.5 | 全テストを集めると、oracles と `@effect/vitest` のファイルが落ちて始まらない。**`--bun-config`（`[test] root="test/io"`）で I/O 層に絞れば ✅** |
| `oracle-gaps`（Node）× 純粋コア | ✅ 18 体中 8 件のギャップ。`bun:sqlite` を使うテストは「ミュータントなしでも落ちる」として自動で外された |
| `oracle-gaps` を `bun --bun` で | ✅ 同じ 8 件。I/O 側のテストもベースラインを通過した。**ただし公式に案内された使い方ではない**（`vitest/node` と `__vitest_worker__` に深く依存している） |

配布コードで確かめたこと：`@tanstack/oracles` の `dist/esm/oracle-property.js` は `import * as vitestApi from "vitest"` と `{ describe, it, vi, expect }` を使っている。`oracle-gaps/check.mjs` は `vitest/node` を解決し、`capture-setup.mjs` は `__vitest_worker__` を参照する。つまり**ギャップ検査は本物の Vitest がないと動かない**。evidence store は `node:sqlite` を使う（Node 22.13 以上）。
`@mizchi/mutator` 側の文書（`skills/mutator/references/runners.md`）では、Vitest が「the reference runner」で全機能に対応、Bun は「experimental」で `bun test --isolate` が必須、CLI 自体は Node で動く。Bun ランナーも `Bun.spawn` を含む子プロセス検出に対応している。

### 4.2 3 つの案の評価

1. **Vitest にすべて統一**：Bun 上の Vitest なら I/O まで動く。ただし `vp test` は Node で動くので使えない（実測）。さらに **mutator の vitest ランナーは Node 上で Vitest を動かすので、I/O 層のミューテーションはできない**。I/O 層だけはどうしても bun ランナーが要る
2. **`bun test` にすべて統一**：canary なら全部動き、最速で、設定も要らない。ただし**安定版 1.4.5 では oracles と `@effect/vitest` が壊れる**（Bun の Vitest 互換が、oracles 0.0.x の使う内部 API に追いついていない）。しかも oracle-gaps にはどのみち本物の Vitest が必要
3. **パッケージ分割の二刀流（今の設計）**：筋はよい。ただし「テストの書き方を 2 種類（`bun:test` と `vitest`）にする」と、移植性と設定が二重になる

### 4.3 推奨（一番後悔しない構成）

**「テストの書き方は 1 つ、普段の実行も 1 つ、層で分けるのはミューテーションの道具だけ」**

- **書き方**：すべてのテストファイルが `vitest`（Effect は `@effect/vitest`）から import する。`bun:test` は import しない。時間は `vi.useFakeTimers` ではなく Effect の `TestClock` で扱い、`vi.mock` は使わず Layer で差し替える（どちらのランナーでも同じように動く範囲にとどめる）
- **普段と CI の実行**：`bun --bun vitest run`（設定ファイルは 1 つ、全パッケージ）。安定版 Bun でも canary でも、`bun:sqlite` や `Bun.spawn` を本物で動かせる。oracles にとっても本物の Vitest
- **ミューテーション**（パッケージごとに `mutator.config.json`）
  - 純粋コア（`ir` / `kernel` / `reducer`。`bun:*` の import を lint で禁止）→ `runner: "vitest"`（基準のランナー、Node 上）
  - Bun I/O（`store-bun` / `harness-bun`）→ `runner: "bun"`（そのパッケージのテストだけを集める）
- **oracles**：`oracleProperty` は純粋コアに置く。`oracle-gaps` は純粋コアのパッケージに対して Node 上で実行する（公式に案内された使い方）
- **逃げ道**：Bun 1.5 安定版で Vitest 互換が canary 並みになれば、**同じテストファイルのまま `bun test` に切り替えられる**（canary では実測で全部通った）。逆に Bun 上の Vitest が壊れても `bun test` で代わりに回せる

今の tech-stack.md の二刀流と違うのは、①テストの書き方を Vitest API に統一すること、②普段は Bun 上の Vitest 1 本で回し、「純粋層は vitest、I/O 層は bun test」と 2 系統で回さないこと、③層の分割をミューテーションの道具の選択に限ること。

---

## 5. 論点 e：ast-grep と代替ツール

### 5.1 コメントアウトされたコードの除去（実測）

コーパスは 2 つ：
- `sample.ts`：正解はコード 5 箇所。残すべきもの：`/*!` のライセンス、`@license`、SPDX、JSDoc、文章のコメント、TODO、URL、`@ts-expect-error`、`oxlint-disable`、`eslint-disable`、`biome-ignore`、`istanbul`、`@__PURE__`、`#region`、`fallow-ignore`
- `blind.ts`：検出ルールを作った後に書いた初見のコーパス。正解はコード 6 行（3, 4, 5, 6, 7, 11 行目）。文章なのにコードに見える紛らわしい行を含む

| 方式 | sample | blind（初見） |
|---|---|---|
| **ast-grep 0.51.4 の YAML ルール（`kind: comment` ＋ 正規表現）** | 5/5、誤検知 0（ただし正規表現をこのコーパスに合わせて作っている） | **当たり 2 ・ 誤検知 3（"return early if…"、"foo(bar) is called…"、"x = y is the invariant"）・ 見逃し 4**（throw、type、switch の中身） |
| oxc-parser ＋ MagicString の専用スクリプト（コメント本文をもう一度パースする。関数や switch で包んで再挑戦する） | 5/5、誤検知 0 | 当たり 5 ・ 誤検知 1（"e.g. f([1,2,3])"）・ 見逃し 1 |
| ast-grep napi でコメント本文をパースする（ERROR ノードの有無で判定） | 5/5、誤検知 0 | 当たり 4 ・ 誤検知 1 ・ 見逃し 2 |
| **同じロジックを oxlint の jsPlugin（独自ルール）にしたもの** | 5/5。`--fix` で 5 箇所だけを消し、**ライセンスとディレクティブ 7 件はすべて残った** | 当たり 4 ・ 誤検知 1 |

- **精度を決めるのは道具ではなく方法（コメント本文をパースし直すかどうか）**。ast-grep の宣言的なルール（正規表現）ではこれができない。ast-grep でやるなら napi か jssg のスクリプトが必要になり、それなら oxc-parser の専用スクリプトと手間は変わらない
- その jsPlugin は **oxlint（vp lint）と `bun lint` の両方でそのまま動いた**（`.oxlintrc.json` の `jsPlugins`）。fix はコメントの範囲だけを消すので空白行が残る（oxfmt で整うか、専用スクリプトで行ごと消す）
- `@mizchi/mutator-core@0.5.9` も内部で `oxc-parser` と `magic-string` を使っている（bun.lock で確認）。Vite+ と同じ oxc の系統にそろう

### 5.2 禁止構文の検査と自動修正

- **ast-grep**：YAML のルール、言語を問わない、対象リポに設定が要らない、`sg scan --json` に変更ファイルを引数で渡せる（tech-decisions の Tool Box 設計と合う）。0.51.4 が最新。**対象リポを選ばない工場の決定論ステップとしては、今もこれが一番よい**
- **oxlint jsPlugins**：ESLint と同じ API の独自ルールで、fix も動いた（`Effect.runSync` 禁止のルールを実際に作って確認）。**Vite+ のリポなら `vp check` やエディタに同じ結果が出て、`oxlint-disable` での例外も効く**。型情報は使えない
- **GritQL**：単体の CLI `@getgrit/cli` の最新は `0.1.0-alpha.1743007075`（2025 年 3 月のタイムスタンプ）で、更新が止まっている。Biome 2.6.11 の GritQL プラグインは、公式文書によれば書き換え（`=>`）による修正に対応している（**今回は手元で試していない**）。ただし Vite+ 構成に 2 つ目の linter を足すことになるので採らない
- **ts-morph 28**：型が分かる codemod が必要なときだけ使う（重い）

### 5.3 判定（Vite+ の標準プリセットとの組み合わせ）

| 用途 | 推奨 |
|---|---|
| コメントアウトされたコードの除去 | **fcktory 同梱の決定論ステップ「oxc-parser ＋ MagicString の専用スクリプト」**（行ごと削除、残すもののリストを明示、パッチを出力）。同じ判定ロジックを oxlint jsPlugin としても配り、Vite+ のリポでは `vp check` に警告を出す |
| プロジェクト固有の禁止構文 | **ast-grep を残す**（対象リポを選ばない）。Vite+ のリポで開発者にも見せたいルールは oxlint jsPlugins に書く |
| 型が必要な禁止規則 | `@effect/tsgo` のルール、または tsrs の type-aware ルール（vp check） |

---

## 6. tech-stack.md と technical-decisions.md への具体的な修正案

1. ①の Bun の行：「`bun compile --trim` をブリッジに活用」→「**AoT は M1〜M4 では使わない。stdio しか話せない CLI が出てきたときだけ、Effect なしのブリッジに AoT＋`--trim` を使う**」。あわせて「Bun は `vp env pin` で版を固定する（そうしないと lockfile のあるディレクトリでは 1.4.5 安定版になり、`bun lint` も AoT もない）」を足す
2. ②：「Bun 内蔵 check / lint / fmt」→「**`effect-tsgo vp check`**（`vite-plus` と `@effect/tsgo` は対応表どおりに完全一致で固定。2026-12-18 時点では `vite-plus@1.10.0` と `@effect/tsgo@0.78.0`）」
3. ②のテスト：「Vitest（純粋層）／bun test（I/O 層）の二刀流」→「**テストはすべて Vitest API で書き、普段は `bun --bun vitest run` 1 本。ミューテーションだけ純粋層は vitest ランナーと oracle-gaps、I/O 層は mutator の bun ランナー**」
4. ④の標準プリセット：「`@ast-grep/cli`（コメントアウト除去・禁止構文）」→「**コメントアウトの除去は oxc-parser の専用ステップ、禁止構文は ast-grep**」
5. コード例やメモにある `Schema.TaggedErrorClass` は `Schema.TaggedError` に直す（4.2.1 の実在 API）

## 7. 確かめられなかったこと

- Bun 1.5 安定版そのもの（まだ出ていないので canary 1.4.6 で代用した）
- `bun lint` の LSP やエディタとの統合、jssg そのもの（napi で代用した）、Biome GritQL プラグインの手元での動作
- oracles の replay（`ORACLE_SEED` での再現）を `bun test` で動かしたときの挙動
- 大規模な実コードでの型検査の差（検証は合成コード 300 ファイルと、エラー 16 件のコーパスに限る）

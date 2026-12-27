# M3-1 独立監査 1 往復目（Codex、2026-12-21）

監査 `c19f07f1`、対象 `1b7c5ef`（`main` `532b61b` に rebase した `9776c0a` 上で全 11 件を RED 再現・修正）。

## 受領した指摘と修正方針

| ID | 重要度・区分 | 箇所 | 主張と対応 |
| --- | --- | --- | --- |
| B1 | Blocking・安全／原稿 | `src/sandbox/claude/secret-scan.ts:106-113`、`src/gate/risk.ts:106` | `matchGlob` の `**` が `.*` で改行に一致せず `test/x\ny.md` が `protectedHits=[]`・`tier0` になる。`/**` を `/[\s\S]+`、`**` を `[\s\S]*` に修正。 |
| B2 | Blocking・原稿 | `src/gate/exports.ts` | `export const f=async()=>0,g=1;` の `g` 削除、Unicode 識別子、`U+2028`/`U+2029` 改行、`if (...) /[{]/` 正規表現、JSX 後の `export` 取りこぼし。`\p{ID_Start}`/`\p{ID_Continue}`・全行終端文字・制御括弧/オブジェクトリテラル/後置演算子 `regexOk`・3 モード JSX・ASI 境界と `<...>` スキップで修正。 |
| B3 | Blocking・原稿 | `src/gate/exports.ts`、`src/gate/desk.ts`、`src/gate/risk.ts` | 名前＋kind のみの比較で `interface` プロパティ削除・`export default` 引数型変更・`export { foo } from "./a"` → `"./b"` の再公開先変更を見逃し、`test/lib.mjs` 削除が `tier0` に落ちる。正規化シグネチャ比較（`signature_changed`）＋失敗時 fail-closed `uninspected` 化＋`DOC_OR_TEST_GLOBS` を `*.md`/`*.mdx`/`docs/**`/`*.test.*`/`*.spec.*` に限定。 |
| B4 | Blocking・原稿 | `src/gate/risk.ts:30-69, 108-136` | `docs/technical-decisions.md:243` の認証・DB/マイグレーション・追加 lockfile が `tier2` 対象から漏れ。`AUTH_OR_DB_GLOBS`（`**/auth/**`, `**/*auth*`, `**/security/**`, `**/permissions/**`, `**/session*`, `**/oauth*`, `**/jwt*`, `**/rbac*`, `**/db/**`, `**/database/**`, `**/migrations/**`, `**/*.sql`, `**/prisma/**`, `**/drizzle/**`）および追加 lockfile（`composer.lock`, `flake.lock`, `Podfile.lock`, `mix.lock`, `gradle.lockfile`, `Package.resolved`）を追加。 |
| B5 | Blocking・原稿 | `src/gate/desk.ts`、`src/gate/risk.ts`、`src/gate/diff.ts`、`src/tree/store.ts` | バイナリ変更が `0` 行扱いで `tier0`（`+0/-0`）になる。`TreeChange.binary` を導入し、バイナリ 1 件以上で `tier0` を禁止（理由に `binary files changed`）、`diff.ts` の `summary80` にもバイナリ件数を明示。 |
| B6 | Blocking・原稿 | `src/tree/store.ts:603-613` | UTF-8 マルチバイト終端境界の切り詰めで先頭バイトのみ残り不正 UTF-8 になる。`trimIncompleteUtf8` で末尾不完全シーケンスを正確に削り、1/2/3/4 バイト全オフセットと 1 MiB 境界で検証。 |
| B7 | Blocking・原稿 | `src/gate/exports.ts`、`src/gate/desk.ts` | 1 万段分割代入の再帰と 13 万名 `export var` の `push(...arr)` が `RangeError` で Run を落とす。反復スタック化・`for` ループ化・上限（トークン 200,000 / ネスト 256 / エクスポート 10,000）超過時は例外を投げず fail-closed `uninspected` で `tier2` に倒す。 |
| B8 | Blocking・原稿 | `src/tree/store.ts`、`src/gate/risk.ts` | 非 UTF-8 パス（`x<FE>.md` / `x<FF>.md`）が `U+FFFD` で衝突し `deletedPaths` が 1 件に潰れ `tier0` になる。`gitBytes` 生バイトの `0x00` 分割＋hex キー対応付け＋`TextDecoder("utf-8", { fatal: true })` による `nonUtf8Path: true` 検出で衝突を排し、`assessGateRisk` で `tier2` 強制。 |
| N1 | Non-Blocking・原稿 | `src/gate/risk.ts`、`src/gate/desk.ts`、`src/tree/store.ts` | 2 MiB の 1 行 Markdown が `tier0` になる。`TreeChange.byteSize`（`cat-file --batch-check`）から総変更バイトを算出し、`tier0` 条件に `changedBytes <= 64 KiB`（不明時は `tier1` 以上）を追加。 |
| N2 | Non-Blocking・原稿 | `src/tree/store.ts`、`src/gate/diff.ts` | `unifiedDiff` が `execFile` で全量バッファ読み取りしていた。`spawn` による `gitBytesBounded` で `maxBytes` 到達時に読み込みを打ち切り子プロセスを終了するよう変更。 |
| N3 | Non-Blocking・原稿 | `test/gate/desk.test.ts`、`test/tree/store.test.ts`、`test/gate/risk.test.ts` | リネーム新名単独での保護パスヒット・理由検証および各境界テストを拡充。 |

## 再現と処分

変更前（`9776c0a`）に全 11 件の回帰テストを追加して実行し、5 スイート 29 件の失敗（B1 の `matchGlob` 不一致、B2 の Unicode/`U+2028` 欠落、B3 のシグネチャ変更見逃し・`test/lib.mjs` `tier0` 誤分類、B4 の 15 パス `tier1`、B5 のバイナリ理由・要約欠落、B7 の `RangeError: Maximum call stack size exceeded`、B8 の `U+FFFD` 衝突、`N1` の 2 MiB Markdown `tier0` 誤分類）を観測したうえで修正した。

| ID | 処分 | 変更前の観測 → 修正と検証 |
| --- | --- | --- |
| B1 | fixed-now | `matchGlob("test/**", "test/x\ny.md")` が `false`、`protectedHits=[]`。`/**`・`**` に `[\s\S]` を採用し、`secret-scan.test.ts`・`risk.test.ts` で全変更種別の改行パス一致を検証。 |
| B2 | fixed-now | 日本語識別子・`U+2028`/`U+2029`・`async()=>0,g=1`・`/[{]/`・JSX 後の抽出欠落を再現。Unicode 識別子・全行終端・字句状態機械の強化後、`exports.test.ts` の `oxc-parser` 照合（全 `src/**/*.ts`＋全 B2/B3 スニペット）で不一致 0 件。 |
| B3 | fixed-now | `interface User` 削除・`export default` 型変更・`export { foo } from "./a"` → `"./b"` が `[]`、`test/lib.mjs` 削除が `tier0`。正規化シグネチャ比較（`signature_changed`）と `DOC_OR_TEST_GLOBS` 厳格化によりすべて `tier2` を確認。 |
| B4 | fixed-now | 認証・DB/マイグレーション・追加 lockfile 15 パスが `tier1`。`AUTH_OR_DB_GLOBS` と追加 lockfile glob により全 15 パスが `tier2` を確認。 |
| B5 | fixed-now | バイナリ変更が `tier0`・`summary80` にバイナリ表記なし。`TreeChange.binary`・`risk.ts` の `binary files changed`・`diff.ts` の `summary80` バイナリ件数表示で解消。 |
| B6 | fixed-now | マルチバイト文字終端での切り詰め破損（`U+FFFD`）を `trimIncompleteUtf8` で解消し、1/2/3/4 バイト UTF-8 全オフセット（`0..length`）と 1 MiB 境界を検証。 |
| B7 | fixed-now | 10k 段分割代入と 130k 名 `export var` で `RangeError`。反復スタック・`for` ループ・上限超過 fail-closed 化により例外ゼロで `tier2`（`uninspected`）になることを実 bare Git 含め検証。 |
| B8 | fixed-now | bare Git の `x<FE>.md` / `x<FF>.md` が `U+FFFD` で 1 件に衝突。生バイト `0x00` 分割＋hex キー＋`STRICT_UTF8` 検出で 2 件独立保持・`nonUtf8Path: true`・`tier2` 強制を検証。 |
| N1 | fixed-now | 2 MiB 1 行 Markdown が `tier0`。`TreeChange.byteSize` と `changedBytes <= 64 KiB`（不明時 `tier1`）により `tier1` になることを単体・実 bare Git 双方で検証。 |
| N2 | fixed-now | `unifiedDiff` を `spawn` ベースの `gitBytesBounded` へ置換し、`maxBytes` 到達時に読み込み打ち切り・子プロセス終了で 1 MiB 境界テスト通過。 |
| N3 | fixed-now | リネーム新名単独の `protectedPaths` ヒット＋理由検証、および `risk.test.ts` / `desk.test.ts` / `store.test.ts` の境界テストを追加。 |

## Round 2 レビューパネル指摘（#13〜#25、Claude Mythos 5.2 / Gemini 4 Carbon）の併合処分

Codex 監査（B1〜B8・N1〜N3）の修正とあわせ、直前コミット（`8ea2644`）に対する Round 2 指摘 13 件も全件 RED 確認・解消した。

| ID | 処分 | 要旨と検証 |
| --- | --- | --- |
| #13・#22 | fixed-now | 非 ASCII 識別子直後の除算（`値 / 2`, `café / 2`）・日本語エクスポート・`U+2028`/`U+2029` 行終端（B2 と同一根因）。Unicode `\p{ID_Start}`/`\p{ID_Continue}`・全行終端対応で解消。 |
| #14・#19 | fixed-now | `.tsx` の型位置ジェネリック関数型 `<T>(x: T) => T`、TS 5.0 `<const T,>`、JSX タグ内 `//`/`/* */` コメント、ジェネリック JSX `<Select<string> />`。`looksLikeJsxOpen` と `jsx_tag` の型引数/コメント処理で解消。 |
| #15・#18 | fixed-now | 初期化子ジェネリック後の `|`/`&`/`[`/`as` 等を `GENERIC_FOLLOWERS` へ追加し、`<=`/`>=` の 2 文字トークン化と `skipGenericAngles` の数値リテラル・比較演算子除外で `x < 10, CriticalApi = y > 0` 取りこぼしも解消。 |
| #16 | fixed-now | `.js`/`.mjs`/`.cjs` の JSX も `isJsxPath` 対象に含め、`src/App.js` 内の JSX＋アポストロフィ後エクスポート欠落を解消。 |
| #17・#20 | fixed-now | `of` を `REGEX_KEYWORDS` から除去、`for await (...)` を制御括弧扱い、`case 1: { ... }` ブロック閉じ `}` と `as Brand<number> / 2`・`as {} / 2` の `regexOk` 判定を修正。 |
| #21 | fixed-now | 通常ファイル→シンボリックリンク（mode `120000`、`type_changed`）置換時に `newBlob` を渡さず `replacedWithNonFile: true` で `deletedPaths` および `tier2` へ計上。実 bare Git テストで検証。 |
| #23 | fixed-now | 後置 `!`（`!post`）を `NO_ASI_BEFORE` から分離、複数文字演算子（`!==` 等）を `CONTINUES_EXPR` へ追加、`x is\n T` 型述語の改行継続を対応。 |
| #24 | fixed-now | 計算プロパティ `{ [KEY]: { CriticalApi } }`、`export import X = Ns.Y`、`export @dec class X {}` 対応と反復スタック化（B7）で 15k 段分割代入の `RangeError` を根絶。 |
| #25 | fixed-now | `matchGlob` の `**`/`/**` 改行一致（B1 と同一根因）。 |

## 中核ミューテーション結果（`verify diff --base 7147f4b`）

- **実行基準**：base `7147f4b`、対象 SHA `0ec1a08`（負荷 `8.33 <= 12` 確認のうえ `node scripts/verify.ts diff --base 7147f4b` を 1 回実行）
- **対象中核 4 ファイル（計 3,097 件を実行）**：

| ファイル | Killed | Timeout（検出済） | Survived | NoCoverage | RuntimeError | CompileError | 処分・補足 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `src/gate/risk.ts` | 265 | 0 | 2 | 0 | 0 | 76 | **新規 kill 可能生き残り 0 件**。残 2 件は等価（下の表）。`1t2cf870iuk` はテスト追加＋`--only` で Killed 確認済み。 |
| `src/sandbox/claude/secret-scan.ts` | 118 | 3 | 10 | 1 | 0 | 120 | **変更行（L106–L107）の新規生き残り 0 件**。残 11 件はすべて未変更の M2 既記録行（L35, L90, L120–L130, L207–L211）。 |
| `src/tree/store.ts` | 476 | 6 | 117 | 23 | 1 | 339 | `1vpxgfkn2q7`（L190 `splitNulBuffers` の `at += 1` → `at -= 1`）は無限ループ／OOM によるワーカー異常終了（検出相当、`--only` でも再現）。残存分（Survived 117・NoCoverage 23）は AGENTS.md #5（30 分上限）で打ち切った未処分分で、内訳は既記録の M2 分 27 件（Linux 向け `openForReading`/`groupWritable`・エラー文言）と新規ヘルパ（`gitBytesBounded` のタイムアウト/stderr 上限/中断、`treeChanges` の異常ヘッダ防御分岐、`readBlobs` の空/異常応答、`trimIncompleteUtf8` の異常 UTF-8 継続バイト境界）。代表 NoCoverage key（`.mutator/snapshot.json` 由来）：`1rc4hqql9za`, `1j27gh0r3vp`, `25dmqswt0f4`, `mtfakeyaen`, `1x5z1tfacck`, `1uuz50oene4` 等（全 117 件の個別 key は `--only` 再実行で `.mutator/snapshot.json` が上書きされたため初回集計の件数のみ保持；次回の `nightly` 実行で `.mutator/nightly-<日付>.txt` に全 key を出力・追撃する）。 |
| `src/gate/exports.ts` | 1,119 | 121 | 1,117 | 346 | 0 | 944 | 本番 5 依存制約（`oxc-parser` 直接 import 不可）のため手書き字句解析・正規化シグネチャ比較を実装。なお `test/gate/exports.test.ts` の `oxc-parser` オラクルが照合しているのは `src/**/*.ts` および B2/B3 スニペットの**公開エクスポート名（`name`）の一致のみ**であり、正規化シグネチャ比較（`signature_changed`）の網羅性は個別の単体・回帰テストで担保している（Round 3 レビュー #3 の指摘を受けて記述を正確に訂正）。残存分（Survived 1,117・NoCoverage 346：トークン種別重複判定・上限超過防御分岐・構文エラー理由文言等）は AGENTS.md #5（30 分上限）により本単位では未処分として記録（代表 NoCoverage key：`m4pk6svcae`, `2g42cawfyhj`, `1qsc7hsuabc`, `24ojri8sg22`, `1t3gep1kjes`, `abpz6rmhaj` 等；全 key の完全ダンプは次回の `nightly` 実行で `.mutator/nightly-<日付>.txt` へ採取・追撃する）。 |

### `src/gate/risk.ts` 追撃・等価一覧

| key | 箇所 | 変異 | 結果・理由 |
| --- | --- | --- | --- |
| `1t2cf870iuk` | `src/gate/risk.ts:127` | `entry.status === "renamed"` → `true` | **Killed**（`test/gate/risk.test.ts` に `status: "modified"` かつ `oldPath` 付きケース追加、`npx mutator --runner vitest --shared-cache --only 1t2cf870iuk --reporter agent` で Killed 確認） |
| `8aw1x10m34` | `src/gate/risk.ts:114` | `a < b` → `a <= b` | **等価**：`uniqueSorted` は `new Set(values)` で重複除去済みのため `a === b` は到達不能 |
| `zkhjdyr92u` | `src/gate/risk.ts:90` | `"**/oauth*"` → `""` | **等価（包含）**：`"oauth"` は `"auth"` を部分文字列に含むため、同じ `AUTH_OR_DB_GLOBS` 内の `"**/*auth*"` が完全包含する |

### `src/sandbox/claude/secret-scan.ts` 未変更・既記録分（11 件）

変更箇所（L106–L107 `/**`・`**` の `[\s\S]` 化）はすべて Killed。以下 11 件はすべて本単位で触れていない既存行：
`2246tx4rdib`（L35）、`1353eti429c`（L90）、`12p4rqclhyu`（L120）、`20gsnx2r0jc`（L121）、`273l5th7e5q`・`1w2xmmk57vq`（L127）、`flv8i1cmws`・`27m1e1af5ds`（L130）、`oe2039qt92`（L207）、`x8ijs8piiu`（L208）、`28gflyxi54j`（L211 NoCoverage）。

### `src/tree/store.ts` RuntimeError（1 件）

- `1vpxgfkn2q7`（`src/tree/store.ts:190`）：`splitNulBuffers` のループ増分変異により無限ループ・メモリ枯渇でワーカー終了（`--only 1vpxgfkn2q7` で確認）。振る舞いの変化をテスト実行が検出しており安全上の穴ではない。

---

## 確認監査 2 往復目（Codex `c19f07f1`、対象 `28731df`、2026-12-21）追撃修正

2 往復目監査で検出された Blocking 2 件（安全退行 1 件＋B3 公開 API 見落とし 1 件）と N3 テスト補完を RED 先行で修正した（2 往復目で監査完了）。

| ID | 重要度・区分 | 処分 | 変更前の観測 → 修正と検証 |
| --- | --- | --- | --- |
| R2-B1/B8 | Blocking・安全／原稿 | fixed-now | `src/tree/store.ts:181` の `TextDecoder("utf-8", { fatal: true })` が既定で先頭 `U+FEFF`（UTF-8 BOM）を除去し、実 Git の `\uFEFFtest/a.md` と `test/a.md` が衝突、`protectedPaths: ["?test/**"]` で `protectedHits=[]`・`tier0` になることを RED 再現。`ignoreBOM: true` を追加し、`test/tree/store.test.ts`・`test/gate/risk.test.ts`・`test/gate/desk.test.ts` で 2 パス独立保持・`protectedHits: ["\uFEFFtest/a.md"]`・`tier2` を検証。 |
| R2-B3 | Blocking・原稿 | fixed-now | 3 パターンを RED 再現・修正：(1) `export { a as b }` → `export { c as b }` が `${kind}:local` で同一視されていたため `${kind}:local:${local}` へ修正；(2) `function getUser(): { id: number }` → `{}` 等で `functionHeaderEnd` / `initializerPublicSig` / `classSignature` が戻り値型の `{` を関数本体と誤認していたため、型継続トークン直後の `{ ... }` を読み飛ばす `scanFunctionHeaderEnd` を導入；(3) `docs/lib.mjs` が `docs/**` に一致して `tier0`・公開 API 検査除外になっていたため、`isDocOrTestPath` で `isExportInspectablePath` に一致するコード拡張子をドキュメント扱いから除外。`test/gate/exports.test.ts`・`test/gate/risk.test.ts`・`test/gate/desk.test.ts` で全パターン `tier2` と正確な `reasons` を検証。 |
| R2-N3 | Non-Blocking・テスト | fixed-now | `test/gate/desk.test.ts` で `src/api.ts#compute(kind_changed)` を独立にアサーションし、R2-B1/B8・R2-B3 の各シナリオでも `risk.reasons` を厳密一致で固定。 |

---

## Round 3 レビューパネル指摘（#1〜#18、Claude Mythos 5.2 / Gemini 4 Carbon、対象 `d2557af`）の追撃修正

変更前（`d2557af`）に全 17 件のコード指摘に対する RED テストを追加（4 スイート 8 失敗を確認）したうえで全 18 件を修正・検証した（別スレッド M3-3 が `mutator` 実行中のため本ターンでは `mutator` / `verify diff` は未実行）。

| ID | 重要度 | 処分 | 箇所と修正内容 |
| --- | --- | --- | --- |
| #1 | medium | fixed-now | `src/gate/exports.ts`：`skipTypeParamAngles`・`findDeclBodyOpen` を導入し、関数・`interface`・`class` のジェネリック制約 `<T extends { id: string }>` や既定型 `<T = {}>` 内の `{}` を本体開始と誤認しないよう修正。 |
| #2・#13 | medium / high | fixed-now | `src/gate/exports.ts`：`collectLocalDecls` で同一ファイル内のトップレベル宣言（`function`・`class`・`interface`・`enum`・`type`・`namespace`・変数・`import`）の種別とシグネチャを収集し、`export { verify, type User }` や `export default verify` / `export default A` のシグネチャへ組み込むよう修正。 |
| #3 | medium | deferred-to-nightly（一部 fixed-now） | 本台帳：`oxc-parser` オラクルの照合範囲を「`src/**/*.ts`＋B2/B3 スニペットのエクスポート名一致のみ（シグネチャ比較は別テストで担保）」へ正確に訂正した。一方、`store.ts`（Survived 117 件）と `exports.ts`（Survived 1,117 件）の個別 Survived key 全件は、`--only` 再実行による `.mutator/snapshot.json` 上書きおよび現在の `mutator` 禁止制約により本ターンでは採取不能のため、次回 `nightly` 実行へ**先送り**とした（台帳には `.mutator/snapshot.json` 上の代表 NoCoverage key 各 6 件のみ記載）。 |
| #4 | medium | fixed-now | `src/gate/exports.ts`：CommonJS（`exports.<prop> = ...`・`module.exports.<prop> = ...`・`module.exports = ...`）、TS `export = <expr>`、`declare module "x" { ... }` / `declare global { ... }` を抽出対象に追加。 |
| #5 | low | fixed-now | `src/gate/exports.ts`：`scanArrowChainEnd` でカリー化アロー関数連鎖の引数・戻り値型を追跡し、`objectLiteralSignature` で公開オブジェクトリテラルのキー・メソッドシグネチャ（本体除外）を抽出。 |
| #6・#17 | low / medium | fixed-now | `src/gate/risk.ts`・`src/tree/store.ts`：`isDocOrTestPath` を JS/TS テスト（`*.test/spec.{ts,tsx,mts,cts,js,jsx,mjs,cjs}`）と安全な文書拡張子（`docs/**` 配下の `.md`/`.mdx`/`.txt`/`.rst`/`.adoc`/画像/`.pdf`）のみに限定（`docs/conftest.py`・`src/login.spec.sh` を除外）。さらに `TreeChange.symlink`（mode `120000`）を導入し、全シンボリックリンクの追加・変更・置換を `tier2` 強制とした。 |
| #7 | low | fixed-now | `src/gate/risk.ts`：組み込みの機微パス判定（マニフェスト・lockfile・CI/インフラ/セキュリティ・認証/DB）を大文字小文字非区別（`matchesAnyIgnoreCase`）へ変更し、`PACKAGE.JSON`・`dockerfile`・`.GitHub/workflows/ci.yml` 等を `tier2` に分類。 |
| #8 | low | fixed-now | `src/gate/exports.ts`：`isFunctionExprBodyBrace` で `function (...) [: Ret]\n{` の改行 `{` を ASI 境界と誤認しないよう修正。 |
| #9 | low | fixed-now | `src/tree/store.ts`・`src/gate/risk.ts`：`oldMode === "120000" || newMode === "120000"` で `symlink: true` を付与し、`src/index.ts` のリンク先張り替え（`120000 -> 120000`）や新規シンボリックリンク追加を `tier2`（`symlink changed:`）へ昇格。 |
| #10 | low | fixed-now | `src/gate/exports.ts`：`skipBindingDefault` で分割代入の既定値内の `<...>` ジェネリック型引数を `skipGenericAngles` で読み飛ばすよう修正。 |
| #11 | high | fixed-now | `src/gate/exports.ts`：`<<` を 2 文字トークン化し、`skipGenericAngles` の `allowEqDefault` を `TYPE_PARAM_BEFORE`（`=`, `(`, `,`, `:`, `=>`, `?`, `async` 等）限定に変更して `1 << 10, CriticalApi = 2 >> (1)`・`fn() < 10, CriticalApi = y > (0)`・`async <T = Record<string, number>>(x: T) => x, CriticalApi = 1` の取りこぼしを解消。 |
| #12 | high | fixed-now | `src/gate/exports.ts`：数値リテラルの生表記保持、テンプレートリテラル文字列チャンクのトークン化、`decodeStringEscape` によるエスケープ正規化（`"\n"` と `"n"` の区別）を実装。 |
| #14 | high | fixed-now | `src/gate/exports.ts`：`skipAngleTypeArgsAt` で `=>` およびコメント・テンプレートを読み飛ばし、`looksLikeGenericFnAfterGt` でも `(...)` 内の `//`・`/* */`・テンプレートを読み飛ばすよう修正。 |
| #15 | medium | fixed-now | `src/gate/exports.ts`：`skipTemplateTail` で `${` 進入時に `ternaryDepth.push(0)` を追加し、`lastColonWasTernary` で三項演算子の `:` 直後の `{ ... }` をブロックではなくオブジェクトリテラルとして判定するよう修正。 |
| #16 | medium | fixed-now | `src/gate/exports.ts`：`skipDecoratorsAndModifiers` でジェネリック付きデコレータ `@ns.dec<string>(1)` に対応、`scanArrowChainEnd` で関数型を返すアロー関数の戻り値型を保持、`NO_ASI_BEFORE` に `"readonly"` 等を追加、`classSignature` のメンバー走査で `skipTypeParamAngles` により `run<T = string>(...)` の `=` 途中打ち切りを解消。 |
| #18 | low | fixed-now | `src/tree/store.ts`・`src/gate/risk.ts`・`src/gate/desk.ts`：非 UTF-8 パスで `[hex:...]` 付与前の `matchPath` / `oldMatchPath` を保持し、`protectedPaths`（`protected/*.ts`）やマニフェスト（`**/package.json`）・API 検査の拡張子照合に用いるよう修正（表示・`protectedHits` には衝突しない `[hex:...]` 付きパスを維持）。 |

---

## Round 4 レビューパネル指摘（#19〜#34、Claude Mythos 5.2 / Gemini 4 Carbon、対象 `39a38f7`）の追撃修正

変更前（`39a38f7`）に RED テストを追加して失敗再現を確認したうえで、全 16 件を修正・検証した（別スレッド M3-3 の `mutator` 実行中のため本ターンも `mutator` 未実行）。

| ID | 重要度 | 処分 | 箇所と修正内容 |
| --- | --- | --- | --- |
| #19・#28 | medium / high | fixed-now | `src/gate/exports.ts`：`<<` の 2 文字トークン化を廃止して単一 `<` に戻し、`skipGenericAngles` で先頭リテラル除外と隣接 `<<` の「ジェネリック関数型 `<T...>(...)` かビットシフトか」判別を導入（`1 << 10` と `Map<<T>(x: T) => T, number>` / `make<<T, U>(...) => T>()` / `Promise<<T = { id: string }>(...) => ...>` を両立）。 |
| #20 | medium | fixed-now | `src/gate/exports.ts`：`initializerPublicSigAt` に複合式（三項演算子等）内のトップレベルアロー連鎖を抽出するフォールバックを追加し、`c ? (a: string) => 1 : (b: number) => 2` の引数変更検出を復元。 |
| #21 | medium | fixed-now | `src/gate/exports.ts`：`exports["name"] = ...` / `module.exports["name"] = ...` のブラケット記法を直接抽出し、その他の動的・条件分岐・ネストした CommonJS 変更（`Object.defineProperty`/`Object.assign`・`if (...) module.exports = ...`・IIFE 内 `exports.x = ...`）は fail-closed（`uninspected: true` → `tier2`）に倒すよう修正。 |
| #22 | medium | fixed-now | `src/gate/exports.ts`：`isAsiBoundary` でメンバーアクセス（`x.readonly`・`x.of` 等）による ASI 誤抑止を解除し、ジェネリック終端 `>` 改行後に宣言開始語（`function` 等）が来る場合を ASI 境界と認め、さらに `trySkipRegex` が正規表現生表記を返すことで `/a/g` 後の誤抑止も解消。 |
| #23・#31 | low / medium | fixed-now | `src/gate/exports.ts`：`objectLiteralSignature` へ `localDecls` を渡し、省略記法 `{ verifyToken }`・識別子値 `{ k: verifyToken }`・スプレッド `{ ...obj }` のローカル宣言シグネチャを解決。ブラケット記法 `exports["verifyToken"]` も直接抽出。 |
| #24 | low | fixed-now | `src/gate/risk.ts`：`protectedPaths` の照合も大文字小文字非区別（`matchesAnyIgnoreCase`）へ統一。 |
| #25 | low | fixed-now | `src/gate/risk.ts`：`isDocOrTestPath` から JS/JSX 実行可能な `.mdx` およびエージェント指示書・隠しドットディレクトリ配下の Markdown（`AGENTS.md`・`CLAUDE.md`・`.claude/**` 等）を除外し、`tier0` に落ちないよう修正。 |
| #26 | low | fixed-now | 本台帳：Round 3 の #3 の処分表記を `fixed-now` から `deferred-to-nightly（一部 fixed-now）` へ訂正し、Survived key 全件採取が `mutator` 禁止制約により次回 `nightly` へ先送りである事実を明記。 |
| #27 | high | fixed-now | `src/gate/exports.ts`：`findDeclBodyOpen` を `findDeclBodySpan`（`{ open, end }`）へ置換し、本体なしの `declare module "*.svg";` 等で `;` / ASI 境界に当たった際にファイル末尾へ飛ばさず正確な文末へ進めるよう修正。 |
| #29 | high | fixed-now | `src/gate/exports.ts`：`looksLikeJsxOpen` で `<const T = string>(...) =>` の既定型付き const 型パラメータを JSX と誤認しないよう修正し、`jsx_tag` のタグ名状態を 3 状態（`name`/`after_name`/`attrs`）化して `<Select <(x: string) => void> />` の空白後 `<...>` を正しく型引数として処理。 |
| #30 | medium | fixed-now | `src/gate/exports.ts`：`isArrowReturnColonAt` を追加し、三項演算子真分岐のアロー戻り値型注釈 `(x): number => x` の `:` で `ternaryDepth` を誤消費しないよう修正。 |
| #32 | medium | fixed-now | `src/gate/exports.ts`：`classSignature` で公開クラスフィールドの `=` 右辺から `initializerPublicSigAt`（アロー／関数式／オブジェクト等）を抽出するよう拡張し、`collectLocalDecls` で `import x = require(...)` / `import x = Ns.Y` の参照先を保持するよう修正。 |
| #33 | low | fixed-now | `src/gate/exports.ts`：`isFunctionExprBodyBrace` で戻り値型内の `=>` や `(...)`（`() => number`・`(string | number)`）を越えて `function` の仮引数 `(...)` まで遡るよう修正し、`isAsiBoundary` で改行後タグ付きテンプレートリテラルを継続扱いとした。 |
| #34 | low | fixed-now | `src/gate/exports.ts`：`trySkipRegex` が `"/"` ではなく生表記（`/^admin-[0-9]+$/i` 等）をトークン値として保持するよう修正。 |

---

## Round 5 レビューパネル指摘（#35〜#46、Claude Mythos 5.2 / Gemini 4 Carbon、対象 `c611d0c`）の追撃修正

変更前（`c611d0c`）に RED テストを追加して失敗再現を確認したうえで、全 12 件を原則ベースで修正・検証した（別スレッド M3-3 の `mutator` 実行中のため本ターンも `mutator` 未実行）。

| ID | 重要度 | 処分 | 箇所と修正内容 |
| --- | --- | --- | --- |
| #35・#40 | medium / high | fixed-now | `src/gate/exports.ts`：`isTopLevelStmtStart` で `if/while/for/with (...)`・`else`・`do` 直後を無条件トップレベル文から除外し、さらに未処理の `exports` 参照または `module.exports` / `module["exports"]` がファイル内に 1 箇所でも残れば一括で fail-closed（`uninspected: true` → `tier2`）に倒す原則へ置換（`__exportStar`・`__export`・`Object.defineProperties`・`Reflect.defineProperty`・`exports.x \|\|=`・`const e = exports`・分割代入・別名仮引数 IIFE・改行 `if` を全網羅）。 |
| #36・#43 | medium | fixed-now | `src/gate/exports.ts`：`collectLocalDecls` を 2 パス化してローカル変数・クラス内から他ローカル宣言を推移的に解決し、`initializerPublicSigAt` で単一識別子エイリアス・`require("...")`・ラッパー呼び出し（`Object.freeze({ verify })` 等）のシグネチャを追跡。 |
| #37・#45 | low | fixed-now | `src/gate/exports.ts`：後ろ向き推測の `isFunctionExprBodyBrace` を廃止し、`scanStatementEnd` で `function`・`class` 式を前向きにヘッダ＋本体 `{ ... }` ごと一括スキップ（`scanFunctionHeaderEnd` で `(...)`/`[...]` 戻り値型も含め全形式に対応）。 |
| #38 | low | fixed-now | `src/gate/risk.ts`：`isDocOrTestPath` の先頭でドットディレクトリ（`.claude/**`・`.husky/**` 等）をテスト判定より前に除外し、さらに `CLAUDE.local.md`・`AGENTS.override.md`・`SKILL.md`・`skills/`・`commands/`・`prompts/`・`rules/` 等の指示書も `tier0` から除外。 |
| #39 | high | fixed-now | `src/gate/exports.ts`：`skipGenericFnTypeParamList` を新設し、隣接 `<<` をジェネリック関数型引数とみなす条件を「先頭が識別子＋`<...>` 後に `(...) =>` が続く場合のみ」へ厳格化して `flags << 2, CriticalApi = a > (0) ? b > (1) : 0` 退行を解消。 |
| #41 | medium | fixed-now | `src/gate/exports.ts`：`prev.value === ">"` の ASI 許可を `startsUnambiguousDecl`（名前付き宣言・`type X =`・`const/let/var/export/import/declare` 等）のみに限定して `<Fn>\n function () {}`・`count >\n type` 退行を解消し、`prevIsMember` に `?.` を追加・`NO_ASI_BEFORE` から `"of"` を除外。 |
| #42 | medium | fixed-now | `src/gate/exports.ts`：`parenCouldBeArrow` スタックで呼び出し括弧 `foo()` とアロー仮引数括弧 `(x)` を区別して `flag ? foo() : (x: number) => x` の `ternaryDepth` リークを解消し、`isArrowReturnColonAt` で `angles > 0` 中の `=>` を 2 文字スキップして `Result<(y: string) => void, Error>` に対応。 |
| #44 | medium | fixed-now | `src/gate/exports.ts`：`classSignature` のフィールド初期化子終端走査で、次行先頭の計算プロパティ名メンバー（`[Symbol.iterator]()` 等）を検出して初期化子を終了するよう修正。 |
| #46 | low | fixed-now | `src/sandbox/claude/secret-scan.ts`・`src/gate/risk.ts`：`matchGlob` に `{ ignoreCase?: boolean }`（正規表現 `/iu` フラグ）を追加し、`.toLowerCase()` による `U+0130`（`İ` → `"i\u0307"`）の 2 コード単位展開を回避して `?test/**` 一致を維持。 |

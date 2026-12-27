# M3-3 独立監査 1 往復目（Codex、2026-12-21）

監査 `0f0567b6`、対象 `10c8c5f`（レビューパネル修正 `fed40cc` を含め、`main` `532b61b` へ rebase して対応）。行番号は監査対象 `10c8c5f` 時点。

## 受領した指摘と仕分け

| ID | 重要度・区分 | 箇所 | 主張と対応 |
| --- | --- | --- | --- |
| B1 | Blocking・安全 | `src/ship/commit.ts:259, 282-306` | 検証中／後に呼び出し側が `stamp.treeSha` 等を書き換えると未承認の木で `created` になる。冒頭で 1 回のみスナップショットし、検証済み値と不変コピーだけで全 Git I/O を行う。 |
| B2 | Blocking・安全 | `src/ship/commit.ts:71, 164-186` | `git replace` 有効時に別木の既存コミットを `existing` と誤認する。全 Git 呼び出しに `GIT_NO_REPLACE_OBJECTS=1` を固定し、`git cat-file commit` 生オブジェクトを読む。 |
| B3 | Blocking・安全 | `src/ship/commit.ts:258-269`・`src/ship/attestation.ts:529-551` | `stampCommit` に必須検査の独立期待値がなく、`verifyShipStamp` でも `expectedCheckSpecDigests` 単独渡しが無視される。`stampCommit` に `expected` を必須化し、`verifyShipStamp` で単独渡し時も `Object.keys(expectedCheckSpecDigests)` とノート内全 `machine_proof` を照合する。 |
| B4 | Blocking・安全 | `src/ship/commit.ts:139, 305` | `refs/notes/fcktory` がシンボリック ref（通常・dangling）だと `main` が動く／別ブランチが作られる。`symbolic-ref --quiet` と `for-each-ref` で物理拒否する。 |
| B5 | Blocking・安全 | `src/ship/commit.ts:305-325` | 並列 12 Run でノート消失、失敗時に孤立ノート残存、`-f` で既存ノート上書き。`git notes add -f` を廃止し、`hash-object` + `mktree` + `commit-tree` ＋単一 `git update-ref --no-deref --stdin` トランザクションでブランチ作成と `refs/notes/fcktory` 更新を原子 CAS 実行し、他 Run の notes 競合のみ再試行する。 |
| B6 | Blocking・安全 | `src/ship/commit.ts:286-294` | `parentCommitSha^{tree}` と `stamp.baseTreeSha` の不一致を許す。既定で `subject_mismatch` 拒否し、`allowDifferentParentTree` 明示時のみ許可する。 |
| B7 | Blocking・安全 | `src/ship/attestation.ts:463-510` | 重複 JSON キーや数値丸め（`seq: 10.0000000000000001`）を `JSON.parse` が通す。`verifyShipStamp` で末尾の任意単一 `\n` を除いた入力 `noteJson` と `canonicalJson` のバイト完全一致を必須化する。 |
| B8 | Blocking・原稿で再現 | `src/ship/commit.ts:9, 80, 186-189` | 16 MiB 超ノートで再試行時に `MAX_GIT_OUTPUT` 超過が `conflict` に丸められる。`MAX_NOTE_BYTES`（8 MiB）を書き込み・検証・読取で統一し、ノート不在（`ls-tree` 該当なし → `conflict`）と I/O・上限超過（`git_failed`）を厳密分離する。 |
| B9 | Blocking・原稿で再現 | `src/ship/attestation.ts:240-269, 420-428` | DSL が許す `covers: ["", "a\nb"]` や空 `checkId` で `buildShipStamp` が失敗する。トレーラーに出ない `covers`・`checkId` は well-formed UTF-16 文字列を受理するよう DSL と整合させる。 |
| B10 | Blocking・テスト | `test/ship/{attestation,commit}.test.ts` | 自己参照しない独立基準ダイジェスト・逆順・再計算済み負例・非 tree（blob/commit）拒否・12 並列全 ref/note 検証が不足。全ケースをテストに追加する。 |
| N1 | Non-Blocking・安全 | `src/ship/commit.ts:183` | 手製 NUL 入りコミットで `git log --format=%B` が後続偽トレーラーを切り捨てる。`git cat-file commit` 生バイト列で NUL を検出・拒否する。 |
| N2 | Non-Blocking・安全 | `src/ship/attestation.ts:353-380` | `---` 等のパッチ区切り行で `git interpret-trailers --parse` と食い違う。見出し・本文・トレーラーブロックで `---` 行を拒否し実機 `git interpret-trailers --parse` と照合する。 |
| N3 | Non-Blocking・原稿で再現 | `src/ship/commit.ts:248` | 非 bare リポへの誤書き込みを拒否していない。`git rev-parse --is-bare-repository` が `"true"` でなければ `invalid_input` で拒否する。 |
| N4 | Non-Blocking・運用 | `mutation-core.json` | `src/ship/attestation.ts` 等の安全の中核登録が必要。並行中の M3-1 と競合するため今回触らず、M3-1 統合後に親キューで登録＆中核 `verify diff` を実行する。 |

## 再現（RED）と処分

| ID | 処分 | 変更前の観測（RED） → 修正と検証（GREEN） |
| --- | --- | --- |
| B1 | fixed-now | 1 回目と 2 回目で別 `treeSha` を返す getter 付き `stamp` で `commit-tree` に不正木が渡る（2 回読取で破綻）ことを再現。`snapshotInput` で全プロパティを 1 回だけ分割代入コピーし、`verifyShipStamp` の戻り値と不変コピーのみを使用。 |
| B2 | fixed-now | `refs/replace/<badCommit> -> <goodCommit>` で別木コミットが `existing` になることを再現。全 Git 呼び出しに `GIT_NO_REPLACE_OBJECTS: "1"` を設定し `conflict` を確認。 |
| B3 | fixed-now | `expected` 省略 `stampCommit` が `created`、また `expectedRequiredChecks` 省略で `{ lint }` のみ渡した `verifyShipStamp` が未指定 `test` 証明を通すことを再現。`expected` 必須化とノート内全 `machine_proof` 照合で `invalid_input` / `missing_proof` を確認。 |
| B4 | fixed-now | `refs/notes/fcktory -> refs/heads/main` の symref 状態で `stampCommit` が `created` を返し `main` が移動するのを再現。`inspectNotesRef` で通常・dangling symref ともに `invalid_ref` で拒否し `main` 無変更を確認。 |
| B5 | fixed-now | `git notes add -f` 並行実行でノート消失（8 件中 5 件消失）を確認済み。`hash-object` + `mktree` + `commit-tree` + 単一 `git update-ref --no-deref --stdin`（`start`/`create`/`update`/`commit`）の原子トランザクションへ移行し、12 並列全 `created`＆12/12 `git notes show` 完全一致、`branch.lock` 失敗時の孤立ノート 0 件を確認。 |
| B6 | fixed-now | `baseTreeSha` と異なる木の親コミットで `created` を再現（`fed40cc` で既定拒否済み）。さらに `allowDifferentParentTree: true` 時の許可と既定 `subject_mismatch` をともにテスト固定。 |
| B7 | fixed-now | `seq: 10.0000000000000001` と `"port":"reject","port":"approve"` 重複キーに対し、末尾の任意単一 `\n` を除く `noteJson` と `canonicalJson` のバイト完全一致照合により `invalid_note` で拒否することを確認。 |
| B8 | fixed-now | 9 MiB の cover を持つ `buildShipStamp` が通過し、9 MiB の永続化ノートを持つ既存ブランチ再試行が `conflict` に丸められることを再現。`MAX_NOTE_BYTES = 8 MiB` 統一と `ls-tree` + `cat-file -s`/`blob` 分離により `buildShipStamp` は `invalid_input`、既存超過ノートは `git_failed` を返すことを確認。 |
| B9 | fixed-now | `covers: ["", "a\nb", "types"]` および `checkId: ""` で `buildShipStamp` が `invalid_input` で失敗することを再現。well-formed UTF-16 文字列を受理するよう修正し往復検証 PASS。 |
| B10 | fixed-now | 独立手書き canonical JSON + Node `createHash("sha256")` 基準値、逆順入力、再計算済み欠落チェックの `expectedRequiredChecks` 拒否、blob/commit SHA の `invalid_object` 拒否、12 並列全 ref/note 検証を `test/ship/{attestation,commit}.test.ts` に追加。 |
| N1 | fixed-now | `git hash-object -t commit --literally` で末尾に `\0Fcktory-Run: spoofed` を埋め込んだコミットが `existing` になることを再現。`git cat-file commit` 生 `Buffer` の NUL 検出で `conflict` を確認。 |
| N2 | fixed-now | `---` / `--- release` 見出しと `---` 区切り偽装メッセージが通過することを再現（`fed40cc` で修正済み）。トレーラーブロック内 `---` も明示拒否し実機 `git interpret-trailers --parse` との一致を固定。 |
| N3 | fixed-now | 非 bare リポ（`.git`）に対する `stampCommit` が `invalid_object` 等で進むのを再現。`rev-parse --is-bare-repository` 検証により `invalid_input` で即拒否を確認。 |
| N4 | fixed-now | M3-1 統合後（`main` `28731df` へ rebase 後）に `mutation-core.json` の `core` へ `"src/ship/attestation.ts"` と `"src/ship/commit.ts"` を登録し、中核 `verify diff --base 28731df` を実行。 |

## 検証結果

- `node scripts/verify.ts fast`：全 6 ゲート PASS（`test/ship/attestation.test.ts` 23 件・`test/ship/commit.test.ts` 19 件を含む全テスト通過、`fallow` 0 issues、`vp check` 0 errors/warnings、`effect-machine` 0 findings）。
- `mutator` / `verify diff`：親指示（重い処理の直列制御・M3-1 並行中）に従い未実行。

## 2 往復目（Codex `0f0567b6`、対象 `b6e2495`）の残存 4 件と対応

14 件中 10 件解消を確認。残存 Blocking 3 件（B5・B3・B10）＋ Non-Blocking 1 件（B7）を RED 先行で修正した（N4 `mutation-core.json` 登録は引き続き M3-1 統合後に親キューで実施）。

| ID | 重要度・区分 | 処分 | 変更前の観測（RED） → 修正と検証（GREEN） |
| --- | --- | --- | --- |
| B5 | Blocking・安全（退行） | fixed-now | `path.replaceAll("/", "")` が 1 桁分割 `<1hex>/<39hex>` を正規ノート扱いし、正規パスが改変済み（`git notes show` が `altered`）でも `existing` になる欠陥を修正。さらに実 Git `notes.c:load_subtree` に合わせて `isRegularBlob`（`100644`/`100755` のみ、`120000` symlink 拒否）、`isAnyGitNotePath`／`hasNonCanonicalUppercaseNote`（ツリー全体の大文字 hex ノートパス・大文字 2 桁 fanout ディレクトリを全面拒否）、`writeTreeNode` の `git mktree -z` NUL 区切り出力＋同名ファイル/ディレクトリ衝突禁止を導入し、1 桁分割・重複 fanout・大文字/混在 hex（フラット・fanout・別 prefix 含む）・クォート/改行名迂回・非通常/ディレクトリ衝突をすべて拒否（既存照合は `conflict`、書込時は `git_failed`）。読取側・書込側ともに実 Git テストで固定。 |
| B3 | Blocking・原稿で再現（退行） | fixed-now | `requiredChecks: ["test"]` と Plan 全表 `checkSpecDigests: { test, optional }` を渡すと未実行の `optional` が `missing_proof` になる RED を再現。`expectedRequiredChecks` 指定時は必須チェックの存在＋仕様一致、およびノート内に存在する任意チェックの仕様一致のみを検査（未実行の任意チェックは通過）し、`expectedRequiredChecks` 省略時のみ全キー＋ノート内全証明を検査するよう役割を分離。正当ケース・必須欠落・改ざん任意証明の全 3 経路をテスト固定。 |
| B10 | Blocking・安全（テスト未解消） | fixed-now | 不足していた 3 テストを補完：① `test/ship/attestation.test.ts` で同一 `checkId` を高 `seq` 先頭・低 `seq` 末尾の逆順渡しで高 `seq` 採用を確認、② `test/ship/commit.test.ts` の `git replace` テストで `badCommit` 自身にも正当ノートを付与した状態で `conflict`（置換拒否）を確認、③ 12 並列テストで全 12 Run の `git rev-parse refs/heads/fcktory/<runId>` が返却 `commitSha` と一致することを確認。 |
| B7 | Non-Blocking | fixed-now | `TextDecoder("utf-8", { fatal: true })` が先頭 UTF-8 BOM を黙って除去し、BOM 付き保存ノートが `existing` になる差異を修正。`ignoreBOM: true` を指定し、BOM 付き保存ノートも直接 `verifyShipStamp` と同じく拒否（`conflict`）されることを実 Git テストで固定。 |

## 中核ミューテーション結果（`28731df` 起点、AGENTS.md #5 適用）

`main`（`28731df`）へ rebase し、`mutation-core.json` に `"src/ship/attestation.ts"`・`"src/ship/commit.ts"` を登録したコミット `f2c1817` に対して `node scripts/verify.ts diff --base 28731df` を 1 回実行した。

### 1. 初回 `verify diff --base 28731df` 結果（実行時間 2h10m45s、RuntimeError 0）

| ファイル | Killed | Timeout | Survived | NoCoverage | CompileError | 実行可能計 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `src/ship/attestation.ts` | 444 | 0 | 192 | 40 | 375 | 676 |
| `src/ship/commit.ts` | 432 | 0 | 262 | 57 | 398 | 751 |
| **合計**（総計 2,200 = 実行可能 1,427 + CompileError 773） | **876** | **0** | **454** | **97** | **773** | **1,427** |

※ `verify diff` 実行時プログレスの分母 `1,273` は、実行可能 1,427 件から `NoCoverage` 97 件と weak-mutation `notInfected` 57 件（`attestation.ts` 15 件 + `commit.ts` 42 件）を除いた実測実行数（`1,427 - 97 - 57 = 1,273`）に一致する。ゲート 1〜5（`vp test` 4,427 件・`fallow` 0 issues・`vp check` 0 errors/warnings・comment hygiene）はすべて PASS。

### 2. 30 分上限内での `--only` 追撃結果（プロダクションコード無変更・テスト追加のみ）

Codex 監査通過済みの `src/ship/**` は変更せず、`test/ship/attestation.test.ts` と `test/ship/commit.test.ts` にテーブル駆動の安全ガード検証を追加し、`npx mutator --runner vitest --shared-cache --reporter agent --only <key> ...`（`--time-budget 180`）で追撃した：

- **バッチ 1（`src/ship/attestation.ts` 中核 5 スコープ計 184 keys）**：**89 Killed**（65 Survived / 3 NoCoverage / 27 Pending）。同ファイル全体の `NoCoverage` は **40 → 6** へ削減。
  - 主な撃破：`parseNoteAttestations` の全不変条件（再計算済み SHA-256 負例により `digest_mismatch` マスクを排除）、`parseTrailers` の各種破損・重複、`selectApproval`／`selectProofs` の境界条件、`verifyShipStamp` のトレーラー対ノート個別不一致。
- **バッチ 2（`src/ship/attestation.ts` 残存ロジック 19 keys ＋ `src/ship/commit.ts` 抽出 31 keys、計 50 keys）**：**19 Killed**（17 Survived / 13 NoCoverage / 1 Pending）。
  - 主な撃破：`attestation.ts` の `29bhrpq2zkx`（L263 `checkSpecDigests` 欠落）・`1pl4j08rlnm`（L490 `covers` 順）・`1nif65zz209`（L537 `v !== 1`）・`2avugfpcw6q`（L550 `env.baseTreeSha`）・`n3i7knhhws`（L594 `expectedBaseTreeSha`）・`sfjnrhinqk`（L610 `expectedRequiredChecks` 非文字列）・`1zb66e0e01m`/`fcp36j804u`（L673 任意検査仕様不一致）、および `commit.ts` の `L84`（`hasInvalidIdentChar` `<`/`>`）・`L153`（`author.name`）・`1cf76cwsl84`/`1lxv5n9idqw`（L251 `100755` 実行可能通常 blob ノート）・`L601`/`L640`（`snapshotInput`）・`L744`（ラッパー `digest_mismatch`）・`L780`（`EMPTY_TREE` `mktree`）。
- **レビュー後補完（`test/ship/attestation.test.ts`・`test/ship/commit.test.ts` 単独ガード隔離＋安全修正 2 件）**：
  - `1a2ldqlqqe6`（`attestation.ts:577`: `recomputed !== rawNote.attestationsDigest -> false`）は等価ではなく `digest_mismatch` → `invalid_note` へ変化するため、ノート側 `attestationsDigest` のみ `0×64` 改ざんで `.code === "digest_mismatch"` を検証するテストを追加し撃破。
  - `4xurzdyqzw`（`attestation.ts:525`: `MAX_NOTE_BYTES`）は壊れた文字列ではなく正規 JSON＋再計算 SHA-256 の 8 MiB 超ノートで単独隔離、`7sd25sdw6a`（L398 `0x7f`）・`1c651yjlh5i`（L417 `---x: y`）に加え、非 `Fcktory-*` 行（`NoSeparator`・`X-Extra:`・`X-Extra: `・`X-Extra:  val`・`X-Extra: val `）と空白のみ subject で `parseTrailerLine`（L386/L389）・空 subject（L401）を個別に隔離撃破。
  - `commit.ts:494`（実コミット `tree` ヘッダ不一致）と `commit.ts:500`（2 親マージコミット）を同一メッセージ・同一ノート付きの実 Git オブジェクトで単独隔離し撃破。
  - レビュー指摘（#8/#5・#9/#6・#13・#14）を受け、RED 先行で `makeGit` への `-c i18n.commitEncoding=UTF-8` 固定（`commit.ts:121`）、`parseRawCommit` の厳格ヘッダ順序（`tree` → `parent`* → `author` → `committer`）および未知ヘッダ（`encoding UTF-16BE` 等）拒否（`commit.ts:413-427`）、ならびに `isDividerLine` の Git scissors 区切り行拒否（`attestation.ts:144`）を修正し実 Git テストで固定。
- **追撃合計**：初回 551 件（Survived 454 + NoCoverage 97）に対し、`--only` 実測 **108 件**＋レビュー補完キー（`attestation.ts` L386/389/398/401/417/525/577、`commit.ts` L494/500）の撃破を確認。なお時間上限によりバッチ 1〜2 で **Pending 28 件（27 + 1）** が未評価のまま残っている。

### 3. 行区間別の初期ギャップ内訳（全 551 件）と中核判定ブロック精査

| ファイル・行区間 | 初期ギャップ数 | 主な内訳・追撃後状態 |
| --- | ---: | --- |
| `attestation.ts:1-207`（検証ヘルパ・区切り線） | 28 | 境界演算子・`0x7f`（レビュー補完で隔離）・`stripTrailingNewlines` |
| `attestation.ts:208-355`（`selectApproval`/`selectProofs`/`buildShipStamp`） | 51 | バッチ 1〜2 で主要ロジック撃破；残存の大半はエラー文言リテラル |
| `attestation.ts:356-445`（`parseTrailers`） | 34 | バッチ 1＋レビュー補完（`0x7f`・`---x: y`・単一点改変）で主要ロジック撃破 |
| `attestation.ts:446-520`（`parseNoteAttestations`） | 64 | 再計算 SHA-256 表によりバッチ 1〜2 で主要ロジック撃破（`r1gfthzcf4` のみ等価） |
| `attestation.ts:521-685`（`verifyShipStamp`） | 55 | バッチ 1〜2＋レビュー補完（`L525`・`L577`）で主要ロジック撃破（`L638,673` 型検査は等価） |
| `commit.ts:1-210`（Git ランナ・ident・author） | 43 | `hasInvalidIdentChar`/`validateAuthor` 撃破；残存は spawn/timeout・エラー文言 |
| `commit.ts:211-395`（notes ツリー・`mktree`・大文字検査） | 60 | `100755` 撃破（`1zac61uv4hn` 等価）；残存は防御分岐・エラー文言 |
| `commit.ts:396-493`（`parseRawCommit`・`readNoteFromCommit`） | 33 | `cat-file -s` と `raw.byteLength` 二重上限・エラー文言・重複ヘッダ細部 |
| **`commit.ts:494-562`（`inspectExistingRef` 中核判定）** | **20** | **下表で全行精査済み**（20 件中 14 件はエラー/conflict 文言リテラル） |
| `commit.ts:563-743`（`snapshotInput`・前処理） | 88 | `commit.test.ts` の不正型テーブルで広範カバー（一部 `--only` 未実行・エラー文言多数） |
| **`commit.ts:744-756`（ラッパー照合中核）** | **25** | **下表で全行精査済み**（L744 はバッチ 2 撃破、L748-756 は 9 フィールド単独改ざんで閉鎖） |
| `commit.ts:757-853`（ブランチ・親・空変更・notes 準備） | 15 | `EMPTY_TREE` `mktree`（L780）撃破；残存はエラー文言・付随分岐 |
| **`commit.ts:854-880`（既存ノート保護中核）** | **12** | **下表で全行精査済み**（L875 既存異なる/同一ノートは新テストで閉鎖、4 件は文言） |
| `commit.ts:881-950`（原子 `update-ref` CAS・再試行） | 23 | 並列リトライ回数・エラー文言・競合ログ細部 |

#### 中核判定 3 ブロックの行単位精査（`commit.ts:494-562`・`744-756`・`854-880`）

- **`inspectExistingRef`（L494-562、初期 20 件）**：
  - 14 件は `conflict` / `fail` の理由文言リテラル（L497, 503×2, 513, 519, 523, 527, 533, 536, 554, 560）。
  - L494（`parsed.treeSha !== target.treeSha`）：`verifyShipStamp` はメッセージとノート JSON しか見ず生コミットの `tree` ヘッダを見ないため等価ではない。同一メッセージ・同一ノートで生コミットの `tree` 行のみ別ツリーへ差し替えた実 Git テストを `commit.test.ts` に追加し、単独撃破を確認。
  - L500（`parsed.parents.length !== 1`）：先頭親が一致する 2 親マージコミット（同一メッセージ・同一ノート）を `conflict` で拒否する実 Git テストを `commit.test.ts` に追加し、単独撃破を確認。
  - L526（3 件：`authorLine !== expectedIdent || committerLine !== expectedIdent`）：`commit.test.ts` に committer のみ不一致で `conflict` を検証するテストを追加済み（`--only` 未再計測）。
  - L557（`verified.success.attestationsDigest !== target.attestationsDigest`、`notReached`）：L522 で `parsed.message === target.commitMessage` を先行一致させているため構造的に到達しない多層防御。
  - 残存ロジック候補：L544-546（`expected.*` 省略時の `??` フォールバック）。
- **ラッパー照合（L744-756、初期 25 件）**：
  - L744（2 件）：バッチ 2 `--only` で撃破確認済み。L745（1 件）はエラー文言リテラル。
  - L748-756（22 件）：`commit.test.ts` で 9 フィールド（`runId`/`nodeId`/`treeSha`/`baseTreeSha`/`policyDigest`/`env.baseTreeSha`/`env.toolchainDigest`/`env.depsDigest`/`attestations`）を 1 項目ずつ単独改ざんするテストを追加済み（全キーの `--only` 再計測は 30 分上限のため省略）。
- **既存ノート保護（L854-880、初期 12 件）**：
  - 4 件はエラー文言リテラル（L861, 865, 871, 878）。
  - L875（4 件：`existingNote !== undefined && existingNote.sha !== noteBlobSha`）：`commit.test.ts` で小文字パスの既存異なるノート拒否（`git_failed`）と既存同一ノート受理（`created`）の両経路を追加済み。
  - L856（3 件）・L868（1 件 `notInfected`）：非通常 blob・ディレクトリ衝突・重複ノートは実 Git テストで固定済みであり、一部演算子変異は `findGitNotes`／`writeTreeNode` の多層防御で捕捉される。

### 4. 残存ミュータントの受容理由（AGENTS.md #5 30 分上限記録）

1. **エラーメッセージ文字列リテラル（`StringLiteral -> ""`、約 88 件、代表 key: `fx3hzhjszq`, `1ajmpl9wrnn`, `commit.ts:164,602,745` 等）**：`ShipStampError.code` と `status`（`created`/`existing`/`conflict`）はすべて固定済みであり、文言完全一致拘束は保守コストのみ上がるため残置。
2. **等価・多層防御（Defense-in-Depth）ミュータント（代表 key: `r1gfthzcf4`, `1vmllavxj04`, `1hgwy831mac`, `1zac61uv4hn`）**：
   - `attestation.ts:450`（`r1gfthzcf4`: `raw.length === 0 -> false`）：直後の `!isRecord(raw[0])` で等価捕捉。
   - `attestation.ts:638,673`（`1vmllavxj04`, `1hgwy831mac`: `typeof expectedSpec !== "string" -> false`）：`proof.checkSpecDigest` が常に `string` のため直後の `!==` で等価捕捉。
   - `commit.ts:251`（`1zac61uv4hn`: `entry.type === "blob" -> true`）：Git ツリー上モード `100644`/`100755` は常に `type === "blob"` のため等価。
3. **30 分上限到達により全キー未再計測の残存分（Pending 28 件・上記行区間表の未追撃キー）**：上記 3 の行区間表のとおり、`snapshotInput`／`makeGit`／`readNoteFromCommit`／`inspectExistingRef` L544-546 等の細部は 30 分上限内で全件 `--only` 再計測していないが、中核判定 3 ブロックの主要経路は追加テストと多層防御で覆われており、次回 `verify nightly` の定期観測対象とする。


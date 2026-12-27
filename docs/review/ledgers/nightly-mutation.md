# 夜間の変異テスト・マイルストーン締め台帳

`AGENTS.md`（2026-12-20 改訂）に基づき、夜間の差分ミューテーション（`verify nightly`）およびマイルストーン締めの全体ミューテーション（`verify cold`）で残った生き残り（`Survived` / `NoCoverage`）を記録する台帳です。安全の中核（`mutation-core.json`）と中核の外（実 OS 結合テスト・適合テストで主に検査する殻・CLI・駆動部）を分けて記録します。

## 2026-12-21（M2 締め基準値：`14cb2cc7140d..d1a9efd`）

- **対象**：M2 全 94 コミット（`base: 14cb2cc7140d` → `head: d1a9efd`）
- **参照ログ**：`/tmp/fck-m2-cold.log`、`/tmp/fck-parent/nightly-2026-12-21.txt`

### 1. 実行結果の要約

| 実行 | 対象範囲 | 所要時間 | ゲート 1〜5・7 | ミューテーション結果 |
| --- | --- | --- | --- | --- |
| `node scripts/verify.ts cold` | 一時 worktree（`d1a9efd`）で全実行時ソース（キャッシュなし・12,291 件） | 89 分 23 秒 | 1〜5 PASS（4,189 テスト） | `Survived 319` / `NoCoverage 263` / `Pending 0` / `RuntimeError 0` / `missing none`（中核外の殻を含むためゲート 6 で停止） |
| `node scripts/verify.ts nightly --base 14cb2cc7140d` | M2 で変わった全実行時ソース（14,068 行を `.mutator/snapshot.json` へ記録） | 95 分 13 秒 | 1〜5・7 PASS | `Killed 5,594` / `Timeout 44` / `Survived 333` / `NoCoverage 263` / `CompileError 6,653` / `Ignored 1,181` / `RuntimeError 0` |

> **運用上の発見（`scripts/verify.ts` への申し送り・M3 候補）**
>
> 1. `verify nightly` は全 14,068 件の計測自体は正常完了したが、`scripts/verify.ts:484` の `runBin("mutator", ...)` が `spawnSync` 既定の `maxBuffer`（約 1 MiB）で `--reporter agent` の標準出力を切り詰め、`JSON.parse` で `SyntaxError: Unexpected end of JSON input` となった。本記録は完了済みの `.mutator/snapshot.json` から直接集計した。
> 2. `verify cold` は 2026-12-20 の「安全の中核 / 中核の外」分離以前のまま全実行時ソース（`FCK_SANDBOX_IT=linux|mac` が必要な殻・CLI を含む）を 1 件の生き残りで落とす設定になっている。M3 以降で `maxBuffer` 引き上げと `cold` の判定基準整理を検討する。

### 2. 安全の中核（`mutation-core.json`）の内訳

- **合計**：`Killed 2,525` / `Timeout 18` / `Survived 45` / `NoCoverage 9` / `CompileError 2,735` / `Ignored 11` / `RuntimeError 0`
- **検出率（`Killed + Timeout` / `Killed + Timeout + Survived + NoCoverage`）**：**97.9%**（2,543 / 2,597）
- 以下の 9 ファイル以外のすべての中核ファイル（`src/engine/decide.ts`・`attest.ts`・`plan.ts`・`src/reducer/**`・`src/mcp/**`・`src/quota/policy.ts`・`src/ir/check-specs.ts`・`src/tools/fingerprint.ts`・`src/sandbox/{spec,paths,connect-policy}.ts`・`linux/{bwrap-args,systemd-args,seccomp}.ts`・`mac/sbpl.ts`・`claude/{args,seal,prompt,outcome}.ts` 等）は **Survived 0 / NoCoverage 0**。

| ファイル | Killed | Timeout | Survived | NoCoverage | 確認結果・根拠 |
| --- | ---: | ---: | ---: | ---: | --- |
| `src/tree/store.ts` | 179 | 2 | 23 | 4 | 3a-4 / 3a-5 台帳（`2026-12-20-m2-iso-audit-gemini.md`）で記録済みの等価・プラットフォーム分岐（`TreeDiff` サービス名、`MAX_GIT_OUTPUT`、git stdin のエラー／中断、期限の `>`、gitlink、`cat-file` の検証、Linux 専用経路） |
| `src/sandbox/claude/secret-scan.ts` | 116 | 5 | 10 | 1 | 3a-4 / 3a-5 台帳で記録済みの等価（`lineCounter`、提出／パスが無いときの空ファイル扱い等） |
| `src/tree/worker.ts` | 59 | 0 | 3 | 4 | 3a-4 / 3a-5 台帳で記録済みの OS 分岐（Mac 単体実行では Linux 専用 `sudo find` 経路が `NoCoverage`；Lima 結合テストで実測通過） |
| `src/sandbox/claude/stream.ts` | 172 | 0 | 3 | 0 | 3 件とも等価確認済み：`hrbk3kq417`（L70 `value >= 0` → `>`、0 加算は同一）、`120fvgxnl9t`（L221 既定引数 `knownSecrets = []` → `["Stryker was here!"]`）、`9jsqo83xnd`（L227 `catch` 内の `return unchanged` 削除 → 次行 `!isObject(parsed)` で同一結果） |
| `src/engine/start.ts` | 61 | 0 | 2 | 0 | 2 件とも等価確認済み：`255cdjovzzo`（L135）・`2fjuj5gsrko`（L175）`instructions === undefined` の分岐（`undefined` プロパティは `JSON.stringify` で省略され永続化結果が同一） |
| `src/tools/check-outcome.ts` | 61 | 0 | 1 | 0 | 等価確認済み：`w3bx1xmd24`（L41 `read.slice(1)` → `read`、`if (read[0] === "--test")` 配下のため `read[0]` は常に検査条件に一致しない） |
| `src/store/lease.ts` | 24 | 2 | 1 | 0 | 等価確認済み：`ptm0u2et6q`（L28 `Context.Service` の識別タグ文字列 `"fcktory/store/DriveFence"` → `""`） |
| `src/store/proof-cache.ts` | 3 | 0 | 1 | 0 | 等価確認済み：`gxxgi28ru1`（L50 `reusedFrom === undefined` → `false`、`{ reusedFrom: undefined }` は `JSON.stringify` で省略され同一） |
| `src/quota/ledger.ts` | 1 | 2 | 1 | 0 | 等価確認済み：`1p3ebs7pvbi`（L23 `Context.Service` の識別タグ文字列 `"fcktory/quota/QuotaLedger"` → `""`） |

**安全の中核に本物のバグ（未検出の安全欠陥）は 0 件。**

### 3. 中核の外（殻・CLI・駆動部）の内訳

実 OS（macOS Seatbelt / Lima Linux `bwrap + systemd-run`）の適合テスト・結合テスト・2 往復の独立監査で主に検査している範囲です。単体テストのみを回すミューテーションでは OS 固有分岐や結合起動部分が `Survived` / `NoCoverage` になります。

- **合計**：`Killed 3,069` / `Timeout 26` / `Survived 288` / `NoCoverage 254` / `CompileError 3,918` / `Ignored 1,170` / `RuntimeError 0`

| ファイル | Killed | Timeout | Survived | NoCoverage | 主な検査手段 |
| --- | ---: | ---: | ---: | ---: | --- |
| `src/cli/run.ts` | 18 | 0 | 43 | 70 | Mac / Lima `test/cli/run.it.test.ts`（SIGKILL 再開・SSE・SIGTERM）・M2 最終監査 APPROVED |
| `src/cli/live.ts` | 9 | 0 | 12 | 94 | Mac / Lima `test/cli/run.it.test.ts`（2-UID 権限・broker・SSE）・M2 最終監査 APPROVED |
| `src/sandbox/claude/executor.ts` | 67 | 7 | 43 | 21 | Mac / Lima `claude-executor.it.test.ts`・本物 `claude -p` 受け入れ通過・3a-4/3a-5 監査 APPROVED |
| `src/tools/snapshot-runner.ts` | 189 | 0 | 49 | 7 | Mac / Lima `snapshot-runner.it.test.ts`・3b-1/3b-2 監査 APPROVED |
| `src/engine/drive.ts` | 169 | 10 | 47 | 2 | `test/engine/` 結合・クラッシュ・lease 競合・quota 待機テスト・Codex 監査 APPROVED |
| `src/sandbox/claude/ephemeral-home.ts` | 8 | 0 | 4 | 41 | Mac / Lima 結合テスト・3a-4/3a-5 監査 APPROVED |
| `src/cli/run-spec.ts` | 101 | 0 | 35 | 5 | `test/cli/run.test.ts`・M2 最終監査 APPROVED |
| `src/sandbox/claude/sweeper.ts` | 40 | 0 | 19 | 11 | Mac / Lima 結合テスト（PATH_MAX 掃除・生存 Box 保護）・3a-5 監査 APPROVED |
| `src/sandbox/claude/token.ts` | 9 | 0 | 7 | 1 | 3a-5 監査 APPROVED |
| `src/engine/services.ts` | 1 | 0 | 8 | 0 | サービス定義タグ文字列等 |
| `src/sandbox/claude/broker-host.ts` | 5 | 0 | 4 | 1 | Mac / Lima 結合テスト・3a-5 監査 APPROVED |
| `src/ir/dsl.ts` | 376 | 0 | 5 | 0 | `test/ir/` oracle 群 |
| `src/sandbox/linux/cgroup.ts` | 13 | 0 | 4 | 0 | Lima Linux 適合テスト（L1〜L4・S4） |
| `src/sandbox/mac/records.ts` | 24 | 0 | 2 | 0 | macOS 適合テスト（S4） |
| `src/engine/join.ts` | 55 | 0 | 2 | 0 | `test/engine/` oracle 群 |
| `src/engine/region.ts` | 27 | 1 | 2 | 0 | `test/engine/` oracle 群 |
| `src/sim/script.ts` | 95 | 0 | 0 | 1 | シミュレーション oracle 群 |
| `src/engine/tree.ts` | 60 | 0 | 1 | 0 | `test/engine/`・`verify cold` L19 `seg.kind === "par"` |
| `src/sandbox/types.ts` | 1 | 0 | 1 | 0 | 型・サービス定義 |

## 2026-12-21（夜間定期実行：`76d46e3..67984b5`）

- **対象**：M2 最終 CLI レビュー 2〜3 往復目（`4f8e6f9`・`67984b5`、変更された実行時ソース 3 件：`src/cli/live.ts`・`src/cli/run-spec.ts`・`src/cli/run.ts`、`--include-test-changes` によりインポート先を含む）
- **実行結果**：`node scripts/verify.ts nightly` **7/7 PASS**（46 分 17 秒、ゲート 1〜5・7 PASS、4,194 テスト通過）
- **件数**：`Killed 5,671` / `Timeout 36` / `Survived 315` / `NoCoverage 327` / `CompileError 6,729` / `Ignored 1,128` / `RuntimeError 0`
- **参照ログ**：`/tmp/fck-parent/nightly-2026-12-21-r2.txt`
- **`refs/fcktory/nightly`**：`67984b5eed7d` へ自動更新済み

### ファイル別内訳（生き残り・未通過のみ）

#### 安全の中核（新規生き残り 0 件）

`test/cli/run.test.ts` の変更に伴う `--include-test-changes` 経由で再掲された 4 ファイルのみで、いずれも上節（M2 締め基準値）および 3a-3〜3a-5 台帳で等価・OS 分岐と確認済みの同一項目。

| ファイル | Survived | NoCoverage | 備考 |
| --- | ---: | ---: | --- |
| `src/tree/store.ts` | 23 | 4 | 上節と同一（既記録の等価・Linux 分岐） |
| `src/sandbox/claude/secret-scan.ts` | 10 | 1 | 上節と同一（既記録の等価） |
| `src/sandbox/claude/stream.ts` | 3 | 0 | 上節と同一（3 件とも等価確認済み） |
| `src/tree/worker.ts` | 3 | 4 | 上節と同一（OS 分岐） |

#### 中核の外（監査見逃しの本物の欠陥 0 件）

変更された `src/cli/{live,run-spec,run}.ts` の `Survived` は主にヘルプ文言・OS 分岐・結合テスト（`FCK_SANDBOX_IT`）で検証済みの `claimStore` 等であり、監査が見落とした本物の欠陥はありませんでした。

| ファイル | Survived | NoCoverage |
| --- | ---: | ---: |
| `src/cli/live.ts` | 13 | 166 |
| `src/cli/run.ts` | 28 | 76 |
| `src/sandbox/claude/executor.ts` | 43 | 21 |
| `src/tools/snapshot-runner.ts` | 49 | 7 |
| `src/engine/drive.ts` | 50 | 0 |
| `src/cli/run-spec.ts` | 43 | 4 |
| `src/sandbox/claude/ephemeral-home.ts` | 4 | 41 |
| `src/sandbox/claude/sweeper.ts` | 17 | 0 |
| `src/sandbox/claude/token.ts` | 7 | 1 |
| `src/engine/services.ts` | 6 | 0 |
| `src/sandbox/claude/broker-host.ts` | 4 | 1 |
| `src/ir/dsl.ts` | 5 | 0 |
| `src/sandbox/linux/cgroup.ts` | 4 | 0 |
| `src/sandbox/mac/records.ts` | 2 | 0 |
| `src/sim/script.ts` | 0 | 1 |
| `src/sandbox/types.ts` | 1 | 0 |

## 2026-12-22（M3 締め基準値：`1933c19..778ead7`）

- **対象**：M3（#4：耐久 Human Gate・証跡刻印・冪等 PR 出荷・`fcktory capture`）全 8 単位（M3-0a〜M3-5b、`base: 1933c19` → `head: 778ead7`）
- **参照レポート**：`.mutator/cold-2026-12-22.txt`（M3-0a で改修した `node scripts/verify.ts cold` により、一時 worktree `778ead7` で全 92 実行時ソース・29,861 ミュータントを欠損ゼロ・JSON 途切れゼロで完全計測）
- **補足**：`verify fast` 全 6 ゲート（4,461 テスト）・`FCK_SANDBOX_IT=mac` M3 端から端まで受け入れ 4/4（19.19 秒）・`pnpm models`（M2 468 状態＋M3 285 状態・全 17 反例）通過済み。

### 1. 実行結果の要約

| 区分 | ファイル数 | Killed | Timeout | Survived | NoCoverage | Pending | RuntimeError | CompileError | Ignored | 検出率 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 全体（missing: 0） | 92 | 11,380 | 241 | 3,843 | 1,312 | 0 | 3 | 11,886 | 1,196 | 69.3% (11,621/16,776) |
| **安全の中核（core）** | 42 | 7,133 | 179 | 2,972 | 835 | 0 | 2 | 6,439 | 19 | **65.8% (7,312/11,119)** |
| 中核の外（non-core） | 50 | 4,247 | 62 | 871 | 477 | 0 | 1 | 5,447 | 1,177 | 76.2% (4,309/5,657) |

- **`RuntimeError` 3 件の内訳（すべて変異自身の即死＝実質検出相当であり実行基盤の故障なし）**：
  1. `src/ship/commit.ts:139:23`（`id=giwj3nvnaq`、`StringLiteral ""`、`write EPIPE`）
  2. `src/surface/types.ts:133:17`（`id=1vh6cesa2uc`、`StringLiteral ""`、`Invalid regular expression` による読込時即死）
  3. `src/tree/store.ts:184:37`（`id=1irqtted914`、`StringLiteral ""`、`The "" encoding is not supported` による `TextDecoder` 初期化時即死）

### 2. 安全の中核（`mutation-core.json`・42 ファイル）の内訳

- **M2 既存の中核 30 ファイルはすべて `Survived 0 / NoCoverage 0`（退行ゼロ）**：`src/engine/{attest,decide,plan}.ts`・`src/ir/check-specs.ts`・`src/mcp/submit.ts`・`src/quota/{ledger,policy}.ts`・`src/reducer/reduce-run.ts`・`src/sandbox/claude/{args,home,outcome,prompt,seal}.ts`・`src/sandbox/{connect-policy,generation,paths,spec}.ts`・`src/sandbox/linux/{bwrap-args,seccomp,systemd-args}.ts`・`src/sandbox/mac/sbpl.ts`・`src/store/{events,executions,idempotency,lease,proof-cache,sql}.ts`・`src/tools/{check-outcome,fingerprint}.ts`・`src/tree/git-args.ts`。
- 残存がある 12 ファイルの内訳（詳細・key・受容理由は各単位台帳および `.mutator/cold-2026-12-22.txt` 参照）：

| ファイル | Killed | Timeout | Survived | NoCoverage | 確認結果・根拠 |
| --- | ---: | ---: | ---: | ---: | --- |
| `src/gate/exports.ts` | 2,017 | 159 | 2,060 | 549 | 本番 5 依存制約による手書き字句解析＋`oxc-parser` 差分オラクル・Codex 監査 2 往復＋レビュー 5 往復（#1〜#46）で保護。`docs/review/ledgers/2026-12-21-m3-1-audit-codex.md` 記録済み（30 分上限ルール適用） |
| `src/ship/shipper.ts` | 433 | 1 | 209 | 105 | M3-4 新規登録（自動レビュー 3 往復 #1〜#31 全修正＋実 bare Git/模擬 HTTP API＋Mac E2E 通過）。今後 `nightly`・M4 で高優先箇所を段階的に穴埋め |
| `src/ship/commit.ts` | 534 | 1 | 178 | 33 | Codex 監査 2 往復＋レビュー 3 往復＋追撃 108 件撃破済み。`docs/review/ledgers/2026-12-21-m3-3-audit-codex.md` に内訳・理由記録済み（`RuntimeError 1` は上記 `giwj3nvnaq`） |
| `src/ship/github-app.ts` | 172 | 1 | 149 | 49 | M3-4 新規登録（自動レビュー 3 往復全修正・PKCS#1/PKCS#8 鍵・秘密非漏洩検証済み）。今後 `nightly` で段階的に穴埋め |
| `src/ship/github-api.ts` | 184 | 0 | 122 | 68 | M3-4 新規登録（自動レビュー 3 往復全修正・422 回収・削除フォーク fail-closed 検証済み）。今後 `nightly` で段階的に穴埋め |
| `src/tree/store.ts` | 499 | 5 | 120 | 25 | M2/M3-1 台帳記録済み（Linux 分岐・防御分岐・エラー文言、`RuntimeError 1` は上記 `1irqtted914`） |
| `src/ship/attestation.ts` | 575 | 0 | 103 | 1 | Codex 監査 2 往復＋追撃検証済み（`NoCoverage` は 1 件のみ、残存は主にエラー文言・多層防御）。`2026-12-21-m3-3-audit-codex.md` 記録済み |
| `src/gate/risk.ts` | 293 | 0 | 14 | 0 | M3-1 追撃で既知分 0 件化後の Round 3〜5 追加分岐（`NoCoverage 0`）。`2026-12-21-m3-1-audit-codex.md` 記録済み |
| `src/sandbox/claude/secret-scan.ts` | 122 | 3 | 10 | 1 | M2 既記録の等価 11 件のみ（M3 変更箇所 0 件） |
| `src/tree/worker.ts` | 59 | 0 | 3 | 4 | M2 既記録の OS 分岐（Linux 専用 `sudo find`） |
| `src/sandbox/claude/stream.ts` | 172 | 0 | 3 | 0 | M2 既記録の等価 3 件 |
| `src/engine/start.ts` | 74 | 0 | 1 | 0 | M2 既記録の等価 1 件（`1twqch7j1jy`）のみ（M2 の 2 件から減少） |

### 3. 中核の外（50 ファイル）の主な内訳

M3 新規追加の CLI・Surface・Capture・Gate 殻（`src/surface/{types,http}.ts`・`src/cli/{gate,capture}.ts`・`src/capture/{capture,schema}.ts`・`src/gate/{desk,diff}.ts`）および M2 からの殻・駆動部を含め、合計 `Killed 4,247 / Timeout 62 / Survived 871 / NoCoverage 477`（76.2%）。実 CLI・実 Seatbelt の結合テスト（`test/cli/m3-acceptance.it.test.ts`・`test/cli/run.it.test.ts`）および各単位の自動レビュー 3 往復で動作と安全境界を検証済み。



## 2026-12-23（未完了：`30f159f`、`0afabf6..30f159f`、件数なし）

- **対象**：`30f159f`。前回の位置 `refs/fcktory/nightly`（`0afabf6`）からの差分。
- **件数**：なし。Killed・Timeout・Survived・NoCoverage・RuntimeError のどれも得られていないので、ファイル別の内訳と中核／中核の外の仕分けもない。`.mutator/nightly-*.txt` は作られていない。`refs/fcktory/nightly` は `0afabf6` のまま（次回は同じ範囲から回る）。
- **1 回目**：03:01 開始。2 時間の上限で停止（41 ファイルの変更。件数なし。出力は変異テスト以外の 6 ゲートの PASS だけ）。
- **2 回目**：05:01 ごろ開始。変異テスト以外の 6 ゲートは PASS（テスト 5036 件）。mutator は変異なしの dry run（86.6 秒）で次の 1 件が落ち、88.5 秒で FAIL した。
  - `test/sandbox/files/tools.test.ts`「is never read while a process swaps a file and a directory for links to it」：`ENOTEMPTY`（`fck-files-*` の `rmSync`）。
  - 推定（未確認）：`swapper.kill("SIGKILL")` は終了を待たないため、`afterEach` の `rmSync` と rename が競合する。テストの後始末の不安定さで、製品コードの欠陥を示すものではない。このファイルだけを 5 回実行すると毎回 35 件すべて通った。
  - 直し：ブランチ `m4-1b3-live` の `b3e6d7f`（試験が補助プロセスの終了を待ってから片付ける）。
- **次回**：範囲を分けて回す。今夜の 3 回目は回さない（指揮の指示）。

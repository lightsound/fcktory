# fcktory M2〜M4 高速化・実装方針 独立相談（Claude Mythos 5.2）

- 調査日: 2026-12-19（読み取り専用。リポジトリ内では検査コマンドを一切実行していない）
- 根拠にしたもの: `scripts/verify.ts` / `package.json` / `vite.config.ts` / `.fallowrc.jsonc` / `docs/*.md` / `src/**` / `test/**`、`node_modules/@mizchi/mutator@0.5.9`（`src/run.ts`・`reuse.ts`・`coverage-cache.ts`・`since.ts`・`snapshot-store.ts`・`execute.ts`・`config.ts`、`mutator-core/src/plan.ts`、`mutator-vitest/src/session.ts`）、`node_modules/@tanstack/oracles@0.0.7`（`oracle-gaps/args.mjs`・`index.mjs`）、`node_modules/effect@4.2.1/src/**`、および既存の `.mutator/snapshot.json`・`.mutator/report/mutation.json`（前回実行の記録）の集計
- 「実測」と書いた数値は上記の既存キャッシュを集計したもの。「見積もり」と書いた数値は未計測で、導入時に 1 回測って確かめる必要がある
- Opus 5.5 側の出力は読んでいない

---

## 0. 結論

1. **遅さの主因は「テストが多い」ことではなく「ミュータント 1 件ごとにプロセスを fork して Effect 一式を読み込み直す固定費（中央値 0.79 秒）」×「毎回ほぼ全件やり直し」**。両ツールとも増分キャッシュを標準装備しているのに、現行設定がそれを自分で捨てている（`oracle-gaps --no-store`、`package.json`/`tsconfig.json` 編集による mutator スナップショット全失効、巨大テストファイルによる判定の連鎖失効）。
2. **ゲートは 2 階層＋補助 2 つ**にする: `verify:fast`（<20 秒・ミューテーション無し）、`verify`（統合時・暖機キャッシュ前提で 1〜3 分）。補助として `verify:diff`（子スレッドが引き渡し前に 1 回・差分だけ 30〜90 秒）と `verify:cold`（マイルストーン締めに裏で 1 回・キャッシュ無しの基準実行）。
3. **「全ランタイムファイルにオラクル所有を強制」「全ミュータント生存 0」を I/O アダプタにまで適用するのをやめる**。M2〜M4 で増えるコードの大半は子プロセス・ソケット・git の薄い殻で、ここに同じ規則を当てると過剰モックと恒真テストを量産する。純粋な核（方針ビルダー・判定関数）だけを「生存 0」に固定し、殻は実プロセスの適合テストで見る。
4. **`src/engine/simulate.ts`（1,622 行）は「本エンジンの原型」ではなく「台本つき再帰インタプリタ」**で、状態をクロージャ内の `Map` に持つためクラッシュ再開もゼロスロット Gate も原理的にできない。M2 の最初の作業として、純関数 `advance(ir, RunState) → 次の手` ＋ 薄いドライバ ＋ 差し替え Layer（台本／本物）に割る。これで simulate は「本エンジン＋台本 Layer」になり 2 重エンジンが消える。
5. **M2〜M4 の新規 src は合計 約 2,800 行**を上限目標にする（M2 約 1,270 / M3 約 540 / M4 約 990）。設計書どおり全部作ると倍以上になる。

### 削るべき過剰実装 Top 3

| # | 削る／後回しにするもの | 根拠 |
|---|---|---|
| 1 | **M4 の `devin` アダプタ**（＋ `par` の `any`/`quorum` 合流） | 残枠一覧に devin のアカウントが無く、実機カナリアを 1 回も流せない。合流も M4 の目標パイプライン（設計コンペ→試作→検査→異種監査）は `all`/`allSettled` だけで組める |
| 2 | **M3 の `oxc-parser` AST リスク階層 と `refs/notes/fcktory`** | Tier 0 無音出荷は設計書自身が「M4 実績後」と先送りしており、M3 では階層がカードの飾りにしかならない（制御を何も変えない）。M3 はパス glob の 2 値ラベル 40 行で足りる。notes はトレーラーと役割が重複 |
| 3 | **M2 の `QuotaLedger` に `persistence/RateLimiter`・`CircuitBreaker` を使う案** と **4 社フォールバック** | 両モジュールは各 1,500〜1,700 行の「手元で数える流量制御」で、ベンダーが返す残量％と `resetsAt` を記録して待つだけの台帳とは別問題。M2 時点で CLI は 1 つしか無いのでフォールバック先も存在しない。台帳は約 90 行で書ける |

---

## 1. テーマ 1: 検証パイプラインの高速化と過剰テスト抑制

### 1.1 既存キャッシュから取れた実測

`.mutator/snapshot.json`（3.2 MB）と `.mutator/report/mutation.json`（20 MB）の集計:

| 項目 | 値 |
|---|---|
| 生成ミュータント | 3,687 |
| 型検査で棄却（`CompileError`、実行されない） | 2,018（55%） |
| 実際にテスト実行されたミュータント | 1,668（全件 Killed）＋ Ignored 1 |
| 実行 1 件あたり | 平均 1,265 ms / 中央値 793 ms / p90 2.0 秒 / p99 10.4 秒 / 最大 35.3 秒 |
| 実行時間の単純合計 | 2,110 秒（既定 4 並列で約 8.8 分、これに型検査と dry run が乗る） |
| テスト 2,871 件を直列に流した本体時間の合計 | 23.5 秒（1 件平均 8 ms） |
| ミュータントを覆うテスト数 | 中央値 9 / p90 129 / 最大 387（200 件以上に覆われるものが 108 個） |
| マシン | 8 コア / 24 GB |

ファイル別（実行時間の合計が大きい順・上位）:

| ファイル | 実行数 | 合計 | 平均 |
|---|---|---|---|
| `src/engine/simulate.ts` | 351 | 480 秒 | 1.37 秒 |
| `src/ir/doctor.ts` | 325 | 344 秒 | 1.06 秒 |
| `src/store/executions.ts` | 173 | 241 秒 | 1.39 秒 |
| `src/hygiene/comment-hygiene.ts` | 215 | 134 秒 | 0.62 秒 |
| `src/store/events.ts` | 76 | 130 秒 | 1.71 秒 |
| `src/ir/dsl.ts` | 129 | 126 秒 | 0.97 秒 |
| `src/cli/cli.ts` | 58 | 124 秒 | 2.14 秒 |

ミューテータ別（実行されたもの）: `StringLiteral` 518（31%）、`ConditionalExpression` 311、`EqualityOperator` 203、`ArrayDeclaration` 128、`ObjectLiteral` 117、`BlockStatement` 89。

### 1.2 依頼文の前提に対する訂正と、原因の分解

依頼文の「全 2,871 テストを約 3,700 ミュータントごとに実行」は実装と違う。mutator は dry run でミュータントごとの被覆テストを記録し、**覆うテストだけを、前回の殺し屋を先頭に並べ、最初の失敗で打ち切る**（`mutator-core/src/plan.ts` の `selectTests`/`order`）。それでも遅い理由は次の 4 つ。

1. **1 件ごとの固定費が支配的**。テスト本体は平均 8 ms なのに 1 件 0.8 秒かかる。`mutator-vitest/src/session.ts:249-252` が `isolate: true` / `pool: 'forks'` を固定しており（CLI から変えるフラグは無い）、ミュータントごとに fork したワーカーがテストファイルと `effect`・`@effect/platform-node`・SQLite 層を読み込み直す。つまり**効く変数は「テスト数」ではなく「実行されるミュータント数」と「1 件が触るテストファイル数」**。
2. **スナップショットの全失効**。`reuse.ts:25` の `ENV_FILES` は `package.json`・`pnpm-lock.yaml`・`tsconfig.json`・`pnpm-workspace.yaml`＋ランナー設定（`vite.config.ts`）で、どれか 1 文字でも変わると `envHash` が変わり全件コールドになる。作業ツリーには `package.json`（+4 行）と `tsconfig.json`（+24 行）の未コミット変更があり、M1 中に何度か全失効していたはず。
3. **判定の連鎖失効**。Killed の再利用条件は「殺したテストが 1 つでも無傷で残っている」こと（`plan.ts` `canReuse`）。テストの指紋は**テストファイル全体＋それが import する補助ファイルのハッシュ**（`coverage-cache.ts` `testFileHashes`）なので、
   - テストファイルを 1 行直すと、そのファイルが殺していたミュータントが全部やり直しになる。`test/engine/simulate.oracle.test.ts` は 1 ファイルで 345 件、`test/ir/doctor.oracle.test.ts` は 291 件を殺している。
   - `test/support/harness.ts` は 29 テストファイル中 15 ファイルが import しており、ここを触るとその全部が失効する。
   - `test/ir/doctor.oracle.test.ts` は参照パイプラインを得るために `engine/simulate.ts` を import しており、simulate は store・mcp・stream・reducer の全部に依存する。`doctor` のテストが src のほぼ全域の変更で失効しうる（参照フィクスチャを別ファイルに出せば切れる）。
   - src 側も、変更した関数を通ったテストは「影響あり」とみなされ、そのテストが殺した他のミュータントもやり直しになる。1 本で全層を通る統合的なテスト（例: `simulate-pipeline > happy-path`）があるほど再利用率が落ちる。
4. **Gate 7 が Gate 6 と同じ仕事を別エンジンでもう 1 回、しかもキャッシュ無しでやっている**。`package.json` の `oracles` スクリプトは `--no-store` 付き。`oracle-gaps/index.mjs:684-693` によれば既定では証拠ストア（`$TMPDIR/oracle-gaps-<hash>/evidence.sqlite`、現物は 316 MB）を使い「増分の結果はコールドと一致する」ことを設計不変条件にしている。`--no-store` はその基準実行用のフラグで、毎回使うものではない。

### 1.3 実装を読んで確認できた、使えるフラグ

**`@mizchi/mutator@0.5.9`**

| フラグ／設定 | 実装上の意味 | 使いどころ |
|---|---|---|
| （既定動作） | `.mutator/snapshot.json` を関数スコープ単位で再利用。中断しても `*.resume.sqlite` から続きを再開 | 常時。失効させない運用が本体 |
| `--since <ref>` | `git diff <ref>` に触れたミュータントだけ実行・採点（＋殺し屋テストが消えたものを再確認）。未追跡ファイルは全行対象 | `verify:diff` |
| `--include-test-changes` | `--since` と併用。変更されたテストが覆う・import するコードも対象に入れる | `verify:diff` |
| `--scope node\|scope` | 差分の粒度（変更ノードだけ／囲む関数全体） | `verify:diff` は `scope` が安全側 |
| `--shared-cache` | スナップショットを Git 共通ディレクトリ（`.git/mutator/…`）に置き worktree 間で共有。パッケージ・選択範囲・環境ハッシュ別 | worktree 作成直後の暖機。ただし後述の注意あり |
| `-j, --concurrency <n>` | 並列ランナーセッション数。既定は CPU の半分（この機械では 4） | 統合役は 6、子は 2 |
| `--max-workers <n>` | dry run を含む総ワーカー上限 | 子スレッドの CPU 枯渇防止 |
| `--time-budget <s>` | 経過後は新規実行を始めない。残りは `Pending` | 子の探索用。**ゲートには使わない** |
| `--critical <glob>` / `// mutator-critical` | その範囲は未検出を 1 つも許さない（accept 済みを除く） | 核モジュールの固定 |
| `--threshold-break <n>` | スコアが n% 未満で exit 2 | 核以外 |
| `mutator accept <key> --reason` | 等価ミュータントを理由つきで受理（`mutator.accepted.json` をコミット） | メッセージ文字列など |
| `// mutator-disable-next-line <名前>: 理由` | 行・領域単位の無効化 | 同上（少数に限る） |
| `--minimal-relational` | `< <= > >=` を包摂最小集合に絞る | 常時オン候補 |
| `--skip-subsumed` | 内側に細かいミュータントがある粗いもの（文・ブロック・リテラル丸ごと除去）を省く。ヒューリスティック | `mutator skipped` で削減数を見てから判断 |
| `--kill-matrix` | 早期打ち切り無しで全被覆テストを流し、「何も殺さないテスト」「他に包摂されるテスト」を報告 | `verify:cold` でテスト削減候補を出す |
| `--experimental-callgraph` | 静的呼び出しグラフで繋がる生存者だけ再実行。値がテスト経由で流れる場合に見逃しうる | 使わない（健全性を落とす） |
| `--shard i/n` | ミュータントキーの安定分割。キャッシュとレポートは分割ごと | 複数マシンが無い今は不要 |
| `--only <key>` | 指定ミュータントだけ実行 | 生存者を潰す反復 |
| `mutator select-tests --since` | 変更で壊れうるテストを順位づけ（スナップショットから） | `verify:fast` のテスト絞り込み候補 |

**`@tanstack/oracles@0.0.7` `oracle-gaps`**

| フラグ | 実装上の意味 | 使いどころ |
|---|---|---|
| （既定動作） | 証拠ストアを使い、入力が変わらない単位は再利用 | 常時 |
| `--no-store` | 全単位を計算し直しストアも残さない（基準実行）。`--daemon` とは併用不可 | `verify:cold` だけ |
| `--audit-reuse <割合>` | ストアから再利用した判定の一部を実行し直して食い違いを報告 | `verify` で 0.05〜0.1 |
| `--diff-base <rev>` | その rev 以降に変わった行のミュータントだけ判定（未追跡ソースは全行）。レポートは partial 扱い | `verify:diff` |
| `--only` / `--gaps-of <dir>` | 指定 ID、または前回のギャップだけ再実行 | ギャップを潰す反復 |
| `--sample <n>` | ソースごとに固定シードで n 件抽出 | 新規モジュールの当たり付け |
| `--contexts <n>` | 暖機コンテキスト数。既定は並列度−2（この機械では 6） | 子は 2 |
| `--daemon` | Vitest セッションを保持する常駐プロセス経由 | 統合役だけ任意 |
| `--source` | 対象ファイル。**どれを渡すかは呼び出し側の判断**（全ファイル必須ではない） | 核だけに絞る |

`oracle-gaps` は「完走すればギャップがあっても exit 0」なので、`results.json` を読む現在の実装（`verify.ts:409-422`）は維持する。

### 1.4 ゲート設計

`scripts/verify.ts` に段を引数で渡す（`node scripts/verify.ts fast|diff|full|cold [--base <ref>]`）。`package.json` へのスクリプト追加は **M2 の最初のコミット 1 回だけ**にまとめる（編集のたびに mutator が全失効するため）。

| 段 | 誰がいつ | 中身 | 目標時間 |
|---|---|---|---|
| **`verify:fast`** | 子スレッドが編集のたび | Gate 1・2（プロセス内）→ `effect-tsgo vp check`・`fallow dead-code`・`effect-machine check` を**同時起動** → `vp test run`（全件） | **<20 秒**（見積もり 12〜18 秒） |
| `verify:diff`（補助） | 子スレッドが引き渡し前に 1 回 | fast ＋ `mutator --since <分岐元> --include-test-changes --scope scope -j 2 --max-workers 2 --fail-on-survived` ＋ 触った核ファイルがあれば `oracle-gaps --diff-base <分岐元> --source <該当だけ> --contexts 2` | 30〜90 秒（差分量に比例） |
| **`verify`** | 統合役が worktree を 1 本取り込むたび | fast ＋ `mutator -j 6`（`--since` 無し・スナップショット再利用・全ミュータントの判定が揃うこと）＋ `oracle-gaps --source <核の一覧> --audit-reuse 0.05`（ストア使用）＋ Gate 8 | **1〜3 分**（暖機時。新規 src 100 行あたり約 +5〜8 秒の見積もり） |
| `verify:cold`（補助） | マイルストーン締めに裏で 1 回 | 新しいスナップショットパス＋`--no-store`＋`--kill-matrix` | 10〜20 分（流れを止めない。結果が `verify` と食い違ったらそれ自体をバグとして扱う） |

設計上の要点:

- **`verify:fast` にミューテーションを入れない**。1 件 0.8 秒の固定費があるので 20 秒には収まらないうえ、編集途中の生存者を潰す作業こそが恒真テストの発生源になる。生存者と向き合うのは実装が一段落した `verify:diff` の 1 回に寄せる。
- **`vp test run` は絞らず全件**。本体合計 23.5 秒を 7 ワーカーで割れば壁時計 8〜12 秒の見積もりで、絞り込みによる見逃しリスクを取る必要がない。超えたら `vp test run --changed <分岐元>` に切り替える。
- **検査を直列 `spawnSync` から並列 `spawn` に変える**。`vp check`・`fallow`・`effect-machine check` は互いに独立。`pnpm run --silent` 経由の起動（1 回 0.3〜0.5 秒）もやめて `node_modules/.bin` を直接叩く。
- **mutator と oracle-gaps の重い実行は統合役だけが直列で行う**。子が 3 本同時にミューテーションを回すと 8 コアでは互いのタイムアウト判定を狂わせる。
- **`verify` が 3 分に収まる条件は「環境ファイルを触らない」こと**。依存追加やスクリプト変更が要るときは、それだけのコミットを切って直後に裏で暖機する。

### 1.5 設定案

`mutator.config.json`（この内容のうち `critical`・`thresholds`・`concurrency` は環境ハッシュに含まれないので、後から変えても失効しない。`minimalRelational` と `skipSubsumed` は含まれる）:

```jsonc
{
  "$schema": "./node_modules/@mizchi/mutator/schema/mutator.config.schema.json",
  "runner": "vitest",
  "concurrency": 6,
  "sharedCache": true,
  "minimalRelational": true,
  "critical": [
    "src/reducer/**", "src/store/**", "src/schema/**", "src/mcp/**",
    "src/engine/advance.ts", "src/engine/attest.ts",
    "src/sandbox/**", "src/seal/**"
  ],
  "thresholds": { "break": 90 },
  "reporters": ["json"]
}
```

- **核（`critical`）は未検出 0 のまま**。ここは現行と同じ強さ。
- **核以外（`cli`・`sim`・`stream/api`・アダプタの殻）はスコア 90% 以上**にし、残りは `mutator accept --reason` で理由を残す。`mutator.accepted.json` は別ベンダー監査の対象にする（黙って増やせない）。
- `--shared-cache` の注意: `reuse.ts` の `mergeSnapshot` は「今の作業木に存在するミュータント」の判定だけを残す。モジュール X を持たない worktree が後から書くと X の判定が落ちる。**共有キャッシュは「worktree 作成直後の暖機」としては効くが、分岐した worktree 間で判定を積み上げる用途には効かない**。統合役の `verify` で新規分がコールドになる前提で時間を見積もっている。

オラクル（Gate 7）の対象は「法則で語れる核」に限定する:

| オラクル所有を必須にする | 必須にしない（通常テスト＋mutator で見る） |
|---|---|
| `reducer/reduce-run`・`store/events`・`store/executions`・`store/idempotency`・`store/proof-cache`・`schema/event`・`mcp/submit`・`ir/dsl`・`ir/doctor`・`engine/*-machine`・（新）`engine/advance`・`engine/attest`・`quota/ledger`・`seal/scan`・`sandbox/*` の方針ビルダー | `cli/cli.ts`・`stream/serve.ts`・`stream/api.ts`・`hygiene/*`・`sim/*`・`harness/*` の殻・`sandbox/*` の spawn 部分・`git/*` |

現行 `verify.ts:401-404` は全ランタイムファイルにオラクル所有を強制しており、その結果 `test/cli/cli.oracle.test.ts` のように「ヘルプ文面や JSON 出力の例示テストにオラクルの衣を着せたもの」が生まれている。これは法則ではなく実装の写しで、恒真テストの入口になる。

### 1.6 過剰テスト・恒真テストを増やさないための規則

実測で見えている過剰の兆候:

- テスト 12,748 行 / src 6,704 行（1.9 倍）、テスト 2,871 件 / 実行ミュータント 1,668 件。
- `test/engine/machines.oracle.test.ts` は 753 テストで最初の殺し屋になったのが 25 件、`run-machine.oracle.test.ts` は 587 テストで 15 件。3 つの状態機械は合計 227 行。
- `test/schema/event.test.ts`（187 件）と `test/hygiene/comment-hygiene.oracle.test.ts`（222 件）は、最初の殺し屋としては 1 度も記録されていない。早期打ち切りがあるので「無駄」とは断定できないが、`--kill-matrix` で確かめる価値がある。
- 実行ミュータントの 31% が `StringLiteral`。型で縛られていない文字列（診断メッセージ・エラー理由）を殺すために、文面を写したテストが必要になっている。

規則案:

1. **文面だけの `StringLiteral` はテストで殺さず `accept`**（または診断は `code` で比較し `message` は対象外にする）。SQL・PRAGMA・イベント型名・ポート名のように意味を持つ文字列は従来どおり殺す。
2. **モジュールごとにテスト行数は src の 1.5 倍まで**を目安にし、超えるときは `--kill-matrix` の「包摂されるテスト」から削る。
3. **1 テストファイルは 250 行・1 つの `owns` まで**に分割する。連鎖失効の範囲が 1/5 程度になり、読む側も楽になる。`test/support/harness.ts` は `store` / `http` / `mcp` に 3 分割して凍結する。
4. **生存者を潰すテストを足す前に「そのコードは要るか」を先に問う**。mutator の `--reporter simplify` は「消してもどのテストも気づかないコード」を列挙する。生存者はテスト不足ではなく過剰実装の印であることが多い。
5. **1 つの src につきテストは 1 系統**。核はオラクルテストだけ、核以外は通常テストだけにする。現在は 11 の src に両方があり（通常側 計 約 3,250 行）、Gate 7 はオラクルだけで全ミュータントを殺すことを要求しているので、核では通常側が冗長になっている可能性が高い。`--kill-matrix` で包摂を確かめてから消す。
6. **純関数のテストに DB を使わない**。`test/store/executions.oracle.test.ts` は純関数 `compilePortSchema` の約 75 ケースごとに一時ディレクトリと SQLite を作っている。直接呼べば済む。
7. **I/O の殻にモックのオラクルを書かない**。殻は「純粋なビルダー（引数列・プロファイル文・フィルタのバイト列を返す関数）」と「spawn するだけの 20〜40 行」に割り、前者だけをミューテーションの核にする。

### 1.7 段を分けるときに塞ぐべき穴

- `verify.ts:363` が未検出として数えるのは `Survived` と `NoCoverage` だけ。`--since` や `--time-budget` を使うと未実行は **`Pending`** になり、今の実装では素通りする。`verify`（統合）では `Pending === 0` と `RuntimeError === 0` を必須にする。
- `verify:diff` の合格を「統合の合格」と取り違えないよう、最終行に段名を出す（`verify[diff]: …`）。
- `oracle-gaps` は partial 実行（`--diff-base`・`--sample`・`--only`）をレポートに記録する。`verify` では partial を不合格にする。
- Linux 専用の殻（`*.linux.ts`）は macOS では被覆できず `NoCoverage` になる。darwin では名前規約で除外し、Lima 内の `verify:linux` で同じゲートを通す。除外は名前規約 1 本に限り、任意の `exclude` は許さない。

### 1.8 期待値と、導入時に測ること

| | 現状 | 目標 | 根拠 |
|---|---|---|---|
| 編集ループ | 25〜35 分 | <20 秒 | ミューテーションを外し、検査を並列化 |
| 引き渡し前 | 同上 | 30〜90 秒 | 差分 300 行なら実行 80 件前後 × 0.8〜1.0 秒 ÷ 2 並列 |
| 統合 1 回 | 同上 | 1〜3 分 | 既存分は再利用、新規分のみ実行、6 並列 |
| M1 全体のコールド | mutator 単体で約 9 分＋Gate 7 | mutator 約 4.5〜6 分 | 6 並列化のみの効果（1,668 件 × 1.0〜1.27 秒 ÷ 6） |

未計測で、最初に測るべきもの: (a) `vp check` と `vp test run` の壁時計、(b) `mutator skipped --format json` での `--skip-subsumed` 削減数、(c) テストファイルの import 時間（`effect` の読み込みが 1 件 0.8 秒のどれだけを占めるか。ここが削れれば全段が比例して速くなる）、(d) ストア有効時の `oracle-gaps` 2 回目の時間。

---

## 2. テーマ 2: 現行 M1 コードベースの診断

### 2.1 規模と偏り

- src 22 ファイル 6,704 行（型のみ 3 ファイル 569 行を除くランタイム 19 ファイル 6,135 行）。
- `simulate.ts` 1,622 ＋ `doctor.ts` 1,038 ＋ `dsl.ts` 757 ＝ 3,417 行で **src の 51%、ミュータントの 44%、ミューテーション実行時間の 45%**。
- 設計書のアンチパターン 6「God File を作るな」に対し、`simulate.ts` は既に最大ファイルで 6 つの責務を持つ。

### 2.2 `src/engine/simulate.ts` の解剖

| 行 | 中身 | 本来の置き場所 |
|---|---|---|
| 32–179 | 参照パイプライン・配役・ポリシー（固定データ） | `src/sim/reference.ts`（または `examples/`）。モジュール最上位の即時実行なので「静的ミュータント」になり、読み込んだ全テストファイルで実行される |
| 181–221 | `checkShipAttestations`（出荷可否の判定） | `src/engine/attest.ts`。**M3 の `ship` が本番で使う本物のロジック**がシミュレータの中にある |
| 263–278 | `canonicalJson` ＋ `node:crypto` 直呼びのダイジェスト | 共通 `digest.ts`（設計書は `effect/crypto` を使うと決めている） |
| 280–336 | SSE の手書きパーサ | テスト補助へ。`effect/encoding/Sse` に `decode`/`makeParser` がある |
| 338–413 | JSON Schema からサンプル値を作る関数 | 台本 Layer へ |
| 570–679 | MCP の `initialize`→`tools/call` を手で叩くクライアント | テスト補助へ |
| 681–1060 | ノード 4 種の「実行」。実際は**結果を台本で決めている**（ループ内の最初の検査は `fail`、Gate は 1 回目 `pushback`・2 回目 `amend`、map のキーは固定の `"src/a.ts"`、`council_room` があれば指摘を 1 件出す） | 台本 Layer |
| 1062–1523 | 領域インタプリタ `executeRegion` | 純粋核 `advance` |
| 1525–1620 | SSE とスナップショットの一致検査・レポート | テスト（法則）側 |

本エンジンへ育てられない理由（設計の不変条件との衝突）:

1. **状態がイベント由来でない**。`activeLoopStates`・`nodeAttemptCounts`・`gateVisitCounts`・`currentTreeSha`・`execSeq` はすべてクロージャ内の変数。プロセスが落ちると失われ、不変条件 1「クラッシュ再開は `events` 再生」を満たせない。
2. **Gate で止まれない**。`executeRegion` は再帰の途中で `executeGateNode` を待つので、人間が数日かけて答える Gate ではファイバーとプロセスを握り続ける。不変条件 7「ゼロスロット待機」と両立しない。
3. **入れ子構造を実行時に推測している**。`pickContainer`（1076–1116）は「今のフロンティアの ID 集合が、どのループ・par・map の入口集合と一致するか」を毎ステップ総当たりし、同点なら大きい方を選ぶ。コンパイラが知っていた木構造を平坦化で捨て、実行時に当て直している。
4. **ポート名で成否を決めている**。`NON_ADVANCING_PORTS`（`"fail"`・`"pushback"` などの名前一覧）で進む／止まるを判断しており、不変条件 2「分岐は静的に宣言されたポートと辺だけで決まる」に反する。本物では「辺が繋がっていないポート＝終端」で決めるべき。
5. **並列が無い**。par の枝は `for` で順に実行され、`maxConcurrent`・`any`・`quorum` は解釈されていない。

### 2.3 周辺モジュールの診断

`simulate.ts` と `ir/types.ts` 以外は別エージェントに全文を読ませ、影響の大きい指摘は自分で grep して裏取りした（「裏取り済み」と書いたもの）。別スレッドが `doctor.ts`・`dsl.ts`・テストを編集中のため、行番号は数行ずれうる。

**重複（同じ概念の別実装）**

| 内容 | 場所 | 影響 |
|---|---|---|
| 「進まないポート名」の集合が 3 コピー（裏取り済み） | `dsl.ts:70`・`doctor.ts:51`・`simulate.ts:248` | 行数は小さいが、ポート名の文字列が配線の意味を決めており不変条件 2 に対する負債 |
| `portsOfNode` が 3 コピーで挙動も違う（裏取り済み） | `dsl.ts:182`・`doctor.ts:260`・`simulate.ts` | 重複除去の有無が食い違う |
| `canonicalJson` とダイジェスト経路が 2 系統（裏取り済み） | `dsl.ts:170`（`effect/crypto`）と `simulate.ts`（`node:crypto`、`undefined` の扱いが別） | 同じ値のダイジェストが経路で変わりうる |
| JSON Schema の走査と `$ref` 解決が 3 実装 | `doctor.ts`（strict 判定 約 200 行）・`executions.ts`（事前検査 約 140 行）・`simulate.ts`（サンプル生成） | 「`doctor` が通したグラフを `openExecution` が拒否する」食い違いの温床。現時点で一致しているかは未確認 |
| par・map・loop 予算・禁止フィールドの検証が `dsl` と `doctor` で二重 | `dsl.ts:475-624` と `doctor.ts:509-618` ほか | 約 70 行 |
| 状態語彙が 3 系統 | Run: `run-machine.ts`（`waiting_gate` あり）と `reducer/types.ts`（`none` あり）。Node: reducer・`node-exec-machine.ts`・SQL 文字列（`closed` は SQL にしか無い） | 同じ `runs` 行に 2 つの語彙が保存される |
| イベントの型と codec の二重記述 | `schema/types.ts` と `schema/event.ts` | 網羅性検査つきの意図的な重複だが、イベント 1 種の追加で 5〜6 箇所を触る。**M2 のイベント追加を契約コミットにまとめる理由** |

**effect-machine の実利用度**（裏取り済み）

- 本番コードから使われているのは `RunMachine` だけ（`events.ts`・`executions.ts`）。
- `NodeExecMachine`（69 行）と `GateMachine`（43 行）は `src/**` からの import がゼロで、テストと Gate 8 のためだけに存在する。一方で同じ遷移規則が SQL 文字列（`executions.ts:264,290,317`、`events.ts:235-258`）と reducer に手書きされている。つまり「機械が定義する遷移」と「実際に動く遷移」が別物で、この 2 機械のテスト（`machines.oracle.test.ts` の 753 件）は本番の挙動を何も保証していない。
- 対処は 2 択: (a) `executions.ts` の状態更新を `NodeExecMachine` 経由にして唯一の正にする、(b) 2 機械を消して必要になった時点（Gate は M3）で入れ直す。**M2 でエンジンを `advance` に割るなら (a) を契約コミットに含めるのが筋**。どちらにせよ今の「定義だけある」状態は残さない。

**M1 の完了条件に対して作り込みすぎの部分**

| 内容 | 規模 | 提案 |
|---|---|---|
| `src/hygiene/comment-hygiene.ts`（裏取り済み: 利用元は `scripts/verify.ts` だけ） | src 322 行・テスト 928 行・ミュータント 368 | `scripts/` 側（またはパイプラインの検査プリセットを作る時点で `tools/`）へ移し、エンジンのミューテーション対象から外す |
| `doctor` の IR 形状検査（`MALFORMED_GRAPH_IR`） | 約 225 行 | `GraphIR` を作るのは `compileGraph` だけで、外部 JSON を読む経路が無い。`Schema` 1 本に置き換えるか、外部入力が生まれるまで削る |
| `doctor` のうち M3〜M4 でしか効かない規則 | 約 560 行（全体の 55%） | 消す必要は無いが、**全ベンダーの AI ノードに一律適用されている strict スキーマ規則（約 225 行）は codex 専用**。M2 の `claude`＋MCP 提出では不要な制約になるので、配役が codex のノードに限定する |
| 呼び出し元の無い公開物（裏取り済み: `serve.ts`・`publishEphemeral`・`inspectPragmas` は src/bin に利用箇所なし） | 約 110 行 | 使う段（`serve` は M3 の CLI、ephemeral は M2 のアダプタ）で入れる。今あるのは fallow がテストからの import を利用とみなしているため |
| `attestations` テーブル（書くだけで読み手なし。events と畳み込み状態に同内容があり三重保存）、`runs.last_seq` | — | M3 の `ship` が読む先を 1 つに決めてから残す方を選ぶ |
| attestation の妥当性検査が 3 段（Schema・`validateDraft`・reducer の手書きガード）と、到達不能な入力を作るテスト約 130 行 | 約 160 行 | 入口（Schema）の 1 段に寄せる |
| 型だけあって誰も読まない IR フィールド（`retry`・`idleTimeoutMs`・`advisoryChecks`・`reservePercent`・`effort`） | — | 実装する段まで型から外す。型にあると `doctor` の検査対象に見えてしまう |
| 同じ src に通常テストとオラクルテストの 2 系統（通常側 計 約 3,250 行） | — | §1.6 の「1 src につき 1 系統」へ |

**M2〜M4 で邪魔になる構造**（契約コミットで直すもの）

1. **実行行が `sealing` で止まる**（裏取り済み: `executions.ts` の状態更新は `superseded`・`failed`・`sealing` の 3 つだけ）。`sealed`・完了・期限切れ回収の遷移が無く、正常終了した行は永久に `sealing` のまま。クラッシュ再開で「封印の途中」と「完了」を区別できないので、M2 では遷移の追加が必須。
2. **`executions` に `attempt` 列が無く、対象が AI ノード専用**。リトライと `run_check`（tool の実行）を載せるにはスキーマ変更が要る。
3. **提出出力と `GraphIR` 全体がイベントにインライン**（`exec.sealing.data.output`、`run.created.data.graph`）。不変条件 4（耐久イベントは数 KB＋`BlobRef`）と衝突する。本物のモデル出力が載る前に `BlobRef` 化する。
4. **`append` が毎回 `RunState` 全体を parse/stringify する**。`actor.activity` は耐久イベントなので、本物のエージェントでは 1 Run で数千回 × 状態サイズになる。アダプタ側で「`toolKind` が変わったときだけ耐久、残りは一時チャンネル」に間引く。
5. **Gate 待機中は Run 全体が凍結する**（`WaitingGate` は `gateId` を 1 つしか持たず、待機中は `node.*`・`exec.*` を全スコープで拒否）。Gate と並走する枝が無い限りは整合するが、`shadow` の枝が Gate をまたぐ構成は詰まる。`doctor` の `CONCURRENT_GATE_FORBIDDEN` と対で「意図した制約」として明文化するか、M4 で外すかを決める。
6. **キャッシュ命中時に証跡が残らない**。`lookupProof` は元 Run の `(runId, seq)` を返すだけで、命中した側の Run には `proof.issued` が出ない。`ship` の証明書照合は Run の畳み込み状態を見るので、命中時にも自 Run に証跡イベントを出す必要がある（M2 の `run_check` で対応）。
7. **CLI が参照パイプラインを直接 import している**。利用者のパイプラインを読む入口が無い。`sim/reference.ts` への切り出し（§2.4）と同時に `--pipeline <file>` の口を作る。
8. **未配線の「進まないポート」を検出する静的規則が無い**。現在は simulate が実行時に `run.failed` にしている。`advance` を「辺が無いポート＝終端」で書くなら、`doctor` 側に「終端になる失敗ポート」の一覧表示（警告）を足すと設計意図どおりになる。

そのまま使えるもの: `append`・`readRunEvents`・`readSnapshot`・`idempotent`・SSE・`reduceRun`。ストアが Service 化されず自由関数なのは、差し替え対象ではないので問題ない。

### 2.4 2 重エンジンを避ける設計

```
src/engine/
  region-index.ts  純粋: GraphIR → { 各ノードが属する領域の入れ子列, (node,port)→辺 }   約 80 行
  advance.ts       純粋: (ir, index, RunState) → ReadonlyArray<Step>                  約 280 行  ← 核・オラクル所有
  runners.ts       Service Tag だけ: AiRunner / ToolRunner / GateDesk / Shipper / MapSource  約 60 行
  driver.ts        Effect: 起床ベル → readSnapshot → advance → 実行 → append           約 160 行
  attest.ts        checkShipAttestations（現行をそのまま移す）                          約 45 行
src/sim/
  scripted.ts      台本 Layer（結果をデータで与える: nodeId → 出すポートの列）          約 150 行
  reference.ts     参照パイプライン・配役                                              約 150 行
```

- `Step` は `StartNode{nodeId, scope, attempt}` / `Traverse{edgeId, scope}` / `StartIteration` / `ExpandMap` / `ResolveJoin` / `Complete` / `Fail` の判別共用体。`advance` は「今のイベント畳み込み状態から、次に起こすべきこと」を返すだけで、I/O も時刻も持たない。
- **スコープは推測せず計算する**。辺 A→B を通るとき、B のスコープは「A のスコープのうち B を含む領域のセグメントを残し、B だけが属する領域のセグメントを足す」で一意に決まる。必要なのは各ノードの領域の入れ子列で、これは `GraphIR` の `loops`/`pars`/`maps` から起動時に 1 回作れる（`graphDigest` を変えない派生インデックス）。`pickContainer` は不要になる。
- **ドライバは状態を持たない**。毎回 `readSnapshot` で `RunState` を得て `advance` を呼び、`StartNode` なら対応する Runner を `FiberMap`（キーは `execId`）に fork、終わったら `node.completed{port}` を追記してベルを鳴らす。落ちても次の起動で同じ `advance` が続きを返す。
- **Gate は「ファイバーを起こさないノード」になる**。`GateDesk.open` は `gate.opened` を追記して即座に返る。ノードは `running` のままなので `advance` は何も返さず、ドライバは眠る（プロセスを落としてよい）。既存の `POST /gates/:id/answer` が `gate.resolved` を追記してベルを鳴らせば再開する。ゼロスロット待機が追加実装なしで成立する。
- **simulate ＝ 同じ `driver` ＋ `sim/scripted` Layer**、本番 ＝ 同じ `driver` ＋ `ClaudeRunner`・`SnapshotToolRunner`・`HumanGateDesk`・`GitHubShipper`。エンジンは 1 本。
- `RunState`（`src/reducer/types.ts`）は既に `nodes`（スコープ別）・`loops`（`iteration`・`humanRound`）・`gates`・`attestations` を持つので、不足は「ループの自動回数」程度（スコープのセグメントから数えられる）。reducer の作り直しは不要。
- **トークンゼロで検証できる範囲が広がる**。`advance` のオラクルに「任意の接頭辞で打ち切って再開しても、最後まで流したときと同じイベント列になる」という法則を置けば、M2 の完了条件にある「クラッシュ再開込み」が CLI を 1 回も呼ばずに検証できる。

効果の見積もり: `simulate.ts` 1,622 行 → engine 5 ファイル約 625 行＋sim 約 300 行（src 合計 約 −700 行）、SSE・MCP クライアント約 170 行はテスト補助へ。エンジン系のミュータントは 3 割程度減る。

### 2.5 移行手順（M2 の最初のタスクとして）

1. `runners.ts` の Tag と `Step` 型を先にコミット（契約）。
2. `region-index.ts` と `advance.ts` を書き、既存の `simulate.oracle.test.ts` の期待イベント列を「台本＋advance」で再現できることを確認。
3. `driver.ts` と `sim/scripted.ts` を書き、`simulatePipeline` の中身を差し替える（公開関数名と CLI の出力は変えない）。
4. `executeRegion` 以下を削除。`checkShipAttestations` を `attest.ts` へ移す。
5. ここまでを 1 本の worktree で終えてから、アダプタ類の並列実装を始める。

---

## 3. テーマ 3: M2・M3・M4 の最小設計

共通方針: **純粋な方針（何を許すか・何を起こすか）と、殻（プロセスを起こす・ソケットを開く）を別ファイルにする**。前者は macOS でもミューテーションの核として検証でき、後者は 20〜40 行に保って実プロセスの適合テストで見る。

### 3.1 M2（`#3`）

**完了条件（設計書）**: AI 内側テストループ → スナップショット証跡再利用 → 失敗時差し戻しループが、TOCTOU 無し・クラッシュ再開込みで完走する。

**2 段に分ける**: M2a（Mac だけで端から端まで通す）→ M2b（Linux ドライバ）。開発機は macOS で、最初に価値が出るのは M2a。M2b は `SandboxDriver` の Tag さえ先に決まっていれば別 worktree・別モデルで並行できる。

| モジュール | 目標行数 | 段 | 中身 | 使う内蔵モジュール |
|---|---|---|---|---|
| エンジン一本化（§2.4） | 差し引き −700 | M2-0 | `advance`/`driver`/`runners`/`attest`/`sim` | `FiberMap`・`PartitionedSemaphore` |
| 既存ストアの手直し（§2.3 の 1〜3・6） | +60 程度 | M2-0 | `executions` の完了遷移と `attempt` 列、提出出力の `BlobRef` 化、キャッシュ命中時の証跡イベント | `effect/sql` |
| `sandbox/spec.ts` | 60 | M2-0 | `BoxSpec`（読める・書けるパス、通信方針、資源上限）と `SandboxDriver` Tag | `Schema`・`Brand` |
| `sandbox/seatbelt.ts` | 150 | M2a | `BoxSpec` → SBPL 文字列（純粋）、`canonicalizeWithMissingTail`（純粋＋`realpathSync`）、`sandbox-exec` 起動（殻 30 行） | `effect/process` |
| `sandbox/proxy.ts` | 160 | M2a | CONNECT 専用・443 限定・1 FQDN 許可・1 回解決して検証済み IP へ接続 | `node:net`（`BlockList`）、`Redacted` |
| `git/snapshot.ts` | 110 | M2a | 一時 `GIT_INDEX_FILE`→`write-tree`、`.git` 無しの書き出し、差分ファイル生成 | `effect/process`・`FileSystem` |
| `check/run-check.ts` | 150 | M2a | `ToolRunner`: `TreeRef` を受けて箱の中で実行、終了コード→ポート、`proof_cache` 参照・記録、失敗時に同じ木で 1 回だけ再実行して割れたら `inconclusive` | `Effect.retry`＋`Schedule.recurs(1)` |
| `seal/scan.ts` | 70 | M2a | 封印木の追加行に対する秘密パターン 8〜10 個、変更パス ∩ `protectedPaths` | `effect/Glob`、`Redacted` |
| `quota/ledger.ts` | 90 | M2a | `quota.observed` の記録、`gate(vendor)`: 取り置き％を下回るか `resetsAt` を過ぎるまで待つ | `Schema`・`effect/sql`・`Clock`（`TestClock` で検証） |
| `harness/claude.ts` | 200 | M2a | `claude -p --output-format stream-json` の起動、NDJSON の必要 4 種だけ復号、Graceful Seal & Drain | `effect/process`（`killSignal`・`forceKillAfter` が内蔵）、`effect/encoding/Ndjson` |
| `cli` の `doctor --canary` | 30 | M2a | 非 `--bare` でサブスク認証が通るかの疎通 1 発（手動実行。`verify` には入れない） | `effect/cli` |
| `sandbox/bwrap.ts` | 140 | M2b | `BoxSpec` → `systemd-run`＋`bwrap` の引数列（純粋）、起動（殻） | `effect/process`（追加 FD で `--seccomp 3`） |
| `sandbox/seccomp.ts` | 110 | M2b（最後） | 規則表 → cBPF バイト列（純粋） | なし |
| **合計** | **約 1,270**（M2a 約 1,020 / M2b 約 250） | | | |

**QuotaLedger は約 90 行**（内訳: イベントのスキーマ 20、1 トランザクションでの upsert と参照 25、待機 30、Layer 15）。`persistence/RateLimiter`（1,503 行）と `CircuitBreaker`（1,743 行）は使わない。あれは「手元で消費を数えて制限する」部品で、保存先の Service（メモリ／Redis）まで要求する。こちらの台帳は「ベンダーが言ってきた残量と解除時刻を覚えて、閾値を超えていたら寝る」だけ。同時実行枠は `PartitionedSemaphore`（ベンダー別に 1）で 5 行。

**スキャナは約 70 行**（規則表 20、差分の追加行抽出 25、`protectedPaths` 照合 15、報告 10）。エントロピー判定は入れない（誤検知が枠の浪費に直結する）。検出時はイベントに**ファイル・行・規則 ID だけ**を載せ、一致した文字列そのものは載せない。

**macOS 上で `LinuxBwrapDriver` と cBPF を過剰モック無しに検証する方法**（3 層）:

1. **引数列ビルダーを純粋関数にする**。`bwrapArgs(spec): ReadonlyArray<string>` を性質テストで縛る:「許可一覧に無いパスが bind 元に現れない」「`--bind / /` が決して出ない」「Tool Box なら必ず `--unshare-net`」「bind 元はすべて正規化済みの絶対パス」「`--die-with-parent` と `--new-session` が必ず付く」。OS を問わず走り、ミューテーションの核になる。bwrap 自体は偽物にしない。
2. **cBPF は「バイト列を実際に実行する」小さな解釈器で検証する**。seccomp で使う古典 BPF は命令が 20 種ほどで、`seccomp_data`（`nr`・`arch`・引数）を入力に戻り値を返す解釈器はテスト補助として 60 行程度で書ける。法則は「規則表（独立に書いた期待値の表）と、生成バイト列を解釈器で実行した結果が、全アーキテクチャ×全対象システムコール×ソケット種別で一致する」「未知のアーキテクチャは KILL」「`AF_UNIX` は通し `AF_VSOCK` は拒否」。これは本物のバイト列を実行しているのでモックではなく、表という独立した参照モデルとの突き合わせになる。
3. **実カーネルでの適合は Lima（設計書の Mode B）で行う**。`SandboxDriver` 適合スイートを 1 本書き、ドライバ Layer を引数にして Seatbelt（macOS で実プロセス）と bwrap（Lima 内）の両方に流す。項目は設計書 M0b のとおり（範囲外の読み書き拒否、未許可ドメイン拒否、孫プロセス回収）。Lima 実行は `verify:linux` として M2b の完了時とマイルストーン締めにだけ流す。

**M2 であえて削る／後回しにするもの**

| 項目 | 扱い | 理由 |
|---|---|---|
| 2 UID 分離（`fck-control`/`fck-worker`） | 東京 VM へ載せる時点まで後回し | 配備の話でコード量はほぼ無いが、検証環境が要る。Mac 単独では意味を持たない |
| cBPF | M2b の最後 | `bwrap --unshare-all`＋空ルートで主防御は成立する。フィルタは多層防御の追加分なので、適合スイートが通ってから足す |
| 4 社フォールバック・配役シフト | M4 | M2 には CLI が 1 つしか無い |
| `QuotaLedger` の燃料ゲージ投影・`Metric.gauge` | M5 | 見る画面がまだ無い |
| `claude` のセッション再開・インライン Hook | 後回し | `sessionResumable=false` を記録するだけで設計書の終了規約は満たせる |
| プロキシの非 CONNECT 転送・統計・Unix ソケット版 | Unix ソケット版のみ M2b | Mac は `localhost:<port>`＋128 bit 認証で足りる。同じ関数の待ち受け先が変わるだけにする |
| `ToolKind` 10 分類の完全対応 | `read`/`edit`/`execute`/`think`＋`other` | 残りは描く画面ができてから |
| `advisoryChecks`・`advisory_check.output` | 後回し | 完了条件に無い |
| OTel スパンの拡充 | 現状維持 | `Effect.withSpan` は既に入っている |

### 3.2 M3（`#4`）

**完了条件**: 人間の選択・微修正・差し戻しを経て、未承認・未検査のコードが出荷されない 1 本が通る。

| モジュール | 目標行数 | 中身 |
|---|---|---|
| Gate の Pin Ref と作業木解放 | 80 | `gate.opened` 時に `refs/fcktory/pins/<runId>/<seq>` を打ち worktree を外す。再開時に pin から作り直す |
| 差分フォーカス | 30 | 同じ Gate の前回の木 `T1` があれば `git diff T1 T2` を `ArtifactRef(git_diff)` として添付 |
| リスクラベル | 40 | パス glob による 2 値（lockfile・`protectedPaths`・認証/DB 系 → 要注意）。カードに出すだけ |
| `SurfaceAdapter` | 100 | Tag は「Gate が開いたことを知らせる」1 メソッド。回答は既存の `POST /gates/:id/answer` に一本化。実装は Threadbear 向け 1 つ |
| CLI `watch` / `gate answer` | 80 | SSE を `reduceRun` で畳んで表示、回答を POST |
| `ship` | 150 | 証明書照合（`attest.ts`）→ トレーラー付き `commit-tree` → `fcktory/<runId>` へ push → PR upsert → マージ待ち行列。各段を `ship.*` イベントに残し、再実行時は済んだ段を飛ばす |
| git 補助の追加 | 60 | `merge-tree --write-tree` による事前の衝突検出（`conflict` ポート）など |
| **合計** | **約 540** | |

**ゼロスロット Gate は §2.4 のドライバ化でほぼ無料になる**（Gate ノードはファイバーを起こさない）。M3 で足すのは Pin Ref と作業木の出し入れだけ。

**M3 であえて削る／後回しにするもの**

| 項目 | 扱い | 理由 |
|---|---|---|
| `oxc-parser`＋`fallow` による AST リスク階層 | Tier 0 解禁時（M4 実績後）まで | M3 では全変更が人間 Gate を通るので、階層は表示以外に何も変えない |
| `refs/notes/fcktory` | 後回し | トレーラーで来歴は追える。notes は push の refspec が増え、GitHub の画面にも出ない |
| GitHub App＋`effect/jose` の RS256 JWT | 2 UID の Linux 配備時まで | Mac 単独では Seatbelt が AI Box から認証情報を隠す。`gh` を制御側プロセスから `effect/process` で呼べば足りる |
| 最小 Chat View（Web） | M5 | CLI の `watch` で代替 |
| `amendMode: "auto_after_checks"` | 後回し | `reopen_gate` だけで完了条件を満たす |
| HTML モック比較 | M5 以降 | `ArtifactRef` の口は既にある |

### 3.3 M4（`#5`）

**完了条件**: 複数モデルの設計案コンペ → 試作 → 検査 → 異種モデル監査のパイプラインが組める。

| モジュール | 目標行数 | 中身 |
|---|---|---|
| `harness/codex.ts` ＋ ブローカー `fs_*` | 120 ＋ 90 | `claude` と同じ一発実行系。作業木内限定の `fs_read`/`fs_list`/`fs_search` を MCP に足す |
| `harness/acp.ts`（共通）＋ `agy` 設定 | 200 ＋ 40 | `@agentclientprotocol/sdk` の接続、`AcpPermissionFirewall`（`execute`・`fetch`・範囲外編集を拒否）、応答後の `stdin` EOF |
| par/map の実並列 | 140 | ドライバが複数の `StartNode` を fork、`maxConcurrent` は `Semaphore`、合流は `all`/`allSettled` |
| `isolated_write` | 80 | 枝ごとに同じ基点から worktree、成果は差分の `ArtifactRef` |
| 指紋と停滞検出 | 60 | 指摘の指紋 ＝ 正規化した `{file, 分類, 行の桁}` のハッシュ。同じ指紋集合が `stallFingerprints` 回続いたら機械的に打ち切る。合格済み検査の `covers` を審査役の入力に注入 |
| `reconcile` | 60 | 純粋関数。指紋で束ねて `agreed`/`solo`/`contested` に分ける（多数決も LLM 判定も無し） |
| `capture` / `replay` | 120 | `case.json`（基点 pin・グラフのダイジェスト・入力・期待する最終ポートと必須検査）を書く／そこから別配役で新 Run を起こす |
| 配役フォールバック | 40 | `RoleBinding.fallback` を枠切れ時に辿る |
| **合計** | **約 990** | |

**アダプタは 4 本ではなく「2 系統＋薄い設定」**にする。一発実行系（`claude`・`codex`）と ACP 系（`agy`・`devin`）で共通部を持ち、CLI ごとの差は引数列とイベント対応表だけに閉じる。

**M4 であえて削る／後回しにするもの**

| 項目 | 扱い | 理由 |
|---|---|---|
| `devin` アダプタ | 削る（型の `CliKind` だけ残し、`doctor` が「未対応」として拒否） | 残枠に devin が無くカナリア不能。設計書も fcktory 自身の開発では配役から外せるようにと書いている。ACP 共通部ができていれば後から 40 行 |
| `par` の `any`/`quorum` | `doctor` で「未対応」として拒否 | 目標パイプラインに使い所が無い。先着打ち切りは負け枝の中断・回収という別の難しさを持ち込む |
| 枝のパッチ自動結合 | 削る | 勝ち案の選択は Gate か次のステップの仕事 |
| A/B スコアリング | M6 | Scorer の領分 |
| Tier 0 無音出荷 | M4 完了後に別途 | 実績データが先 |

### 3.4 規模の上限目標

| | 新規 src | 累計 src（M1 を約 6,000 行に圧縮後） |
|---|---|---|
| M2 | 約 1,270 | 約 7,300 |
| M3 | 約 540 | 約 7,800 |
| M4 | 約 990 | 約 8,800 |

テストは各モジュールで src の 1.5 倍までを目安にする。

---

## 4. テーマ 4: 並列 worktree 分割と配役

### 4.1 残枠から決まる制約

| 枠 | 残り | 位置づけ |
|---|---|---|
| `claude-main`（Opus 5.5 / Mythos 5.2） | 週 98% | 実装の主力。量を気にせず使える |
| `codex-main`（GPT-6.3 Astra） | 5 時間 70% / 週 55% | 境界のはっきりした実装 2 本＋監査 1 回／マイルストーン程度 |
| `antigravity-main`（Hydrogen） | 5 時間 81% / **週 23%** | 最も希少。実装には使わず、マイルストーン末の最終監査 1 セッションに限る |

実装者と監査者は必ず別ベンダーにする（設計の不変条件 6 を自分の開発にも適用）。

### 4.2 競合しないための規則

- **共有ファイルは「契約コミット」でだけ触る**。競合の火種は `src/schema/event.ts`・`src/schema/types.ts`・`src/reducer/reduce-run.ts`・`src/cli/cli.ts`・`package.json`・`tsconfig.json`・`vite.config.ts`・`scripts/verify.ts`・`test/support/*`。マイルストーンで必要なイベント型・Service Tag・CLI サブコマンドの枠・依存や設定の変更は、最初の 1 コミットにまとめる。以後は統合役だけが触る。
- **worktree はディレクトリ単位で所有し、新規ファイルの追加だけを行う**。
- **契約コミットの直後に統合役が `verify` を 1 回流してスナップショットを暖機**し、各 worktree は `--shared-cache` でそれを引き継ぐ。
- **同時に動かす worktree は 3 本まで**（8 コア）。子は `verify:fast` と `verify:diff`（`-j 2`）だけ。全量の mutator / oracle-gaps は統合役が直列で流す（`.git/fcktory-verify.lock` のような排他を 1 つ置く）。
- **取り込みは 1 本ずつ**。まとめて取り込むと新規ミュータントが一度にコールドになり 3 分を超える。

### 4.3 M2 の分割案

| 順 | worktree | 所有ディレクトリ | 担当 | 監査 |
|---|---|---|---|---|
| 0（直列） | `main` 契約コミット | 共有ファイル、`engine/runners.ts`、`sandbox/spec.ts`、イベント型追加、`mutator.config.json`、`verify.ts` の段分け | Mythos 5.2 | — |
| 1 | `wt/engine-kernel` | `src/engine/{region-index,advance,driver,attest}.ts`、`src/sim/*`、`simulate.ts` の縮小 | Mythos 5.2 | Astra |
| 1 | `wt/check` | `src/git/*`、`src/check/*`、`src/seal/*` | Opus 5.5 | Astra |
| 1 | `wt/sandbox-mac` | `src/sandbox/{seatbelt,proxy}.ts`、適合スイート | Opus 5.5 | Astra |
| 2 | `wt/quota` | `src/quota/*` | Astra | Mythos 5.2 |
| 2 | `wt/sandbox-linux`（M2b） | `src/sandbox/{bwrap,seccomp}.ts`、cBPF 解釈器（テスト補助） | Astra | Mythos 5.2 |
| 2 | `wt/claude-harness` | `src/harness/claude.ts`、カナリア | Opus 5.5 | Astra |
| 3（直列） | 統合 | 取り込み順: kernel → check → sandbox-mac → quota → claude-harness → sandbox-linux | Mythos 5.2 | Hydrogen（最終 1 回。箱・プロキシ・スキャナ・封印の差分に限定） |

配役の理由:

- **Mythos 5.2 → 契約・純粋核・統合**。`advance` はエンジンの正しさ全体を背負う小さな純関数で、ここの設計を誤ると全アダプタに波及する。統合も同じ担当にして、契約の意図がぶれないようにする。
- **Opus 5.5 → I/O の多いモジュールを並列で**。枠が最も潤沢で、仕様（契約と適合スイート）が先にあれば独立に進められる。
- **Astra → 仕様が表で書ける純粋モジュール（cBPF・bwrap 引数列・台帳）と、Claude 実装の監査**。別ベンダーの目でセキュリティ境界を読ませるのが最も価値が高い。週 55% なので実装は 2 本まで。
- **Hydrogen → マイルストーン末の読み取り専用監査だけ**。週 23% を実装で溶かさない。

### 4.4 M3・M4

| | 並列 worktree | 担当 |
|---|---|---|
| M3 | `wt/gate`（Pin Ref・差分フォーカス・ラベル）/ `wt/ship`（`ship`・git 補助）/ `wt/surface`（`SurfaceAdapter`・CLI） | 契約＋`gate`: Mythos / `ship`: Opus / `surface`: Opus。監査は Astra（特に `ship` の冪等性と証明書照合）、最終 Hydrogen |
| M4 | `wt/codex`（アダプタ＋`fs_*`）/ `wt/acp`（共通＋`agy`）/ `wt/par-map`（ドライバ並列・`isolated_write`）/ `wt/council`（指紋・`reconcile`）/ `wt/capture` | `codex`: **Astra**（自社 CLI の挙動に最も詳しい）/ `acp`: Opus 実装＋**Hydrogen が `agy` 実機カナリアの確認だけ** / `par-map`: Mythos / `council`・`capture`: Opus。監査は Claude 実装を Astra、Astra 実装を Mythos |

M4 開始時点で `antigravity-main` の週枠が回復していなければ、`agy` のカナリアを後ろにずらし、ACP 共通部は SDK の型と台本の相手役で先に固める。

---

## 5. 未検証の点とリスク

- `vp check`・`vp test run` の壁時計は測っていない（実行禁止のため）。`verify:fast` の 12〜18 秒は、テスト本体 23.5 秒を 7 ワーカーで割った見積もり。
- `oracle-gaps` の現状の所要時間と、ストア有効時の 2 回目の時間は未計測。
- `--skip-subsumed` の削減数は未計測（`mutator skipped` は実行していない）。効果が小さければ入れない。
- `effect/Glob`・`effect/encoding/Ndjson`・`effect/process` の `forceKillAfter` は存在と公開シグネチャを確認したが、動作は確かめていない。
- 核以外を「スコア 90%」に緩めることは、検出力を名目上は下げる。補償は (a) 核の範囲を広めに取る、(b) `accept` の理由を別ベンダー監査にかける、(c) `verify:cold` の `--kill-matrix` で包摂関係を見る、の 3 点。緩めたくなければ閾値を 100 に置いたまま、文面の `StringLiteral` だけ `accept` する運用でも時間面の効果はほぼ同じ。
- `--shared-cache` で複数 worktree が同じスナップショットファイルへ書くときの排他は確認していない。子は読むだけ（`verify:diff` の書き込み先をローカルの `.mutator/` にする）設定にするのが安全。

## 6. 着手順（最初の 1 日）

1. 契約コミット: `verify.ts` の段分け（fast/diff/full/cold）、`mutator.config.json`、`oracles` スクリプトから `--no-store` を外す、オラクル必須対象の一覧化、`Pending`/`RuntimeError` の検査追加、`package.json` のスクリプト追加。直後に `verify` を裏で 1 回流して暖機。
2. `test/support/harness.ts` の 3 分割と、300 行を超えるオラクルテストの分割（挙動を変えない移動だけ）。
3. `wt/engine-kernel` で §2.5 の手順。並行して `wt/check` と `wt/sandbox-mac` を開始。
4. 上記 1 の効果を実測し、§1.8 の表を実数で置き換える。

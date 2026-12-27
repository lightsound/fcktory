# fcktory M2〜M4 高速化・最小設計 独立相談レポート（Claude Opus 5.5）

- 作成: 2026-12-19 / 対象: `lightsound/fcktory` main（768ec8a + 未コミット差分）
- 方法: **完全読み取り専用**。リポジトリ内で書き込み・`pnpm verify`・`pnpm test`・`mutator`・`oracle-gaps` は一度も実行していない。
  `node_modules/@mizchi/mutator@0.5.9/src/*.ts`、`node_modules/@tanstack/oracles@0.0.7/oracle-gaps/*.mjs` の**実装そのもの**、`.mutator/report/mutation.json`（直近 Gate 6 の実データ）、`src/**`・`test/**`・`docs/**`・`scripts/verify.ts` を精読した。
- Mythos 5.2 側の出力（`/tmp/fcktory-consult-mythos-5-2.md`）は読んでいない。
- 所要時間の数値のうち「実測」と書いていないものはすべて**見積り**（実行禁止のため）。既存 `verify.ts` が各ゲートの秒数を出力するので、最初の 1 回で校正してほしい。

---

## 0. 結論（先に要点）

1. **25〜35 分の主因は「ツールが遅い」ことではなく「両ツールのキャッシュを毎回自分で捨てている」こと。**
   - `oracle-gaps --no-store` は作者自身が「incremental equals cold の**参照実装**（D2, 2026-12-04）」と書いている監査用モードで、日常ゲートに使うものではない。既定（store あり）は、各ユニットが読んだ**全モジュール・fs 読み取り・環境変数のハッシュが不変の間だけ**再利用し、「daemon/store 経由でも cold と同じ報告」を自前のオラクル（law 9）で保証している。さらに `--audit-reuse <割合>` で再利用分を抜き取り再判定できる。
   - `mutator` は既定でスナップショット再利用・カバレッジ選択（ミュータントごとに**被覆テストだけ**、最初の kill で打ち切り）をしている。直近レポートでも被覆テスト数は**中央値 15 / p90 170 / 最大 855**であり、「全 2,871 テストをミュータントごとに実行」ではない。ただし `envHash` に **`package.json`・`pnpm-lock.yaml`・`tsconfig.json`・`pnpm-workspace.yaml`・Node バージョン・変異設定**が入るため、**これらを触ると全キャッシュが無効**になる。現在の未コミット差分は `package.json` と `tsconfig.json` を変更している → 次の Gate 6 は確実に cold。
   - `verify.ts` は**失敗しても全 8 ゲートを最後まで走らせる**（fail-fast なし）。型エラー 1 つでも 25 分払う。
2. **2 階層ではなく「3+1 階層」を推奨**（同じ変異設定・同じ seed を全階層で共有し、キャッシュを互いに温め合う）。
   - `verify:fast`（実装ループ、目標 <20 秒）：静的ゲート + 関連テストのみ、変異なし。
   - `verify:diff`（子スレッドの引き渡し前、目標 <90 秒）：fast + `mutator --since <base>` + `oracle-gaps --diff-base <base>`（store あり）。
   - `verify`（マイルストーン統合、目標 2〜3 分＊）：全 8 ゲート・全ソース・**warm**・fail-fast・`--audit-reuse 0.05`。
   - `verify:cold`（マイルストーン締め・夜間、非ブロッキング）：一時 `git worktree` で `--no-store` + 空の `.mutator` による完全 cold。今の 25〜35 分はここに隔離する。
   - ＊ 葉モジュールの変更なら 2〜3 分に収まる見込み。`schema/event.ts`・`store/events.ts` のような**広く import される中核モジュール**を変えると oracle-gaps のユニットが大量に無効化され 8〜15 分になりうる（下記 1-4）。中核の変更は Phase 0 にまとめる運用で回避する。
3. **削るべき過剰実装 Top 3**
   1. **`src/engine/simulate.ts`（1,622 行）の一枚岩**：グラフ解釈・偽の実行器・テスト専用フラグ（`round1CachedHit` など）・SSE リーダー・参照パイプラインが混在し、ループ／試行カウンタを**イベント外の可変 `Map` に持つ**ため、クラッシュ再開ができず本エンジンに流用できない。→ **純粋な `decide(ir, RunState)` + 薄いドライバ + `Sim` Layer** に分割すれば、「2 重エンジン」にならず合計 約 800 行に縮む。
   2. **重複した厳格 JSON Schema 検証器が 2 つ**（`ir/doctor.ts` の `checkStrictSubschema` と `store/executions.ts` の `checkSubschema`）。ルールも食い違っている（doctor は `oneOf`/`allOf` を禁止、executions は走査して許可）。加えて `NON_ADVANCING_PORTS`／`portsOfNode`／`canonicalJson`／`uniqueStrings`／`isPlainObject` が 2〜3 重。→ `src/ir/json-schema.ts`・`src/ir/ports.ts` に 1 本化（変異数で 約 300〜400 減）。
   3. **配線されていない状態機械と、本番コード扱いの開発ツール**：`GateMachine`／`NodeExecMachine` は `src/` のどこからも使われておらず（テストのみ）、`src/hygiene/comment-hygiene.ts`（322 行・**368 ミュータント＝全体の 10%**）は `scripts/verify.ts` 専用のツールなのに runtime ソースとして Gate 6/7 の対象になっている。→ 状態機械は M2 冒頭で `append` の検証に接続するか削除、hygiene は `scripts/` へ移して変異対象から外す。
4. **M2 は「1 ドライバ・1 CLI・1 ベンダー」で切る。** `LinuxBwrapDriver` だけを作り、Mac は Lima（Mode B、追加コード 0 行）で同じコードを動かす。`MacSeatbeltDriver`・cBPF 自作・`effect/persistence` の `RateLimiter`/`CircuitBreaker`・`Metric` ゲージは後回しにする。M2 全体の目標は **1,100〜1,500 行**。
5. **並列 worktree は「Phase 0 で共有契約を 1 コミット → 3 worktree 並列 → 1 人の統合者」**。実装の主力は残枠の多い claude-main（Opus 5.5）、異ベンダー監査は codex-main（Astra）、週間 23% の antigravity-main（Hydrogen）は**マイルストーンごとに 1 回の重点監査と agy カナリアだけ**に使う。

---

## 1. 検証パイプラインの高速化と過剰テスト抑制

### 1-1. 実装を読んで分かった事実（根拠）

| 項目 | 事実 | 出典 |
|---|---|---|
| mutator の再利用 | `SNAPSHOT_VERSION` と `envHash` が一致すれば、まだ存在し `scope.hash` が同じミュータントの判定を引き継ぐ（`mergeSnapshot`） | `mutator/src/reuse.ts` |
| mutator の無効化条件 | `envHash = hash(Node版, mutationSettings, ENV_FILES の中身)`。`ENV_FILES = package.json, pnpm-lock.yaml, tsconfig.json, pnpm-workspace.yaml, …`。`mutationSettings` には runner、arid、typecheck、**tsconfig の解決結果**、plugins、除外/有効化演算子、`skipSubsumed`、`skipHangs`、`minimalRelational` が入る。**`--since`、`-j`、`--max-workers` は入らない** | `reuse.ts` `environmentHash` / `mutationSettings` |
| `--include/--exclude` | 既定と異なる選択は `.mutator/scopes/<hash>.json` という**別スナップショット**になり、cold から始まる | `snapshot-store.ts` / `run.ts` |
| `--since <ref>` | `git diff <ref>` 内のミュータント（+ kill していたテストが消えたもの）だけを実行・報告する。`--scope scope` で関数全体に広げられる | `cli.ts` USAGE / `run.ts` |
| `--shared-cache` | スナップショットを `$(git rev-parse --git-common-dir)/mutator/<prefixhash>/<scope>-<envHash>.json` に置き、**worktree 間で共有**する。環境ごとに別ファイルなので並存できる | `snapshot-store.ts` |
| テスト選択 | 被覆テストのみ実行し、最初の kill で終了（`--kill-matrix` で全実行に切り替え可能） | `execute.ts` |
| 型検査 | 変異体はテスト前に tsrs（Vite+ 同梱）で型検査する。直近 3,687 体中 **2,018 体（55%）が CompileError で安価に除外**、1,668 体を kill、Survived 0、Ignored 1 | `.mutator/report/mutation.json` |
| 既定並列度 | `-j` = CPU 数の半分（このマシンは 8 論理 CPU、うち P コア 4 → 4 セッション） | `cli.ts` |
| oracle-gaps の store | 既定の cold 実行も `$TMPDIR/oracle-gaps-<sha1(realpath)>/evidence.sqlite` を使う（D1）。`--no-store` は「何も保持せず全ユニットを計算する、incremental=cold の参照」（D2） | `evidence.mjs` / `args.mjs` |
| store の正しさ | 1 ユニット = 1 テストファイル × 1 変異仕様の Vitest 実行。Vitest が報告した**全 import モジュール・計装ソース・fs 読み取り・環境変数・設定とプラグインの読み取り**をハッシュし、すべて不変のときだけ再利用。グローバル入力（CLI 自身・ハーネス・Vite 設定・manifest・lockfile・Node・seed・timeout）も識別子に含む | `check.mjs` 冒頭コメント |
| `--audit-reuse <f>` | 再利用した判定の割合 f を新規実行で再判定し、食い違いを報告する | `args.mjs` |
| `--diff-base <rev>` | 変更行上のミュータントだけ判定する部分実行（レポートに partial と明記）。store は共有される | `check.mjs` / `report.mjs` `diffNote` |
| 既定 contexts | `min(16, max(2, CPU-2))` → このマシンでは 6 | `args.mjs` |
| gap の定義 | `survived`（`dead-code`／`outside-annotation` クラスも含む）、`unreached`、`random-only-kill`、`agreement-only-kill`、`timeout` など 11 種。`verify.ts` は `outcome !== "killed"` をすべてブロックしている | `report.mjs` `gapOutcomes` |
| 変異コストの偏り | ミュータント数上位：simulate 683 / doctor 644 / reduce-run 401 / **comment-hygiene 368** / executions 326 / dsl 289 | `mutation.json` |
| テストの比重 | `src` 6,704 行に対し `test` 13,270 行（2.0 倍）、うち oracle テスト 8,561 行。ほぼ全モジュールに `.test.ts` と `.oracle.test.ts` の両方がある。テスト中の `as never`／`as unknown as` は **89 箇所** | `wc` / `grep` |
| verify の流れ | `spawnSync` で 8 ゲートを**直列・失敗しても続行** | `scripts/verify.ts` 末尾 |

### 1-2. 7 時間かかった構造的な原因

1. `oracle-gaps --no-store`：毎回、全 19 ソース × 全 oracle ファイルの全ユニットを計算し直している。
2. `package.json`／`tsconfig.json` の編集（M1 の途中で何度も入っている）→ mutator の `envHash` が変わり、全 3,687 体が cold になる。
3. fail-fast がない → 監査指摘の修正 → verify → 1 ゲート失敗、でも 25 分 → 修正…の繰り返し。
4. Gate 6 と Gate 7 が**ほぼ同じ問い**（全ミュータントが殺されるか）を 2 つのエンジンで二重に計算している。演算子集合は異なる（mutator：StringLiteral／ObjectLiteral／ArrowFunction 等＋型フィルタ、oracle-gaps：binary-swap／field-drop／value-undefined 等のスキーマタ）ので完全な重複ではないが、両方 cold で毎回回す価値はない。
5. 「gap 0（`outside-annotation` も含む）」の強制 → 型の外の入力を `as never` で注入するテストが増え（89 箇所）、テスト行数と被覆テスト数（=変異 1 体あたりのコスト）が膨らむ正のフィードバック。

### 1-3. 推奨：3+1 階層ゲート（具体設計）

**大原則**
- 全階層で**変異設定・seed・tsconfig を同一**に保つ（違えば `envHash` が分かれ、キャッシュを共有できない）。階層の差は `--since`／`--diff-base`／`--source` と並列度だけにする。
- `--include/--exclude` で絞らない（別スナップショットになる）。絞り込みは `--since` で行う。
- 依存・`tsconfig`・`vite.config.ts`・`pnpm-workspace.yaml` の変更は **Phase 0 の専用コミットにまとめ、その直後に 1 回だけ cold を払う**。

**`package.json` scripts（提案。リポジトリは未変更）**
```jsonc
{
  "verify:fast": "node scripts/verify.ts --tier fast",
  "verify:diff": "node scripts/verify.ts --tier diff",          // base は FCKTORY_BASE（既定 merge-base origin/main）
  "verify":      "node scripts/verify.ts --tier full",
  "verify:cold": "node scripts/verify.ts --tier cold",          // 一時 worktree で実行
  "mutation": "mutator --runner vitest --fail-on-survived --shared-cache",
  "oracles":  "oracle-gaps --package . --seed 20261218"         // --no-store を外す
}
```

| 階層 | 誰が・いつ | 実行内容 | 目標 | 見積り根拠 |
|---|---|---|---|---|
| **fast** | 実装中の子スレッド、編集ごと | G1 依存ピン、G2 コメント衛生（変更ファイルのみ）、G3 `effect-tsgo vp check`、G5 `fallow`、G8 `effect-machine check` を**並列 spawn**し、そのあと G4 `vp test run --changed <base>`（Vitest の import グラフで関連テストのみ） | **<20 秒** | tsgo・fallow（Rust）・machine check はそれぞれ数秒。関連テストは変更モジュール周辺のみ |
| **diff** | 子スレッドが引き渡す直前（1 タスク 1〜3 回） | fast ＋ G6 `mutator --since <base> -j 2`（shared-cache）＋ G7 `oracle-gaps --diff-base <base> --source <変更した runtime ソース> --contexts 2`。G6/G7 の「全ソースが報告に載っている」チェックは**この階層では外す**（部分実行なので） | **<90 秒** | 小さな変更なら変異体は数十、その約半数は型検査で落ちる。dry run は warm スナップショットで変更テストファイルのみ |
| **full** | 統合者、マイルストーン統合時 | 全 8 ゲート。順序は **G1→G2→G5→G3→G8（並列）→ G4 → G6 → G7**。G1〜G5・G8 のどれかが落ちたら **G6/G7 は実行せず即 FAIL**。G6 は全ソース（warm なので未変更分は再利用）、G7 は全ソース・store あり・`--audit-reuse 0.05` | **2〜3 分**（葉モジュールの変更時） | 変更スコープ以外は両ツールとも再利用。audit で 5% を新規実行し、store の健全性を毎回抜き取り確認 |
| **cold** | マイルストーン締め／夜間、**非ブロッキング** | `git worktree add --detach $TMP/fcktory-cold HEAD` → そこで `--no-store` と空の `.mutator`（`--shared-cache` なし）で全実行 → 結果を統合スレッドへ報告 → worktree 削除 | 25〜35 分（現状どおり） | 正しさの基準点。人も AI も待たない |

**`scripts/verify.ts` の具体的な変更点（擬似コード。約 +60 行）**
```ts
const tier = argValue("--tier") ?? "full";          // fast | diff | full | cold
const base = process.env.FCKTORY_BASE ?? git("merge-base", "HEAD", "origin/main");
const changed = git("diff", "--name-only", base, "--", "src").split("\n")
  .filter(f => runtimeSources().includes(f));

// 1) 安価な静的ゲートは並列に起動する（spawnSync → spawn + Promise.all）
// 2) fail-fast: 静的ゲートかテストが落ちたら G6/G7 は "SKIP (blocked by gate N)"
// 3) G6: diff 階層だけ "--since", base, "-j", "2" を付ける。missing チェックは full/cold のみ
// 4) G7: diff 階層は "--diff-base", base, "--source", changed.join(","), "--contexts", "2"
//        full 階層は "--audit-reuse", "0.05"、cold 階層だけ "--no-store"
// 5) G6/G7 はマシン全体のロックを取る（mkdir ~/.cache/fcktory/heavy.lock の原子的作成と、
//    失効 PID の回収）。並列 worktree 3 本が同時に 8 コアを奪い合わないようにする
```

**関連テストの選び方の補足**：`vp test run --changed <base>` が Vite+ でそのまま通らない場合は `mutator select-tests --since <base> --format files`（キャッシュ済みのランキング：変更関数の killer → 被覆テスト → 変更テストファイルの順）で代用できる。これも同じスナップショットを読むので追加コストはない。

### 1-4. 正直な注意点（キャッシュが効かない場面）

- oracle-gaps のユニットは「その oracle ファイルが import した**全**モジュール」のハッシュに依存する。`src/schema/event.ts`・`src/store/events.ts`・`src/reducer/reduce-run.ts` のような中核を変えると、それを import する oracle ファイルのユニットがほぼ全部無効になる → full でも 8〜15 分になりうる。**中核の変更は Phase 0 に寄せ、並列 worktree では触らない**（4 章のルール）。
- `--shared-cache` へ切り替えた最初の 1 回は、既存の `.mutator/snapshot.json` を読まないので cold になる。
- worktree ごとに oracle-gaps の store は別（パッケージの realpath がキーなので）。diff 階層は `--source` を変更ファイルに絞るので許容範囲。
- `effect-machine check` と `fallow` の所要秒は未計測。fast が 20 秒を超えるなら、G2（全 TS を oxc でパース）を変更ファイル限定にするのが最初の一手。

### 1-5. 検出力を落とさずに「恒真テスト」を誘発しないためのルール

1. **`outside-annotation` クラスの survived は境界モジュールだけでブロックする。** 外部の非型付き入力を受ける `src/mcp/**`・`src/stream/**`・`src/store/executions.ts`・`src/schema/**`・`src/ir/doctor.ts`（未信頼の GraphIR JSON を検査する）はブロック、内部の純粋関数は警告に下げる。内部関数で `as never` を注入して殺しても、型システムが既に保証していることを再テストしているだけになる。
2. **`dead-code` クラスはテストではなくコードの削除で解消する**（ブロックは維持し、修正方針を「削除」に固定する）。
3. **等価ミュータントは `mutator accept <key> --reason "<理由>"` で台帳化する**（`ACCEPTED_FILE` に記録され、判定はキャッシュされる）。上限は全変異の 1% とし、理由文は異ベンダー監査で確認する。ねじれたテストを書いて殺すことを禁止する。
4. **マイルストーンごとに 1 回 `mutator --kill-matrix` を cold 階層で実行し、「何も殺していない」「他のテストに包含される」テストを削除する。** 目標はテスト行数／本体行数を 2.0 → 1.2 程度。とくに `.test.ts` と `.oracle.test.ts` の二重持ちを oracle 側へ寄せる。
5. **広域 E2E テスト（`simulate-pipeline > happy-path` など、被覆が 855 に達するもの）は 1〜2 本に絞る。** これらは被覆リストのほぼ全変異に入るため、遅いと全ミュータントの単価を押し上げる。

---

## 2. 現行 M1 コードの診断

### 2-1. 規模（ミュータント数＝検証コストの代理指標）

| ファイル | 行 | 変異 | 所見 |
|---|---|---|---|
| `engine/simulate.ts` | 1,622 | 683 | **一枚岩**（2-2） |
| `ir/doctor.ts` | 1,038 | 644 | 厳格 JSON Schema 検証器を内蔵（executions と重複） |
| `ir/dsl.ts` | 757 | 289 | `NON_ADVANCING_PORTS`・`portsOfNode`・`canonicalJson` を重複保持 |
| `reducer/reduce-run.ts` | 381 | 401 | 健全。Decider の土台になる |
| `hygiene/comment-hygiene.ts` | 322 | 368 | **開発ツールなのに runtime 扱い** |
| `store/executions.ts` | 330 | 326 | 2 本目の厳格 JSON Schema 検証器（約 130 行） |
| `store/events.ts` | 318 | 215 | 健全（RunMachine で検証する append） |
| `engine/gate-machine.ts`・`node-exec-machine.ts` | 112 | 92 | **`src/` から未使用**（テストと Gate 8 のみ） |

### 2-2. `simulate.ts` の問題点（具体）

- **関心事が 5 つ混在**：(a) グラフ解釈（`executeRegion`：loop／map／par／shadow）、(b) 偽の実行器（`sampleValueForSchema` で AI 出力を合成、tool は「初回 fail → 2 回目 pass」の台本）、(c) 実 HTTP／MCP の往復（`submitViaMcp` が in-process で initialize → notifications → tools/call）、(d) SSE リーダー（`readSseUntilTerminal`）、(e) テスト専用の観測フラグ（`round1CachedHit`／`round2NewTreeMiss`／`round2RecordedHit`、`SimulationReport.proofCacheChecks`）。
- **状態がイベントの外にある**：`nodeAttemptCounts`・`activeLoopStates.{autoCount,humanCount}`・`gateVisitCounts`・`writeSeqByRound`・`toolFirstRunDone`・`currentTreeSha` がクロージャ内の可変変数。不変条件 1（「クラッシュ再開は `events` 再生」）を満たせないため、本エンジンでは書き直しが必要になる＝**このままでは 2 重エンジン化が確定**する。
- **シミュレーション固有の決め打ち**：`itemKey = "src/a.ts"`（map）、`TOOLCHAIN_DIGEST = "vp-1.10.0"`、`ownerToken = "sim-owner-token"`、モジュール変数 `defaultRunSeq`。
- **不変条件との不一致**：`node:crypto` の `createHash` を直接使っている（docs は `effect/crypto` を指定）。どちらかに統一すべき（私見では `node:crypto` で十分。docs 側を直すほうが安い）。

### 2-3. 2 重エンジンを避ける進化経路（提案アーキテクチャ）

```
src/engine/
  decide.ts     純粋関数 decide(ir: GraphIR, state: RunState): ReadonlyArray<Command>   ~300–380 行
  drive.ts      events 再生 → decide → Command 実行（Service 経由）→ 結果を append     ~150–220 行
  services.ts   Context.Service のタグと型だけ：AiExecutor / ToolRunner / Shipper       ~60–90 行
  sim.ts        SimAiExecutor（schema サンプル＋実 submit broker 往復）、SimToolRunner（台本）、台本どおりの Gate 応答   ~200–280 行
```

- **`Command`** = `StartNode{scope,nodeId,attempt}` | `OpenGate{scope,nodeId}` | `EnterLoop{…}` | `Ship{…}` | `FinishRun{status}`。結果はすべて既存の durable event として append する。
- **ループ・試行・ゲート訪問のカウンタは `RunState`（reducer）へ移す。** `RunState.loops{iteration,humanRound}`・`nodes{attempt}`・`edges{count}` は既にあるので、足りないのは auto／human の内訳くらい。これで `decide` は (IR, RunState) の純関数になり、**クラッシュ再開 = 再生して decide し直すだけ**になる。
- **並列（par／map）**：`decide` が複数の `StartNode` を返し、`drive` が `FiberSet` と `Semaphore`（ベンダー別）で実行する。append は `WriteSql` 単一接続で直列化済み。sim では並列度 1 にして決定論を保つ。
- **M2 以降は Layer を差し替えるだけ**：`AiExecutor` → `ClaudeExecutor`（SandboxDriver の中で `claude -p`）、`ToolRunner` → `SnapshotToolRunner`（`run_check`）、`Shipper` → `GitShipper`。`fcktory simulate` は `drive(ir).pipe(Effect.provide(SimLayer))`、本番は `Effect.provide(LiveLayer)`。**同じ `decide`／`drive` を通る**ので 2 重エンジンにならない。
- **テストへ移すもの**：`proofCacheChecks` のフラグ群・`sseMatchesSnapshot` 判定・`readSseUntilTerminal` → `test/support/`。製品コードの戻り値は `{ runId, finalStatus, asOfSeq }` 程度にする。
- **効果**：1,622 行 → 約 800 行。`decide` は I/O なしの純関数なので、oracle（fast-check の履歴生成）を数ミリ秒で回せる。今の SQLite + HTTP + MCP を通す E2E 単価と比べて、変異 1 体あたりのコストが 1〜2 桁下がる見込み。

### 2-4. そのほかの負債

| 負債 | 処置 | 変異削減の目安 |
|---|---|---|
| 厳格 JSON Schema 検証器 ×2（ルールの食い違いあり） | `src/ir/json-schema.ts` に 1 本化。doctor（静的）と openExecution（実行時）が同じ関数を呼ぶ | 約 −200〜−300 |
| `NON_ADVANCING_PORTS`／`NON_PASSING_TOOL_PORTS`／`portsOfNode`／`canonicalJson`／`uniqueStrings`／`isPlainObject` の重複 | `src/ir/ports.ts`・`src/util/json.ts` | 約 −50〜−80 |
| `GateMachine`／`NodeExecMachine` が未配線 | M2 冒頭で `store/events.ts` `validateDraft` に接続する（`RunMachine` と同じ扱い）。M2 で接続しないなら削除。**「テストと変異のコストだけ払って本番の保証はゼロ」が最悪の状態** | 接続しない場合 −92 |
| `src/hygiene/comment-hygiene.ts` が runtime 扱い | `scripts/hygiene/` へ移す（`.fallowrc` の `supportEntry` と verify の検査を合わせて更新）。テストは 1 本の oracle に縮める | −368 |
| `reduce-run`・`store/*`・`stream/*`・`mcp/submit` | 健全。現状維持 | — |

→ 上記をすべて実施すると、**ミュータント総数 3,687 → 約 2,400（−35%）**、cold の時間もほぼ比例して縮む見込み。

---

## 3. M2〜M4 の最小・最良設計（YAGNI）

### 3-1. M2（#3）：1 ドライバ・1 CLI・1 ベンダーで縦に通す

| モジュール | 目標行数 | 中身 | あえて削る／後回し |
|---|---|---|---|
| `sandbox/bwrap-args.ts`（純粋） | 100〜140 | `BoxSpec → string[]`（`--tmpfs /`、RO バインド、`--unshare-all --disable-userns --die-with-parent --new-session --cap-drop ALL --clearenv`）と `systemd-run` の外殻引数 | — |
| `sandbox/linux.os.ts`（OS 接着層） | ≤80 | `ChildProcess` で起動し、`Scope` 解放時に cgroup を回収 | **`MacSeatbeltDriver` は M4 以降**。Mac では Lima（Mode B、追加 0 行） |
| `sandbox/proxy.ts` | 100〜140 | Box ごとの Unix ソケット、`CONNECT` は 443 番かつ 1 FQDN のみ、`dns.lookup` を 1 回 → `node:net.BlockList` → 検証済み IP に `net.connect` でピン留め | Mac 用の TCP + `Proxy-Authorization` 経路（Seatbelt を後回しにするので不要） |
| `sandbox/seccomp.ts` | **0（後回し）** | 代わりにホスト側で `sysctl kernel.io_uring_disabled=2`、`vsock` 系モジュールのブラックリスト、`kernel.yama.ptrace_scope` を設定（VM プロビジョニングの数行） | 自作 cBPF：M2 の脅威モデルは「不注意なエージェント」であって「カーネルを攻撃する敵」ではない。名前空間・ネットワーク遮断・cgroup で十分。必要になったら M4 前に追加 |
| `harness/claude.ts` | 180〜240 | `claude -p --output-format stream-json`、NDJSON を `Stream.splitLines` → 最小限の `Schema`（`system/init`・`assistant`・`result`・`rate_limit_event`）、`--mcp-config` で `submit_<port>` を渡す、**Graceful Seal & Drain**（受理 → 終了を待つ → 期限で SIGTERM → SIGKILL、`Scope` で保証） | 全メッセージ型のスキーマ化 |
| `harness/canary.ts` | 30〜50 | `doctor --canary`：`init` の認証種別がサブスク OAuth であること、`--bare` 化していないことを確認 | — |
| `quota/ledger.ts` | 60〜100 | `quota.observed` イベント（`utilization`・`resetsAt`）、純関数 `canDispatch(ledger, vendor, reservePct)`、`Clock` で `resetsAt` まで休眠（`TestClock` で検証） | **`persistence/RateLimiter`・`CircuitBreaker`・`PartitionedSemaphore`・`Metric.gauge`**。ベンダーが利用率を報告してくるので、レート制限器は抽象として合っていない。1 ベンダーなら `Semaphore` 1 個で足りる |
| `check/run-check.ts` | 120〜160 | 一時 `GIT_INDEX_FILE` で `git write-tree` → `T_snap`、`git archive T_snap` で一時ディレクトリへ展開 → `.git` を見せずに実行、`ProofKey`（既存）で照会と記録、**Flaky 判定は失敗時に同じ `T_snap` で 1 回だけ再実行し、結果が割れたら `inconclusive`** | `fallow --diff-file`・`oxc-parser` のリスク階層（M3） |
| `check/scan.ts` | 60〜90 | `git diff T_base T_sealed` の**追加行だけ**を高確度のトークン正規表現（`ghp_`・`github_pat_`・`sk-ant-`・`AKIA`・`-----BEGIN … PRIVATE KEY` など）で走査。`protectedPaths` は `effect/PathFilter` で照合 | gitleaks 相当の汎用エントロピー検出 |
| **M2 合計** | **約 1,100〜1,500 行** | | |

**macOS で `LinuxBwrapDriver` と cBPF を過剰なモックなしに検証する方法**
1. **ロジックはすべて純関数に寄せる**（`bwrap-args.ts`・proxy の許可判定・BlockList 構築）。Mac 上で fast-check の性質テストを書く（「どのマウント元も許可リスト配下」「`$HOME` を書き込み可能でバインドしない」「`--clearenv` の後に許可した環境変数だけ」など）。これは Gate 6/7 の対象。
2. **OS 接着層は `*.os.ts` に隔離し、1 ファイル 80 行以下**とする。verify はこれを Gate 6/7 の対象から外す（明示リスト＋行数上限を verify で強制）。
3. **実カーネル適合スイート** `test/sandbox/*.linux.test.ts`：`process.platform === "linux"` かつ `bwrap` があるときだけ実行。Mac では `limactl shell fcktory -- pnpm vitest run test/sandbox`（Lima + vz、Ubuntu 24.04）、CI では GitHub Actions の `ubuntu-24.04`。範囲外の読み書き、未許可ドメインへの接続、`setsid` で逃げた孫プロセスの回収、IMDS（`169.254.169.254`）への接続拒否を**本物で**確かめる。
4. cBPF を入れる場合も同じスイートで本物のシステムコールを打って確かめる（例：`python3 -c "import socket; socket.socket(40, 1)"` が `PermissionError` になること＝AF_VSOCK）。BPF インタプリタの自作やモックは作らない。

### 3-2. M3（#4）

| 機能 | 最小設計 | 行数 | 削る／後回し |
|---|---|---|---|
| ゼロスロット `gate` | Decider の性質として自然に満たされる（`OpenGate` → `gate.opened` を append → drive は何も保持しない → `POST /gates/:id/answer` で再開）。Pin Ref は `git update-ref refs/fcktory/pins/<runId>/<seq>` の 1 行 | 40〜60 | — |
| `T1 → T2` 差分フォーカス | 前回承認した `sourceTreeSha` と今回の差分を `git diff T1 T2` で取り、`ArtifactRef(kind: diff)` として添付 | 20〜40 | — |
| リスク階層 | **パスベースで始める**：`PathFilter` で lockfile・`protectedPaths`・認証／DB・公開 API ファイルのリスト → Tier 2、それ以外 → Tier 1 | 40〜60 | `oxc-parser` によるエクスポート差分の AST 判定、`fallow` 連携、Tier 0 の無音出荷（M4 の実績を見てから） |
| `SurfaceAdapter` | **抽象を作らない**。HTTP API + SSE がそのまま Surface。Threadbear 連携は API を叩く薄いクライアントにする | 0 | インターフェース・プラグイン機構 |
| 冪等 `ship` | `git commit-tree` に `Fcktory-Run:`／`Fcktory-Attestations: <digest>` のトレーラーを付ける → `git push --force-with-lease fcktory/<runId>` → `gh pr create` 失敗時は `gh pr edit` → `gh pr merge --auto`（Merge Queue 対応）。`Attestation` の照合は既存の `checkShipAttestations` を `decide` 側へ移して流用 | 150〜200 | **`refs/notes/fcktory`**（notes は push／fetch されにくく、同期の手間が増える。トレーラーだけで来歴を追える）、Octokit 依存 |
| **M3 合計** | | **約 300〜450 行** | |

### 3-3. M4（#5）

| 機能 | 最小設計 | 行数 | 削る／後回し |
|---|---|---|---|
| `agy`／`devin` | **ACP ハーネスを 1 本**にし、ベンダー差は argv と設定だけ。`@agentclientprotocol/sdk` の `ClientSideConnection`、`requestPermission` で `execute` 系を常に拒否（= `AcpPermissionFirewall`）、終了は `stdin` EOF | 180〜240 | ベンダー別アダプタクラス |
| `codex` | `codex exec` + シェル無効 + ブローカーの `fs_read/fs_list/fs_search` MCP ツール（`PathFilter` で範囲制限） | 150〜200 ＋ 100〜140 | — |
| `par`／`map` + `isolated_write` | 分岐ごとに `git worktree add --detach` → 成果は `git diff` のパッチ `ArtifactRef` → 統合ノードが順に `git apply --3way` → 衝突したら `conflict` ポート。map の入力源は静的リストか glob のみ | decide に +80〜120、worktree 管理 80〜120 | AI が動的に生成する map 入力 |
| `sourceFingerprint` | Decider の規則として実装：同じループで `T_sealed(n) == T_sealed(n-1)` なら「進展なし」で打ち切る。同一 (treeSha, role, promptDigest) のレビューは再実行しない | 15〜30 | 汎用 AI キャッシュ（不変条件 1 に反する） |
| 非多数決 `reconcile` | 純関数：構造化指摘を (file, 行範囲, category) でまとめ → 全員一致／単独／対立に分類 → 単独と対立は反証ステップか Gate カードへ回す | 80〜120 | スコアリングや重み付け |
| `capture`／`replay` | **M5 以降に送る**。IR とイベントスキーマが M4 で動いている最中に回帰フィクスチャ形式を固定すると手戻りになる。M4 で入れるとしても `capture`（events の JSON 出力と Pin Ref）だけ | 0〜60 | `replay` の A/B 比較 |
| **M4 合計** | | **約 900〜1,200 行** | |

---

## 4. 並列 `git worktree` 分割と 4 モデル配役

### 4-1. 競合ゼロの進め方

```
Phase 0（直列・1 スレッド）── 共有契約を 1 コミット
  ├ 依存／tsconfig／vite.config／verify.ts（階層化）の変更をここに集約 → 直後に cold を 1 回だけ払う
  ├ ir/json-schema.ts・ir/ports.ts への 1 本化、hygiene の scripts/ 移動、未配線状態機械の扱いの決定
  ├ simulate.ts → decide.ts / drive.ts / services.ts / sim.ts の分割（2-3）
  └ M2 で使う durable event 型（quota.observed / proof.issued / box.* / harness.*）と Service タグを先に宣言
Phase 1（並列・3 worktree）── 各自が自分のディレクトリだけを持つ
  WT-A  src/sandbox/**  + test/sandbox/**
  WT-B  src/harness/**  + test/harness/**
  WT-C  src/quota/** src/check/** + test/quota/** test/check/**
Phase 2（直列・統合者 1 人）── 結線（LiveLayer）、full verify、異ベンダー監査、cold は夜間
```

**凍結ファイル（Phase 1 では統合者以外は編集禁止）**：`src/schema/**`・`src/reducer/**`・`src/ir/types.ts`・`src/engine/services.ts`・`src/engine/decide.ts`・`package.json`・`pnpm-lock.yaml`・`tsconfig.json`・`vite.config.ts`・`scripts/verify.ts`・`.fallowrc.jsonc`。変更が必要になったら統合者に依頼する。これで oracle-gaps の store も保護される（中核が変わらない限り、各 worktree の warm 状態が保たれる）。

**CPU 管理**：8 コアで 3 worktree が同時に変異テストを回すと共倒れする。diff 階層は `-j 2`／`--contexts 2`、さらに 1-3 のマシン全体ロックで G6/G7 を直列化する。

### 4-2. 配役（残枠に合わせる）

前提の残枠：claude-main 週 98% / codex-main 5h 70%・週 55% / antigravity-main 5h 81%・**週 23%**。
方針：**作業量の約 65% を claude、約 28% を codex、antigravity は 7% 以下**。各ベンダーとも 持ち主の日常利用ぶんとして週 20% 以上を残す（QuotaLedger の取り置き枠の考え方を開発プロセス自体にも適用する）。

| 工程 | 実装 | 監査（必ず別ベンダー） | 理由 |
|---|---|---|---|
| Phase 0 契約設計のレビュー | — | **Mythos 5.2**（設計の深掘り）→ **Codex Astra**（異ベンダー確認） | 後工程すべての土台なので、最も深い推論を 1 回だけ使う |
| Phase 0 実装（統合・リファクタ） | **Opus 5.5** | Codex Astra | 既存コードの文脈量が大きく、残枠の多い claude が適任 |
| WT-A sandbox / proxy | **Codex Astra**（Linux・シェル・システム寄り） | **Mythos 5.2**（セキュリティ）＋ 締めに Hydrogen 1 回 | 実装と監査を別ベンダーにする。最も危険な面なので 2 重監査 |
| WT-B claude ハーネス／カナリア | **Opus 5.5**（`claude` CLI の挙動を最もよく知る） | Codex Astra | — |
| WT-C quota / run_check / scan | **Opus 5.5**（別スレッド） | Codex Astra | 純関数が多く、Opus で十分 |
| Phase 2 統合・full verify | **Opus 5.5**（統合者は 1 人） | **Hydrogen（マイルストーンごとに 1 回の重点監査）** | 週 23% の枠を最も効く 1 点に使う |
| M3 `ship`（git / gh の配管） | Codex Astra | Opus 5.5 | — |
| M3 `gate`・差分フォーカス・リスク階層 | Opus 5.5 | Codex Astra | — |
| M4 ACP ハーネス（agy／devin） | Opus 5.5 | **Hydrogen**（agy 実機カナリアと兼ねる） | agy の挙動確認は Google 側モデルが最も確実 |
| M4 codex ハーネス + `fs_*` ブローカー | **Codex Astra**（自社 CLI） | Opus 5.5 / Mythos 5.2 | — |
| M4 `reconcile`・par/map | Opus 5.5 | Codex Astra | — |

**子スレッドへの共通指示（そのまま貼れる形）**
- 編集のたびに `pnpm verify:fast`、引き渡し前に `pnpm verify:diff` を 1〜3 回。`pnpm verify`（full）と `verify:cold` は統合者だけが実行する。
- 凍結ファイルには触らない。変更が必要なら統合者に依頼する。
- 等価ミュータントは理由を書いて `mutator accept` する。殺すためだけのテストは書かない。内部の純関数に `as never` を流し込むテストは禁止。
- 新しいモジュールは「純粋なコア + 80 行以下の `*.os.ts` 接着層」に分ける。

---

## 5. 数値目標まとめ

| 指標 | 現状 | 目標 |
|---|---|---|
| 実装中ループ（`verify:fast`） | （なし。毎回 full） | **<20 秒** |
| 引き渡し前（`verify:diff`） | — | **<90 秒** |
| 統合時（`verify` warm） | 25〜35 分（cold） | **2〜3 分**（葉モジュールの変更時）、中核の変更時は ≤15 分 |
| cold 監査 | 毎回 | マイルストーン締め／夜間のみ、非ブロッキング |
| ミュータント総数 | 3,687 | 約 2,400（2-4 の整理後） |
| `simulate.ts` | 1,622 行 | decide + drive + services + sim で約 800 行 |
| テスト行数／本体行数 | 2.0 | ≤1.2（kill-matrix で刈り込み） |
| M2 追加コード | — | 1,100〜1,500 行 |
| M3 追加コード | — | 300〜450 行 |
| M4 追加コード | — | 900〜1,200 行 |
| 1 マイルストーンあたりの壁時計時間 | M1 で 7 時間 | 2〜3 時間（並列 3 worktree + warm ゲート） |

## 6. 未検証・要確認

- すべての秒数は見積り（実行禁止のため）。最初の full／diff 実行で校正すること。
- `vp test run --changed` が Vite+ 1.10.0 でそのまま通るか（通らなければ `mutator select-tests` で代用）。
- `effect-machine check` と `fallow` の実測秒。
- Lima（vz）上の Ubuntu 24.04 で、AppArmor の `bwrap-userns-restrict` プロファイルが `--disable-userns` と両立するか（M0b カナリアの最初の確認項目にする）。
- oracle-gaps の `--audit-reuse` で不一致が出た場合は、store を即時無効化（`$TMPDIR/oracle-gaps-<key>` を削除）し、cold の結果を正とする運用にする。

# M2 W0c 設計書：コアエンジン（`decide`・駆動部・差し替え部品）

- 対象：fcktory #18（M2 W0c）。起点 `f76a1f7`（ブランチ `m2-w0c`、のち `9a62458` の main に rebase）。
- 位置づけ：確定した設計書。初版（`0df91e8`）を Mythos 5.2 が独立レビューし（2026-12-20、条件付き GO。記録は §9）、親スレッドが結論をすべて採用した。条件 C1〜C6 と §8 の D1〜D18 の決定はこの版に反映済み。
- レビューの条件：C1 並行 par・map の可視性（§3-4）／C2 段階 0（§6）／C3 E3 を E3a・E3b に分ける（§3-8）／C4 tool のポートは 3 語（D3）／C5 `Trail` は生の事実だけ（§2-2）／C6 本番の並行駆動は W0c で実装しない（§4-1）。
- 根拠：`docs/architecture-blueprint.md`（不変条件 1〜8、§3-1、§3-2）、`docs/technical-decisions.md`（v4 修正 #1・#3、W0b-1〜6）、台帳 `docs/review/ledgers/2026-12-19-w0b.md` の §3、相談レポート 3 本（`docs/research/2026-12-19-quality-gates/fcktory-consult-{opus-5-5,mythos-5-2,gpt-6-3-astra}.md`）。
- 制約：追加の npm 依存ゼロ。Effect v4 の流儀（`Context.Service`・`Layer`・`Effect.gen`・`Data.TaggedError`）。CLI の `plan`・`doctor`・`simulate --json` の見え方は、台帳で直すと決めた点を除いて保つ。OS 隔離（`SandboxDriver`）は差し込む場所を示すだけ。

## 0. 要点

1. 今の `simulate.ts` は、状態をクロージャ内の変数（`activeLoopStates`・`nodeAttemptCounts`・`gateVisitCounts`・`currentTreeSha`・`execSeq` など）に持つ再帰インタプリタで、クラッシュ再開もゼロスロットの Gate 待ちもできない。これを **純粋な `decide`**・**薄い駆動部 `drive`**・**差し替え部品（Layer）** に分ける。`simulate` は「同じ `drive` ＋台本 Layer」になり、エンジンは 1 本になる。
2. **状態はイベントだけから復元する**。既存の `reduceRun`（UI と共有する `RunState`）は変えずにそのまま使い、エンジンだけが要る記録（辺の通過、合流、map のキー、ツリーの系統、採番）を横に置く小さな畳み込み `Trail` で持つ。両方を合わせた `EngineState` はイベント列の純粋な畳み込み。
3. `decide(plan, state)` は「今できる次の一手」の一覧を**構造の順**で返す純関数。I/O・時刻・乱数を持たない。入れ子は IR の `parent` から作る領域の木で決め、実行時に推測しない（`pickContainer` は消える）。
4. 駆動部は状態を持たない。毎回「畳み込み → `decide` → 実行 → 追記」を回す。Gate はファイバーを使わない：`gate.opened` を追記したら眠り、`POST /gates/:id/answer` が `gate.resolved` を書いて起床ベルを鳴らすと続きから進む。
5. W0c の駆動部は先頭の一手だけを実行して `decide` し直すので、イベント列が今の再帰と同じ深さ優先の順になる。一覧のどの順で実行・完了しても終わり方が同じこと（合流性、E15）は純粋なモデルで先に証明する。本番の並行駆動（`FiberMap` へまとめて fork）は本物の実行器と一緒に M2 本体で入れる（C6、§4-1 の規則 (i)〜(v)）。
6. shadow は本編の結果に一切効かない：ツリーの系統を枝ごとに分け、承認は本編の Gate だけを数え、shadow 内の失敗・予算切れは shadow の枝で止まる。shadow の中の Gate・ship は実行前に拒否する（D6）。
7. 並行 par・map の枝は**入った時点の先頭ツリー**を起点にし、兄弟の枝の書き込みは合流まで見えない（C1、§3-4）。合流（`all`・`allSettled`・`unopposed`・`any`・`quorum`）は枝の結果の**集合**だけで決める。どちらも枝の宣言順に依存しない。
8. 成果物不良（`fail` などのポート）は配線どおりに進み、環境不良（`node.failed`、検査の `inconclusive`）はループを回さず、証跡も出さず、Run を止める（不変条件 5）。
9. 移行は段階 0〜10 の 11 段階。段階 0 で旧エンジンの癖 3 つ（AI の `attempt`・D9・D10）を旧コードの側で先に直して固定値を 1 回だけ付け直し、段階 4 でその固定値と同じイベント列を新エンジンで出す。`decide` に旧互換の分岐は入れない（C2）。そのあと台帳の #18 項目を 1 段階ずつ RED 先行で直す。
10. 見積もり：src は約 1,620 行（現 `simulate.ts` 1,499 行＋未使用の Machine 112 行を置き換え、うち 140 行は参照パイプラインの移設）。上限はファイルごと（`decide.ts` 450 行、`region.ts` 200 行、`join.ts`・`tree.ts`・`trail.ts` 各 150 行）と、純粋部分の合計 900 行で、超えたら設計に戻る（§1-1）。テストは 2,500 行前後。

## 1. モジュール構成と行数の見積もり

### 1-1. ファイルと責務

| ファイル | 種類 | 責務 | 見積もり |
|---|---|---|---:|
| `src/engine/region.ts` | 純粋 | `GraphIR` から 1 回だけ作る索引：コンテナの木（`parent` から）、ノードごとの所属コンテナ列、`(fromNodeId, fromPort)` → 辺、コンテナの入口と出口、構造順の比較キー。`graphDigest` は変えない派生データ | 100 |
| `src/engine/trail.ts` | 純粋（実行時の import は `reducer` だけ） | `EngineState = { run: RunState; trail: Trail }` と `foldEngine(state, event)`。`Trail` は IR に依存しない生の事実だけ（§2-2） | 100 |
| `src/engine/decide.ts` | 純粋 | `decide(plan, state) → ReadonlyArray<Decision>`。領域の木をたどって次の一手を求める。ループ予算・Gate の宣言外ポート・終端を含む。**上限 450 行** | 400 |
| `src/engine/join.ts` | 純粋 | 合流（par・map）の出口を、メンバーの結果の集合から決める（§3-5、D5）。**上限 150 行** | 70 |
| `src/engine/tree.ts` | 純粋 | 読み手が見るツリー（§3-4 の可視性、C1・D8）。**上限 150 行** | 70 |
| `src/engine/attest.ts` | 純粋 | 出荷可否の判定（今の `checkShipAttestations` を移し、本編の系統・`checkSpecTable` を使う形にする） | 60 |
| `src/engine/plan.ts` | Effect（I/O なし） | `preparePlan(ir, cast, policy, env)`：`doctor`、W0c の静的規則（D3・D5・D6。型付きの失敗 `PlanRejected{ rule, nodeId }`、§8 末尾）、`checkSpecTable`、`policyDigest`（`dsl.ts` と同じ `effect/crypto` の経路に寄せる）、解釈しない欄の一覧 `unsupported`（D18） | 100 |
| `src/engine/services.ts` | 型と Tag だけ | `AiExecutor`・`ToolRunner`・`GateDesk`・`Shipper`・`MapSource`・`BrokerHost`・`Secrets` の `Context.Service`（§4-2） | 80 |
| `src/engine/drive.ts` | Effect | 駆動部：畳み込み・`decide`・先頭の一手の実行・追記・起床ベル待ち・取り込み（claim）・再開（§4）。並行駆動は M2 本体（C6） | 140 |
| `src/engine/simulate.ts` | Effect（入口） | `simulatePipeline`：計画を作り、ストア・`FactoryApi`・台本 Layer を組んで `drive` を回し、報告を返す。公開名と CLI の出力形は保つ | 90 |
| `src/sim/script.ts` | Layer | 台本 Layer（AI・tool・人間・出荷・map のキー）。**どれも `(EngineState, 命令)` の純関数**で、内部に可変状態を持たない（再開の law を台本でも成り立たせるため） | 180 |
| `src/sim/sample.ts` | 純粋 | JSON Schema から試験用の値を作る（B-B11b を直した版） | 100 |
| `src/sim/observe.ts` | Effect | 試運転の観測：SSE を `effect/encoding/Sse` で読み、スナップショットと突き合わせ、報告を組む（B-N1・A-N2・A-N3） | 110 |
| `src/sim/reference.ts` | データ | 参照パイプライン・配役・ポリシー（`simulate.ts` から移すだけ。置き場所は §8 の D13） | 140 |
| **計** | | | **約 1,620** |

消えるもの：`src/engine/simulate.ts` の現行実装 1,499 行、（§7 の判断しだいで）`gate-machine.ts` 43 行・`node-exec-machine.ts` 69 行。

相談レポートの目標（Opus 約 800 行、Mythos 約 925 行）より大きい理由と削れる所：

- 今の報告（`sseMatchesSnapshot`・`proofCacheChecks` など）を CLI 互換のために残す分（`observe.ts` 110 行）。報告を細くする（D14）なら大半はテスト側へ移せる。
- 参照パイプラインの移設 140 行はデータで、ロジックではない。
- 相談時の見積もりに入っていなかったもの：再開（約 60 行）、合流の 4 方式（約 50 行）、ツリーの系統（約 30 行）、再試行（約 20 行）。
- ロジック（`region`・`trail`・`decide`・`attest`・`plan`・`drive`）だけなら約 900 行。
- 上限（親の決定 2026-12-20。Mythos 5.2 レビュー §4 の「`decide.ts` 450 行・純粋部分 750 行」を改めた）：ファイルごとに `decide.ts` 450 行、`region.ts` 200 行、`join.ts`・`tree.ts`・`trail.ts` 各 150 行。純粋部分（`region`＋`decide`＋`join`＋`tree`＋`trail`＋`attest`）の合計は 900 行。段階 4 で消える分（旧 `checkShipAttestations`、`region.ts` の進まないポートの一時的な写し）は消した後の行数で数える。どちらかを超えそうになったら実装を止めて報告する。
  - 改めた理由：段階 3 で純粋部分が 822 行になった。超過の主因は見立てで抜けていた部分（領域ごとの入口、辺の索引 3 種）で、設計が膨らんだのではない。合流と可視性は段階 7 で E5・E15 の対象として分けたいので、別ファイルにした。合計の上限は、全体の膨張を止める役として残す。
  - 分割後の実測（段階 3 の終わり）：`decide.ts` 370・`region.ts` 193・`join.ts` 70・`tree.ts` 67・`trail.ts` 127・`attest.ts` 73、計 900 行。段階 4 で消える約 55 行を除くと約 845 行。
- テストは 2,500 行前後（law 18 本＋台帳 20 項目の固定回帰＋生成器）。純粋な law は速いので `verify fast` の時間にはほとんど効かない。

### 1-2. 依存の向き

```mermaid
flowchart LR
  subgraph pure["純粋（Effect なし）"]
    region[engine/region]
    trail[engine/trail]
    decide[engine/decide]
    attest[engine/attest]
  end
  reducer[reducer/reduce-run] --> trail
  ir[ir/types・ports・check-specs] --> region
  region --> decide
  trail --> decide
  attest --> decide
  plan[engine/plan] --> decide
  services[engine/services] --> drive
  decide --> drive[engine/drive]
  store[store/events・executions・proof-cache] --> drive
  drive --> sim[engine/simulate]
  script[sim/script・sample] --> sim
  observe[sim/observe] --> sim
  ref[sim/reference] --> sim
  ref --> cli[cli/cli]
  sim --> cli
```

- 純粋な 4 ファイルは `effect` を import しない（型だけは可）。`reduceRun` と同じく、ブラウザやテストから数ミリ秒で回せる。ミューテーションの単価が下がる（相談レポート共通の指摘）。
- `drive` はストアの自由関数（`append`・`readRunEvents`・`openExecution`・`seal` 系・`recordProof`・`lookupProof`）をそのまま使う。ストアは差し替え対象ではない。
- `sim/*` は `engine/services.ts` の Tag を実装するだけで、`decide` や `drive` の中身に触らない。本番の Layer（M2 本体）も同じ Tag を実装する。
- `doctor`・`dsl`・`graph-laws` のテストが `engine/simulate.ts` を import しなくなる（参照パイプラインの移設）。いまは doctor のテストが store・mcp・stream まで巻き込んでいる（Mythos §1.2）。

## 2. 型

### 2-1. `Plan`（実行前に 1 回作る）

```ts
interface Plan {
  readonly ir: GraphIR;
  readonly index: RegionIndex;                    // region.ts
  readonly checkSpecs: ReadonlyMap<string, CheckSpec>; // checkSpecTable が ok のときだけ Plan が作れる
  readonly policyDigest: string;
  readonly cast: Cast;
  readonly env: { readonly baseTreeSha: string; readonly toolchainDigest: string; readonly depsDigest: string };
  /** IR にあってエンジンが解釈しない欄。報告とログに出す（D18）。 */
  readonly unsupported: ReadonlyArray<{ readonly nodeId: string; readonly field: string }>;
}
```

- `preparePlan` は `doctor` が診断を 1 件でも出せば失敗する（今の simulate と同じ）。`doctor` を経ずに来た IR でも、`checkSpecTable` が作れなければ失敗させる（B-N2b(3)）。
- `env` は今は台本の定数（`base-tree-0`・`vp-1.10.0`・`deps-v1`）。本番では `ToolRunner` と Git から得る。再開をプロセスをまたいで行うには `run.created` にこれらと `cast`・`policyDigest` を記録する必要がある（スキーマ変更なので M2 本体、D17）。`run.created` の `data` に今のうちに余分なキーを入れておく抜け道はない（`events.ts:207-213` が Schema で decode した値に置き換えるので、未定義のキーは落ちる）。
- `drive` は `Plan` を引数で受け、ほかから配役や方針を読まない（D17）。
- W0c の静的規則（D3・D5・D6）は `preparePlan` が型付きの失敗 `PlanRejected{ rule, nodeId }` で拒否する。`src/ir/types.ts` は W0c の間は触らず、`doctor` への昇格は段階 10 で 1 回にまとめる（§8 末尾）。その間は「`fcktory doctor` は通るが `simulate` が拒否する」原稿がありうる。

### 2-2. `EngineState`：イベントだけから作る状態

```ts
interface EngineState {
  readonly run: RunState;   // 既存の reduceRun そのもの（変更しない）
  readonly trail: Trail;    // エンジンだけが使う記録
}

interface Trail {
  /** 通った辺。キーは JSON.stringify([canonicalScope(scope), edgeId])。 */
  readonly traversed: Readonly<Record<string, true>>;
  /** 合流済みの par。キーは nodeKey(parentScope, parId)、値は join.resolved の port（今どおり par.join の値）。 */
  readonly joined: Readonly<Record<string, string>>;
  /** 展開済みの map。キーは nodeKey(parentScope, mapId)。 */
  readonly mapKeys: Readonly<Record<string, ReadonlyArray<string>>>;
  /** ループ実体ごとの「今の humanRound が始まった周回」。自動の回数 = iteration - roundStart。 */
  readonly roundStart: Readonly<Record<string, number>>;
  /** 封印の生の事実。exec.sealed ごとに 1 件。書き込みかどうかは見ない（IR がないと分からない）。 */
  readonly sealed: Readonly<Record<string, { readonly scope: ReadonlyArray<Seg>; readonly nodeId: string; readonly treeSha: string; readonly seq: number }>>;
  /** 採番：execId と gateId の通し番号（node.started の execId 付き件数、gate.opened の件数）。 */
  readonly execCount: number;
  readonly gateCount: number;
}
```

- **`Trail` は IR に依存しない生の事実だけを持つ**（C5）。`exec.sealed{treeSha}` は読み取り専用の AI にも付く（実測：`happy-path` の seq 8、`design_a` が `treeSha: "base-tree-0"`）ので、畳み込みだけでは書き込みかどうか、`write_exclusive` か `isolated_write` かが分からない。系統の先頭（§3-4 の可視性）は `decide`（または `region.ts` の純関数）が `Plan` と `trail.sealed` を合わせて求める。封印のポートは `RunState.nodes[...].port` にあるので `Trail` には持たない。
- `foldEngine(s, e) = { run: reduceRun(s.run, e), trail: stepTrail(s.trail, s.run, e) }`。`reduceRun` と同じく「`seq <= asOfSeq` のイベントは無視」のガードを `stepTrail` にも付ける（D1）。`Trail` も素の JSON（`Record`・配列）なので、あとで `runs` 行に投影として保存できる（今は保存しない。駆動部がメモリ上で差分だけ畳み込み、再起動時は全件を畳み込み直す。Astra §2.2 の「初期は再畳み込み、遅くなったら投影」）。
- 既存の `RunState` で足りるもの：ノード実体の状態・port・attempt・検査結果（`nodes`）、ループの現在の周回と `humanRound`（`loops`）、Gate の状態（`gates`、shadow かどうかは `scope` で分かる）、証明書（`attestations`。前の周回の人間承認は reducer が消す）、Run の状態。
- 足りないので `Trail` に置くもの：辺の通過はスコープ単位で要る（`RunState.edges` は辺 ID ごとの回数しかなく、再開時に「この完了の後の通過を書いたか」が分からない）、`join.resolved` と `map.expanded` の中身、自動の回数（`autoCount`）、`exec.sealed` の `treeSha` と `seq`、採番。
- `humanCount` は `humanRound` と常に等しい（人間からの差し戻しで両方が 1 増え、どちらも戻らない）ので記録しない。
- 共有か別物かは D1 で「`RunState` は共有し、`Trail` を横に置く」に決定。`src/reducer/**` は触らない。

### 2-3. `decide` の出力

```ts
interface NodeAt { readonly scope: ReadonlyArray<Seg>; readonly nodeId: string }

type Decision =
  /** 外界に触れない記帳。drafts をそのまま 1 回で append する。 */
  | { readonly _tag: "Emit"; readonly drafts: ReadonlyArray<EventDraft> }
  | { readonly _tag: "StartAi"; readonly at: NodeAt; readonly execId: string; readonly attempt: number; readonly inputTreeSha: string }
  | { readonly _tag: "StartTool"; readonly at: NodeAt; readonly execId: string; readonly attempt: number; readonly treeSha: string }
  | { readonly _tag: "OpenGate"; readonly at: NodeAt; readonly options: ReadonlyArray<string>; readonly sourceTreeSha: string }  // gateId は駆動部が gate.opened を書くときに Trail.gateCount から採番する
  | { readonly _tag: "Ship"; readonly at: NodeAt; readonly treeSha: string; readonly verdict: "ready" | "blocked" }
  | { readonly _tag: "ExpandMap"; readonly scope: ReadonlyArray<Seg>; readonly mapId: string; readonly treeSha: string }
  /** 開始済みで終わっていない実行。再開処理（§4-4）。 */
  | { readonly _tag: "Resume"; readonly at: NodeAt; readonly execId: string | null; readonly phase: "aiRunning" | "aiSealing" | "toolRunning" | "gateOpening" | "shipping" }
  /** 進めるものがない（Gate の回答待ち、または実行中のものの完了待ち）。 */
  | { readonly _tag: "Await"; readonly reason: "gate" | "inflight" };
```

- 終端（`run.completed` / `run.failed`）は `Emit` で出す。終端の後は空配列を返す。
- `execId` は `${runId}:x${trail.execCount + 1}:${nodeId}`（Codex 監査 1 往復目 B6 で `-` から `:` に。`:` は run id に入らないので、別の Run と同じ値にならない）、`gateId` は `gate_r${trail.gateCount + 1}`。今の採番と同じ形で、どちらもイベントから再計算できる（駆動部や台本が数えない）。capability（MCP の Bearer）は `execId` から作らず、`Secrets` から得る（B-N4）。
- **採番は「決めた順に書く」ことに依存する**。一覧に `StartAi(A, x5)`・`StartAi(B, x6)` があるとき、B が先に取り込みを書くと次の `decide` は A に `x6` を振り、B と衝突する（`executions.exec_id` は PRIMARY KEY）。規則：`node.started` を書くのは駆動部のループだけ。一覧の開始系を複数取り込むときは、`decide` が返した順に 1 回の `append` でまとめて書き、その後で実行を始める（§4-1 の規則 (i)、E17）。
- W0c の `decide` は、一覧に並ぶ開始系のすべてに同じ通し番号（`execCount + 1`・`gateCount + 1`）を振る。駆動部が先頭しか実行しないあいだは衝突しないが、並行 par の Gate 2 つや map の各項目の AI が同じ ID になる。並行駆動を入れる M2 本体で、一覧の中で連番にする（段階 3 のレビュー、スレッド `afdc45b9` の付記）。
- `attempt` は**再試行の番号**（blueprint §3-2：「`attempt`：リトライ試行番号」「`execId`：`(scope, nodeId, attempt)` ごと」）。新しい周回のノードは別の実体なので 1 から数える。旧エンジンは AI の `attempt` を人間の周回の合計で数えていた（`dev_loop` の 2 周目の `forge_impl` が `attempt: 2`）ので、段階 0 で旧エンジンの側を直してから比べる（§6）。
- 一覧は**構造の順**に並ぶ（§3-3）。同じ状態からは常に同じ一覧（deep equal）。

### 2-4. 一手とイベントの対応

| 一手 | 駆動部が書くイベント（この順） | 誰が書くか |
|---|---|---|
| `Emit` | `drafts` そのもの（`edge.traversed`・`loop.iteration.started`・`join.resolved`・`node.completed`・`run.completed`・`run.failed` など） | 駆動部（1 トランザクション） |
| `StartAi` | 取り込み `node.queued`・`node.started`（`execId`・`attempt` 付き）→ 実行器の観測から `actor.spawned`・`actor.activity` → `openExecution`（行のみ）→ MCP 提出で `exec.sealing`（ブローカーが書く）→ `exec.sealed{treeSha}`・`node.completed{port}`（**1 回の `append`**）・`actor.finished`・`usage.reported` | 駆動部。ブローカーが書くのは `exec.sealing` と、提出が Schema に合わないときの `node.failed{schema_unmet}`（`executions.ts:153-163`）。駆動部は失敗を二重に書かない（規則 (ii)）。`port` は実行器の申告ではなく `exec.sealing` の値を使う |
| `StartTool` | `node.queued`・`node.started` → （`proof_cache` 照会）→ **1 トランザクション**で `check.finished{status}` →（`pass` のときだけ）`proof.issued`（`recordProof`）→ `node.completed{port}` | 駆動部。証跡は実行器ではなくエンジンが出す。外側を `sql.withTransaction` で包む（`recordProof` は中で `append` を入れ子にしているが入れ子は動く）。イベントの順は今と同じ。`proof.issued` は `scope: []`・`nodeId` なしで書かれ、同じ `checkId`・同じツリーの証跡が先にあると「この実体の証跡が出たか」を見分けられないため、途中状態を作らない |
| `OpenGate` | `node.queued`・`node.started`・`gate.opened{gateId, options}` → `GateDesk.present`（イベントなし）→ 人が `POST /gates/:id/answer` → `gate.resolved`（サーバーが書く）→ 次の `decide` が `Emit node.completed{port}` | 駆動部とサーバー。待つ間はファイバーなし |
| `Ship` | `node.queued`・`node.started`・`ship.completed{port}`・`node.completed{port}`。`verdict: "blocked"` なら `Shipper` を呼ばない | 駆動部 |
| `ExpandMap` | `MapSource.keys` → `map.expanded{keys}`（重複を除きコード単位順） | 駆動部 |
| `Resume` | §4-4 の表 | 駆動部 |

段階 1〜4（§6）では、この順と中身を**段階 0 で地ならしした旧 simulate** と完全に同じにする（`tool` に `execId` が付かない、Gate に `attempt` が付かない、なども今のまま）。変える点は段階 5 以降で 1 つずつ台帳 ID か決定 ID を根拠に変える。

## 3. `decide` のアルゴリズムと law

### 3-1. 用語

- **区画**：スコープで決まる実行の単位。ルート、ループの 1 周、par の 1 枝、map の 1 項目。
- **ノード実体**：`(scope, nodeId)`。状態は `RunState.nodes[nodeKey(scope, nodeId)]`。
- **出口**：区画から外へ出る `(nodeId, port)`。外へ出る辺がある出口と、辺のない（未配線の）出口がある。
- **進むポート**：`isAdvancingPort(port)`。今 `dsl.ts:72`・`doctor.ts:55`・`simulate.ts:245` に 3 つある「進まないポート名」の集合を `src/ir/ports.ts` に 1 つだけ置く（相談レポート 3 本が共通に指摘）。`seq` が自動でつなぐのは進むポートだけなので、この集合はすでに DSL の意味の一部になっている。

### 3-2. 手順（毎回、状態から計算し直す）

1. Run が終端なら `[]`。
2. ルート区画を評価する。区画の評価は「区画の中で次にできること」と「区画の出口（あれば）」を返す：
   1. 区画の入口ノードから、区画内の前進辺をたどる。ノード実体が
      - **未着手で、到達済み**（入口である、または入ってくる辺の通過が `trail.traversed` にある）→ 開始の一手（`StartAi`・`StartTool`・`OpenGate`・`Ship`）。
      - **開始済みで未完了** → `Gate` が開いていれば `Await(gate)`、`gate.resolved` 済みなら `Emit node.completed{port}`（ただし `port` が `portsOfNode(gate)` にないときは `Emit node.failed{refusal}` で配線に進まない。サーバーは今 `port` を検証しないため。E16）、それ以外は `Resume`。
      - **完了** → 出ていく遷移を決める（3 へ）。
   2. 子コンテナの入口に着いたら、子の区画を評価する（ループなら最初の `loop.iteration.started`、map なら `ExpandMap`、par なら枝ごとに区画を作る。par の枝に入るイベントはない）。
3. 完了したノード実体 `(scope, n, port)` からの遷移：
   - 区画内への前進辺 → 通過が未記録なら `Emit edge.traversed`。記録済みなら行き先へ進む。
   - その `(nodeId, port)` から出る戻り辺（`loopId` 付き）がある → その区画（周回）の出口を「繰り返し」として返す。ポート名が `repeatOn` に入っているかでは判定しない（入れ子のループで内外の `repeatOn` に同じ名前があると区別できない）。
   - 区画の外へ出る辺がある、または辺がない → 区画の出口として返す。
4. コンテナは子の区画の出口を集めて、自分の出口や次の一手を決める：
   - **ループ**：周回の出口が「繰り返し」なら予算を見る（`iteration < maxTotal`、人間からなら `humanRound + 1 ≤ maxHuman`、自動なら `iteration - roundStart + 1 < maxAuto`。つまり同じ `humanRound` の周回は `maxAuto` 回まで。どれも今の simulate と同じ境界）。予算内なら `Emit [戻り辺の通過（終わった周回の scope）, loop.iteration.started（次の周回）]`。予算切れなら `onExhausted` の辺の通過（ループの外の scope）とその先へ。`onExhausted` がなければ「予算切れ」の失敗出口。繰り返しでない出口はそのままループの出口になる。
   - **par**：§3-5 の合流判定。成り立ったら `Emit join.resolved`（未記録なら）を出し、選ばれた出口をコンテナの出口にする。
   - **map**：全項目の区画が出口を持ったら、全部が進むポートなら成功、1 つでも失敗なら失敗の出口（map に `join` の指定はないので `all` と同じ）。出口の一意性は par と同じく `preparePlan` が要求する（D5）。**キー 0 件**なら、map の外へ出る進む出口の辺（行き先は一意）を通過として記録して次へ進む。map の中の辺だけを持つポートは出口ではない（Codex 監査（2026-12-20） B1）（`edge.traversed` が示すのは「この辺を通って次が始まった」。Canvas の表示とも合う。E9 の例外）。
5. ルート区画の出口が決まったら終端：進むポートなら `run.completed`、それ以外は `run.failed`（失敗の種類は §3-6）。shadow の実行が残っていれば先に取り消す（D6 ⓐ）。
6. Gate が開いている間（`waiting_gate`）、`decide` は `Await(gate)` だけを返す（E16）。ストアは Gate 待ちの間も `edge.traversed`・`proof.issued`・`check.finished` を受理する（`events.ts:83-91` の `REQUIRES_RUNNING` に入っていない）ので、止めるのは `decide` の責任。
7. 区画を歩く回数には上限（辺の数＋1）を置く。上限に達するのは `decide` の誤りなので、正常終了にせず例外にする（Codex 監査（2026-12-20） B1。空の map が内部のポートまで出口にして同じ区画を回り続け、上限で `run.completed` になっていた）。
8. 辺の通過の scope は「辺の両端を含む最も内側の区画」。戻り辺は終わった周回の scope、`onExhausted` の辺はループの外の scope（今の挙動と同じ）。

同じノード実体を 2 回開始しないこと・同じ辺を同じ scope で 2 回通らないことは、`RunState.nodes` と `trail.traversed` を見るので状態だけで保証される。駆動部が途中で落ちても、次の `decide` が書き残しの続きだけを返す。

### 3-3. 並べ順（構造順）

一覧は次のキーで並べる。試運転の駆動部は先頭だけを実行するので、この順がイベント列の順になる。

1. scope を外側から比べる。par の枝は `ParIR.branches` の配列順（W0b で「並びが意味を持つ」と決めた配列）、map の項目はキーのコード単位順、ループは周回順。この順が結果に効いてよいのは直列 par・直列 map（`maxConcurrent === 1`）だけで、並行のものでは §3-4 の可視性と §3-5 の合流が順を打ち消す（E5・E15）。
2. 同じ par の中では、枝の中の一手が合流（`join.resolved`）より先。
3. 同じ scope の中では、区画の入口からの前進辺の距離、同じならノード ID のコード単位順。

オブジェクトのキー順（`nodes`・`loops`・ポート表など）は一切使わない（W0b-5）。今の参照パイプラインでは、これで今の再帰と同じ順（枝 a → 枝 b → shadow 枝 → 合流）になる。

### 3-4. ツリーの系統（B-B7・B-H1）

- `write_exclusive` の書き込みは**本編の系統**の先頭を進める。`doctor` が並行する `write_exclusive` と shadow 内の `write_exclusive` を禁じているので、本編の系統は常に 1 本。
- `isolated_write` の書き込みは、scope のうち最も内側の par の枝・map の項目までの接頭辞を系統キーにした**枝の系統**だけを進め、本編には混ざらない。**par・map の外の `isolated_write` も、本編の出荷・承認の対象にしない**（親の決定 2026-12-20、Codex 監査（2026-12-20） N2。D8 を優先：Gate と ship が見るのは `write_exclusive` の書き込みの先頭だけ。tool と AI は自分の系統の書き込みを見る。実装は可視性の作業と一緒に段階 7 で、固定回帰を足す。段階 3 の実装はまだ「par・map の外なら本編」のまま）。枝の結果を本編に取り込むのは M4 の結合ノード（パッチ `ArtifactRef` → `git apply --3way`）の仕事で、それまでは取り込まない（D8）。
- 系統キーにはループの周回も入るので、外側のループが回るたびに枝の系統は新しくなる。

**可視性（C1）**。初版の「ノードが見るツリー＝自分の系統の先頭、なければ本編の先頭」では、並行 par の片方の枝が `write_exclusive` で書き、もう片方の枝の tool が検査する形で、検査が見るツリーが実行順で変わる。実測（Mythos 5.2、`0df91e8` の旧エンジン）：`seq(par({w: ai(write_exclusive), c: tool("c")}, {join:"all"}), gate, ship(["c"]))` は枝順 `w, c` で shipped／completed、`c, w` で `ship 's' returned blocked`／failed。`doctor` はどちらも診断 0 件（書く枝が 1 本なら `PARALLEL_WRITE_CONFLICT` は出ない）。台帳 B-H1 の `write_exclusive` 版（B-H1b）。そこで次の規則にする。

1. **並行 par（`maxConcurrent !== 1`）と並行 map の枝は、入った時点の先頭を起点にする**。枝の中のノードが見るのは「起点＋自分の枝の中の書き込み」だけ。兄弟の枝の書き込みは合流まで見えない。
2. 合流後は、`write_exclusive` の枝（`doctor` により高々 1 本）の書き込みが外側から見えるようになる。`isolated_write` の書き込みは合流後も本編に入らない（D8）。
3. 直列 par・直列 map（`maxConcurrent === 1`）は今どおり順に見える。ここは枝順に意味がある（W0b-5 で「`ParIR.branches` は配列として digest に入る」と決めた範囲）。
4. 「par に入る」イベントはないので、可視性はイベントから決める：書き込み W（scope `Sw`）が読み手（scope `Sr`）に見える ⇔ `Sw` に含まれる並行 par・map の区切りのうち `Sr` の接頭辞と一致しないものが、すべて合流済み（`trail.joined`）である。先頭は「見える書き込みのうち `seq` が最大のもの」（`trail.sealed` の `seq`）。書き込みかどうかは `Plan` の `workspace` で判定する（C5）。
5. 上の実測例はどちらの枝順でも blocked になる（検査は書き込み前のツリーを見る）。作者は検査を par の後ろに置く必要がある。これを `doctor` の必須検査の支配判定に入れるのは M2 本体。完了順で結果が変わる原稿だけは `ORDER_DEPENDENT_CHECK` で拒否する（M4-1b-1、`m4-parallel.md` §7）。

見るツリーは読み手の種類で 2 つに分ける（D8）：

- **出荷と Gate**（承認の `sourceTreeSha`、出荷するツリー）：見える `write_exclusive` の書き込みだけの先頭。なければ `plan.env.baseTreeSha`。
- **tool と AI**：見える書き込み（自分の枝の `isolated_write` を含む）の先頭。

### 3-5. 合流（B-B8）

枝の結果は「進んだ」（進むポートで枝の出口に出た）「配線された失敗」（失敗のポートで、外へ出る辺がある出口に出た）「未配線の失敗」（失敗のポートで、辺のない出口に出た）「停止」（再試行が尽きた `node.failed`、tool の `inconclusive`）のどれか。shadow の枝は数えない（D5、Mythos 5.2 レビュー）。

| `join` | 成功 | 失敗 |
|---|---|---|
| `all` | 全枝が進んだ | どれか 1 枝が失敗・停止した時点（並行のときは規則 5 の条件がそろうまで待つ） |
| `allSettled` | 全枝が終わり、1 枝以上が進んだ（進んだ枝の出口だけを使う） | 全枝が終わり、進んだ枝がない |
| `unopposed` | 全枝が終わり、1 枝以上が進み、**失敗のポートで終わった枝が 1 つもない**（進んだ枝の出口だけを使う） | 全枝が終わり、失敗のポートで終わった枝があるか、進んだ枝がない |
| `any` | 1 枝が進んだ時点（`quorum: 1` と同じ） | 全枝が失敗・停止 |
| `quorum: k` | k 枝が進んだ時点 | 成功の可能性がなくなった時点（失敗・停止の枝 > 枝数 − k。並行のときは規則 5 の条件がそろうまで待つ） |

規則（D5）：

1. **未配線の失敗が 1 つでもあれば、合流の失敗は終端失敗**（今の `all` と同じ、安全側）。合流が失敗の出口を選ぶ順は「停止（`inconclusive`・`node.failed`）→ 未配線の失敗（どこからも辺が出ないものが先、外側の容器で配線されたものが後） → 配線された失敗」で、同じ順位ではノード ID のコード単位順。配線には前進辺だけでなく戻り辺も数える（Codex 監査（2026-12-20） B2。`inconclusive` を停止と見ていなかったこと、戻り辺で配線された `fail` を未配線と見ていたことで、`loop(par)`・`loop(map)` の成否が枝順で入れ替わっていた）。map も同じ規則で選ぶ。
2. **停止を吸収できるのは `allSettled`・`unopposed`・`any`・`quorum` だけ**。`all` と par の外では、停止は `run.failed`（§3-6）。M4 の合議で 1 社の `quota_exhausted` を許容するのに要る。
3. 成功でも失敗でも、合流後に通る辺は選ばれた出口の辺だけ。その辺の行き先がちょうど 1 つであることを `doctor` で確かめる（M4-1a）（`on(par(...), {a: X, b: Y})` のように同じ種類の出口が別の行き先に分かれる形は `AMBIGUOUS_JOIN_EXIT`）。map の出口にも同じ一意性を要求する。`any`・`quorum` では、一部の枝の進む出口だけに行き先がない形も拒否する。判定は出口の組だけを見る保守的なもので、内側の `all` が 2 つの行き先を必ず一緒に出す `any(all(a→x, b→y), j→x)` のような、実際には曖昧にならない原稿も拒否することがある（M4-1a 監査 N4）。実行しなかった行き先の辺は記録しない（A-B8）。
4. **`any`・`quorum` の par に `write_exclusive` の枝があれば拒否**（勝った枝で本編のツリーが変わるため。`par({w: write, r: read}, {join:"any"})` は今の `doctor` を診断 0 件で通る。実測）。`doctor` へ昇格するときは既存の `PARALLEL_WRITE_CONFLICT` を使う。
5. **合流の成否は、まず全枝の今の結果から求める**。決まっていれば、まだ始まっていない枝は始めない（`any` で後ろの枝が先に成功した、`all` で 1 枝が止まった、`quorum` で成功の見込みがなくなった。Codex 監査（2026-12-20） B3）。節点を動かさずに終わった枝（項目 0 件の map だけの枝）も「終わった」に数える。決まっていないときだけ未開始の枝を開始の候補にする。**並行 par の負けは、停止かどこからも辺の出ない失敗が出ていて、本編に書く枝がすべて終わっているときだけ早く決まる**（M4-1a、2026-12-22。配線された失敗だけで抜けると、後から来る停止との順で行き先が変わる。台帳 `2026-12-22-m4-1a.md` §2）。成功が決まった時点でまだ終わっていない枝は取り消す（`node.failed{cancelled}`）。**取り消しは `join.resolved` と同じ `Emit` の中で先に書く**。以後その par 実体の枝の状態は変わらないので、合流の成否は枝の状態からいつでも再計算できる。W0c の駆動部は深さ優先なので、まだ始まっていない枝は始めないだけで済む。取り消しの細部と shadow の扱いは `m4-parallel.md` §3（M4-1b-1 で実装）。
6. `join.resolved.port` の値は今どおり `par.join`（参照パイプラインでは `"all"`）。`Trail.joined` は「合流済み」の印として使い、成否は 5 の規則で枝の状態から求める。
7. 判定は枝の結果の集合だけで決まるので、並行 par では `branches` の並びを入れ替えても合流の結果・Run の終わり方・出荷の可否は同じ（イベントの並びは変わりうる。E5）。
8. **`unopposed` は、失敗のポートを停止より先に選ぶ**（M4-4b、2026-12-23）。合議の差し戻しが、ほかの審査の承認・欠け・異常終了に隠れないようにするため。順は「失敗のポート（この中の順は規則 1）→ 使い切ったループ → 停止」。欠けと枠切れの扱いは `allSettled` と同じ（`m4-quota-switch.md` §5）。見るのは枝の終わり方だけなので、枝の形を規則 9 で縛る。
9. **`unopposed` の本編の枝は、審査で終わる**（M4-4b の監査、2026-12-23）。`doctor` が次の形を `INVALID_COUNCIL_BRANCH` で拒否する。
   - 枝の中に、`unopposed` 以外の `par` か map がある（直列でも、深くても）。中の差し戻しが停止や枠切れに負けて消え、`all` では終わる順でも結果が変わるため。後ろに shadow を付けた手順（`seq(a, shadow(b))`）も `all` の `par` になるので、枝の中には書けない。shadow は `unopposed` の枝として並べる。
   - 枝から進む port で出るのが、`council_room` の AI でない。検査・Gate・ほかの AI の合格や、項目 0 件の map で「承認」にしないため。失敗の port で出るのは反対に数えるだけなので、審査の前に検査を置いてよい。
   - 本編の枝が 1 つも無い（手組みの IR だけ）。
   - **本編の審査の進まない port から、枝の中へ辺が出ている**（戻る辺を含む。中の `unopposed` の審査も同じ）。`loop(審査)` や `on(審査 p, { rejected: 審査 q })` では、差し戻しの後の審査が異常終了か枠切れになると、枝ごと「欠けた」とされて差し戻しが消えるため。差し戻しは必ずそのまま合流へ届く。直してからの再審査は、合議の外で `loop(seq(実装, 合議))` と書く。
   - 枝の中のループが、答え終わったかもしれない審査へ戻る。戻る辺の出どころから、そのループの中の本編の審査すべてへ、前へ進む辺だけで届くときに限り戻ってよい。`loop(seq(検査, 審査))` を検査の `fail` で回すのは可、`loop(seq(審査, 検査, 審査))` は不可。届くかどうかだけを見るので、審査を通らない分かれ道から戻る形（`loop(on(seq(検査 t, 審査 p), { fail: seq(検査 u, 審査 q) }))` を u の `fail` で回す）も断る。

   shadow の枝の中は見ない。審査の前の準備のやり直しと言い換え（検査の `fail` を枝の中でつなぐ）、枝の中の `unopposed`、`unopposed` 全体を囲む `par`・map・ループは使える。`allSettled` には掛けない。

### 3-6. 成果物不良と環境不良（B-B12、不変条件 5）

| 起きたこと | 扱い |
|---|---|
| AI・Gate・tool が失敗のポート（`fail` など）で終わる | 成果物不良。配線どおり（ループの `repeatOn`、`on` の分岐）。配線がなければ区画の失敗出口 |
| tool の結果が `inconclusive`（D3） | 環境不良。証跡を出さない。ループを回さない。後続へ進まない。`inconclusive` から出る辺は `preparePlan` が禁止しているので（D3）、必ず「未配線の進まないポート」＝停止になる。吸収できる合流の中を除いて `run.failed`。検査を実行できなかった場合はポートではなく `node.failed`（`ToolRunner` の `{failed}`） |
| 実行器・検査器の基盤障害（タイムアウト、クラッシュ、未提出、`schema_unmet` など） | `node.failed{failure}`。`retry.on` に入っていて回数が残っていれば `attempt + 1` で再実行。尽きたら枝を止める（停止）。吸収できるのは `allSettled`・`unopposed`・`any`・`quorum` の中だけで、`all` と par の外では `run.failed{failure}` |
| 上記が shadow の枝で起きた | shadow の枝だけが終わる。本編に何も伝えない |
| ループの予算切れで `onExhausted` がない | `run.failed{budget_exceeded}`（今は `SimulationError` で Run が running のまま：B-N3） |
| 出荷が `blocked`、未配線の失敗ポートで終端 | `run.failed{refusal}`（今と同じ種類。理由を分ける欄の追加は D4） |
| Gate 待ち（`waiting_gate`）の間に致命的な異常を見つけた | `run.failed` は書けない（`append` が `InvalidRunTransition{status:"waiting_gate", event:"Fail"}` を返す。実測、`run-machine.ts:52-59`）。書けるのは `gate.resolved` と `run.cancelled` だけなので、`run.cancelled` で終える。`WaitingGate` に `Fail` を足すのは M3 の D7 ②と一緒に |

### 3-7. 出荷の判定（`attest.ts`）

`Ship` の `verdict` は純粋に決まる：

- 人間承認：本編（scope に shadow を含まない）の解決済み Gate の最後の 1 件が `approve` で、その Gate 自身の承認が、`sourceTreeSha === 本編の先頭`・`policyDigest === plan.policyDigest`。最後の承認が合わなければ、それより古い承認には戻らない（Codex 監査（2026-12-20） B4）。前の周回の承認は reducer がすでに消している。
- 機械証跡：`requiredChecks` の各 `checkId` について、`plan.checkSpecs` の `checkSpecDigest` と `plan.env` の `toolchainDigest`・`depsDigest`、`treeSha === 本編の先頭` に合う `machine_proof` がある。
- 両方そろえば `ready`（`Shipper` を呼ぶ。試運転では `shipped`、M3 の本物では `conflict` もありうる）。そろわなければ `blocked`。
- `shipReady` を直接検査する固定例を `test/engine/decide.test.ts` に置いた（B4）。既存の law `ship-attestations`（`simulate.oracle.test.ts`）は旧 `checkShipAttestations` を見ているので、段階 4 で `shipReady` に向け直す。
- **1 回の承認で出荷は 1 回まで**（親の決定 2026-12-22、M4-1a の Codex 監査）：`decide` は承認が使われたかを見ない。代わりに `doctor` が次の 2 つを拒否する。
  - `SHIP_BEFORE_JOIN_FORBIDDEN`：par・map の中の ship（直列・並行、深さを問わない）。ship は合流の後に置く。直列 map は項目の数だけ出荷し、直列 par は出荷した後に合流で失敗しうるため。
  - `REPEATED_SHIP_FORBIDDEN`：ship の `shipped` から（戻り辺・`onExhausted` を含めて）Gate を通らずに届く ship。ループの 2 周目と、`seq(Gate, ship, ship)` の両方が当たる。par・map の中の Gate は、項目 0 件や吸収された失敗で開かないことがあるので数えない。`conflict`・`blocked` から同じ承認でやり直すのは許す。
- **shadow の機械証跡は本編の出荷証跡にならない**（親の決定 2026-12-20、Codex 監査（2026-12-20） B5）：shadow の scope で動いた tool は証跡を発行しない（`check.finished` は観測として残す）。shadow がキャッシュ済みの証跡を読むのは構わない。出荷の判定は本編が発行した証跡だけを数える。今は `proof.issued` が `scope: []` で書かれ、本編と shadow の証跡を区別できないため、C1 → 書き込み W → `par(main, shadow(C2))` → Gate → ship の形で shadow の C2 の合否が出荷を変える。旧エンジンにも同じ欠陥があり段階 4 で新しい退行は生まれないので、B-B7 と一緒に段階 7 で直し、E4・E12 の law でこの証跡の経路も押さえる（台帳 W0c-A-B5）。

### 3-8. テストで押さえる law

`test/engine/decide.oracle.test.ts`（純粋、数ミリ秒）と `test/engine/engine.oracle.test.ts`（SQLite 込み）に置く。履歴は `graph-laws.oracle.test.ts` の原稿生成器（`test/support` へ移す）と、ノードごとの結果を生成する台本の組で作る（B-N10）。authority は docs の節と台帳 ID（B-X2）。

| ID | law | 主な対象 |
|---|---|---|
| E1 決定性 | 同じ `(plan, state)` に `decide` を 2 回呼ぶと deep equal。`decide` は時刻・乱数・I/O に触れない（Clock を変えても同じ） | 全体 |
| E2 旧エンジンとの一致 | 段階 3〜4 だけ：段階 0 で地ならしした旧 simulate が出すイベント列について、各接頭辞で `decide` の先頭の一手が次のイベントを出す。**対象は台帳の誤りに触れない計画に限る**（§6 の保留表）。段階 4 以降は `happy-path` の `eventsDigest` 固定値が守りで、E2 は消す | 移行の証明 |
| E3a 再開（静止点） | 任意の台本・任意の**静止点**（実行中の AI・tool・ship がない接頭辞）k について、イベント 1..k から新しい駆動部で再開した最終のイベント列が、切らずに流した列と完全一致する（`id`・`ts`・`gseq` を除く） | 不変条件 1、M2 完了条件の「クラッシュ再開込み」 |
| E3b 再開（AI の実行中） | AI の実行中に切った場合：`retry.on` に `lease_lost` があり回数が残っていれば、Run の終わり方と出荷の可否が切らない場合と同じ（`execId` は初出順に付け替えて比べる）。なければ `run.failed{lease_lost}` で終わり、終端イベントはちょうど 1 つ。初版の E3 は D16 と矛盾していた（参照パイプラインに `retry` はないので、AI の実行中に切ると completed の Run が failed になる） | 同上、D16 |
| E4 shadow 非干渉 | shadow の枝の台本だけを変えた 2 つの実行（shadow の失敗・予算切れ・書き込みを含む）で、本編のイベント（scope に shadow を含まないもの）の列、Run の終わり方、出荷の可否、本編の先頭ツリーが同じ。shadow の枝を丸ごと消しても同じ。**`execId`・`actorId` は初出順に付け替えてから比べる**（通し番号を shadow と共有しているため。採番を系統別にする案は `eventsDigest` を変えるので採らない）。保証するのはイベントの中身で、時間ではない（D7 のバリアは shadow の実行中も待つ） | B-B7 |
| E5 合流の順序なし | **並行 par だけ**が対象（直列 par は枝順に意味がある）。非 shadow 枝の並びを入れ替え、台本も同じ枝に付け替えた実行で、合流の成否・Run の終わり方・出荷の可否・**枝の中の読み手が見たツリー**が同じ。通った辺の集合まで同じと言えるのは `all`・`allSettled`・`unopposed` だけ（`any`・`quorum` は先に進んだ枝で抜けるので、実行される枝が枝順で変わる） | B-B8、B-H1b |
| E6 キー順なし | IR の全オブジェクト（`nodes`・`loops`・`pars`・`maps`・ポート表・Schema の `properties`）のキーを逆順にして JSON で往復しても、各イベントを `canonicalJson` にした列が一致する | B-N2b(2)、W0b-5 |
| E7 環境不良で止まる | 吸収できる合流（`allSettled`・`unopposed`・`any`・`quorum`）の中を除き、本編で `node.failed`（再試行が尽きた）か検査の `inconclusive` が出たら、その後に同じループの次の周回・`proof.issued`・`ship.completed{shipped}` は出ず、Run は `failed`。`fail` は予算内なら必ず次の周回に入る | B-B12、不変条件 5 |
| E8 予算 | どのループ実体でも周回数 ≤ `maxTotal`、同じ `humanRound` の周回数 ≤ `maxAuto`、人間からの繰り返し ≤ `maxHuman`。予算切れは `onExhausted` へ進むか `run.failed{budget_exceeded}` | 不変条件 2、technical-decisions v4 #1 |
| E9 辺 | `edge.traversed` は IR にある辺だけで、通った辺の行き先は必ず開始される（戻り辺なら次の周回が始まる）。例外：合流済みの par でまだ始まっていなかった枝の入口、キー 0 件の map。実行しなかった分岐の辺は記録しない | A-B8 |
| E10 入れ子 | `region.ts` の law（領域の木が `parent` と一致）に任せ、エンジン側は `map(loop(x))`（scope が `[map, loop]`）と `loop(map(x))`（`[loop, map]`）の固定回帰 2 本だけ | B-B9b |
| E11 終端 | 駆動部が返るとき、Run は**終端（終端イベントがちょうど 1 つ）か、Gate が 1 つ開いた `waiting_gate`**（ゼロスロット待ちでは駆動部が戻ってよい）。エンジンが失敗を返して Run が `running` のまま残ることはない | B-N3 |
| E12 出荷 | `ship.completed{shipped}` ⇔ §3-7 の条件。出荷したツリーは本編の先頭で、shadow や `isolated_write` の枝のツリーで出荷しない | B-H1、B-H1b、不変条件 7 |
| E13 停止 | 一手の数は IR から決まる上限（ループの `maxTotal`・map の `maxItems`・`retry.max`・par の枝数の積で抑えた値）を超えない | 全体 |
| E14 原稿モデルとの一致 | 原稿（`Flow`）だけから作る独立の再帰モデルが予想する「Run の終わり方・出荷の可否・ノードごとの実行回数」と、エンジンの結果が一致する（IR を経由しない参照モデル。B-N10 への本筋の答え）。「ノードごとの実行回数」は `any`・`quorum` を含まない原稿に限る。絶対的な正しさを見る law はこれだけ（E4〜E6 は関係を見るだけなので「常に失敗する `decide`」でも通る） | 全体 |
| E15 合流性 | 純粋なモデル（SQLite なし）で、一覧の開始系をどの部分集合・どの順で始め、どの順で完了させても、Run の終わり方・出荷の可否・本編の先頭ツリーが同じ。台本の答えは `(scope, nodeId, attempt)` だけの関数にする。E1 を含むが、安いので E1 も残す | C1・C6。本番の並行駆動より先に、`decide` が競合に強いことを確かめる（初版の §3-4 はこれで RED） |
| E16 Gate | (1) Gate が開いている間、`decide` は `Await(gate)` だけを返す。(2) 開いている Gate は常に 1 つ以下（`run-machine.ts:52-59` が 2 つ目を拒否する）。(3) 宣言外のポートで解決された Gate は `node.failed{refusal}` になり、配線に進まない。(4) shadow の scope に Gate・ship は現れない | §3-2 の 6、D6。(3) は今のサーバーで起こせる（実測：`port:"bogus"` が 200 で `gate.resolved` になる） |
| E17 一意性 | `execId`・`gateId` は Run 内で一意。同じ `(scope, nodeId, attempt)` の開始は 1 回、同じ `(scope, edgeId)` の通過は 1 回 | §2-3 の採番 |
| E18 受理 | 試運転で `decide` が出した `Emit` と取り込みは、必ず `append` に受理される（`InvalidRunTransition`・`StaleScope` が出ない）。あわせて各 `seq` で `EngineState.run` が `runs.reduced_state_json` と等しい | `decide` の順序の誤り（戻り辺を次の周回の後に書く、Gate 待ち中に `node.*` を書く）と、駆動部の畳み込みと DB の投影の食い違いを、ストアを相手に直接つかまえる |

## 4. 駆動部と Layer

### 4-1. 駆動部の回り方（`drive.ts`）

（2026-12-24、#32：1 つの手を最後まで動かす部分は `moves.ts` に分けた。`drive.ts` は回し役だけ。動きは同じ）

```text
drive(plan, runId):
  ベルを購読する（畳み込みより先。規則 (iv)）
  state ← 全イベントを foldEngine で畳み込む（再開ならここで続きから）
  loop:
    ds ← decide(plan, state)
    if ds が空（終端）: return
    if ds が Await(gate) だけ: return（ゼロスロット待ち。E11）
    ds の先頭を 1 つ実行する（Emit なら append、開始系なら取り込み → Layer 呼び出し → 結果を書く）
    Await(inflight) だけなら: 起床ベル（Bells.durable を runId で絞る）まで眠る
    新しいイベントを読んで state に畳み込む
```

- 駆動部は**永続すべき状態**を持たない（`state` は毎回イベントから作る値の置き場にすぎない）。
- 取り込み（claim）：開始系は、まず `node.queued`・`node.started` を 1 トランザクションで書いてから外界に触れる。M2 W0c では「1 つの Run を動かす駆動部は 1 プロセスに 1 つ」を前提にする。複数プロセスでの奪い合い（DB のリース）は M2 本体。
- Gate：`OpenGate` で書いたら `GateDesk.present` を呼ぶ。開いている Gate があれば `decide` は `Await(gate)` しか返さないので、駆動部は戻る（プロセスを落としてもよい）。`POST /gates/:id/answer` が `gate.resolved` を書いたら、呼び出し側がもう一度 `drive` を呼ぶ（試運転は台本の人間役が回答してから呼ぶ）。
- 実行中のものがある間は Gate を開かない（D7 のバリア）：今の `RunMachine` は Gate 待ちの間 `node.*`・`exec.*` を全 scope で拒否する（`events.ts:83-108`）。**バリアは shadow の実行中も待つ**ので、shadow が本編の Gate を遅らせうる（最長で shadow の `timeoutMs`）。M2 では許容し、M3 で D7 ②を入れるときに解消する。
- 失敗の扱い：外界の失敗は Layer が値（`failed{failure}`）で返し、駆動部がイベントにする。駆動部自身の不具合（あり得ない状態）は `run.failed{crash}` を書いてから失敗を返す（E11）。Gate 待ち中なら `run.cancelled`（§3-6）。

**本番の並行駆動は W0c では実装しない（C6）**。`FiberMap`・取り消し・枠は、本物の実行器と一緒に M2 本体で入れる。W0c に入れるのは「`decide` が一覧を返す」ことと、純粋レベルの合流性 law（E15）まで。本番で同じ一覧を並行に動かすと次の競合がある（Mythos 5.2 レビュー §2-5）ので、M2 本体の実装は次の規則に従う。

| # | 競合 | 規則 |
|---|---|---|
| 1 | `execId` の採番（§2-3） | **(i)** 開始系の取り込みは、`decide` が返した順に 1 回の `append` でまとめて書き、その後で実行を始める。`node.started` を書くのは駆動部のループだけ |
| 2 | ツリーの可視性がタイミングで変わる | §3-4 の可視性の規則（C1）で解消済み |
| 3 | 失敗・取り消しの後に遅れて届いた提出が、ノードを生き返らせる（実測：`node.failed{timeout}` → attempt 2 開始 → 旧 `execId` の `exec.sealing` で、ノードが `{execId:"x1", attempt:2, status:"sealing"}` になる。`node.failed` を書いても `executions` の行が `running` のままなので `seal` が通る） | **(ii)** 結果はログが正。実行器の返り値は「終わった」の合図にすぎない。駆動部は畳み込み直して、`exec.sealing` があれば完了、`node.failed` が既にあれば何も書かない。**(v)** `node.failed`・`node.completed` と同じトランザクションで `executions` の行を閉じる（`events.ts` の `append` に数行）。(v) は再試行を本番で有効にする前の必須条件。W0c の台本は遅延提出を起こさないので W0c では law の対象外にし、M2 本体の受け入れ条件に書く（台帳 W0c-R1） |
| 4 | ブローカーが `node.failed{schema_unmet}` を自分で書く（`executions.ts:153-163`） | (ii) と同じ。駆動部は畳み込み直してから書く |
| 5 | `append` に「この seq の状態で決めた」という条件がない。`decide` から `append` の間にサーバー（Gate の回答・`run.cancelled`）やブローカーが書くと、古い状態で決めた `Emit` が入る | **(iii)** `append` の拒否（終端・Gate 待ち・`StaleScope`）は不具合ではなく「畳み込み直して `decide` し直す」。`run.cancelled` の後に `run.failed{crash}` を書こうとしない |
| 6 | 起床ベルの取りこぼし（`Bells.durable` は `PubSub.sliding(256)`、`events.ts:50`） | **(iv)** ベルは畳み込みの前に購読する（配信側の `server.ts:22-36` と同じ「購読 → 読む → 待つ＋保険」） |
| 7 | Gate は Run に 1 つしか開けない（`run-machine.ts:52-59`） | `decide` は `OpenGate` を一覧に高々 1 つしか入れない（E16 (2)）。ほかの一手があるときは入れない（D7、M4-1b-1） |

- **M2 本体（`m2-resume`、2026-12-20）での実装の状況**：
  - 規則 (iii) は実装した。`drive` の書き込みがストアに拒否されたら（`InvalidRunTransition`・`StaleScope`・`NodeSealed`・`NodeNotRunning`）、駆動部は畳み込み直して `decide` し直す。`run.failed{crash}` は書かない。ほかの書き手がログを動かしていない拒否だけは `decide` の誤りとして部品の不具合と同じ扱い（`SimulationError`）にする（同じ一手を繰り返さないため）。
  - 規則 (iv) は今は当てはまらない。駆動部は直列で、実行中のノードを待つ `Await(inflight)` がなく、ベルを待たない。ベルを待つのは配信側（`server.ts`）だけで、既に「購読 → 読む → 待つ＋保険」になっている。並行駆動を入れるときに駆動部にも同じ形を入れる。
  - **M4-1b-2（2026-12-22）で、規則 (i) と (iv)、`FiberMap` による並行駆動を入れた**（`m4-parallel.md` §2〜§6）。上の図の「先頭を 1 つ実行する」は試運転だけの形になった。次の行は当時の記録。
  - 本番の並行駆動（`FiberMap`）は W0c では入れなかった（当時の入口は D19 で par・map・shadow を拒否）。M4-1b-2 で入れ、par・shadow は M4-1b-3、map は M4-1b-4 で本番に解禁した（`m4-parallel.md` §12）。
- `maxConcurrent` の枠：shadow は枠を数えない。本編の枝が先に枠を取る（本番の並行駆動と同時に入れる）。
- これで `drive.ts` は約 140 行になり、テストのない並行コードをミューテーションのゲートに掛けずに済む。

### 4-2. 差し替え部品（`services.ts`）

どれも `Context.Service`。Layer は `EventDraft` を直接書けない（Astra §2.2 の「アダプタに任意のイベントや次ノード ID を注入させない」）。結果は値で返し、イベントにするのはエンジン。

| Service | 形 | 台本（`sim/script.ts`） | 本番（M2 本体以降） |
|---|---|---|---|
| `AiExecutor` | `run(req: { runId, execId, attempt, at, node, binding, inputTreeSha, broker, observe }) → Effect<AiOutcome>`。`AiOutcome` は `{ submitted, treeSha?, usage }` か `{ failed: FailureKind, usage? }`。`observe` に渡した観測（`spawned`・`activity`）を駆動部が `actor.*` にする | `sample.ts` で値を作り、`broker` 経由の本物の MCP（`submit_<port>`）で提出。ポートは `portsOfNode` 順で「進むポートの優先順（approve・pass・done・shipped）→ その他の進むポート → 先頭」 | `ClaudeExecutor`：`SandboxDriver.open(BoxSpec)` の中で `claude -p --output-format stream-json`、MCP は `--mcp-config` で `broker` を渡す、Graceful Seal & Drain |
| `ToolRunner` | `check(req: { execId, node, treeSha, baseTreeSha }) → Effect<{ exited: string } \| { failed: FailureKind }>` と `fingerprint() → { toolchainDigest, depsDigest }`。終了コード → ポートの対応と証跡はエンジンが行う | ループ内の初回だけ `repeatOn` の失敗ポートを返す今の台本（`(state, 命令)` から計算） | `SnapshotToolRunner`：`T_snap` を `git archive` で展開し `SandboxDriver` 内で実行（`run_check`） |
| `GateDesk` | `present(card: { runId, gateId, at, options, sourceTreeSha, policyDigest }) → Effect<void>` | 人間役の fiber を起こし、台本の答え（今の「1 回目 pushback、2 回目 amend、以後 approve」を `RunState.gates` の訪問数から計算）を in-process の `POST /gates/:id/answer` へ送る | Threadbear・最小 Chat View への通知（M3） |
| `Shipper` | `ship(req: { runId, at, node, treeSha }) → Effect<"shipped" \| "conflict">`（`blocked` は呼ぶ前に決まる） | 常に `shipped` | `git commit-tree`＋トレーラー、`gh pr`（M3） |
| `MapSource` | `keys(req: { at, map, treeSha, baseTreeSha }) → Effect<ReadonlyArray<string>>` | 今と同じ `["src/a.ts"]` | Run が変えたファイル（`m4-parallel.md` §12） |
| `BrokerHost` | `open(execId, capability) → Effect<Broker, never, Scope>`。AI が提出に使う MCP の口 | 今と同じ in-process の `submitBrokerLayer` web handler | Unix ソケットか Capability URL（M2 本体） |
| `Secrets` | `capability(execId) → Effect<string>` | 決定的な値（`cap-<n>`） | 乱数 |

- 時計は Effect の `Clock`（テストは `TestClock`）。ID は §2-3 のとおりイベントから決まるので Service にしない。既定の `runId`（`sim-<ULID>`）だけは `simulate.ts` が `Clock` と Run の数から作る（モジュール変数 `defaultRunSeq` はやめる）。
- SSE は配信側（`FactoryApi`）の仕事で、エンジンは関わらない。試運転の観測（`observe.ts`）が SSE を読んでスナップショットと比べるのは、`simulate --json` の報告を保つため（D14）。
- `SandboxDriver` はエンジンからは見えない。`AiExecutor` と `ToolRunner` の本番 Layer の内側で `Layer.provide(SandboxDriverLive)` として差し込む（Linux `bwrap` / Mac Seatbelt の選択は起動時）。

### 4-3. 本物の `claude -p` を差し込む場所

- `Layer.mergeAll(ClaudeExecutor, SnapshotToolRunner, HumanGateDesk, GitShipper, BrokerHostLive, SecretsLive)` を `drive(plan, runId)` に provide する。`decide`・ストアは変わらない。駆動部には M2 本体で並行駆動（§4-1 の規則 (i)〜(v)）を足す。
- `simulatePipeline` は `Layer.mergeAll(SimAi, SimTool, SimHuman, SimShipper, SimMapSource, SimBroker, SimSecrets)` を provide する。
- 一部だけ本物にする構成（例：AI だけ本物、tool は台本）も Layer の組み替えで作れる。M2 本体の受け入れ試験（Astra §2.2 の 5）に使える。

### 4-4. クラッシュからの再開

再起動した駆動部は、全イベントを畳み込んで `decide` を呼ぶだけ。`Resume` は 5 種類（Codex 監査（2026-12-20） N3）。tool の結果は 1 トランザクション、`exec.sealed` と `node.completed` は 1 回の `append` で書くので、その途中の状態は生じない（§2-4）。Gate の `node.queued`・`node.started`・`gate.opened` も 1 回の `append` で書くが、取り込みの書き方を変えても安全なように、開く前の Gate は `gateOpening` として扱う。

| 見つかった状態 | 扱い |
|---|---|
| `aiRunning`：AI が `node.started` のまま（`exec.sealing` なし） | 結果が分からないので自動で再課金しない。`node.failed{lease_lost}` を書き、`retry.on` に `lease_lost` があれば `attempt + 1`、なければ `run.failed{lease_lost}`（D16）。M2 の受け入れに使う原稿では AI に `retry: { on: ["lease_lost"] }` を書く |
| `aiSealing`：AI の `exec.sealing` はあるが `exec.sealed` がない | 封印を仕上げる（ツリーを確定して `exec.sealed`・`node.completed` を 1 回の `append`）。試運転は台本からツリーを計算。本番で Box が消えていてツリーを安全に確定できない場合は `node.failed{lease_lost}`（M2 本体） |
| `toolRunning`：tool が `node.started` のまま | 同じ `execId` で検査をやり直す（決定論的・同じツリー。`proof_cache` があれば実行もしない） |
| `gateOpening`：Gate が `node.queued`・`node.started` のまま（`gate.opened` がない） | `gateId` を採番して `gate.opened` を書き、`GateDesk.present` を呼んで戻る（`OpenGate` の続きと同じ。`gateId` は `Trail.gateCount` から決まるので二重にならない） |
| `shipping`：ship が `node.started` のまま | 試運転は判定をやり直す。本番は外界（PR の有無）と照合して続ける（M3） |
| Gate が開いたまま | `Resume` ではなく `Await(gate)`。駆動部は `GateDesk.present` をもう一度呼んで（通知の復元。冪等）戻る |
| `gate.resolved` はあるが `node.completed` がない | `Resume` ではなく `Emit node.completed{port}`（宣言外のポートなら `node.failed{refusal}`）。純粋に決まる |
| 実行中の shadow | 本編と同じ扱い（shadow だけが終わっても本編に影響しない） |

- E3a（静止点）はこの表の回復イベントが出ない場合、E3b（AI の実行中）は 1 行目の場合を押さえる。
- **段階 5 で実装（2026-12-20）**：駆動部は取り込みと実行に分かれ、上の表のとおり `Resume` を実行する。`aiSealing` は `AiExecutor.seal`（台本ではツリーと使用量を状態から求める）で封印を仕上げる。`exec.sealed` と `node.completed` は 1 回の `append` なので、「封印済みで未完了」は駆動部からは生じない。`Await(gate)` では開いた Gate を一度だけ再提示し、開いたままなら `waiting_gate` で戻る（E11）。law は `restart-resumes-the-log`（台帳 §15）。
- W0c の再開は同じプロセス内で `Plan` を渡して確かめる（D17）。プロセスをまたぐ再開には「起動時に未終端の Run を拾って `drive` を呼ぶ」役が要る。これは `run.created` への記録（D17）と一緒に M2 本体で入れる。

## 5. 台帳の #18 項目との対応表

file:line は台帳と同じく `08aeea9` 基準。RED 案はすべて「今のコードで落ちる」ことを段階の最初に確かめてから本番コードを直す。

| ID | どこを・どう直すか | RED 先行のテスト案 |
|---|---|---|
| **B-B7** shadow が本編の出荷可否・エラーを変える | §3-4 の系統（shadow の書き込みは本編の先頭を進めない）、§3-7（承認は本編の Gate だけ）、§3-6（shadow 内の失敗・予算切れは枝だけで終わる）。shadow 内の Gate・ship は D6 | E4。固定の回帰 3 本：台帳の再現 `seq(W, C, par({m, sh: shadow(gate)}, {maxConcurrent:1}), ship(["c"]))`（今は shadow ありで shipped、なしで blocked。D6 により `PlanRejected{SHADOW_SIDE_EFFECT_FORBIDDEN}` になることを確かめ、shadow の Gate を `ai` に替えた版で E4）、`isolated_write` の shadow、予算切れの shadow loop |
| **B-B8** quorum を無視し、`join:"all"` 後の分岐が枝順に依存 | §3-5 の合流判定。`preparePlan` で行き先の曖昧な合流と、`any`・`quorum` の中の `write_exclusive` を拒否（D5） | E5。固定の回帰：成功 1 枝の `quorum:2` が `failed` になる（今は shipped）。`on(par({ok,bad},{join:"all"}), {done, fail})` を枝順 2 通りで実行し同じ結果、実行しなかった先の `edge.traversed` がない |
| **B-B9b** simulate が入れ子を使わず `loop → map` の順に実行 | `region.ts` が `parent` から作る領域の木だけで scope を決める（`pickContainer` 廃止） | E10。`map(loop(tool))` の tool の scope が `[map, loop]`（今は `[loop, map]`） |
| **B-B11b** 再帰 `$defs` で RangeError、`minimum`・`pattern` に合わない値 | `sample.ts`：`$ref` を深さで打ち切って null・空配列の枝で終わらせる、`minimum`・`exclusiveMinimum`・`multipleOf`・`minLength`・`enum`・`const` を満たす。`pattern` は台本に値の指定がなければ「台本で値を与えよ」という台本エラー（作った値は送る前に `compilePortSchema` の codec で確かめる） | 台帳の再帰 Schema で試運転が完走（今は RangeError）。`minimum:2` と `pattern:"^abc$"`（台本の値あり）が MCP に受理される。生成した値が常に codec を通る性質テスト |
| **B-B12** `inconclusive`／`error` の後もループを続けて出荷 | §3-6。tool のポートは `pass`・`fail`・`inconclusive` の 3 語で、`inconclusive` から出る辺は `preparePlan` が拒否（D3）。これで実行時の特別扱いなしに D4 の「未配線の進まないポート＝終端失敗」で直る。`error` は検査器の基盤障害として `node.failed` | E7。固定の回帰：`[inconclusive, pass]` の台本で `failed` かつ `ship.completed` なし（今は shipped）。`inconclusive` から戻り辺を出した原稿が `PlanRejected{INVALID_TOOL_PORT}`。検査器の失敗（`{failed}`）で `run.failed` |
| **B-N1** SSE の CR 単独改行を読めない | `observe.ts` を `effect/encoding/Sse` の `decode` に置き換える（CR・LF・CRLF を仕様どおり扱う） | 12 イベントを CR 区切りで渡して `completed`（今は「terminal 前に閉じた」） |
| **A-N2** SSE の `runId`・`seq`・`id` を照合しない | `observe.ts`：各フレームの `runId` が対象と一致、`seq` が 1 ずつ増える、`id` が `seq` と一致。違えば観測エラー | `runId:"other", seq:1, id:99` の `run.completed` を渡して失敗（今は completed として受理） |
| **A-N3** snapshot が `null`／`{}` で TypeError、`asOfSeq` の食い違いを受理 | `observe.ts`：応答を `Schema` で検証、`state.asOfSeq === asOfSeq === SSE の件数` | `new Response("null")` で型付きの観測エラー（今は Die）。`state.asOfSeq:0`・外側 `2` で失敗（今は Success）。oracle `invariant-ok` も同じ条件で直す |
| **B-N3** `SimulationError` 後も Run が running、完了後の検証失敗で completed のまま失敗 | §3-6 の終端表と E11。`simulate` の失敗は「Run が failed」と「観測の不一致」の 2 種に分ける。`hasShipNode && shipPort !== "shipped"` の検証は外す（ship に届かずに正しく終わる Run がある） | E11（終端か、Gate が 1 つ開いた `waiting_gate`）。予算切れ・ポートなし ai で DB の Run が `failed`（今は running）。`on(tool, {fail: ship([])})` で tool が pass → `completed` で成功を返す（今は completed のまま失敗） |
| **B-N4** CLI の `--run-id` で経路解決と重複処理が壊れる | パスは `encodeURIComponent`、Bearer に `runId` を入れない（`Secrets`）、`RunExists` を型付きのエラーにして CLI は「その Run ID は使用済み」で終了コード 1。使える文字を制限するかは D15 | 同じ `--run-id` 2 回で defect のスタックが出ない。`a/b`・`abc#xyz`・`a%41`・日本語 ID で完走（制限する場合は入口で明示的に拒否） |
| **B-N5** MCP `tools/call` 応答の ID・`isError`・`error` を照合しない | `script.ts` の MCP クライアント（テスト側の `mcpClient` と共通化）で `id` 一致・`isError === false`・`error` なしを確かめる | id 99 の応答、`isError:true`＋`accepted:true`、`error` 付きの 3 つがすべて失敗（今は Success） |
| **B-N6** snapshot の深い比較を `status` 比較にしても oracle が通る | テスト：`RunState` の各欄を 1 つずつ変えた snapshot を渡し、すべて不一致として検出することを law にする | 現行テストに「`usage.tokens` だけ違う snapshot」を足すと、`status` 比較の変異で落ちる |
| **B-N7** CLI oracle が誤った `plan --json` と `--db` 無視を通す | テスト：`plan --json` を `compileGraph(referencePipeline)` と deep equal で比べる。`--db` で指定したファイルに Run の行があることを確かめる | ノードを全部 `null` にした出力・DB を作らない実装で落ちる |
| **B-N8** 401 のテストが 404 でも通る | テスト：状態コード 401 を名指しで確かめる | トークンを正しい値にした変異で落ちる |
| **B-H1** 並列 `isolated_write` 枝の証跡で出荷できる | §3-4（`isolated_write` は枝の系統、本編に混ざらない）と §3-7（本編の先頭で判定） | E12。台帳の再現を枝順 2 通りで実行し、どちらも `blocked`（今は a,b が blocked、b,a が shipped） |
| **B-H1b**（レビューで追加）並行 par の `write_exclusive` 枝と検査の枝で、枝順だけで出荷の可否が変わる | §3-4 の可視性（C1）：並行の枝は入った時点の先頭を起点にし、兄弟の書き込みは合流まで見えない | E5・E15。`seq(par({w: ai(write_exclusive), c: tool("c")}, {join:"all"}), gate, ship(["c"]))` を枝順 2 通りで実行し、どちらも `blocked`（今は `w, c` が shipped、`c, w` が blocked） |
| **W0c-R1**（レビューで追加）失敗・取り消しの後に遅れて届いた提出がノードを生き返らせる | 本番の並行駆動と一緒に M2 本体（§4-1 の規則 (ii)・(v)）。W0c の台本は遅延提出を起こさないので W0c の law の対象外 | M2 本体：`node.failed{timeout}` → attempt 2 開始 → 旧 `execId` の `seal` が `ExecutionNotRunning` で拒否される |
| **W0c-R2**（レビューで追加）Gate 待ちの間は `run.failed` を書けない | §3-6 の表と E11：Gate 待ち中の致命的な異常は `run.cancelled`。駆動部は Gate 待ちで戻ってよい。`WaitingGate` に `Fail` を足すのは M3 | E11 と、Gate 待ち中に駆動部の不具合を起こす台本で `run.cancelled` が 1 つだけ書かれる |
| **W0c-R3**（レビューで追加）Gate の回答のポートを誰も検証しない | `decide`：`gate.resolved.port` が `portsOfNode(gate)` にないときは `Emit node.failed{refusal}`。サーバー側の検証は `GateView` に `options` がなく reducer を触るので M3 | E16 (3)。`port:"bogus"` の回答で Run が `failed`、`edge.traversed` なし（今は 200 で `gate.resolved{port:"bogus"}` を記録） |
| **W0c-R4**（レビューで追加）Gate 待ちの間もストアが `edge.traversed`（・`proof.issued`・`check.finished`）を受理する | `decide` が Gate の開いている間 `Await(gate)` だけを返す（§3-2 の 6） | E16 (1)。Gate が開いた状態の各接頭辞で `decide` が `[Await(gate)]` を返す |
| **B-N10** oracle が固定配列の履歴と同梱の正解 | 新しい law（§3-8）は生成履歴と独立モデル（E4・E5・E6・E14）。今の `simulate.oracle` の固定計画は E2 の守りと、生成で再現しにくい境界の回帰だけに減らす | —（構造の指摘。新 law は変更前のコードで RED になる版を必ず置く） |
| **B-X2** authority が仕様文書から追えない | 新旧すべての law の `authority` を docs の節（例：`architecture-blueprint.md 不変条件 5`）と台帳 ID にする | — |
| **B-N2b(1)** 試運転の既定ポート・承認カードの並びがキー順依存 | 台本のポート選び（今の `:768`・`:810`・`:372`）と `gate.opened.options`（`:916`）を `portsOfNode` 起点にする | E6 で検出（ポート表のキーを逆にした IR で、選ぶポートや `options` の並びが変わる） |
| **B-N2b(2)** simulate 版の「キー逆順＋JSON 往復でイベント列が同じ」law | E6 そのもの | 今のコードで `:637` の後勝ち・`:916` のキー順で RED |
| **B-N2b(3)** `checkSpecDigests` を後勝ちで作る | `plan.ts` が `checkSpecTable` を使い、作れなければ `preparePlan` が失敗 | 同じ `checkId` で定義違いの tool 2 つの IR を `doctor` を通さず `preparePlan` に渡して失敗（今は後勝ちで進む） |
| **B-N2b(4)** 承認カードのボタンの並び | `gate.opened.options` を固定順（`approve` が先頭、`reject` が末尾、その他はコード単位順）にする（D11 で決定） | 決まった順を固定値で確かめる回帰 |
| **W0b-N5**（→ M2 本体） | 範囲外。差し込み口：`ToolRunner.fingerprint` と `plan.checkSpecs` の `checkSpecDigest` を、M2 本体でコマンド・終了コードと合否の対応・`covers` から計算した値に替え、`proof_cache` のキーにも入れる | — |

## 6. 移行手順

各段階の終わりで `node scripts/verify.ts fast` を通す。段階 0・4・10 の終わりで `verify diff` を 1 回。CLI の `plan`・`doctor`・`simulate --json` を各段階で実行し、出力の変化は段階ごとに記録する。

| 段階 | 中身 | イベント列 | 主な確認 |
|---|---|---|---|
| 0. 旧エンジンの地ならし | 旧 `simulate.ts` の側で RED 先行で直す（`decide` はまだ作らない）：(a) AI の `attempt` は新しい周回では 1（blueprint §3-2）、(b) `findings.reconciled` を出さない（D9）、(c) `join.resolved` を出す条件を「非 shadow の枝がある par」にする（D10） | **変わる**（`happy-path` は 215 → 212 件、seq 51・52 の `attempt`。`shadow-and-par-variants` の `joinResolvedIds`）。固定値の付け直しは W0c でここだけ | 旧列から変更点だけを除いた列が新列と一致することをテストで示し、出力を台帳に記録。期待値の変更はすべて決定 ID を根拠に台帳へ |
| 1. 移設 | 参照パイプライン・配役・ポリシーを `src/sim/reference.ts` へ（D13）。`checkShipAttestations` を `src/engine/attest.ts` へ。`simulate.ts` は再エクスポートで互換を保つ。doctor・dsl・graph-laws のテストは新しい場所から import。原稿生成器を `test/support/manuscripts.ts` へ移す。`isAdvancingPort` を `src/ir/ports.ts` に置き、`dsl.ts`・`doctor.ts` の複製を置き換える | 不変 | `graphDigest` 不変、全テスト不変 |
| 2. 純粋な土台 | `region.ts`・`trail.ts`（まだどこからも使わない）と、それぞれの law（領域の木が `parent` と一致、`foldEngine` の任意接頭辞が全体の畳み込みの途中と一致） | 不変 | 新規 law のみ |
| 3. `decide` | `decide.ts` と E1・E2。E2 は段階 0 後の旧 simulate が出すイベント列を正解にして、各接頭辞で `decide` が次のイベントを出すことを確かめる（旧エンジンが生きているうちに照合できる唯一の機会）。対象は下の保留表に載らない計画だけ | 不変 | E2 が対象の全計画で緑 |
| 4. 切り替え | `services.ts`・`drive.ts`（先頭の一手だけ）・`sim/script.ts`・`sim/sample.ts`（今の挙動のまま）・`sim/observe.ts`（今の挙動のまま）。`simulatePipeline` の中身を差し替え、`executeRegion` 以下を削除。**`decide` に旧互換の分岐は 1 つも入れない**。互換が要るのは台本 Layer だけ | **同一**（段階 0 で付け直した `happy-path` の `eventsDigest`・212 件） | 合格条件：**下の保留表に載っていない観測がすべて不変**。`verify diff` |
| 5. 再開と終端 | E3a・E11・E18（再開は設計の最大のリスクなので、段階 6〜8 の修正が状態を増やす前に守りを置く）。E3b は段階 8 で `retry` と一緒に | 不変 | RED の記録 |
| 6. 入れ子とポート | B-B9b、B-N2b(1)〜(4)、E6・E10。D11 の決定を反映 | B-B9b の入れ子の計画だけ変わる。参照パイプラインは不変（D11 ①の並びは今と同じ） | 保留表の該当観測を台帳 ID を根拠に変える |
| 7. shadow・系統・合流 | B-B7・B-H1・B-H1b・B-B8、W0c-R3・W0c-R4、E4・E5・E12・E15・E16・E17。D3・D5・D6 の静的規則を `preparePlan` に | 参照パイプラインは不変の見込み（shadow は読み取りだけ、合流は `all` で全枝成功、tool のポートは `pass`・`fail` だけ） | RED の記録 |
| 8. 失敗の扱い | B-B12・B-N3・B-N4・B-B11b・W0c-R2、E3b・E7・E8・E9。`retry` の実装（D16）。CLI の `--run-id`（D15）。解釈しない欄の一覧（D18） | 参照パイプラインは不変 | RED の記録、CLI の手動確認 |
| 9. 観測と通信・テストの強化 | B-N1・A-N2・A-N3・B-N5（`observe.ts` を `Sse.decode` へ、MCP 応答の照合）。E13・E14、B-N6・B-N7・B-N8・B-N10・B-X2、ORC-015・ORC-012。今の `simulate.oracle`・`simulate.test` を新 law に包摂されるものから削る | 不変 | テスト行数の目安（§1-1）、`verify fast` の時間 |
| 10. 片付け | §7 の Machine の削除と docs の記述（`tech-stack.md:65`・`technical-decisions.md:56`）、blueprint §3-1 と technical-decisions に「W0c 追補」。D3・D5・D6 の静的規則を `doctor` へ昇格（`DoctorDiagnosticCode` に 3 つ。親が `src/ir/types.ts` を割り当てる）。台帳の #18 行を `fixed-now` へ。`verify diff` | 不変 | `verify diff` の gaps 0 |

**段階 4 の実施（2026-12-20）**：切り替えは台帳 §14 のとおり。保留表の計画のうち `rich-schema-and-custom-port` は、計画の入力を `fail` で回るループに替えて目的を保った（B-B12・D3）。ほかの 6 計画の観測は、`simulate.oracle` では期待値を変えずに通った（保留していたのは旧エンジンのログとの差で、新エンジンの観測そのものではない）。E2 は段階 4 で消した。

**段階 4 の保留表**（段階 3 の E2 の実測で確定、2026-12-20。Codex 監査の修正後に更新）。段階 0 後の旧エンジンのログ 16 計画を E2 で照合する。E2 はログの最後まで比べ、Gate の `options`・読み取り専用 AI の入力ツリー・tool の証跡のツリー・実行中の `Resume` の種類まで見る（Codex 監査 B6）。保留には「この seq で道が分かれる（以後は比べない）」「Gate の選択肢の並びだけ」「この節点の入力ツリーだけ」の 3 種類がある。保留のない 9 計画は最後まで差がない。

| 計画 | 保留 | 根拠と変える段階 |
|---|---|---|
| `gate-variants` | Gate の `options` の並びだけ（旧はポート表のキー順、`decide` は D11 の固定順）。並び以外は最後まで一致 | D11・B-N2b(4)、段階 6 |
| `loop-around-par-tiebreak` | 読み取り専用 AI `lp_b` の入力ツリー：旧は並行の兄弟 `lp_a` の書き込み後、`decide` は par に入った時点のツリー | C1・B-H1b、段階 7 |
| `par-all-unhandled-fail-halts` | seq 7 で分かれる：`all` の 1 枝目が止まった時点で合流が決まり、旧が始める 2 枝目を始めない | B-B8・Codex 監査 B3（§3-5 規則 5）、段階 7 |
| `shadow-and-par-variants` | seq 19 で分かれる：同じ理由で `p_halt` の `par_b` を始めない | 同上 |
| `rich-schema-and-custom-port` | seq 18 で分かれる：`inconclusive` で Run を止める。旧はループを続ける | B-B12（§3-6）、段階 8 |
| `loop-exhausted-no-handler` | ログの終わり：旧は `SimulationError` で終端イベントなし、`decide` は `run.failed{budget_exceeded}` | B-N3、段階 8 |
| `empty-ports-error` | ログの終わり：旧はポートのない AI の実行中に `SimulationError`、`decide` は `Resume` | B-N3、段階 8 |

レビューが挙げた残りの計画（`ship-blocked-fails`・`unwired-failure-tool`）は、イベント列では旧ログと一致した。これらの保留は simulate の戻り値（`SimulationError` を期待する観測）の側で、段階 4 の駆動部が今と同じ失敗の返し方を保てば変わらない。

- 段階 0 と 4 までは「動きを変えない作り替え」で、段階 0 で変える 3 点と保留表の観測以外の期待値を 1 つも書き換えない。**保留表に載っていない観測**を書き換えたくなったら作業を止めて原因を調べる（AGENTS.md の RED 先行と期待値の扱い）。
- 段階 6〜9 の順は入れ替えてよい。ただし 1 段階に 1 つの主題にする。イベント列の固定値を変えるのは段階 0 だけで、段階 6 以降に変わるのは参照パイプライン以外の計画（B-B9b の入れ子など）。
- 並列作業で触らないファイル：`src/reducer/**`・`src/schema/**` はこの計画では変えない。`src/ir/types.ts` は段階 10 の割り当てまで触らない。`package.json`・`vite.config.ts`・`scripts/verify.ts`・`.fallowrc.jsonc` は変えない（`.fallowrc.jsonc` で新しい入口の登録が要る場合は親に依頼）。`src/store/**` は規則 (v) を入れる M2 本体まで変えない見込み（段階 0 は不要）。

## 7. 消すもの

| 対象 | 決定 | 理由 |
|---|---|---|
| `executeRegion`・`pickContainer`・`advanceFrom`・`findForwardTargets`・クロージャ内の状態（`simulate.ts:599-1499`） | 段階 4 で削除 | `decide`＋`drive` に置き換わる。残すと 2 重エンジンになる |
| `readSseUntilTerminal`（手書き SSE パーサ）・`submitPortViaMcp`（手書き MCP クライアント） | 段階 5 で `observe.ts`（`Sse.decode`）と、テスト側の `mcpClient` と共通の 1 本に置き換えて削除 | `test/support/harness.ts` に同じ役割の `frameReader`・`mcpClient` がすでにあり、3 つ目の実装になっている |
| `sameIdSet`・`uniqueStrings` の複製、`NON_ADVANCING_PORTS` の 3 つの複製 | 段階 1・4 で削除（`ports.ts` に 1 つ） | 相談レポート 3 本の指摘 |
| `node:crypto` による `digestPolicy` | 段階 1 で `dsl.ts` と同じ `effect/crypto` の経路へ | 同じ値のダイジェストが経路で変わりうる（Mythos §2.3）。docs も `effect/crypto` を指定 |
| `GateMachine`（43 行）・`NodeExecMachine`（69 行）と、それらのテスト（`machines.test.ts` 153 行・`machines.oracle.test.ts` 233 行） | **段階 10 で削除済み**（D12、2026-12-20、台帳 §17）。`tech-stack.md`・`technical-decisions.md` の記述も直した | `src/**` から 1 度も使われていない（`events.ts`・`executions.ts` が使うのは `RunMachine` だけ）。ノードと Gate の生き死には、新エンジンでは「イベント → `reduceRun`＋`Trail` → `decide`」で決まり、Machine を配線すると同じ遷移の 3 つ目の定義になる。テスト 753 件は本番の挙動を何も保証していない（Mythos §2.3）。`executions` 行の遷移不足（`sealing` のまま残る）は M2 本体でストアを直すときに、必要なら Machine を入れ直す。ゲート 7（`effect-machine check`）は `RunMachine` が残るので空にならない |

## 8. 設計判断（決定）

初版では未決だった 18 件を、Mythos 5.2 レビュー（2026-12-20）の §3 の表のとおり親スレッドが決定した。優先度：**高**＝実装の形が変わる、**中**＝挙動や互換に効く、**低**＝あとで変えやすい。

| ID | 優先 | 問い | 決定 | 根拠 |
|---|---|---|---|---|
| **D1** | 高 | エンジンの状態を既存の `RunState` とどう関係づけるか | ① `RunState` を共有し、足りない分を `Trail` として横に置く。**`Trail` は IR に依存しない生の事実だけで、`heads` は持たない**。`stepTrail` にも「`seq <= asOfSeq` は無視」のガード | reducer の規則（承認の失効、古い周回の無視）を二重に書かずに済み、`src/reducer/**` は無変更。`heads` は `exec.sealed` が読み取り専用の AI にも付くので畳み込みだけでは作れない（C5）。Mythos 5.2 レビュー（2026-12-20） |
| **D2** | 高 | 切り替え（段階 4）でイベント列の完全一致を求めるか | ①を範囲を絞って：完全一致は段階 0 で付け直した `happy-path` の固定値に対して。旧エンジンの癖 3 つ（`attempt`・D9・D10）は段階 0 で旧エンジンの側を先に直す。台帳の誤りを期待値にしている計画は §6 の保留表で扱う | 段階 0 がないと、`attempt: 2` を出すための「偽の再試行番号」を `decide` に入れることになり、再試行の実装と衝突する（C2）。Mythos 5.2 レビュー（2026-12-20） |
| **D3** | 高 | tool の結果を `pass`・`fail`・環境不良にどう分けるか | tool のポート名を **`pass`・`fail`・`inconclusive` の 3 語**に限り、**`inconclusive` から出る辺（戻り辺・前進辺・`onExhausted`）を禁止**する（`PlanRejected{ rule: "INVALID_TOOL_PORT" }`）。検査を実行できなかった場合はポートではなく `node.failed`（`ToolRunner` の `{failed}`） | `check.finished.status` は 3 値（`schema/event.ts:248-252`）で、`src/schema/**` は触れない。4 語にすると `error` を `inconclusive` か `fail` に丸めるしかなく、後者は B-B12 と同じ誤り。辺を禁止すれば B-B12 は実行時の特別扱いなしに D4 の「未配線の進まないポート＝終端失敗」で直る（C4）。影響：`rich-schema-and-custom-port`（`ok_custom`）の期待値（根拠はこの決定）。Mythos 5.2 レビュー（2026-12-20） |
| **D4** | 中 | 未配線で終わったときの Run の結果と失敗の種類 | ① 進まないポートの集合を `ports.ts` に 1 つ置き、それで終わったら `run.failed{refusal}`、進むポートなら `run.completed`。理由の欄と検査の判定不能を表す失敗の種類は M2 本体の契約コミットで | 今と同じ `refusal`。集合はすでに DSL の `seq` の結線規則として意味を持っている。Mythos 5.2 レビュー（2026-12-20） |
| **D5** | 高 | 合流の意味と、行き先が曖昧な合流 | §3-5 の表と規則 1〜7：枝の結果は「進んだ・配線された失敗・未配線の失敗・停止」。未配線の失敗があれば合流の失敗は終端失敗。停止の吸収は `allSettled`・`unopposed`・`any`・`quorum` だけ。曖昧な出口は `preparePlan` で拒否（`AMBIGUOUS_JOIN_EXIT`、map の出口も同じ）。`any`・`quorum` の中の `write_exclusive` は拒否。キー 0 件の map は進む出口の辺を通過として記録して次へ。負けた枝の取り消しは `join.resolved` と同じ `Emit` で先に書く | 枝順に依存しない合流を実行時の恣意的な規則なしに作るため。`any`・`quorum` の中の書き込みは勝った枝で本編のツリーを変える（実測で `doctor` を通る）。Mythos 5.2 レビュー（2026-12-20） |
| **D6** | 高 | shadow の中の Gate・ship、本編が終わったときに残る shadow | ① shadow の枝（深さを問わない。直列 par でも）の Gate・ship を実行前に拒否（W0c は `PlanRejected{ rule: "SHADOW_SIDE_EFFECT_FORBIDDEN" }`、段階 10 で `doctor` へ）とⓐ 残る shadow は取り消してから終端。あわせて、shadow の tool は機械証跡を発行しない（§3-7、親の決定 2026-12-20、Codex 監査（2026-12-20） B5、段階 7） | shadow の Gate は今の `RunMachine` では必ず本編を止める（Gate 待ちの間は全 scope の `node.*` が拒否）。ship は外界に出る。今の `doctor` は直列 par なら shadow の Gate を通す（`doctor.ts:959`）。Mythos 5.2 レビュー（2026-12-20） |
| **D7** | 中 | Gate を開くとき、ほかの実行が動いていたら | ① `decide` が「実行中がなくなってから Gate を開く」（バリア）。バリアは shadow の実行中も待つ。Gate 待ち中は `run.failed` を書けない（`run.cancelled` だけ）。M3 で②（`RunMachine` を変える）を再検討 | M2 では実害なし。試運転は逐次。Mythos 5.2 レビュー（2026-12-20） |
| **D8** | 中 | `isolated_write` の枝の書き込みを本編にどう入れるか | ① M4 の結合ノードまで本編に入れない。§3-4 の可視性の規則が前提。出荷と Gate が見るのは `write_exclusive` の書き込みだけの先頭（par・map の外の `isolated_write` も含めない。親の決定 2026-12-20、Codex 監査（2026-12-20） N2）、tool と AI が見るのは自分の系統の `isolated_write` も含む先頭 | 結合は M4 のパッチ方式（Opus §3-3）と合う。Mythos 5.2 レビュー（2026-12-20） |
| **D9** | 低 | `findings.reconciled` | ① エンジンから出さない（合議は M4 で普通のノードとして書く）。**段階 0 で旧エンジンから外す**（215 → 212 件） | blueprint §3-1 は合議を「7 プリミティブの高階関数」で書くと決めている。旧エンジンが残っているうちに差分を示せる（段階 6 だと比べる相手がない）。Mythos 5.2 レビュー（2026-12-20） |
| **D10** | 低 | `join.resolved` を出す par | ① 非 shadow の枝を持つ par すべて（構造で決める）。**段階 0** で旧エンジンに入れる | ID の文字列で意味を決めない。`seq` が作る `par_shadow_*` のうち本編の枝を持つものも `join.resolved` を出すようになり、`shadow-and-par-variants` の `joinResolvedIds` が変わる（根拠はこの決定）。Mythos 5.2 レビュー（2026-12-20） |
| **D11** | 中 | `gate.opened.options` の並び（B-N2b(4)） | ① 固定順：`approve` が先頭、`reject` が末尾、その他はコード単位順 | 人に見せる並びとして自然で、キー順に依存しない。参照パイプラインでは今の並び（`[approve, amend, pushback, reject]`、2026-12-20 に実測）と同じで固定値は変わらない。Mythos 5.2 レビュー（2026-12-20） |
| **D12** | 中 | 使われていない `GateMachine`・`NodeExecMachine` | ① 段階 10 で削除。`tech-stack.md:65` と `technical-decisions.md:56` の記述も直す | 遷移の正本はイベントと `decide`。配線すると 3 つ目の定義になる。`executions` の行を閉じ忘れる問題（W0c-R1）は Machine ではなく `append` の数行で直す。Mythos 5.2 レビュー（2026-12-20） |
| **D13** | 中 | 参照パイプラインの置き場所 | ① `src/sim/reference.ts`（製品コード）。テスト専用の観測フラグは `test/support` へ | CLI の `plan`・`doctor`・`simulate` が既定で使うので製品コード。`doctor` のテストが store・mcp を巻き込む問題は①でも解ける。Mythos 5.2 レビュー（2026-12-20） |
| **D14** | 中 | `simulate --json` の報告の形 | ① 今の全キーを保つ。`proofCacheChecks` はイベント列と `proof_cache` の行から後で計算する | CLI の振る舞いを保つ制約。細くする案は M2 本体で CLI の出力を見直すときに。Mythos 5.2 レビュー（2026-12-20） |
| **D15** | 低 | `--run-id` に使える文字 | ① `[A-Za-z0-9._-]{1,128}` に限り、他は入口で拒否。パスは常にエンコード | 厳しい側から始める。ID は URL・ブランチ名・ログに出る。Mythos 5.2 レビュー（2026-12-20） |
| **D16** | 中 | 実行中にクラッシュした AI の扱い | ① `node.failed{lease_lost}`、再試行は `retry.on` にあるときだけ。E3 を E3a・E3b に分け、M2 の受け入れに使う原稿では AI に `retry: { on: ["lease_lost"] }` を書く | 結果の分からない AI を勝手に再課金しない（Astra §2.2）。初版の E3 との矛盾を解く（C3）。Mythos 5.2 レビュー（2026-12-20） |
| **D17** | 中 | プロセスをまたぐ再開に要る情報 | ① M2 本体の契約コミットで `run.created` に `cast`・`policyDigest`・基点ツリー・ツールチェーンを足す。`drive` は `Plan` を引数で受け、ほかから読まない | W0c の再開は同じプロセス内。`src/schema/**` は触らない。`run.created` に余分なキーを先に入れる抜け道はない（decode で落ちる）。Mythos 5.2 レビュー（2026-12-20） |
| **D18** | 低 | IR にあってエンジンが解釈しない欄（`stallFingerprints`・`advisoryChecks`・`idleTimeoutMs`） | **拒否せず、一覧にして見せる**：`Plan.unsupported: [{ nodeId, field }]` を報告とログに出す。黙殺はしない | 初版の「本番で拒否」だと参照パイプライン（両ループとも `stallFingerprints: 2`）が本番で動かない。3 つとも無視しても上限は別にある（`maxAuto`・`maxTotal`、`timeoutMs`、`advisoryChecks` は助言）。Mythos 5.2 レビュー（2026-12-20） |
| **D19** | 高 | 段階 7 を後回しにする間、本番の実行で par・map・shadow をどう扱うか | 本番の入口（試運転以外）では `preparePlan(…, "live")` が par・map・shadow を含む原稿を `PlanRejected{ rule: "LIVE_UNSUPPORTED_CONTAINER", nodeId }` で拒否する。試運転は通す。段階 7 を終えたら外す。**par・shadow は M4-1b-3（2026-12-23）で解禁した。map は M4-1b-4（同日）で、項目が「変わったファイル」のものだけ解禁した（規則名は `LIVE_UNSUPPORTED_MAP_SOURCE`、`m4-parallel.md` §12）** | 持ち主決定 2026-12-20（Mythos 5.2 への相談の結果）。段階 7（可視性・合流・shadow の非干渉）を M3 の前まで延期する条件 |

**W0c の完了線（持ち主決定 2026-12-20）**：段階 5・段階 8 の中核・D19・段階 10 の最小限。段階 7 は M3 の前、段階 6・9 は M2 本体の後のバックログ（台帳 §16-2 に解除条件と残るリスク）。

### 8-1. `src/ir/types.ts` の扱い

W0c の間は、新しい静的規則をすべて `preparePlan` の型付きの失敗 `PlanRejected{ rule, nodeId }` に置き、`types.ts` は触らない。`doctor` への昇格は段階 10 で 1 回にまとめ、そのとき親が `types.ts` を割り当てる（D6 だけ先に入れることはしない）。変更は `DoctorDiagnosticCode` に次の 3 つを足すだけで、`GraphIR`・`NodeIR` の形は変えない（`graphDigest` 不変）。

| 追加するコード | 規則 | 元の判断 |
|---|---|---|
| `SHADOW_SIDE_EFFECT_FORBIDDEN` | shadow の枝（深さを問わない。直列 par でも）に Gate・ship がある | D6 |
| `AMBIGUOUS_JOIN_EXIT` | par・map の同じ種類の出口が、別々の行き先に分かれる | D5 |
| `SHIP_BEFORE_JOIN_FORBIDDEN`・`REPEATED_SHIP_FORBIDDEN`（M4-1a で追加） | §3-7「1 回の承認で出荷は 1 回まで」 | M4-1a の監査 |
| `INVALID_COUNCIL_BRANCH`（M4-4b で追加） | `unopposed` の本編の枝が審査で終わらない、または差し戻しを隠しうる容器を含む | §3-5 規則 9 |
| `INVALID_VERIFIER`（M4-4b-4 で追加） | 確かめ役の形で答えるのに条件（`council_room`・`readonly`・出口 1 つ）を満たさない、または `par`・map・shadow の中にある確かめ役 | `m4-council-replay.md` §3 |
| `INVALID_TOOL_PORT` | tool のポートが 3 語以外、または `inconclusive` から辺が出ている | D3 |

`any`・`quorum` の中の `write_exclusive` は既存の `PARALLEL_WRITE_CONFLICT` を使う。

## 9. レビューの記録と親への確認

- レビュー：Mythos 5.2、2026-12-20、対象 `0df91e8`。判定「条件付き GO」。原文と実験は親スレッドの手元（`/tmp/fck-mythos-18/review.md`・`exp1.ts`・`exp2.ts`・`exp1.out`）にあり、リポジトリには入れていない。要点はこの設計書の該当節に写した（C1→§3-4、C2→§6 段階 0、C3→§3-8 E3a・E3b、C4→D3、C5→§2-2、C6→§4-1、§2-2〜2-8 の危険→§2-3・§2-4・§3-2・§3-5・§3-6・§4-1・§4-4、law の修正と追加→§3-8、行数→§1-1）。
- 新しく見つかった欠陥は台帳 `docs/review/ledgers/2026-12-19-w0b.md` §11 に `confirmed-open` で載せた（B-H1b、W0c-R1〜R4）。

### 親への確認

証拠つきで同意できない点はない。実装中に確かめることとして次を残す（どれもレビューの結論は変えない）。

1. 付録 A の `writeSeqByRound` の写し（開始時に進む、`isolated_write`・shadow も数える）は、レビューの読解に従った。**段階 3 で確認済み**：16 計画すべてのログで、AI が封印したツリーがこの規則（人間の周回の合計ごとに、書き込み系 AI の開始で 1 つ進む）と一致した。
2. §6 の保留表の行は、レビューが挙げた 7 計画をそのまま載せた。**段階 3 で確定済み**：E2 でずれたのは 3 計画だけ（§6 の表）。

## 付録 A. 今の台本の癖と、台本 Layer での書き方

段階 4 で同じイベント列を出すために、段階 0 後の旧 simulate の決め打ちを次のとおり `(EngineState, 命令)` の関数として写す。どれも可変状態を持たない。**旧実装はループの実体ではなくループ ID 単位で数える**（`gateVisitCounts` のキーは `${loopId}:${nodeId}`、`toolFirstRunDone` は `${loopId}:${hRound}:${nodeId}`。外側のループが回っても数え直さない）ので、写しもループ ID 単位（実体をまたぐ）にする（Mythos 5.2 レビュー §2-2 (e)）。参照パイプライン以外での一致は段階 3 の E2 で確かめる。

| 今の癖（`simulate.ts`） | 台本 Layer での計算 |
|---|---|
| ツリー名 `tree-r{humanRound+1}-{n}`（`writeSeqByRound`。`isolated_write` と shadow の書き込みも数え、封印時ではなく開始時に進む） | 同じ人間の周回の合計で**開始済みの**書き込み系 AI（`write_exclusive`・`isolated_write`、shadow を含む）の数。`RunState.nodes` の `node.started` と `Plan` の `workspace` から数える |
| tool はループ内の初回だけ失敗ポート（`toolFirstRunDone`、`humanRound === 0` かつ `maxAuto >= 2`） | 同じループ ID・同じ `humanRound` で、この tool が過去に開始されたか（ループの実体をまたいで、`RunState.nodes` の superseded を含めて数える） |
| Gate は 1 回目 `pushback`・2 回目 `amend`・以後 `approve`（`gateVisitCounts`、人間予算の残りを見る） | `RunState.gates` のうち同じループ ID・同じノードのものの数（実体をまたぐ）と、`RunState.loops` の `humanRound` |
| map のキーは `["src/a.ts"]` | 定数 |
| 使用量は AI 1 回 10 tokens・$0.01 | 定数 |
| `execId`・`gateId` の通し番号 | `decide` が `Trail` から計算（台本ではない） |

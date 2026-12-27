# 自作ヘッドレス工場：競合調査と設計抽出（Mythos 5.2 版）

- 作成日：2026-12-18
- 担当：Claude Mythos 5.2（独立調査）
- 依頼元ブリーフ：同じフォルダの `brief.md`
- 調査方法：GitHub の一次ソース（`gh api` でリポジトリのソース・スキーマ・ドキュメントを直接読んだ）、公式ドキュメント、Web 検索。ローカルは `other-project` の既存ドキュメントを読むだけにとどめ、編集・git 操作・VM への SSH はしていない。

## 0. 読み方

- **【確認】** は 2026-12-18 に一次ソースで確かめた事実。根拠のファイルパスか URL を添えている。
- **【推論】** は私の設計判断・提案。事実ではない。
- **【未確認】** は裏が取れなかったもの。
- 規模の数字（ファイル数・バイト数）は GitHub の tree API の値で、テストコードを含む。

結論を先に書く。

1. **エンジンは借りずに自作する。** 借りるのは「形」だけにする。Bun + SQLite の単一プロセスで、イベントログを正とする小さなランナーを書くのが、持ち主の要件（CLI サブプロセスの長時間ステップ、数日待つ人間ゲート、3 種類のビュー、リプレイ）に一番合う。理由は 3 章と 4 章。
2. **パイプラインは TypeScript で書くが、実行前に「ポート付きグラフ IR」に落とす。** これが Canvas ビューとリプレイの前提になる。cezar のポート付きグラフ、Archon のプロバイダ契約、TAKT の機械検査、Open Factory Spec の Scorer が、それぞれ盗む核。
3. **イベントは「意味」だけを流し、見た目は流さない。** Chat・Canvas・ゲームの 3 ビューは同じログの別々の畳み込み（projection）として作る。ゲーム風ビューが要るのは「誰が・どこで・何をしていて・何を待っているか」の明示イベントで、既存 OSS はこれが無いために推測とタイマーで埋めている。

---

## 1. カテゴリ別の全体比較表

列の意味：**定義**＝パイプラインの書き方。**制御**＝並列・ループ・分岐。**外部ツール**＝決定的な検査の載せ方。**配信**＝イベントの流し方。**永続化**＝状態の持ち方。詳しい根拠は 2 章と 3 章。

### 1.1 コーディング工場・オーケストレータ

| 対象 | 定義 | 制御 | 外部ツール | 配信 | 永続化 | 盗む核 | 反面教師 |
|---|---|---|---|---|---|---|---|
| **Archon** v0.19 | YAML（言語仕様 355KB） | `depends_on` の DAG、`trigger_rule`、`loop`／`loop_group`、`fan_out` | `bash`・`script` ノード | プロセス内 emitter → SSE。プロバイダイベントは `seq` つき | SQLite／PG／ファイルの 3 実装 | プロバイダ契約（`settled`、ACP 寄りの名前）、能力の事前検査、shadow | DSL の肥大、3 ストア、業務概念がエンジンに入る、単一 UID |
| **Archon 公式工場パック** | 約 30 本の YAML＋82 本の binding | 段の終わりのイベントで次の段を起動 | `.ts` スクリプト | Archon に同じ | Archon に同じ | 別ベンダーのレビュアーと配役ごとのベンチ、覆しの記録、`land_gate: shadow→policy` | binding の暗黙の状態機械、同じ worktree での並列（`FETCH_HEAD` 競合） |
| **cezar** 0.22 | YAML（v1 は並び、v2 はポート付きグラフ）＋GUI | `fork`／`join(all\|any)`、上限つき `loop`、決定的な `if` | `check`（終了コード、`retryOn`） | NDJSON＋SSE（`afterSeq`、`history-truncated`） | `runs.json`＋ランごとの NDJSON | **ポート付きグラフ**、`retryOn`、`graphState`、秘密は検査だけ | 729KB の `run.ts`、`runs.json`、文字列マーカーの判定 |
| **TAKT** v0.81 | YAML（ペルソナ・facet・rules） | 並列、`loop_monitors`、`max_steps`、自然言語の `rules` | **`machine_checks`**（4 値、証拠、指紋） | OpenTelemetry、ランごとのファイル | `.takt/runs/` のファイル | **先出しの機械検査と重複抑制**、指摘の寿命、`session_key`、Quint／Alloy | 自然言語の遷移、多層の設定解決（181KB）、検査の 3 系統併存 |
| **Open Factory Spec** v0.2.0 | YAML＋Markdown（仕様のみ） | 自然言語の `when`、入れ子の scope、ゲート | 概念が無い | **仕様が無い** | **仕様が無い** | **Scorer**、ベンチ（SHA 固定）、実行前の拒否 | 自然言語の遷移、文章の入出力、実行の意味が未定義 |
| **zeroshot** v18 | 型つき JSON グラフ＋実行計画 | `par(all\|any\|quorum\|first)`、上限つき `loop`、`map` | `verifier` | NDJSON の耐久ストリーム、リプレイ UI | SQLite の台帳 | グラフと配役の分離、起動前の静的検査、閉じた失敗の列挙 | JSON が冗長でエージェントに書かせる、メジャー版 18 |
| **Smithers** 1.0-rc | TypeScript（Effect 4）のデータ宣言 | Effect の合成 | Action | 【未確認】 | SQLite | **実行前の計画**、内容アドレスのステップ ID | まだ RC、周辺の広げすぎ、PTY 越しの Claude |
| **Fabro** | Graphviz DOT（Attractor 系） | 辺の条件、`for_each`、並列 | `script=` | **2 本のログ＋1 本のカーソル** | SQLite＋ステージごとの git コミット | イベント方針の 3 規則 | API キー前提、Daytona 依存 |
| **Attractor**（仕様） | Graphviz DOT | 決定的な 5 段の辺選択、後ろ向きの辺 | `tool` ノード | 型つきイベント（連番なし）＋SSE | `checkpoint.json` | 全ノード共通の結果契約、辺のラベルから作るゲート | 連番も封筒も無い、`auto_status`、停止 |
| **Machinist** v0.6 | YAML | **直線のみ** | `run:` | `events.jsonl`（連番＋ack） | SQLite／PG | ゲートでの退避、マージ規則はコード | ファイルの約束事で判定を渡す |
| **Dagu** v2.30 | YAML DAG | `foreach`、`repeat_policy`、`router` | 任意のコマンド | ログとステータス（イベント名は【未確認】） | ファイルのみ | **差し戻しつきゲート**、`fallback` 列 | YAML の式言語、GPL-3.0 |
| **Kiro** | spec・hook・recipe | 並列・ループ・ゲート・wait | hook の `command` | `stream-json` | ノード境界のチェックポイント | ターンを使わない wait | 単一ベンダー |
| **Factory.ai** | 自然言語の計画＋検証契約 | 直列＋直しのループ | 検証役がツールを使う | `droid exec -o stream-json` | ミッションのディレクトリ | **検証契約を先に書く** | 検証が時間の 37%、Missions は廃止予定 |
| **Amp** | TypeScript プラグイン | モデル主導 | `registerTool` | Claude Code 互換の JSON | サーバー側 | `tool.call` の判定の合併型 | 検査役でレビューが悪化 → 削除 |
| **ralph-orchestrator** | YAML の「帽子」（pub/sub） | イベントの購読と発行 | — | イベント | 【未確認】 | `required_events` | emit の呼び忘れ、メモの共有 |
| **AgentRail** v0.2 | YAML | 提案 → ゲート → 承認 → 実行役 | `kind: command`、組み込み | 台帳 | SQLite | **承認を成果物と SHA に結ぶ**、自律度の昇格条件 | API キー前提のプロキシ |
| **Sandcastle** v0.20 | TypeScript の `run()` | 反復のみ | — | `onAgentStreamEvent` | 無い | エージェント×サンドボックスの 2 軸 | worktree とマウントの事故（issue 多数） |
| **Symphony**（OpenAI、仕様） | `WORKFLOW.md` | ポーリングと調停のみ | hook | ランナーのイベント列挙 | トラッカーが正 | 安全不変条件、無音の監視 | Codex 専用、ゲートなし、9 月から停止 |
| **Andon** | 1 人用の工場 | 3 段の扱い | テスト | — | — | 別ブランドのレビュアー、人を呼ぶ判断を 5 種類に限定 | 不安定 |
| Fusion／Rivet／Multica／Pontia／Jaade | GUI／カンバン | 3.2 参照 | — | Rivet のデバッガ語彙 | — | Rivet の `processId`・`nodeExcluded`、Fusion の判定列挙 | GUI を原稿にすると止まる |

### 1.2 コードファーストの耐久ワークフロー基盤

| 対象 | 定義 | 制御 | 人の待ち | 配信 | 永続化 | 盗む核 | 反面教師（この用途で） |
|---|---|---|---|---|---|---|---|
| **Mastra** | TS の builder | `.then/.parallel/.branch/.foreach/.dountil` | `suspend`／`resume`（型つき） | `workflow-step-*`、`index` つき | スナップショット（libSQL 可） | 型つき中断・再開、`serializedStepGraph`、`timeTravel` | 中断は頭から入り直す、ストリームは派生物 |
| **Inngest** | TS、`step.run` | 命令的 | `waitForEvent`／`waitForSignal` | realtime（サーバー側リプレイ無し） | サーバー（SQLite 既定） | 耐久／即時の 2 段の発行 | 別サーバーが要る |
| **Trigger.dev** v4 | TS の task | 命令的 | `wait.createToken`／`forToken` | `streams`（`startIndex`） | クラウド | トークンの形、`read(startIndex\|latest)` | 自前運用が重い |
| **Vercel Workflow** | `"use workflow"` | 素の JS | `createHook`（決まった値のトークン） | `getReadable({startIndex})` | **イベントログが正**（`bun:sqlite` 可） | イベントの分類、`correlationId` | コンパイラ変換、位相がコードに隠れる |
| **Restate** | TS SDK | 命令的 | signal／awakeable／promise | 進捗イベント（チャンクは記録しない） | 専用サーバー | 「結果だけ記録」、3 種類の起こし方 | SQLite 不可、別サーバー |
| **effect/workflow** | `Workflow.make`・`Activity.make` | Effect の合成 | `DurableDeferred` | 無い | cluster のメッセージ（sqlite 可） | 導出できるトークン、補償 | 全 API が unstable |
| **LangGraph** | グラフ | ノードと辺、`Command` | `interrupt()` | 購読側が選ぶ 8 モード、`ns` | チェックポイント | `{type, ns, data}`、分岐としてのタイムトラベル | ノードを頭からやり直す |
| **OpenWorkflow** | `defineWorkflow`・`step.run` | 命令的 | `waitForSignal` | ダッシュボード | **`bun:sqlite`** | リースの 1 列 | 0.x、早着の signal は捨てる |
| Temporal／DBOS／LlamaIndex | — | — | — | — | — | コマンドとイベントの分離／`forkWorkflow`／型つきイベント対 | サーバー必須／Postgres 必須／TS 版は廃止 |

### 1.3 配信プロトコル

| 対象 | 位置づけ | カーソル | 位相・辺・周回 | 人の承認 | 盗む核 | 反面教師 |
|---|---|---|---|---|---|---|
| **AG-UI** 1.0 | エージェント ↔ フロントエンド | **無い**（SSE の再開は使わないと明記） | 無い（`STEP_*` は名前だけ） | interrupt（ランを終える） | スナップショット＋JSON Patch、`compactEvents`、`responseSchema` | ループと同名の並列が表せない |
| **ACP** v1.39／v2 beta | クライアント ↔ コーディングエージェント | v2 に `replayFrom` | 無い | `session/request_permission`（4 種類の選択肢） | **`ToolKind`**、`locations`、承認の選択肢の型 | v1 → v2 で意味が変わる、費用などが落ちる |
| **n8n のプッシュ** | サーバー → エディタ | 無い（ポーリングで修復） | 辺は `source[]`、周回は配列の添字、位相は別 | `executionWaiting` | 辺の通過の記録、開始時の種データ | 1 回だけ送る、連番が戻る |
| Claude／Codex の素のストリーム | CLI → 親プロセス | 無い | 無い | Codex は app-server だけ | 生のまま保存して正規化する | 終了コードや `subtype` を信じると誤る |
| Durable Streams／OpenAI Responses | 輸送層 | **ある** | — | — | 密な連番、「追いついた」と「閉じた」の区別 | — |

### 1.4 ライブ可視化（ゲーム風・Canvas）

| 対象 | 入力 | 状態の持ち方 | 居場所 | 途中参加 | 盗む核 | 反面教師 |
|---|---|---|---|---|---|---|
| **pixel-agents** v1.7 | Claude Code の hook＋JSONL | サーバーは `active\|waiting`、描画は `idle\|walk\|type` | プロジェクトと親子（活動ではない） | スナップショット＋再送 | AsyncAPI の契約、core／server／view の分離 | 7 秒・5 秒・10 分のタイマー推測、失敗が消える、Claude 専用 |
| **starnet** | 自前のハーネスの型つきイベント | 型つきの結果 11 種 | 部屋＝チーム、廊下＝引き渡し | — | **作業アイテムと待ち行列のイベント**、段階つきの心拍、「証明できない状態を主張しない」 | 自前ハーネス専用 |
| **pixtuoid** | hook＋JSONL（複数 CLI） | `Idle`・`Running`・`RequiresAction{reason}` | 空いた机 | — | 依頼と解決の対、ターンの括り、**入力元ごとの能力フラグ** | 外から見る限りタイマーは残る |
| **kcap-factory** | ポーリング | セッションと作業アイテム | ライン・作業台・ベルト・品質ゲート | — | 工場の比喩の対応づけ | ベルトの動きが飾り |
| **Dify**／**n8n**／**Rivet** | 自前エンジンのイベント | ノードの状態 | グラフ | n8n は開始時の種データ | 直前ノード・周回 ID・`nodeExcluded`・一時停止の理由 | 構造 ID のメタデータ落ち（Dify）、連番が戻る（n8n） |
| vibecraft／claude-office／Star-Office-UI ほか | hook・端末の読み取り・自己申告 | 3.5 参照 | ツール → 作業台 | — | ツール分類 → 作業台の対応表を描画側に置く | 端末の正規表現、自己申告、成功の仮定 |

---

## 2. 重点 4 対象：盗むものと捨てるもの

### 2.1 Archon 本体（`coleam00/Archon`）と公式工場パック

**【確認】現状**

- v0.19.0 を 2026-12-10 に公開。既定ブランチは `dev`。スター 24,138。MIT。Bun + TypeScript のモノレポ（<https://github.com/coleam00/Archon>）。
- パッケージ構成：契約（`provider-contract`・`chat-contract`・`plugin-manifest`）、エンジン（`workflows`）、隔離（`isolation`：worktree・in-place・コンテナ）、ホスト（`core`・`server`・`cli`）、統合（`providers`・`adapters`・`chat-slack`）。根拠：`packages/docs-web/src/content/docs/reference/architecture.md`。
- 規模：`packages/**/*.ts` が 3,819 ファイル・約 32.3MB。ワークフロー言語のリファレンス 1 枚が 355KB（4,600 行超）、CLI リファレンスが 568KB、`upgrading/0-20.md` が 90KB。`packages/core/src/db/` だけで 150 ファイル前後。
- ノードの種類：`command`・`prompt`・`bash`・`script`・`loop`・`loop_group`・`wait`（`message`・`approval`・`select`・`multi_select`）・`cancel`・`include`・`workflow`（＋`fan_out`）。共通項目は `depends_on`・`when`・`trigger_rule`（`all_success`・`one_success`・`none_failed_min_one_success`・`all_done`）・`retry`・`idle_timeout`・`output_type`・`asks` など。AI ノードは `provider`・`model`・`output_format`・`allowed_tools`・`hooks`・`mcp`・`skills`・`maxBudgetUsd` ほか約 18 項目。根拠：`reference/workflow-language.md`。
- `observes: true`：そのワークフローのランは item に作用するが item のステップではない（助言・影の判定・drain・マージ後の確認）。item を止めも終わらせもしない。
- **プロバイダ契約**（`packages/provider-contract/src/events.ts`・`settled.ts`・`result.ts`）：
  - ストリームは `ProviderChunk` ＝ イベント列 → `session` → `result` → `settled`。
  - イベント名は ACP（Agent Client Protocol）に寄せてある：`agent_message_chunk`・`agent_thought_chunk`・`tool_call`・`tool_call_update`。ACP に無いものを Archon が足している：`warning`（`code` はプロバイダ名前空間つき、読み手は `message` ではなく `code` で分岐）・`mcp_server_status`・`compaction`・`subtask`（`taskId`・`status`・`parentToolCallId`）・`hook`・`state_update`（`running`・`requires_action`）・`heartbeat`。
  - テキストはトークン差分ではなく**ブロック単位**。ツール出力は 16,384 コードポイントで切り、`outputTruncated` を立てる。
  - **`result` と `settled` を分けている**。Claude は裏のエージェントが動いている間に `result` を出すことがあるので、ノードの完了は `settled` で判定する。
- **能力表**（`reference/provider-capabilities.md`）：各プロバイダの `capabilities.ts` から自動生成。構造化出力は `enforced`／`best-effort`、スキーマ外れは最大 3 回聞き直す。**能力が足りないノードがあれば、どのノードも始まる前にランを落とす**（費用を使う前の事前検査）。
- **エンジンのイベント**（`packages/workflows/src/event-emitter.ts`）：`workflow_started/completed/failed/cancelled`、`node_started/suspended/completed/failed/skipped/skipped_prior_success`、`loop_iteration_started/completed/failed`、`workflow_artifact`、`provider_event`（封筒は `attemptId`・`seq`・`observedAt`・`event`）、`container_lifecycle`、`run_attention_changed`。発行はプロセス内の `EventEmitter`（単一インスタンス、投げっぱなし）。
- **配信と保存**：SSE は `/api/stream/{conversationId}` と `/api/stream/__dashboard__`。attention の流れは `Last-Event-ID` で再開できる。プロバイダイベントは `?attemptId=&afterSeq=` で続きから読める。保存先は `remote_agent_workflow_events` テーブルとランごとの JSONL。PostgreSQL では `event_order` をコミット順に振るためにアドバイザリロックつきの遅延トリガを使い、削除時は別テーブルへ退避、最高水位を 1 行テーブルに持つ（`reference/api.md`・`reference/database.md`）。ストアは SQLite・PostgreSQL・ファイルの 3 実装。
- **チャット向けの契約**（`packages/chat-contract/src/run-events.ts`）：チャットプラグインに渡すのは `workflow_started`・`node_state`（`running/completed/failed/skipped`）・`terminal` の 3 種類だけ。
- **公式工場パック**（<https://github.com/dynamous-community/archon-software-factory>、スター 39、Archon 0.19.0 以上が必要）：
  - 269 ファイル。`README.md` 122KB、`.pack/pack.yaml` 46KB。段は約 30 本の別々のワークフロー（order・triage・link・plan・split・build・stage-check・review・verdict・judge・landgate・land・landed・host・drain ほか）。
  - 段と段は **bindings**（「この段がこの結果で終わったら、あの段を始める」）でつなぐ。`pack.yaml` の `bindings:` に 82 本。各 binding は `resource`・`capacity`・`overlap: queue|skip` を持つ。
  - 配役（`.pack/models/recommended.yaml`）：`@planner`・`@builder` は Claude opus、**`@reviewer`・`@test-checker` は「builder と別のプロバイダにして盲点を共有させない」ため Codex**。各行にベンチの結果がコメントで残っている（例：「2026-11-24、20 ラウンドの再生で 6.2 は 20 中 18 を差し戻し、6.1 は 6」）。
  - `land_gate: shadow | policy`、`shadows: on|off`、`drain: off | shadow | ask | auto`。新しい判定はまず shadow（判定は出すが効力は無い）で走らせる。
  - `evals/`：review は答え（`key.json`）つきの 41＋8 件、triage は 28 件。`evals/overrules/log.md`（55KB）は**人が段の判定と違うことをした全記録**で、種類（`scope`・`wrong`・`better fix`・`policy`・`taste`）つき。評価の記録には `instrument`（プロンプトと方針のハッシュ）が付き、プロンプトを変えても古い記録と混ざらない。

**【確認】手元の運用で出た痛み**（`other-project/docs/`）

- `landed` が 4〜5 回に 1 回 `FETCH_HEAD` で落ちる。原因は、依存の無い 2 ノードが同じ作業ツリーで同時に `git fetch` すること（`official-factory-migration.md` の既知の問題）。
- サーバーとワークフローの子プロセスが同じ UID で動き、GitHub App の鍵や資格情報の口に子プロセスから届く。環境変数の unset などは「うっかり防止の柵」であって境界ではない（`centralized-gate-design.md` §8）。

**盗むもの**

| # | 盗むもの | 理由 |
|---|---|---|
| A1 | プロバイダ契約の形：`events* → session → result → settled`、ACP 寄りの名前、ブロック単位のテキスト、`warning.code` | 4 つの CLI を 1 つの型に揃える土台。`settled` を分けるのは裏タスクを持つ CLI では必須 |
| A2 | 能力表と事前検査 | 「このステップは構造化出力が強制できるプロバイダでしか動かさない」を型と起動前検査で保証できる |
| A3 | `subtask`・`state_update(requires_action)`・`heartbeat` | ゲーム風ビューの「子が生まれた」「人を待っている」「生きている」の元データになる |
| A4 | shadow 運用（`observes`・`land_gate: shadow`） | 新しい判定・検査に権限を渡す前に、実データで並走させて比べられる |
| A5 | overrules ログ → 評価ケース、`instrument` ハッシュ | 人が AI の判定を覆した記録が、そのまま回帰テストの種になる |
| A6 | builder と reviewer を別ベンダーにする配役と、配役ごとのベンチ記録 | 持ち主の「高品質マルチモデル合議」の実例。数字で配役を決めている |
| A7 | チャット向けの粗い投影（3 種類） | Chat ビューには細かいイベントを渡さず、畳んだものを渡す |
| A8 | `retry.on_error` が狙う `failureKind`（`schema_unmet` など） | 失敗を種類で分け、再試行する失敗としない失敗を分ける |

**捨てるもの**

| # | 捨てるもの | 理由 |
|---|---|---|
| A-1 | YAML のワークフロー言語 | 355KB の言語仕様になった。変数展開・`when:` 式・`include`・`inputs/returns`・pack 設定を足し続けた結果、独自言語の保守になっている。TypeScript ならこの層が要らない |
| A-2 | 段を別ワークフローに分けて bindings でつなぐ構成 | 82 本の binding が「暗黙の状態機械」になり、全体の流れが 1 か所で読めない。途中で何も始まらないときに理由が追いにくい（README 自身が「`trigger list` で拒否を見る」と書いている） |
| A-3 | 3 種類のストア（SQLite・PostgreSQL・ファイル） | コミット順の採番にトリガとロックが要るのは複数プロセス・複数 DB を支えるため。単一プロセス＋SQLite なら `INTEGER PRIMARY KEY` で足りる |
| A-4 | プロセス内 `EventEmitter` を先に流し、DB は別経路 | 「流れたが保存されていない」「保存されたが流れていない」がありうる。保存してから流す一本道にする |
| A-5 | 依存を書かないと同じ作業ツリーで並列に走る既定 | `FETCH_HEAD` の競合の原因。作業ツリーを書くステップは排他を既定にする |
| A-6 | 単一 UID | 4.3 のサンドボックス境界で扱う |
| A-7 | item・ask・hold・drain・attention・claim などの業務概念をエンジンに入れること | `core/src/db/` の 150 ファイルの大半はこれ。エンジンは「ラン・ノード・イベント・ゲート・成果物」だけ持ち、工場の運用概念はレシピ側に置く |

### 2.2 cezar（`open-mercato/cezar`）

**【確認】現状**

- npm パッケージ `@open-mercato/cezar` は `main` の `package.json` で 0.22.0。デスクトップ版 `desktop-v0.1.18` を 2026-12-16 に公開。スター 1,270。MIT。
- 規模：`.ts/.tsx` が 3,110 ファイル・約 36.2MB。**`packages/cezar/src/workflows/run.ts` は 1 ファイルで 729KB**、`runs/store.ts` は 157KB。
- v1 はステップの並び（`agent` か `check`）。`check` は `onFail.retry`（前のステップへ戻る）・`max`・`retryOn`（**戻る対象の終了コード**）を持つ。`retryOn: [1]` なら「成果が悪い（1）」だけ戻し、設定ミス（2）や基盤の失敗（3）ではエージェントを回さずランを落とす（`packages/cezar/src/workflows/types.ts`）。
- v2 は**ポート付きグラフ**（`packages/cezar/src/workflows/graph.ts`）。ノード型は `start`・`end`・`loop{max}`・`agent`・`check`・`gate.human`・`ask-user`・`dispatch`・`fork`（2〜4 本）・`join`（`all|any`）・`if`・`workflow`、ほか git／GitHub 操作（`git.commit`・`github.draft-pr`・`github.wait-ci`・`git.sync-base` など）と `notify.webhook`。
  - 辺は `from: <node>.<port>` → `to`。ポートの例：`check` は `pass/fail`、`gate.human` は `approve/reject(/timeout)`、`github.wait-ci` は `green/red/timeout/failed`、`loop` は `repeat/exhausted`。
  - **どの循環も回数上限つきの `loop` ノードを通らなければならない**。つながっていないポートはランを終える（失敗系のポートなら失敗で）。
  - `if` の条件は決定的なものだけ：`diff-lines`・`diff-files`・`paths-changed`・`output`（ノード出力の比較）・`branch`。
  - ノード型ごとに `category`・`ports`・`outputs` を持つカタログがあり、エディタとサーバーが共有する。
- `CEZ:VERDICT <name>`：エージェントのターン末尾の 1 行を正規表現で拾い、同名のポートへ進む。無ければ 1 回だけ催促し、それでも無ければノード失敗（`graph.ts` の `VERDICT_MARKER_RE`、`docs/.../workflow-verdicts.mdx`）。
- `review-council` テンプレート（`templates.ts`）：実装 → `fork`（正しさ・セキュリティ・テストの 3 レビュアー）→ `join(all)` → 判定役（`ship`／`fix`）→ `loop max 2` → 直し（`session: { continue: 'implement' }` で実装のセッションを続ける）→ `gate.human` → 下書き PR。
- ライブ表示の元データ：ランの記録に `graphState { loops: Record<nodeId, number>, taken: string[], cursor?, outputs? }`。`taken` は通った辺を順に `"<node>.<port>-><target>"` で持つ（上限あり）。`cursor` は再起動時に歩きを続ける位置（`runs/store.ts`）。
- イベント：封筒は `seq`・`ts`・`stepId?`・`type`。`type` は開いた文字列で、**ディスク上の NDJSON は追記のみ・古い記録を永久に再生できること**を互換性の約束にしている（`packages/contract/src/events.ts`）。SSE は `GET /api/v1/runs/:id/events` に `afterSeq` か `cursor`。古い部分を省いたときは `history-truncated` フレーム（`firstSeq`・`afterSeq`）を出す。履歴は 100 件ずつ逆向きにページ取得、応答に `asOfSeq` と `liveCursor`。
- UI 向けに正規化したイベント（`core/ui-events.ts`）：`session.started/ended/error`、`turn.started/completed`、`item.started/delta/updated/completed`（item は `message`・`reasoning`・`tool`）、`plan.updated`、`permission.requested/resolved`、`ask.requested/closed`、`usage.updated`、`image`。
- 永続化：`runs.json`（全ランの索引を 1 ファイル、tmp＋rename で書き換え、ディスク上の内容と突き合わせ）＋ランごとの NDJSON。
- 秘密は `check` ステップにだけ渡せる。`agent` ステップに `secrets` を書くと読み込み時にエラー。
- `gate.human` は待っている間、同時実行の枠を持たない。`fork` の各枝は別タスク・別 worktree で走る。エディタに「Simulate」（ツールを動かさずグラフを歩く）がある。

**盗むもの**

| # | 盗むもの | 理由 |
|---|---|---|
| C1 | **ポート付きグラフ**（ノード型カタログ＋`from: node.port`） | Canvas ビューに必要な情報がそのまま型になる。「どの結果でどこへ行くか」が辺に載るので、通過回数も辺ごとに数えられる |
| C2 | 「循環は必ず上限つき `loop` を通る」を読み込み時に検査 | 暴走防止を実行時ではなく定義時に保証する |
| C3 | `retryOn` で終了コードを「成果が悪い／基盤が悪い」に分ける | 基盤の失敗でエージェントを回してトークンを捨てない |
| C4 | `graphState`（`loops`・`taken`・`cursor`・`outputs`） | 途中参加のスナップショットと再開の最小形。ただし保存はイベントからの導出にする |
| C5 | `seq` つき封筒、`afterSeq` 再開、`history-truncated`、`asOfSeq` | 再接続・途中参加の実装パターンがそろっている |
| C6 | `item.started/delta/updated/completed` の寿命つき項目 | Chat ビューが「途中の吹き出し」を差分で描ける |
| C7 | 秘密は検査ステップだけ、ゲートは枠を持たない、枝は別 worktree | そのまま原則にできる |
| C8 | Simulate（ツールを動かさずに歩く） | パイプラインを組み替えたあとの検算に使う。Archon の `dry-run` と同じ発想 |
| C9 | `session.continue`（直し役が実装役のセッションを続ける） | 手戻りで文脈を捨てない |

**捨てるもの**

| # | 捨てるもの | 理由 |
|---|---|---|
| C-1 | 729KB の `run.ts` | グラフの歩き・各ノードの実行・git 操作・回復が 1 ファイルに入っている。ノードの実装はエンジンの外（Step の実装）へ出す |
| C-2 | `runs.json` 1 ファイルの索引 | 全ランを毎回書き直す。壊れたときの巻き戻しや複数書き手の突き合わせのコードが大量に要っている。SQLite なら不要 |
| C-3 | `CEZ:VERDICT` の文字列マーカーを主経路にすること | 催促・書式ゆれ・本文中の誤検出がつきまとう。構造化出力を強制できるプロバイダではスキーマで受け、マーカーは予備にする |
| C-4 | git／GitHub の操作をエンジン組み込みのノード型にすること | ノード型が 20 を超えた。組み込みは流れの制御だけにして、git 操作は普通の tool ステップにする |
| C-5 | `fork` が 2〜4 本固定、判定役が要約だけを読む合議 | 合議の中身（不一致の抽出）が無く、3 人が同じモデルでも通る。4.3 で扱う |
| C-6 | Web・デスクトップ・モバイルまで自前で持つこと | 工場本体より UI の保守が大きくなる。ヘッドレス＋別ビューにする理由そのもの |

### 2.3 TAKT（`nrslib/takt`）

**【確認】現状**

- v0.81.0。スター 1,520。MIT。TypeScript（Node）。`.ts` が 3,291 ファイル・約 38.6MB。`docs/configuration.md` 181KB、`docs/workflows.md` 124KB。
- YAML のワークフロー。ステップは `persona`・`instruction`・`rules`（条件 → `next`）。並列・動的並列・arpeggio（データ駆動の一括）・team leader（動的分解）・workflow call・system ステップがある。
- **`machine_checks`**（`src/core/workflow/machine-checks/`、`src/core/models/machine-check-types.ts`、`docs/workflows.md`）：
  - 参照は `uses: <名前空間つき ID>`、`enforcement: required | advisory`、`max_attempts`（既定 3）、`on_exhausted: abort | continue`。
  - 定義側に `applicability`（`changed_files.any`・`project_files.any` の glob、`tools.all`）と `scope: task_diff`。
  - 結果は `PASS / FAIL / NOT_APPLICABLE / ERROR`。証拠（`MachineCheckEvidence`）に `attempt`・`findings[{message, path, line}]`・`exitCode`・`stdoutPath`・`stderrPath`・`sourceFingerprint`・`exhausted` を残す。
  - **`sourceFingerprint`**：検査が読んだソースの指紋。必須検査の PASS は、指紋が変わらない間だけ「まだ有効」と扱える。
  - 方針ファイルに `{{machine_check:<id>}}` と書くと、レビュアーのプロンプトに「機械検査連携」の節が入り、**機械がもう見た点を AI に重ねて見させない**。
  - 同梱の検査は `ai-antipattern/redundant-optional-call`（既定は advisory）。
- 旧式の `quality_gates`（`type: command`）に `run_at: before_report`：作業のあと・報告と判定の前に走らせ、落ちたら報告を作らずに同じステップへ失敗の詳細を返す。`covers` で「このゲートが実行済みのコマンド」を宣言し、エージェントに同じコマンドを打たせない。
- `session_key`：実行時のキーは `[base, provider, model, MCP 構成, {codexSessionContract}]` の JSON タプル。同じペルソナでもプロバイダが違えばセッションを分ける（`src/core/workflow/session-key.ts`。コメントに「Codex のセッション ID が Claude のものを上書きして再開に失敗した」経緯がある）。
- ループ：`LoopDetector`（同じステップの連続、既定 10 回で警告）と `loop_monitors`（`cycle: [review, fix]`・`threshold`・判定役。判定役は**必ず新しいセッション**で、収束・停滞・発散を証拠の差で判断する）。
- 指摘の寿命（`builtins/en/workflows/rules/findings-handling.md`）：指摘に `finding_id` を付け、`new / persists / resolved` を必ず書かせる。`persists` は同じ ID を保ち、前回と今回の証拠を並べる。
- 形式検証（`docs/formal-verification.md`）：`/verify` で合意内容を Quint と Alloy に書かせ、`parse → typecheck → run → test → quint verify`（Apalache、時相性質は TLC）を順に走らせる。検証対象は名前の規約（`inv*`・`prop*`）で選ぶ。Quint は依存として同梱、モデル検査は Java 17 以上。機械検査として Quint のモデルとトレースを SHA-256 つきで再生する口もある（`quint-replay.ts`）。
- 巡回（`docs/goal-management.md`・`src/features/daemon/patrols.ts`）：Manager が一定間隔で、走っているランの最新の報告を受け入れ基準と突き合わせる。会話とは別の新しいセッション。優先度は「人の入力 > 通常のイベント > 巡回」。止まっていた間の周期はまとめて再生しない。
- 可観測性（`docs/observability.md`）：OpenTelemetry のスパンとメトリクス（`takt.quality_gate.results`・`takt.workflow.loops_detected` など）、失敗の属性（`takt.failure.kind/step/reason`）。
- `takt workflow doctor`（定義の検査）と `takt workflow inspect`（解決後の値と出どころ）。

**盗むもの**

| # | 盗むもの | 理由 |
|---|---|---|
| T1 | **機械検査を AI の報告・レビューより先に走らせ、結果を証拠として渡す** | レビュー役のトークンを「機械では分からないこと」だけに使える。持ち主の「手戻りを減らす」に直結 |
| T2 | 検査の 4 値（`PASS/FAIL/NOT_APPLICABLE/ERROR`）と `required/advisory` | 「検査が動かなかった」を「合格」と混ぜない。新しい検査は advisory から始められる（Archon の shadow と同じ発想） |
| T3 | `applicability`（変更ファイルの glob・必要なツール） | 差分に関係ない検査を回さない。ミューテーションテストや形式検証のような重い検査に必須 |
| T4 | `sourceFingerprint` | 直しのラウンドで、触っていない範囲の検査をやり直さない |
| T5 | `covers`／`{{machine_check}}` による重複抑制 | AI に「これは機械が見た」と伝える仕組み。プロンプトの文言ではなく定義から生成する |
| T6 | 指摘の寿命（`finding_id`・`new/persists/resolved`） | 同じ指摘の堂々巡りを機械的に数えられる。Canvas の「ループ 3 周目、残り指摘 2」も出せる |
| T7 | ループ監視の判定役は新しいセッションで、証拠の差を見る | 当事者（直し役・レビュー役）に収束を判定させない |
| T8 | `session_key` のタプル | 4 つの CLI を混ぜるなら最初から要る |
| T9 | 巡回の優先度と「止まっていた分は再生しない」 | 裏で走る Scorer・巡回が人の操作を邪魔しない |
| T10 | Quint/Alloy の段階実行と名前規約 | 形式検証を「ツールステップ」として載せる実例。段階ごとに落ち方が違うことを結果に残している |
| T11 | `doctor` と `inspect` | 定義の検査と「この値はどこから来たか」を最初から用意する |

**捨てるもの**

| # | 捨てるもの | 理由 |
|---|---|---|
| T-1 | 自然言語の `rules.condition` を AI が判定して `next` を選ぶ遷移 | 同じ入力で同じ道を通る保証が無く、リプレイで再現できない。分岐は構造化出力の値か終了コードで決める |
| T-2 | `[MELCHIOR:APPROVE]` のようなタグ出力と多数決（`magi`） | 文字列タグは cezar と同じ弱点。多数決は少数の正しい指摘を消す |
| T-3 | ペルソナ・facet・output contract・fragment・override の多層の設定解決 | 設定のドキュメントが 181KB。`inspect` が要るのは解決が複雑だから。TypeScript の関数合成で足りる |
| T-4 | `quality_gates` の文字列版（AI への完了指示）と command 版と `machine_checks` の 3 系統の併存 | 後方互換のために残った重複。最初から検査は 1 系統にする |
| T-5 | 検査を「エージェントステップの付属物」としてだけ持つこと | 検査も独立の Step にして、付属（先出し）にも単独にも使えるようにする |

### 2.4 Warp Open Factory Spec（`warpdotdev/open-factory-spec`）

**【確認】現状**

- リポジトリは 2026-12-09 作成。`SPEC.md` は v0.2.0。スター 1,620。MIT。**コードは無く、Markdown と JSON Schema だけ**（`schemas/*.schema.json` 9 本）。実行系は Warp Factories（Warp のクラウド）。
- 構成：`factory.yaml`（必須）、`stages/<name>.md`、`workers/<name>/worker.md`（1 つは `foreman`）、`skills/**`、`automations/`、`runners/<name>.yaml`、`webhooks/`、`scorers/<slug>/scorer.md`、`benchmarks/<suite>/suite.yaml` と `tasks/<task>.yaml`。
- **Blueprint**：`stages` と `to`。**遷移の `when` は自然言語**で、その範囲を動かす worker（foreman）が判断する（「Instead of rigid mechanical rules, transitions in a Blueprint are written in natural language」）。`gates` も `when`・`prompt`・`outputs` が自然言語。ステージの `inputs`・`outputs` も文章。
- 同じ worker のステージは 1 つの会話を共有し、違う worker のステージは子ランになる。
- **Scorer**（`docs/scorers.md`・`SPEC.md` §5.7）：frontmatter に対象（`workers`・`stages`・`scopeMode: task` のどれか 1 つ）、`labels`（`value`・`score` 0〜1・`description`。合格と不合格の両方を最低 1 つずつ）、`passingScore`、`samplingRate`（0〜100%）。本文がルーブリック。**既定のモデルは `scorerDefaults` で、作業用の `workerDefaults` から継承しない**。
- **Benchmark**（`docs/benchmarks.md`・§5.8）：`suite.yaml` の `configurations` が worker ごとのモデル／ハーネスの比較表、`tasks` は `prompt`・`successCriteria`・`startingRepoRefs`（**40 桁のコミット SHA に固定**）。
- 仕様の作法：中核は未知のキーを拒否し、拡張は `x-` 接頭辞。`schemaVersion` 必須。**実行系が強制できない宣言（未対応の hook 形式など）は、worker が動く前に拒否しなければならない**。hook は `strict` と `onAsk: deny | fail_run`、「allow は deny を覆せない」。秘密は名前だけ、`networkPolicy: {}` は全遮断。

**【確認】無いもの**：イベントやストリームの仕様、状態の永続化の仕様、決定的なツールステップの概念、ステージ入出力のスキーマ。

**盗むもの**

| # | 盗むもの | 理由 |
|---|---|---|
| O1 | **Scorer の形**（対象・ラベル表・合格点・抜き取り率・別モデル） | 事後採点の最小で十分な定義。ラベルを「合格と不合格の両方必須」にしているのがよい |
| O2 | Scorer は作業者と別の既定モデル | 採点役が作業役と同じ盲点を持たないようにする |
| O3 | Benchmark：配役の比較表 × SHA 固定のタスク | モデルやパイプラインを変える前に、自分のリポの過去タスクで比べる。Archon パックの `evals/` と同じ方向で、形はこちらが整理されている |
| O4 | 「強制できない宣言は実行前に拒否」「allow は deny を覆せない」 | Archon の能力の事前検査と同じ原則を、仕様の言葉で言い切っている |
| O5 | 中核は厳格・拡張は `x-`、`schemaVersion` | イベントスキーマの版管理に同じ作法を使う |
| O6 | ゲートを「ステージの出口の検問」として宣言し、答えを辺の条件が読む | ゲートの答えがポートになる、と読み替えればそのまま使える |

**捨てるもの**

| # | 捨てるもの | 理由 |
|---|---|---|
| O-1 | **自然言語の遷移** | foreman の気分で道が変わる。リプレイ不能、Canvas で「なぜこの辺を通ったか」を機械的に示せない、評価もしにくい。持ち主の「外側の決定論的ランタイム」と正面から矛盾する |
| O-2 | 入出力が文章 | ステップ間の受け渡しを型で検査できない |
| O-3 | foreman 1 体が全体を回す構造 | 進行役のコンテキストが単一障害点になる。進行はコードがやる |
| O-4 | 仕様だけあって実行の意味（イベント・状態・再開）が無いこと | 「可搬」と言いつつ、実行系ごとに挙動が変わる。自作では実行の意味（イベントログ）を先に固定する |

---

## 3. 追加で調べた競合・基盤・プロトコルからの知見

### 3.1 コードファーストの耐久ワークフロー基盤

版と日付は GitHub のリリースと npm／PyPI で確かめた（2026-12-18）。

| 基盤 | 最新版（日付） | 永続化の考え方 | Bun | SQLite | サーバー無しで埋め込めるか |
|---|---|---|---|---|---|
| Mastra workflows | `@mastra/core` 1.91.0（12-18） | ランごとのスナップショット＋新しい差分ジャーナル | 【未確認】（engines は `node>=22.13`） | 可（libSQL） | 可 |
| Inngest | サーバー v1.57.0（12-15）、SDK 4.28.0 | サーバー側にステップ結果をメモ化 | SDK のみ | サーバーの既定 | 不可（`inngest start` が要る） |
| Trigger.dev | v4.9.9（12-16） | プロセスのチェックポイント（クラウドのみ） | 【未確認】 | 不可 | 不可（コンテナ＋Postgres＋Redis） |
| Vercel Workflow SDK | `workflow` 5.13.0（12-16） | イベントログが正、実体は導出 | 可 | 可（Local World が `bun:sqlite` で `world.db`） | 一部（ビルド変換と HTTP ルートが要る。Local World は「開発用」と明記） |
| Restate | サーバー v1.8.2（12-17） | 複製ログ＋RocksDB のジャーナル | SDK は可 | 不可 | 不可（Rust の単一バイナリ） |
| `effect/workflow`＋`effect/cluster` | `effect` 4.2.1（12-06） | Activity の結果を cluster のメッセージとして保存 | おそらく可【推論】 | 可（sqlite 方言の分岐あり） | 可（`SingleRunner.layer`） |
| LangGraph | py 1.3.4、JS 1.8.1（12-14） | スーパーステップごとのチェックポイント | 【未確認】（`better-sqlite3` 依存） | 可 | 可 |
| LlamaIndex Workflows | py 2.26.1 | 手動の `Context.to_dict()` | — | 自前 | Python のみ。**TS 版は廃止**（`@llamaindex/workflow-core` は npm で deprecated） |
| Temporal | TS SDK 1.28.0 | イベント履歴＋決定的リプレイ | — | — | 不可 |
| DBOS Transact TS | v5.8（12-15） | Postgres にステップのチェックポイント | — | 不可 | ライブラリだが Postgres が要る |
| OpenWorkflow | 0.12.0（12-06） | `workflow_runs`＋`step_attempts`＋`workflow_signals`、リプレイ | 可 | 可（`bun:sqlite` を直接読む） | 可 |

**【確認】盗む形**

- **Mastra**（<https://github.com/mastra-ai/mastra>）
  - ステップ自身に型つきの中断・再開を持たせる：`createStep({ id, inputSchema, outputSchema, suspendSchema, resumeSchema, execute })`。合成は `.then`・`.parallel`・`.branch`・`.foreach`・`.dountil`・`.dowhile`・`.map`・`.commit()`。
  - **ランと一緒に `serializedStepGraph` を保存する**。Canvas がコードを読まずにランを描ける。
  - ストリームの封筒は `{ type, runId, from, payload, index? }`。`index` はログ上の位置で、「最後に受けた `index + 1` から観測し直す」と書いてある。イベントは `workflow-start`・`workflow-step-start`・`workflow-step-output`・`workflow-step-progress`（`completedCount`・`totalCount`・`currentIndex`）・`workflow-step-result`・`workflow-step-suspended`・`workflow-step-waiting`・`workflow-step-finish`・`workflow-finish`・`workflow-canceled`・`workflow-paused`。
  - `run.timeTravel({ step, inputData, context })` は任意のステップからやり直す。**定義が変わっていたら実行前に失敗する**。
  - 注意：`.branch` は真になった条件を全部走らせる（最初の一致ではない）。`suspend()` は再開時に `execute` を頭から入り直すので、手前の処理は冪等でなければならない。
- **Vercel Workflow SDK**（<https://github.com/vercel/workflow>）
  - イベントの分類がそのまま手本になる。Run：`run_created/started/completed/failed/cancelled`。Step：`step_created/started/completed/failed/retrying`。Hook：`hook_created/conflict/received/disposed`。Wait：`wait_created/completed`。どれも `correlationId` を持ち、実体（run・step・hook・wait）はログから作る。
  - 決まった値のフックトークン（`createHook({ token: 'order:123' })`）と、衝突の検出（`hook_conflict`）。
  - 注意：`"use workflow"` はコンパイラ変換と HTTP の自己呼び出しキューを伴う。命令的なコードの中に流れが隠れるので、Canvas に出す位相が取れない【推論】。「リプレイはログ全体を読む」ので数千イベントを超えたら子ワークフローに割れ、と公式が書いている。
- **Inngest**（<https://www.inngest.com/docs>）
  - **発行の 2 段**：`step.realtime.publish`（耐久・メモ化、再試行で二重に出ない）と `inngest.realtime.publish`（即時、重複しうる）。
  - 待ちの 2 種類：広く待つ `step.waitForEvent(match, timeout)` と、1 つのランを名指しする `step.waitForSignal(signal, onConflict)`。
  - 注意：別サーバーが要る。realtime はサーバー側のリプレイを持たない（公式の制限ページ）。AgentKit は 2025-11 から更新が止まっている。
- **Trigger.dev**：ゲートの形がよい。`wait.createToken({ timeout: "7d", tags })` → `wait.forToken<T>(token)` → `{ ok, output }`、外からは `wait.completeToken(id, data)` か URL への POST。ストリームは `stream.read(runId, { startIndex | from: "latest" })`。
- **Restate**：外から起こす手段を 3 つに分けている（何度でも解決できて早着を溜める signal、1 回きりの awakeable、名前つきの workflow promise）。**「チャンクはジャーナルに入れず、組み上がった応答だけを 1 件入れる」**。ジャーナルの前半を引き継いで「新しいランとして再開」できる。
- **Effect**（`effect` 4.2.1）
  - `@effect/workflow` と `@effect/cluster` は本体に統合され `effect/workflow`・`effect/cluster` になった。**ただし全エクスポートが `@stability unstable`**。
  - 形：`Workflow.make(tag, { payload, success, idempotencyKey })`、`Activity.make({ name, success, execute })`、`DurableDeferred`（ゲート）、`DurableClock.sleep`、`withCompensation`。**ゲートのトークンを workflow＋executionId から導出できる**（`DurableDeferred.tokenFromExecutionId`）ので、UI 側にトークン表が要らない。
  - 単一プロセス用に `SingleRunner.layer` があり、`@effect/sql-sqlite-bun@4.2.1` もある。`bun:sqlite` で最後まで動くかは【未確認】。
  - 状態機械：`@typeonce/effect-machine` 0.48.0（2026-11-28）は実在。`@effect/experimental/Machine` は v4 に移植されなかった（「replacement: none」）。
- **LangGraph**
  - ストリームは購読側がモードを選ぶ：`values`・`updates`・`messages`・`custom`・`checkpoints`・`tasks`・`debug`・`tools`。`version="v2"` では全部が `{ type, ns, data }`。**`ns` はサブグラフの経路**（例 `["parent_node:<task_id>", "child_node:<task_id>"]`）。
  - タイムトラベルは書き換えではなく**分岐**：`updateState(oldConfig, values)` は元の履歴を残して `parent_config` を持つ新しい枝を作る。
  - 注意：`interrupt()` は再開時にノードを頭からやり直す。長い CLI ステップの後ろに置くと高くつく。
- **OpenWorkflow**（<https://github.com/openworkflowdev/openworkflow>）：`bun:sqlite` でプロセス内に埋め込める、主流の形をした唯一のもの。回復は `availableAt` の 1 列（リースと心拍）。注意：待っている相手がいない signal は捨てられる。0.x。
- **DBOS**：`forkWorkflow(workflowID, stepN)`（N 番目から分岐して再開）。**Absurd**：エンジンの中身が 1 つの `.sql`（「スキーマがエンジン」）。Postgres 専用。
- **Temporal**：コマンド（やろうとしたこと）とイベント（起きたこと）を分ける規律だけ盗む。

**【推論】結論：エンジンは埋め込まない**

1. どの基盤でも、描画用のストリームは二番手になっている（Mastra と LangGraph はスナップショットから導出、Inngest はサーバー側のリプレイ無し、Restate はチャンクを記録しない）。持ち主の工場では配信が主役なので、**追記のみのイベント表を正とし、ランの状態はその畳み込み**にする。
2. 「頭から再実行して済みのステップを飛ばす」型（Inngest・Vercel Workflow・Temporal・OpenWorkflow・DBOS）は、流れを命令的なコードの中に隠す。Canvas と「自在な組み替え」にはグラフがデータで要る。TypeScript の合成関数でグラフ IR を作り、それを解釈実行すれば、ユーザーのコードを再生しないので決定性の制約も消える。
3. 一番難しいのは長時間の CLI サブプロセス（リースと心拍、再起動時の再接続か停止、ゲートのせいで 40 分のステップをやり直さないこと、生出力をジャーナルの外に置くこと）で、これはどの基盤も解いてくれない。入り直し型の中断（Mastra `suspend`・LangGraph `interrupt`）はむしろ邪魔になる。**ゲートは独立のノードにする。**
4. 1 人・1 プロセス・SQLite 1 書き手なら、シャーディング・キュー・HTTP コールバック・コンテナは純粋な費用になる。

Effect を使うなら、`effect/workflow` に乗るのではなく、**自前のイベントログとグラフ解釈器の中で Effect（`Effect`・`Schema`・`Layer`・`Scope`・`Stream`）を素直に使う**のがよい。`effect/workflow` の安定を待つ理由は無い。

### 3.2 コーディング／エージェント工場系ツール

先に、ブリーフの前提を変える事実が 4 つある。

- **Factory.ai の Missions は廃止予定**。公式ドキュメントに「Factory Missions is being deprecated, and workstreams replace it」とある（<https://docs.factory.com/workstreams/overview>、再確認済み）。後継の workstreams はアプリ上で始めて操縦するもので、ファイルやコードでの定義は文書化されていない。
- **Amp は `amp review` を外し、checks（`.agents/checks/`）を非推奨にした**。自社の評価で、検査ごとのエージェントがレビューをむしろ悪くした、という理由（<https://ampcode.com/docs/review>。検索結果の抜粋での確認）。
- **Jules は終了へ**。2026-11-11 から読み取り専用、12-31 で終了（<https://jules.google/docs/changelog/>）。
- **Cursor は「Grok Build」になった**。`cursor.com/docs` は `docs.grok.com/build` へ 308 で転送される（再確認済み）。

| ツール | 現状（確認） | 定義 | 流れの制御 | 盗むもの | 反面教師 |
|---|---|---|---|---|---|
| **Machinist**（`owainlewis/machinist`） | 649★、Go、MIT、v0.6.0（12-05） | YAML `factory.yaml`＋エージェントは Markdown | **分岐・ループ・並列は設計上無い**（直線のみ） | ゲートで作業を退避して枠を空ける。マージ規則は「エージェントではなく Go のコード」 | レビュー結果をファイルの約束事で渡す。設計メモ自身が「最後のステップは信頼できる観察者になれない」（作業コピーと締め切りを共有するため）と認めている |
| **Dagu**（`dagucloud/dagu`、旧 `dagu-org`） | 4,850★、Go、**GPL-3.0**、v2.30.1（12-16） | YAML DAG | `foreach`・`parallel`、`repeat_policy{limit, on_limit}`、`router`、サブ DAG | **差し戻しつきゲート**（`push_back.rewind_to`＋JSON Schema のフォーム＋成果物）。プロバイダの `fallback` 列。DB 無し・単一バイナリ | YAML の式言語が際限なく伸びる（適合仕様が 100 本超）。GPL なので埋め込めない |
| **Kiro**（AWS） | CLI 3.12.0（12-17） | spec（Markdown）、hook（JSON）、Workflow の「recipe」（JSON／YAML、多くはモデルが生成） | 直列・ループ・並列（join 方針つき）・ゲート・wait | **モデルのターンを使わない wait ノード**（PR やスクリプトを見張る）。ループに有限の `maxIterations` を必須にする指針 | 単一ベンダーのハーネス。Workflows はオプトインでアカウント制限つき |
| **Factory.ai** | Missions は廃止予定 | 自然言語の計画 → `features.json`・`validation-contract.md` | feature ごとに worker を直列、マイルストーンの検証が通るまで直しを足す | **検証契約を計画より先に書く**（`VAL-AUTH-001` のような ID、ID ごとにツールと証拠）。feature が ID を「引き受ける」 | 公開された実行例で検証が実行時間の 37.2%、61 feature 中 21 が直し。製品が 1 年もたずに廃止 |
| **Amp** | プラグインは `@ampcode/plugin`、Bun で動く | TypeScript プラグイン | モデル主導のサブエージェント | **`tool.call` の判定の合併型**：`allow`・`reject-and-continue`・`modify`・`synthesize`・`error` | UI 呼び出し（`ctx.ui.confirm` など）がヘッドレス（`amp -x`）では例外を投げる |
| **Fusion**（`Runfusion/Fusion`） | 1,364★、TS、MIT。最後の実質コミットは 2026-10-23（停滞と推論） | GUI キャンバス → JSON の「Workflow IR」 | Split／Join、For-each、Loop、**「rework edge」だけが合法な循環** | レビュー判定の列挙 `approve / revise / rethink / unavailable` で道を決める | 機能の広げすぎ。SQLite から組み込み PostgreSQL へ移行。キャンバス・IR・直線エンジン・グラフ解釈器を全部作って止まった |
| **Rivet**（`Ironclad/rivet`） | 4,746★、MIT。2025-08 以降は依存更新のみ（保守モードと推論） | ビジュアルグラフ IDE | ループ制御・分岐・サブグラフ | リモートデバッガの語彙：`nodeStart`・`nodeFinish`・`nodeError`・`nodeExcluded`・`partialOutput`（100ms に間引き）・`userInput`・`pause`・`resume`。**ノード実行ごとの `processId`**。実行の記録と再生 | グラフを正にする道具は止まりやすい |
| **Multica**（`multica-ai/multica`） | 60,815★、Go、v0.16.1 | カンバンの issue をエージェントに割り当て | パイプライン DSL は無い | 手元の 31 種類の CLI を検出して動かすデーモン | 自身の README が「1 人で数体を並べる人にはたぶん不要」。ライセンスに商用の条件つき |
| **Pontia**（`anthod0/pontia`） | 21★、Rust、v0.12.5 | ダッシュボードのボット | 【未確認】 | 動いている CLI セッションの引き継ぎ | クラウドのダッシュボードに依存 |
| **Jaade**（`jaadehq/jaade-public`） | 14★、クローズドな macOS IDE | — | 手動の並列セッション | セッションをグラフの時系列で見せる | パイプラインは無い |

**大手ベンダーの「自前オーケストレーション」と、サブスクでのヘッドレス利用**

- **Claude Code**（<https://code.claude.com/docs/en/workflows>・`/headless`）
  - 動的ワークフロー：JavaScript のスクリプトで `agent()`・`pipeline()`・`parallel()`・`phase()`。既定で同時 16 体、1 ランで `agent()` 1,000 回まで。**再開を決定的にするため `Date.now()` と `Math.random()` は例外を投げる**。途中で人の入力は取れない。
  - ヘッドレス：`--output-format stream-json` が `system/init`・`assistant`・`user`・`result`・`stream_event`・`system/api_retry` などを出す。入れ子は `parent_tool_use_id`。`--json-schema` で `structured_output`、`--max-budget-usd` で上限。
  - 方針（2026-10-30 付のサポート記事）：「Agent SDK、`claude -p`、サードパーティアプリの利用は引き続きサブスクの枠から引かれる」。予定されていた分離は保留。法務ページは、本人が**改変していない Claude Code バイナリに自分のサブスクでサインインすること**は妨げない、と書いている。一方で枠は「通常の個人利用」を前提とし、執行は予告なし。
  - **注意**：`--bare` はサブスクのログインを無視し、「将来 `-p` の既定になる」と書かれている。`-p` 配下のワークフローは利用枠で止まらず失敗する。
- **Codex**：`codex exec --json` は `thread.started`・`turn.started`・`turn.completed`・`turn.failed`・`item.*`・`error`。`codex app-server` は JSON-RPC（`thread/start|resume|fork`、`turn/start|steer|interrupt`、通知 `item/started`・`item/agentMessage/delta`・`item/completed`）。ヘルプセンターは「対応するオープンソースのツールは全 ChatGPT ユーザーが引き続き使える」と書く（<https://help.openai.com/en/articles/20001542>）。
- **OpenAI Symphony**（`openai/symphony`、28.5k★、Apache-2.0、`SPEC.md`＋Elixir の参照実装。最終 push は 2026-09-15）：`WORKFLOW.md`（YAML frontmatter＋プロンプト）。既定は同時 10 体・`max_turns` 20・`stall_timeout_ms` 300000。**「承認の要求でランを無期限に止めてはならない」**。
- **Antigravity**：`agy -p --output-format stream-json` は `init`・`step_update`（`step_index`・`state`・`step_type`・`text_delta`・`tool_info`・`subagent_info`）・`result`。**得られない承認はソフト拒否になり、それでも終了コードは 0**。
- **Devin**：`devin acp` と `--export`（ATIF 形式）がある。print モードの stream-json は文書化されていない。
- **GitHub**：`gh aw`（agentic workflows）は Markdown＋frontmatter を `.lock.yml` にコンパイルする。**エージェントは読み取り専用で、書き込みは宣言した `safe-outputs` だけを通る**。
- 各 CLI の実際の起動引数は Machinist のソース（`internal/harness/*.go`）に検証済みの形がある。

**【推論】この節の教訓**

1. ベンダーはオーケストレーションの層をすぐ消す（Missions、`amp review`、Jules、Cursor の改名）。ベンダー固有のものはアダプタの中に閉じ、パイプラインの意味は自分で持つ。
2. サブスクでのヘッドレス利用は「許されている」のではなく「いまは止められていない」。起動のたびに認証の経路を明示し、ベンダーごとに使用量を測り、API キーの予備の道を残す。
3. レビュー役を増やすと品質が下がることがある（Amp）。検証は時間の 3〜4 割を食う（Factory）。合議を既定にする前に、自分のデータで単独レビューと比べる。
4. **終了コード 0 は成功ではない**（Factory・Antigravity・Codex・Claude のすべてが文書でそう書いている）。AI ステップの後ろには必ず決定的な事後条件の検査を置く。
5. パイプラインの中の最後のステップは、信頼できる審判になれない（Machinist）。審判と採点は、読み取り専用のスナップショットに対して別枠で走らせる。

### 3.3 ブリーフに無かった新規競合（2026 年後半に出た・伸びたもの）

実在・スター・最終 push・ライセンスは `gh api` で再確認した。

**深掘りした 8 件**

1. **zeroshot**（`the-open-engine/zeroshot`、2,404★、MIT、Rust、v18.3.2）— **持ち主の構想に一番近い既存物**。
   - README：「ローカルの実行は既存の CLI ログインとサブスクを使う。zeroshot のアカウントもテレメトリも無い」。Claude Code・Codex・Copilot CLI・Pi・Antigravity・OpenCode を動かす。
   - 定義は型つきの JSON グラフ（`openengine.graph.full/v1`）。ノードは `step`・`verifier`・`seq`・`choice`・`par`・`loop`・`map`・`succeed`・`fail`。
   - **グラフと実行計画を分ける**：パイプラインは「reviewer」と言い、別ファイルが「それは claude」「それは codex」と束ねる。
   - `par` の合流は `all | any | quorum{count} | first{when}`。`loop` は `maxIterations` 必須。人の承認は `verifier` の一種で既定の期限 7 日、**`par` と `map` の下では拒否される**。
   - ワーカーの失敗は閉じた列挙：`timeout | crash | malformed | refusal`（`refusal` の理由に `authentication_required`・`model_unavailable`）。
   - `--validate-only` が、型・束縛・届かない枝・ループ上限を「どのエージェントも始まる前に」検査する。
   - 「レビュアーは新しいコンテキストで動き、宣言した列挙の判定を返す。次のノードは決定的な reducer が選ぶので、エージェントは口でゲートを抜けられない」。
   - SQLite の台帳、NDJSON の耐久ストリーム、UI にシークつきのリプレイ。
   - 反面教師：JSON が冗長すぎて「エージェントに書かせろ」と言っている（＝原稿ではなくコンパイル先）。メジャー版が 18。合流の意味論の説明が数ページ。ReviewBench（219 PR で F1 70.7%）は単一系統との比較も費用も出していない。
2. **Smithers 1.0**（`smithersai/smithers`、469★、MIT、TS。`@smthrs/*@1.0.0-rc.23`、**Effect 4.1.1＋SQLite**）— スタックが同じ。
   - **実行前に計画を出す**：`Flow.make` を不活性な代役の上で 1 回実行し、`--plan` がステップグラフを印字する（DB を開く前、トークンを使う前）。
   - **内容アドレスのステップ ID**：ステップが `idempotencyKey`・ハッシュ化した `fileBoundary`・`implementationVersion` を宣言し、下流のキーは上流の出力バイト列をハッシュする。ステップを足しても、上流が同じバイト列を返せば残りは再利用される。位置で照合するリプレイではなくビルドシステム式のキャッシュで、「組み替え自在」に要るのはこちら。
   - 反面教師：作り直しのあとまだ RC。周辺が広がりすぎ（独自 DSL、Zig の PTY 多重化、VCS ハブ）。`claude-p` は対話版の Claude Code を PTY 越しに動かす【推論：公式の `claude -p` を使うほうが方針上も安定面でも安全】。
3. **Fabro**（`fabro-sh/fabro`、2,010★、MIT、Rust）— **イベント設計の文書が今回一番よかった**（`docs/internal/events-strategy.md`、引用は再確認済み）。
   - ランは 2 本の追記ログ（エンジンの記録と、`interview.answered`・`artifact.collected`・`pull_request.created` などの基盤の記録）。投影器が両方を畳んで 1 本のカーソルを振る：`RunStreamItem {run_id, stream_seq, kind, id, recorded_at, item}`、`GET /runs/{id}/events?after=<stream_seq>`。
   - 規則 3 つ：「再接続のあとも見えるべきものは、ログ行ではなく記録でなければならない」「`stream_seq` は、その記録を消費した投影と同じトランザクションで振る」「ワーカーは、追記に失敗した記録の先へ進めない」。
   - 公開の封筒：`{id, ts, run_id, event, session_id, parent_session_id, node_id, node_label, properties}`。名前は `stage.started`・`agent.tool.started`・`edge.selected`・`checkpoint.completed`。
   - 反面教師：API キー前提と読める【推論】。隔離は Daytona 前提で、その Daytona の公開リポは 2026-06 に保守終了。安定版が夜間版より半年遅れ。
4. **StrongDM Attractor**（`strongdm/attractor`、1,378★、仕様のみ、最終 push 2026-03-17）— 多くの派生の元。
   - Graphviz DOT のノード形で処理を選ぶ（`box`＝LLM、`hexagon`＝人、`diamond`＝条件、`parallelogram`＝ツール）。
   - **全ノードが同じ形の結果を返し、道を決めるのはエンジンだけ**：`{"outcome":"success|retry|fail|partial_success","preferred_label":"","suggested_next_ids":[],"context_updates":{}}`。辺の選び方は決定的な 5 段。
   - 人のゲートの選択肢は**出ていく辺のラベルから作る**（`[A] Approve`）。時間切れの既定は `human.default_choice`。
   - `goal_gate=true` のノードが成功していないと出口に行けない。
   - 反面教師：イベントに連番も封筒も無く、リプレイと途中参加が未定義。`auto_status=true` は「何も書かなかった」を黙って成功にする。代表的な実装 Kilroy は 2026-04 から止まっている。
5. **Sandcastle**（`mattpocock/sandcastle`、9,575★、MIT、TS、v0.20.0）— 一番薄い「ステップ」。
   - エージェント提供者（Claude Code・Codex・Copilot・Cursor・OpenCode・Pi）とサンドボックス提供者（bwrap・seatbelt・docker・podman・e2b ほか）が直交する 2 軸。ブランチ戦略（`head | merge-to-head | branch`）とサンドボックス種別の対応表を持ち、隔離型は `head` を拒否する。
   - 反面教師（issue）：#488 余分な `OPENAI_KEY` があるだけで Codex が API 課金に切り替わり落ちる。#854 バインドマウントの worktree が git のメタデータを壊す。#849 並行する worktree が互いを消す。#745 サンドボックス内の `pnpm install` がホストの `node_modules` を Linux のバイナリで壊す。
6. **AgentRail Software Factory**（`agentrail-co/software-factory`、103★、Apache-2.0、TS、**Bun＋SQLite**、v0.2.1）— ゲートと承認の方針スキーマが一番整っている。
   - 「エージェントが提案 → オフラインの決定的ゲートが検証 → 人がその計画かコミットを承認 → 隔離された実行役が適用 → 台帳が記録」。PR は `--network=none` の新しいコンテナで、**信頼できる基点コミットのゲート方針で**再検査する（変更が自分の検査を弱められない）。
   - ゲートの強さは 3 段（`hard_mandatory` ほか）で、**LLM の審査は `advisory` 止まり**。承認は型つきの成果物と**正確なコミット SHA に結びつく**（`binds_to: [change, evidence]`）。決定は `approve / request_changes / edit / reject`。催促・昇格・失効の時間。
   - **自律度は稼ぐもの**：`approve → shadow → auto`、昇格条件は `min_runs: 30, human_agreement: ">=0.95", reverts_14d: 0`、降格は `revert`・`incident`。
   - 反面教師：サンドボックスが持つのは工場のモデルプロキシ用トークンだけ、という API キー前提の設計。公式 CLI のサブスク OAuth はこの形で前に立てられない。
7. **ralph-orchestrator**（`mikeyobrien/ralph-orchestrator`、3,232★、MIT、Rust、v2.13.0。`agy` に対応）— イベントで道を決める「帽子」。
   - `required_events`：完了には約束の文字列だけでなく証拠のイベントが要る。
   - **反面教師（プリセットに自分で書いてある）**：「2 回の実走で、Codex の批評役はレビューをしたのに `ralph emit` を実行せずに終わった反復が 4 回あり、そのたびに作り直しとレビューが 1 周余計にかかった」。#414：レビュー役が既定で作業メモを共有し、汚染される。#430：完了時に既存の git stash を全部消す。
8. **OpenAI Symphony**（3.2 参照）：盗むのは、起動前の安全不変条件（`cwd == workspace_path`、作業場所がルートの下、キーを `[A-Za-z0-9._-]` に正規化）と、ランナーのイベント列挙（`turn_input_required`・`approval_auto_approved`・`unsupported_tool_call`・`malformed`）。

**軽く見た 13 件（盗む点だけ）**

| 対象 | 現状 | 盗む点／教訓 |
|---|---|---|
| Gas Town／Gas City／beads（`gastownhall/*`） | gastown 19,142★（open issue 553）、gascity v1.5.3 | 盗む：担当の取得・リース・心拍（「心拍が失敗したら担当は取り上げられた。すぐ手を止めろ」）。教訓：**手順を文章で書いた制御はモデル更新で壊れた**（Yegge 本人の談、Simon Willison 2026-08-04 の引用：「Opus 4.7 でばらばらになった」「結局それ自身を作るのにしか使わなかった」） |
| `nicolasmelo1/software-factory`（50★、Rust） | 小さいが発想が鋭い | **検査そのものをミューテーションテストする**：どの規則にも「それに違反する最小のリポジトリ」を用意し、検査が本当に落ちることを先に確かめる。`POLICY_ONLY_TIGHTENS`（方針は締める方向の変更だけ黙って通る）、設定のハッシュ固定 |
| DUBS dark-factory（30★） | Copilot CLI のスキル | **封印テスト**：コードの前に受け入れテストを書き、リポの外に置き、実装役には失敗メッセージだけ見せる。自己事後分析：テストとコードを同じ系統のモデルが書いたら「score 0% のままバグが緑で出た」 |
| DoorDash Agentic Orchestrator（145★、Go） | v0.163.0 | 「品質ゲートは差分が高くつく前に」：実装の前に計画の検証を走らせる。曳光弾の段を TDD の前に置く |
| **Andon**（`mitaku/andon`、232★、Go、日本語 README あり） | 1 人用の工場と明言 | 3 段：A はテストで自動マージ、B は**実装役と別ブランドのモデル**のレビュアー（重大度つきの指摘だけを返す）、C（工場自身の変更・戻せない変更）は持ち主へ。持ち主を呼ぶのは 5 種類の判断だけ。振り返りがスキル・テスト・規則への PR を出す |
| LoopTroop（187★） | OpenCode 専用 | 合議の手順：各自が独立に起案 → **匿名化してシャッフル** → 5 項目×0〜20 点（合計が一致しないと却下）。対称な役割なので、非対称の設計のほうが一歩先 |
| Factory Commits（`os-factory/factory-commits`、3★、草案） | ほぼ 1 実装者 | 「木が主語」：証明を git の tree ハッシュに結ぶので squash や rebase を越えて残る。`refs/notes/factory` に保存。トレーラー `Factory-Run:`・`Factory-Agent:` |
| GitHub Agentic Workflows（`gh-aw`、5,853★） | v1.4.8 | **safe outputs**：エージェントのジョブは書き込み権限ゼロで、構造化した「依頼」を出すだけ。別の権限つきジョブが、種類ごとの上限（`add-comment: {max: 3}`）と脅威検査のあとで実行する |
| Tencent LoopForge（6,880★、Go） | v0.4.5 | 選んだステップへの差し戻し、任意ノードからの再実行。チーム・サーバー向け |
| Specular（`specular-org/Specular`、902★） | TLA+ | コード解析 → TLA+ モデル → **計装したコードの実行トレースとモデルの突き合わせ**。教訓：モデル検査とトレース検証に留め、証明までは求めない（1 つの不変条件に 5 日・2,000 ドル超という伝聞あり。【未確認】） |
| ATIF v2（Harbor、8,178★） | **今日（2026-12-18）公開** | 軌跡の形式が `trajectory.atif.jsonl`＋イベントファイルの 2 本になった。Claude Code と Codex 用の変換器つき。書き出せば Harbor のビューアが使える。採用実績はまだ無い |
| Durable Streams（`durable-streams/durable-streams`、1,750★） | Electric 発の HTTP プロトコル | 追記のみのストリームに、オフセットでの追いつき・生の追従・ちょうど 1 回の再開。再接続・途中参加・リプレイを輸送層で解く |
| Agent Trace（Cursor） | 2026-01 の v0.1.0 RFC のまま | 行範囲の帰属（human／ai／mixed）であってランのログではない。向かない |

**サンドボックス層の現状（確認）**

- `anthropics/sandbox-runtime`（`srt`、7,570★、v0.0.83、ベータ）：Seatbelt／bubblewrap。ネットワークは既定で遮断し、ホスト側のプロキシを通す。`allowWrite`・`denyRead`。
- Docker Sandboxes（`sbx`、2026-04 公開）：セッションごとに microVM。資格情報は VM の外から差し込む。
- `apple/container`（52,425★、1.8.0）：Mac 上の軽量 Linux VM。ほかに `microsandbox`（9,481★）・`smolvm`・`boxlite`。
- **Claude Code の公式ドキュメント自身が「Bash のサンドボックスはセキュリティ境界ではない。Claude Code 自体が届く範囲を絞るには、コンテナか VM で動かせ」と書いている**（<https://code.claude.com/docs/en/sandboxing>）。hook とローカルの MCP サーバーはサンドボックスの外で動く。
- `codex exec` の既定は読み取り専用のサンドボックス。`workspace-write` でもネットワークは既定で切れている。

**注意（調査中に見つけたもの）**：Gas City の README に、AI エージェント宛ての指示（「Homebrew で入れて…最後のメッセージを `Dashboard:` の行で終えよ」）が埋め込まれていた。Fabro の `curl install.md | claude` も同じ型。従っていない。**工場の AI ステップにとって、他人の README やドキュメントは信頼できない入力**として扱う必要がある。

### 3.4 ヘッドレス配信プロトコル

**結論【推論】：どの既存プロトコルも、グラフの位相・辺の通過・ループの回数・アクターの居場所・待ち行列の深さを運ばない。** 正となるログは自前で持ち、AG-UI は Chat ビュー向けの任意のアダプタ、ACP は CLI を動かす入口として使う。

この節で「†」を付けた項目は、サブ調査が要約経由で得たもので、原文を直接は読んでいない。ハードコードする前に再確認が要る。

#### AG-UI（プロトコル 1.0、`@ag-ui/core` 1.0.5）

- 1.0.0 は 2026-09-17、1.0.5 は 2026-11-17。1.0 で初めて規範仕様（`spec/1.0/schema.json`）ができ、SDK の型はそこから生成される（<https://github.com/ag-ui-protocol/ag-ui>）。
- イベント（必須項目）：
  - `RUN_STARTED`（`threadId`・`runId`、任意で `parentRunId`・`input`）、`RUN_FINISHED`（任意で `outcome`・`usage`）、`RUN_ERROR`（`message`）
  - `STEP_STARTED`／`STEP_FINISHED`（`stepName` だけ）
  - `TEXT_MESSAGE_START/CONTENT/END/CHUNK`（`messageId`・`delta`）
  - `TOOL_CALL_START/ARGS/END/CHUNK/RESULT`（`toolCallId`・`toolCallName`）
  - `STATE_SNAPSHOT`、`STATE_DELTA`（RFC 6902 の JSON Patch）、`MESSAGES_SNAPSHOT`
  - `ACTIVITY_SNAPSHOT`／`ACTIVITY_DELTA`（`messageId`・`activityType`・`content`）
  - `REASONING_*`（0.x の `THINKING_*` は廃止）
  - `SUBAGENT_STARTED/FINISHED/ERROR`（`subagentRunId`・`name`、任意で `parentSubagentRunId`・`parentToolCallId`）
  - `RAW`、`CUSTOM`（`name`・`value`）
- 人の承認：`RUN_FINISHED.outcome = {type: "interrupt", interrupts: [...]}`。`Interrupt` は `{id, reason, message?, toolCallId?, responseSchema?, expiresAt?}`。**interrupt はランを終わらせる**。クライアントは同じスレッドで新しいランを始め、`resume: [{interruptId, status: "resolved"|"cancelled", payload?}]` を渡す。再開は冪等でなければならない。
- 直列化：追記のみのログ。`compactEvents()` がテキストやツールの列を `MESSAGES_SNAPSHOT` に、`STATE_DELTA` の列を 1 つの `STATE_SNAPSHOT` に畳む。`parentRunId` で git 風の分岐とタイムトラベル。
- **SSE の規定に「この束ね方にストリームの再開は無い。SSE の `Last-Event-ID` は使わない」と明記されている**（`docs/spec/1.0/basic/transports/http-sse.mdx`）。連番も無い。
- ステップは `stepName` でしか照合しない。**同じ名前のステップは、開いている間もう一度開けない**。つまりループの周回も、同名ノードの並列も表せない。
- 生成 UI の仕様ではない、と自分で書いている（A2UI・Open-JSON-UI・MCP-UI が上に乗る）。

#### ACP（Agent Client Protocol、スキーマ v1.39.0。v2 は 2.0.0-beta.8、どちらも 2026-12-16）

- stdio 上の JSON-RPC 2.0（<https://github.com/agentclientprotocol/agent-client-protocol>）。
- `session/update` の種類（`update.sessionUpdate` で判別）：`user_message_chunk`・`agent_message_chunk`・`agent_thought_chunk`・`tool_call`・`tool_call_update`・`plan`（`entries[{content, priority, status}]`）・`usage_update`（`used`・`size`・`cost?`）・`notice`（履歴に入らない）・`compaction_update`・`subagent_update`（子の `sessionId`、`state: running|idle|requires_action|unknown`）ほか。
- 列挙：`ToolKind` は `read`・`edit`・`delete`・`move`・`search`・`execute`・`think`・`fetch`・`switch_mode`・`other`。`ToolCallStatus` は `pending`・`in_progress`・`completed`・`failed`。`StopReason` は `end_turn`・`max_tokens`・`max_turn_requests`・`refusal`・`cancelled`。ツール呼び出しは `locations[{path, line?}]` を持てる。
- 承認：`session/request_permission {sessionId, toolCall, options: [{optionId, name, kind}]}`。`kind` は `allow_once`・`allow_always`・`reject_once`・`reject_always`。
- 再開：`session/load`（履歴を `session/update` として再生）と `session/resume`（再生なし）。
- **v2（プレビュー）は意味が変わる**：`session/prompt` の応答は受領だけで、ターンの進行と終了理由は `state_update`（`running`・`idle`・`requires_action`）で届く。更新は ID での upsert。`tool_call` は消え、最初の `tool_call_update` が作る。`session/load` は消え、`session/resume` の `replayFrom` と `replay_complete` になる。
- 対応状況：Gemini CLI（`gemini --acp`）、**Antigravity（`agy acp`）**、**Devin（`devin acp`）**、Cursor、Copilot CLI、OpenCode はネイティブ。**Claude Code と Codex はアダプタ経由**（`@agentclientprotocol/claude-agent-acp` 0.118.1、`@agentclientprotocol/codex-acp` 2.16.1。どちらもプロトコルと同じ組織が保守）。
- 別物：IBM／BeeAI の「Agent Communication Protocol」は 2025-08-29 に A2A へ合流した†。
- Archon のプロバイダ契約がこの ACP の名前に寄せてあるのは 2.1 で見たとおり。

#### 各 CLI の素のストリーム

- **Claude Code**（v2.1.352†）：`claude -p --output-format stream-json --verbose`。全メッセージに `uuid`・`session_id`、入れ子は `parent_tool_use_id`。`system/init`、`assistant`、`user`、`stream_event`（要 `--include-partial-messages`）、`result`（`subtype` は `success`・`error_max_turns`・`error_during_execution`・`error_max_budget_usd` ほか。**API エラーでも `subtype: "success"` かつ `is_error: true` がありうる**）、`system/api_retry`（`error`・`usage_limit?{resets_at}`）。`result` のあとにもメッセージが来うるので、位置ではなく `type` で探す（<https://code.claude.com/docs/en/headless>）。†：`system/task_*`（`task_id`・`task_type`）、`system/session_state_changed`（`idle|running|requires_action`、要環境変数）、`rate_limit_event`。
- **Codex**（rust-v0.179.0）：`codex exec --json` は `thread.started`・`turn.started`・`turn.completed{usage}`・`turn.failed`・`item.started/updated/completed`・`error`。item の型は `agent_message`・`reasoning`・`command_execution`（`exit_code`・`status`）・`file_change`・`mcp_tool_call`・`collab_tool_call`（`spawn_agent` など、`agents_states`）・`web_search`・`todo_list` ほか（`codex-rs/exec/src/exec_events.rs`）。承認の往復は `codex app-server` だけ。
- **Antigravity**（`agy` 1.6.0†）：判別キーは `type` ではなく **`event`**。`init`・`step_update`・`result`。ヘッドレスには承認の往復が無い。承認つきで動かすなら `agy acp`。
- **Devin**（†）：`-p` はテキストだけ。構造化した口は `devin acp` だけ。

#### n8n の実行プッシュ（n8n@3.6.6）

- メッセージ（`packages/@n8n/api-types/src/push/execution.ts`）：`executionStarted`（`flattedRunData` で初期状態を渡す）、`nodeExecuteBefore`（`nodeName`・`sequenceNumber`・`data{startTime, executionIndex, source[]}`）、`nodeExecuteAfter`（`itemCountByConnectionType`）、`nodeExecuteAfterData`、`agentNodeProgress`、`executionWaiting`、`executionFinished`、`executionRecovered`。
- **辺の通過の記録は `source[]`**：`ISourceData {previousNode, previousNodeOutput?, previousNodeRun?}`。
- キャンバスの導出：実行データは `runData[nodeName]: ITaskData[]` で、**配列の添字がラン番号＝ループの周回**。辺のラベルは出力アイテム数の合計。**位相はプッシュには無く、ワークフローの JSON から取る**。
- 再接続：「サーバーは各メッセージを 1 回だけ送る」。エディタは、沈黙タイマーで軽い進捗の読み直し、終了・不明なら全体の取り直し、で自分を直す。**カーソルは無い**。
- **`sequenceNumber` は待機から再開すると 0 に戻る**。このため件数ベースの修復が要っている。

#### xyflow（`@xyflow/react` 13.1.0†）

- React Flow UI に `NodeStatusIndicator`（`initial|loading|success|error`）、`AnimatedSvgEdge`、`DataEdge` がある。フックは `updateNodeData`・`updateEdgeData`・`useNode(id)`・`useEdge(id)`。
- 実行状態つきの公式の無料サンプルは無い（Workflow Editor テンプレートは Pro）。
- 指針：ノード配列全体を購読しない。レイアウトのやり直しは位相が変わったときだけ。状態を「耐久（id・型・データ・位置）／一時（ドラッグ中）／ローカル（選択）」に分ける。

#### ほかから盗む点（†）

| 出どころ | 盗む点 |
|---|---|
| OpenAI Responses | 全イベントに密な整数 `sequence_number`、`?starting_after=<n>` で続きから。`added → delta* → done` で、**`done` が完全な最終値を運ぶ** |
| Vercel AI SDK のメッセージストリーム | `transient: true` の部品は履歴に入らない。`reset-step` で、やり直された途中の試行を無効にする |
| CloudEvents | `(source, id)` が重複排除のキー。起きた時刻と記録した時刻を分ける。`causationid`・`correlationid` |
| Durable Streams | 「追いついた」（`Stream-Up-To-Date`）と「閉じた」（`Stream-Closed`）を分ける。オフセット `-1` と `now`。書き手の冪等性（`Producer-Id`・`Producer-Epoch`・`Producer-Seq`）。オフセットでの fork |
| A2A | 購読するとまず現在の状態、続いて差分。待ちの状態（`INPUT_REQUIRED`）と終了の状態を分ける |
| OpenTelemetry GenAI | まだ「Development」。属性名（`gen_ai.usage.input_tokens` など）だけ借りる。ワークフローやタスクのスパンは無い |

#### 欠落の一覧【推論】

| 必要なもの | AG-UI 1.0 | ACP | n8n | Claude stream-json | Codex exec |
|---|---|---|---|---|---|
| グラフの位相 | 無い | 無い（`plan` は平らな ToDo） | ストリームの外 | 無い | 無い |
| ノードの状態 | 名前だけの `STEP_*` | ツールと子セッションの状態 | ある | `task_*` | `item.*` |
| 辺の通過 | 無い | 無い | **ある**（`source[]`） | 無い | 無い |
| ループの周回 | **表せない** | 無い | 暗黙（配列の添字） | 無い | 無い |
| 分岐・並列 | `SUBAGENT_*` | 子セッション | 出力だけ | `parent_tool_use_id` | `collab_tool_call` |
| 続きから読むカーソル | **無い**（明記） | v2 に `replayFrom` | 無い | 無い | 無い |
| アクターの同一性 | 呼び出しごとの ID | `sessionId` | 無い | `agent_id?` | スレッド ID |
| 居場所 | 無い | ファイル単位の `locations` | ノード名 | 無い | 無い |
| 活動の種類 | 開いた文字列 | **`ToolKind`（一番よい列挙）** | ノード型 | ツール名 | item の型 |
| 待ちの理由 | interrupt（ただしランは終了済み） | 承認待ち、v2 の `requires_action` | `waiting` | `api_retry`・`rate_limit_event` | `declined` |
| 待ち行列の深さ | 無い | 無い | 無い | 無い | 無い |

### 3.5 ゲーム風・Canvas のライブ可視化 OSS

スターと最終 push は `gh api` で再確認した。pixel-agents のタイマー定数と starnet のイベント名は、ソースで再確認した。それ以外の内部の細部はサブ調査経由。

**3 つの発見**

1. **他人の CLI を外から眺める可視化は、例外なくタイマーと推測に頼っている。** 推測が要らないのは、ループを自分で持って型つきイベントを出しているもの（starnet・n8n・Dify）だけ。
2. **「辺を通った」というイベントを出している Canvas ツールは無い。** どれもノードのイベントと「直前のノード」の項目から辺を導いている。
3. **仕掛品（work in progress）を扱うものがほとんど無い。** 作業アイテムと待ち行列の同一性を持つのは starnet と、スター 0 の kcap-factory だけ。工場ラインの絵はこれが無いと描けない。

#### pixel-agents（`pixel-agents-hq/pixel-agents`、旧 `pablodelucca/pixel-agents`、10,702★、MIT、v1.7.0）

- 構成：`core/`（契約）・`server/`（Fastify の HTTP／WS、単体の CLI）・`adapters/vscode/`・`webview-ui/`（React 19＋Canvas）。VS Code 拡張としても、`npx pixel-agents`（ローカルサーバー＋ブラウザ）としても動く。
- 入力は 2 経路：Claude Code の hook（`SessionStart`・`Stop`・`PermissionRequest`・`PreToolUse`・`PostToolUse`・`SubagentStart`・`SubagentStop` など 12 種）と、`~/.claude/projects/` の JSONL の 1 秒ごとの読み取り。
- 正規化したイベント（`core/src/provider.ts` の `AgentEvent`）：`toolStart`・`toolEnd`・`turnEnd{awaitingInput?}`・`subagentStart`・`subagentEnd`・`progress`・`permissionRequest`・`sessionStart`・`sessionEnd`。**ターン開始・思考中・ツールの成否・ツールの分類は無い**。`PostToolUse` と `PostToolUseFailure` が 1 つの `toolEnd` に潰れ、失敗が消える。
- 状態：サーバー側は `active | waiting` の 2 値だけ。描画側は `idle | walk | type`。ツールは「読む系（Read・Grep・Glob・WebFetch・WebSearch）＝読むアニメ、それ以外＝打つアニメ」の 2 分け。
- 空間：タイルの格子。席は椅子から作る。**居場所が表すのはプロジェクトと親子関係で、活動ではない**（新しいエージェントはディレクトリに対応するエリアの空席へ、サブエージェントは親の席の隣へ）。手持ち無沙汰のエージェントはランダムに歩く＝動きは飾りで、信号ではない。
- 描画との契約は AsyncAPI 3.0（`core/asyncapi.yaml`）で、型はそこから生成。途中参加は `existingAgents` のスナップショット＋ツールの再送。
- 複数プロバイダ：出荷されているのは Claude だけ。Codex・OpenCode の PR は未マージ。issue #513（2026-12-10）が「ブリッジは Claude Code のふりをするしかない」と指摘し、小さな共通形式（`SessionStart`・`ToolStart(id, kind, title)`・`ToolEnd`・`TurnEnd(awaiting_input)`・`PermissionRequest`・`SessionEnd`）を提案している。

**pixel-agents が抱えている推測の一覧**（＝元データに無い項目の一覧。イベントスキーマが明示すべきもの）

| # | 推測 | 欠けている信号 |
|---|---|---|
| 1 | hook が無いとき、免除外のツールが 7 秒続いたら「承認待ち」の吹き出し（`PERMISSION_TIMER_DELAY_MS = 7000`） | 承認待ちの開始と終了 |
| 2 | テキストだけのターンは終了記録が出ないので、5 秒の沈黙で「終わった」（`TEXT_IDLE_DELAY_MS = 5000`） | ターンの終了と理由 |
| 3 | Esc での中断は、transcript の文字列の目印でしか分からない | 中断という終了理由 |
| 4 | user レコードが本当のプロンプトか（圧縮の要約・裏タスクの通知・ローカルコマンドが紛れる） | ターンの開始 |
| 5 | 「入力待ち」と「完了」の区別（`Notification(idle_prompt)` は毎ターン約 1 分後に出るので無視） | 待ちの種類 |
| 6 | サブエージェントの ID（`SubagentStart` にツール ID が無いので合成、終了は transcript のパスで名指し） | 子の ID・親の呼び出し ID |
| 7 | チームの仲間がリードと同じ `session_id` を共有し、どのツールが誰のものか曖昧 | 全イベントにアクター ID |
| 8 | 前景か裏かの起動（`run_in_background` が省かれるので結果の文面から推測） | 起動のモード |
| 9 | 裏の起動が 10 分何も書かなければ「終わった」（`PAUSED_SPAWN_END_MS`） | 保証された終了イベント |
| 10 | `/clear`・`/resume` で終了と開始が数ミリ秒差で来るのを 2 秒の猶予で結ぶ（`SESSION_END_GRACE_MS = 2000`） | セッションの継続関係 |
| 11 | コンテキスト残量：transcript に上限が無いので、モデル名の正規表現で 20 万か 100 万かを当てる | 上限を含む使用量 |
| 12 | 接続断を、エラー文の完全一致で検出 | 失敗の種類 |
| 13 | 途中参加で「入力待ち」が 2 秒で消えて再送されなかった（issue #513） | 開いている待ちを含むスナップショット |
| 14 | 描画側が、サーバーの整形済み文字列（"Reading foo.ts"）からツール名を取り出し直す | 意味と表示文言の分離 |

#### ほかのゲーム風ビュー（盗む点があるものだけ）

| 対象（★、最終 push） | 入力 | 状態 | 居場所の決め方 | 要点 |
|---|---|---|---|---|
| **starnet**（2,095、12-09）宇宙ステーション | **自前のハーネス**が `shared/events.js`（`SCHEMA_VERSION = 1`）を出す | `agent.run.end.outcome` が型つき | 部屋＝権限で区切ったチーム、廊下＝引き渡しの通路 | **推測ゼロ**。「ハーネスが証明できない状態を、画面は主張してはならない」。**`workitem.placed{workitemId, queueId}`・`workitem.delivered`・`queue.status{queueId, depth, maxCapacity, nextAdvanceAt}`**。心拍 `agent.waiting{phase: connect\|first_byte\|streaming\|retry_backoff, sinceMs}`。`permission.prompt{promptId}`／`permission.response` |
| **pixtuoid**（620、12-17）Rust の端末オフィス | hook＋JSONL、CLI ごとの復号器 | `Idle`・`Running{item}`・`RequiresAction{reason}`、`ToolKind` | 空いた机。cwd でチームの服 | **プロバイダ非依存の列挙として一番よい**：`TurnStart/TurnEnd{turn}`、`UserActionRequest{reason, request_id}` と `UserActionResolved{by}` の対、`ParentLink` と `Dispatched` を分ける、`ProofOfLife`。**ソースごとの能力フラグ**（`exits_can_go_unseen` など＝「この入力は何を言い落とすか」の宣言） |
| vibecraft（1,474）3D | 9 つの hook＋tmux の読み取り | `idle`・`thinking`・`working`・`finished` | **ツール → 作業台**（Read → 本棚、Bash → 端末、Task → ポータル） | 承認待ちを `tmux capture-pane` の正規表現で毎秒検出＝反面教師 |
| paulrobello/claude-office（642） | 11 の hook＋ポーリング | 12 状態（`waiting_permission`・`in_elevator` など） | メインは固定のボス席、サブは番号つきの机、リポ → フロア | ツールの hook が全部 `agent_id="main"` で届く。先着順で後から結ぶ。成功を仮定 |
| age-of-agents（280）RTS | transcript＋hook | `thinking`・`working`・`awaiting-input`・`idle`・`sleeping`・`error` ほか | **ツール → 建物を、編集できる対応表で** | 対応表を描画側に置く好例 |
| agent-standup（483）ビデオ通話風 | transcript 読み取りのみ | 作業中・**名指しのエージェント待ち**・要対応・「要対応？」・停滞・完了・枠切れ | 緊急度で並べ替え | 「要対応？」は 15 秒の推測。**確信度を見せる**発想と、「誰を待っているか」 |
| Star-Office-UI（7,615） | エージェントが自分で `set_state.py` を実行 | `idle`・`writing`・`researching`・`executing` ほか | 状態 → エリア | 自己申告＋300 秒で idle に戻す＝反面教師 |
| Gas Town（19,142） | 自前のイベント＋tmux の生存確認 | `working`・`idle`・`done`・`review-needed`・`stuck`＋検出した `stalled`・`zombie` | 組み込み UI は空間なし | 5〜30 分の段階的なタイマー。端末の正規表現は誤検出で廃止 |
| **kcap-factory**（0★） | ポーリング | `KcapSession{status, workItemId}`・`KcapWorkItem{state, plan{done,total}, blockedBy[], blocks[]}` | **ライン＝プロジェクト、作業台＝issue、作業員＝セッション、ベルト上の箱＝issue と PR、品質ゲートがレビュー待ちの PR を止める** | 唯一の「仕掛品の工場」。ただしベルトの動きは飾りで、「作業中」は件数の差からの推測 |
| vibe-kanban（29,037、終了予定） | 10 種の実行系を正規化 | `ActionType`：`file_read`・`file_edit`・`command_run`・`search`・`web_fetch`・`task_create`・`ask_user_question` ほか。`ToolStatus`：`created`・`success`・`failed`・`denied`・`pending_approval{approval_id}`・`timed_out` | — | 人待ちがツールの状態として明示されている |

`ai-town`（10,933★）は仮想世界のシミュレーションで、位置はゲームの状態。仕事から導いたものではないので参考外。

#### Canvas・グラフのライブ表示が必要としているデータ

| ツール | ライブのイベント | 辺 | ループ・展開 | 人待ち | 途中参加 |
|---|---|---|---|---|---|
| Agent Flow（1,852★） | `agent_spawn`・`tool_call_start/end`・`subagent_dispatch/return`・`permission_requested`。連番なし | 描画側で作る。粒子は合成 | 無い | 5 秒のタイマーか通知 hook | 最大 5,000 件の再送。スナップショット無し |
| n8n | 3.4 参照 | `source[]` から導出 | 配列の添字 | `executionWaiting` | 開始時に種データ |
| Mastra | `workflow-step-progress{completedCount, totalCount, currentIndex}` ほか | 無い。グラフは `serializedStepGraph` | `foreach`・`parallel`・`loop` | ステップ経路で中断・再開 | `observeStream()`＋スナップショット |
| Rivet | `nodeStart`・`nodeFinish`・`nodeExcluded{reason}`・`partialOutput` | 無い。**通らなかった枝を `nodeExcluded` で明示** | `processId`、分割の添字 | `userInput` | 無い |
| **Dify** | `node_started{id, node_id, index, predecessor_node_id, iteration_id, loop_id}`・`node_retry{retry_index}`・`iteration_*`・`loop_*`・`human_input_required{form_id, actions, expiration_time}`・`workflow_paused{reasons}` | 導出。辺の状態は `unknown`・`taken`・`skipped` | 周回とループの ID＋添字 | 一時停止の理由が第一級 | 【未確認】 |

- Dify は `parallel_branch_started/finished` と `parallel_*` の項目を 1.8.0 では持っていたが、HEAD ではメタデータのキーに格下げした。描画側からは失われた。**構造の ID をメタデータに落とさない。**
- GitHub Actions は進行（`status`）と結果（`conclusion`）を分ける。Argo は再試行とグループをそれ自体ノードにする。

#### 工場ラインの見せ方の参考

- **Vizceral**（Netflix、4,099★、2023 年から保守なし）：通信量の粒子の手本。形式は `nodes`＋`connections[{source, target, metrics{normal, warning, danger}}]`。粒子は比例のサンプルで、待ち行列の概念は無い。
- 小さなシミュレータ群（RabbitMQ のメッセージ 1 件＝点 1 つ、「キューが詰まるのが見える」／WIP 上限で引き取りが止まるカンバン／失敗したステップで電車が止まる GitHub Actions の路線図）が、絵の文法を示している。
- **Factorio 風の CI・エージェント表示や、コンベアとしてのカンバンは、実物が見つからなかった。** ここは空いている。

---

## 4. 推奨ブループリント（この章はすべて【推論】＝私の設計提案）

コード例は形を示すためのもので、動作確認はしていない。型名・関数名は仮のもの。出どころを（　）に書いている。

### 4.0 設計の柱

| # | 柱 | 出どころ |
|---|---|---|
| P1 | **原稿は TypeScript、実行するのはグラフ IR、正はイベントログ。** 合成関数を 1 回空回ししてポート付きグラフ IR を作り、解釈実行する。ユーザーのコードは再生しない | cezar のポート付きグラフ、Mastra `serializedStepGraph`、Smithers の計画先出し |
| P2 | **AI・ツール・人は同じ Step 契約。** どれも「ポート＋型つき出力＋成果物＋指摘＋証拠」を返す。道を決めるのはエンジンだけ | Attractor の結果契約、zeroshot の reducer |
| P3 | **分岐は決定的な値だけ。** ポート名（終了コードの分類・構造化出力の列挙・人の選択）で決める。自然言語の条件は使わない | cezar `if`、OFS の反省 |
| P4 | **循環は必ず上限つきの `loop` を通る。** 定義時に検査する | cezar、Kiro、Fusion の rework edge |
| P5 | **役割と配役を分ける。** パイプラインは「reviewer」と書き、別の表が「それは codex」と束ねる | zeroshot、Archon パックの `models.yaml` |
| P6 | **始める前に全部検査する。** 型・配線・ループ上限・能力・認証の経路を、トークンを使う前に | Archon の能力の事前検査、zeroshot `--validate-only`、OFS §4 |
| P7 | **保存してから流す。** イベントの追記・投影の更新・連番の採番を 1 トランザクションで行い、そのあと配信する | Fabro の 3 規則 |
| P8 | **ゲートは独立のノード。** 待っている間は枠も worktree も持たない。答えは成果物とコミットに結びつく | cezar、Machinist、AgentRail |
| P9 | **書き込み（push・merge・コメント）は決定的な実行役だけ。** AI は「依頼」を出すだけ | gh-aw の safe outputs、AgentRail、Machinist |
| P10 | **エンジンに入れるのは「ラン・ノード・イベント・ゲート・成果物」だけ。** issue・PR・担当・優先度などの運用概念はレシピ側 | Archon の反省 |

### 4.1 ① カスタムパイプライン API

#### Step 契約（3 種類共通）

```ts
import { Effect, Schema, Stream } from "effect"

/** 全ステップが返す形。道を決めるのは port だけ。 */
interface StepResult<O, P extends string> {
  port: P                      // "ok" | "fail" | 宣言した名前（人の選択肢もここに来る）
  output: O                    // output スキーマで検証済み
  artifacts?: ArtifactRef[]    // html / image / url / diff / report / log / json
  findings?: Finding[]         // レビュー・検査の指摘（4.3）
  evidence?: Evidence[]        // 検査の証拠（4.3）
  usage?: Usage                // トークン・費用・枠
}

/** 全ステップの定義。 */
interface StepDef<I, O, P extends string> {
  kind: "ai" | "tool" | "gate"          // ビューと方針のための分類。エンジンの制御には使わない
  name: string                           // "review/correctness"
  version: string                        // 実装の版。キャッシュキーに入る
  input: Schema.Schema<I>
  output: Schema.Schema<O>
  ports: readonly P[]                    // 出口の一覧。全部つなぐか、終端と明示する
  needs: readonly Capability[]           // "structured-output:enforced" | "net" | "secret:STAGING" …
  workspace: "none" | "read" | "write"   // write は同じ worktree で排他（Archon の FETCH_HEAD 競合の対策）
  timeout: Duration
  idleTimeout?: Duration                 // 心拍が途絶えたら止める
  retry?: { on: readonly FailureKind[]; max: number }   // 再試行は基盤の失敗だけ
  run: (input: I) => Effect.Effect<StepResult<O, P>, StepFailure, StepEnv>
}

/** 失敗は閉じた列挙。「成果が悪い」はポートで返し、ここには入れない。 */
type FailureKind =
  | "timeout" | "idle" | "crash" | "malformed_output" | "refusal"
  | "auth_required" | "rate_limited" | "quota_exhausted" | "capability_missing" | "cancelled"
```

要点は 2 つ。**「成果が悪い」（テストが落ちた、レビューが差し戻した）は失敗ではなくポート**で返す。**「基盤が悪い」（タイムアウト、認証切れ、枠切れ、出力が壊れている）だけが失敗**で、再試行や配役の切り替えの対象になる（cezar `retryOn`、zeroshot の閉じたエラー列挙）。

#### 3 種類の作り方

```ts
// ── AI ステップ：役割で書く。どの CLI・どのモデルかは配役表が決める ──
const implement = ai({
  name: "build/implement",
  role: "builder",
  input: Schema.Struct({ task: Schema.String, plan: PlanDoc }),
  output: Schema.Struct({ summary: Schema.String, touched: Schema.Array(Schema.String) }),
  ports: ["done", "blocked"],                 // 構造化出力の列挙から決まる
  prompt: ({ task, plan }) => md`…`,
  session: "new",                             // "new" | { continue: "build/implement" } | { fork: … }
  checks: [typecheck, lint, astHygiene, unitTests],   // 先出しの機械検査（4.3）
  workspace: "write",
})

// ── ツールステップ：終了コードの意味を宣言する ──
const mutationOnDiff = tool({
  name: "check/mutation-diff",
  applies: { changed: ["src/**/*.ts"], tools: ["stryker"] },   // 当てはまらなければ not_applicable
  ports: ["pass", "fail", "not_applicable"],
  exec: ({ ranges }) => ["bunx", "stryker", "run", "--mutate", ...ranges],
  classify: (exit) => (exit === 0 ? "pass" : exit === 1 ? "fail" : { failure: "crash" }),
  parse: strykerReportToFindings,             // → findings と evidence
  workspace: "read",
  needs: [],                                  // 秘密が要るなら "secret:NAME"。AI ステップには渡せない
})

// ── 人のゲート：選択肢がそのままポートになる ──
const pickMock = gate({
  name: "design/pick-mock",
  input: Schema.Struct({ mocks: Schema.Array(ArtifactRef) }),
  ask: ({ mocks }) => ({
    title: "どのモックで進めますか",
    body: md`…`,
    options: [
      ...mocks.map((m, i) => ({ id: `mock-${i + 1}`, label: m.title, artifacts: [m] })),
      { id: "redo", label: "作り直す", form: Schema.Struct({ feedback: Schema.String }) },
    ],
    recommended: undefined,                   // AI の推奨があれば入れる。覆されたら記録する（4.3）
    bindsTo: mocks.map((m) => m.sha256),      // 何を見て答えたかを固定する
    expires: { after: "7 days", then: "hold" },   // "hold" | 既定の選択肢 | "fail"
  }),
  // ports は options の id から作られる: "mock-1" | "mock-2" | … | "redo" | "expired"
})
```

- 形式検証も同じ `tool` で載る。Quint なら `parse → typecheck → run → test → verify` を段ごとに実行し、どの段で落ちたかを証拠に残す（TAKT）。`applies` で「状態機械に触った差分だけ」に絞る。
- ゲートに HTML・画像・URL を添付する差し込み口は `ArtifactRef` だけで足りる。将来の「軽量デザインファースト」は、`par`（モックを複数案）→ `pickMock` → `implement` というレシピ 1 本になる。Canvas エディタは要らない。

#### 合成プリミティブ

| 関数 | 意味 | 出どころ |
|---|---|---|
| `seq(a, b, …)` | 既定のポート（最初のもの）で次へ | — |
| `on(step, { port: next, … })` | ポートごとの行き先 | cezar の辺 |
| `par.all([…])`・`par.any`・`par.quorum(n)`・`par.first(when)` | 並列と合流。枝は別 worktree か読み取り専用 | zeroshot、cezar `join` |
| `loop({ max, onExhausted }, body, { repeatOn })` | 上限つきの循環。使い切ったときの行き先は必須 | cezar、Kiro、Dagu `on_limit` |
| `map(items, step, { concurrency, maxItems })` | リストへの展開（上限つき） | zeroshot `map`、Archon `fan_out` |
| `sub(pipeline)` | 入れ子。イベントの経路（`path`）が 1 段深くなる | LangGraph `ns` |
| `shadow(step)` | 走るが結果は道に効かない。イベントと採点だけ残る | Archon `observes`、TAKT advisory |
| `step.as(role)` | 同じ Step を別の役割で使う | zeroshot |
| `wait.until(probe, { interval, timeout })` | モデルのターンを使わない待ち（CI、PR の状態） | Kiro の wait、cezar `github.wait-ci` |

高階のレシピ（`council`・`reviewLoop`・`designFirst`）は、これらの合成で書いた普通の関数にする。エンジンは知らない。

```ts
export const feature = define("feature", (task: Task) =>
  seq(
    council({                                        // 4.3 の非対称合議
      propose: par.all([plan.as("planner-a"), plan.as("planner-b"), plan.as("planner-c")]),
      critique: blindCritique.as("critic"),          // 案の出どころを伏せて欠陥を出す
      judge: judgePlan.as("judge"),                  // ports: adopt | revise | ask_human
    }),
    loop({ max: 3, onExhausted: askHuman },
      seq(
        implement,
        par.all([review.as("reviewer-x"), review.as("reviewer-y"), mutationOnDiff, quintCheck]),
        reconcile,                                   // 指摘の突き合わせ（決定的、4.3）
        judgeChange.as("judge"),                     // ports: ship | fix | ask_human
      ),
      { repeatOn: "fix" }),
    shadow(newSecurityScan),                         // 新しい検査はまず影で
    approveMerge,                                    // gate。方針を満たせば自動で approve（4.3）
    ship,                                            // tool。push と merge はここだけ
  ))
```

#### 配役表（グラフと実行計画を分ける）

```ts
export const cast = defineCast({
  builder:      { harness: "claude", model: "opus", effort: "high",
                  fallback: [{ harness: "codex", model: "gpt-6.2-sol" }] },   // 枠切れ・認証切れのときだけ
  "planner-a":  { harness: "claude", model: "opus" },
  "planner-b":  { harness: "codex",  model: "gpt-6.2-sol" },
  "planner-c":  { harness: "agy" },
  "reviewer-x": { harness: "codex",  model: "gpt-6.2-sol" },
  "reviewer-y": { harness: "agy" },
  critic:       { harness: "devin" },
  judge:        { harness: "claude", model: "sonnet" },
}, {
  rules: [
    differentVendor("builder", ["reviewer-x", "reviewer-y"]),   // 起動前の検査で強制する
    differentVendor("judge", ["planner-a", "planner-b", "planner-c"], { atLeast: 2 }),
  ],
})
```

配役を変えた比較（ベンチ）は、同じグラフに別の配役表を当てるだけになる（OFS の `configurations`）。

#### ハーネス契約（CLI を 1 つの型に揃える）

```ts
interface Harness {
  id: string                                   // "claude" | "codex" | "agy" | "devin"
  capabilities: {
    structuredOutput: "enforced" | "best-effort" | "none"
    resume: boolean; fork: boolean
    permissionRoundTrip: boolean               // 承認の往復ができるか
    budgetCap: boolean; costReport: boolean
    backgroundWork: "reported" | "none" | "unobserved"
  }
  preflight: Effect.Effect<AuthStatus, HarnessFailure>   // サブスクか API キーか、を必ず確かめる
  turn: (req: TurnRequest) => Stream.Stream<Chunk, HarnessFailure>
}

type Chunk =
  | { type: "session"; sessionId: string }
  | { type: "message"; id: string; text: string }                       // ブロック単位（トークン差分は別経路）
  | { type: "thought"; id: string; text: string }
  | { type: "tool_call"; toolCallId: string; kind: ToolKind; name: string; title?: string; locations?: Loc[] }
  | { type: "tool_result"; toolCallId: string; status: "completed" | "failed" | "cancelled";
      exitCode?: number; output: BlobRef; truncated?: true; refused?: true }
  | { type: "subtask"; taskId: string; status: "started" | "running" | "completed" | "failed" | "stopped";
      parentToolCallId?: string; description?: string }
  | { type: "state"; state: "running" | "requires_action" | "rate_limited"; until?: string }
  | { type: "permission_request"; id: string; toolCallId: string; options: PermissionOption[] }
  | { type: "usage"; tokens: TokenUsage; cost?: number; quota?: QuotaInfo }
  | { type: "warning"; code: string; message: string }                  // code で分岐、message は表示だけ
  | { type: "heartbeat" }
  | { type: "result"; stopReason: StopReason; structured?: unknown; isError: boolean }
  | { type: "settled" }                                                 // これでノードを終える（result ではない）

type ToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other"   // ACP
```

- 形は Archon の `ProviderChunk`、名前と `ToolKind` は ACP。生の 1 行は必ず別に保存し、正規化したイベントから `rawRef` で指す。
- ドライバは 2 系統：
  - **素のストリーム**（`claude -p --output-format stream-json`、`codex exec --json`）：無人の 1 回きりのステップ向け。予算上限・構造化出力・費用の報告が使える。
  - **ACP**（`agy acp`、`devin acp`）：Devin では唯一の構造化された口、agy では唯一の承認つきの口。Claude と Codex もアダプタ経由で使えるが、費用・予算上限・`--json-schema` などが落ちる。
- ACP は v1 で実装し、接続ごとに版を交渉する。v2 でターン終了の意味が変わるので、`settled` の判定はアダプタの中に閉じる。
- 起動前の検査で、余分な API キーの環境変数（`OPENAI_API_KEY`・`ANTHROPIC_API_KEY` など）を AI ステップの環境から消し、認証の経路を確かめる（Sandcastle #488 の対策）。`claude` の `--bare` は使わない（サブスクのログインを無視する）。

#### 計画・検査・再開・分岐

- **`factory plan <pipeline>`**：合成関数を空回ししてグラフ IR を印字する。DB も開かない（Smithers）。
- **`factory check`**（起動前の検査、TAKT `doctor`・zeroshot `--validate-only`）：
  1. ポートが全部つながっているか（つながない出口は `terminal("failed")` などと明示）。
  2. どの循環も `loop` を通るか。`onExhausted` があるか。
  3. 辺の両端のスキーマが合うか。
  4. 配役表の規則（別ベンダー）と、各ステップの `needs` をハーネスの能力が満たすか。
  5. `par`・`map` の下にゲートが無いか（置くなら `serialize: true` を明示）。
  6. `workspace: "write"` のステップが並列になっていないか。
- **ステップの同一性はキャッシュキー**：既定は `hash(name, version, 入力, worktree の tree ハッシュ, 配役)`。同じランの系統に同じキーの完了があれば `node.reused` を出して飛ばす。直しの周回で触っていない検査をやり直さない（Smithers、TAKT `sourceFingerprint`）。
- **再開**：ノード実行に `lease_until`・`pid`・`started_at` を持つ。起動時に、生きているサブプロセスには付け直し、いなければ `interrupted` にして再試行の方針に従う。AI ステップはセッション ID があれば続きから（OpenWorkflow の `availableAt`、Gas City のリース）。
- **分岐（タイムトラベル）**：`factory fork <run> --at <seq>` は、`parentRunId` と `forkSeq` を持つ新しいランを作る。元の履歴は書き換えない。グラフのハッシュが変わっていたら拒否する（LangGraph `updateState`、Mastra `timeTravel`、DBOS `forkWorkflow`）。
- **`factory simulate`**：ツールも AI も動かさず、各ノードに決めたポートを返させて歩く。組み替えたあとの検算用（cezar Simulate、Archon dry-run）。

#### ストレージ（SQLite、書き手 1 つ）

```sql
CREATE TABLE events (            -- 正。追記のみ
  seq      INTEGER PRIMARY KEY,  -- 全体の連番（ダッシュボードの多重化用）
  run_id   TEXT NOT NULL,
  run_seq  INTEGER NOT NULL,     -- ラン内の連番。密で、戻らない
  id       TEXT NOT NULL UNIQUE, -- ULID
  type     TEXT NOT NULL,
  v        INTEGER NOT NULL,
  ts       TEXT NOT NULL,
  exec_id  TEXT, node_id TEXT, actor_id TEXT,
  data     TEXT NOT NULL,        -- JSON
  UNIQUE (run_id, run_seq)
);
CREATE TABLE ephemeral (run_id TEXT, exec_id TEXT, n INTEGER, ts TEXT, data TEXT);   -- トークン差分・端末出力。保持期限つき
CREATE TABLE blobs (sha256 TEXT PRIMARY KEY, mime TEXT, bytes INTEGER, path TEXT);   -- 成果物と生出力。内容アドレス
-- 以下は投影。events と同じトランザクションで更新し、いつでも events から作り直せる
CREATE TABLE runs (…); CREATE TABLE node_execs (…); CREATE TABLE gates (…); CREATE TABLE snapshots (…);
```

`events` への追記・投影の更新・連番の採番を 1 トランザクションで行い、コミットのあとでプロセス内の購読者に「`seq` まで進んだ」とだけ知らせる。追記に失敗したステップは先へ進めない（Fabro）。

### 4.2 ② マルチビュー対応のヘッドレス配信スキーマ

#### 考え方

- **3 つのビューは、同じログの別々の畳み込み。** `Projection<S> = { init: S; apply(state: S, event: Envelope): S }` を 1 つのパッケージに置き、サーバー（スナップショットを作る）とクライアント（生で追う）が同じコードを使う。
- **2 層に分ける。** エンジンが自分で決めたこと（ラン・ノード・辺・ループ・ゲート・待ち行列・検査）は**確定**。CLI の中の様子（考えている・読んでいる・サブエージェントを出した）は**観測**。イベントに `certainty` を付け、アクターの登場時にハーネスの能力フラグを添える。描画側は「この入力元は何を言い落とすか」を知って、必要なときだけ自前の保険をかけられる（pixtuoid の能力フラグ、starnet の「証明できない状態を主張しない」）。
- **流すのは意味だけ。** 座標・色・スプライト・アニメの長さ・整形済みの状態文は流さない。

#### 封筒

```ts
interface Envelope<T extends string = string, D = unknown> {
  v: 1                      // 封筒の版
  seq: number               // ラン内の連番。密・単調・ランの寿命で 1 本。再開でも戻らない
  gseq: number              // 全ランを通した連番（ダッシュボードの多重化用）
  id: string                // ULID。重複排除のキー
  ts: string                // 起きた時刻（ISO 8601）
  recordedAt: string        // ログに書いた時刻
  runId: string
  type: T                   // "node.started" など。点区切り
  tv: number                // この type のデータの版。追加だけ許す
  certainty: "authoritative" | "observed" | "inferred"
  // ── 構造の ID はメタデータに落とさず、封筒に置く ──
  path: string[]            // 入れ子の経路。["feature", "review-loop", "review"]
  nodeId?: string           // グラフ IR のノード
  execId?: string           // ノード実行 = (nodeId, iter, attempt) ごとに一意
  iter?: number[]           // 外側から順のループ周回。[2] は 2 周目
  attempt?: number
  parId?: string; branchId?: string; itemIndex?: number
  actorId?: string
  causedBy?: number         // 原因になったイベントの seq
  data: D
  rawRef?: string           // CLI の生の 1 行への参照（blob）
}
```

一時的なもの（トークン差分・端末出力の断片・心拍）は別の型 `Ephemeral { runId, execId, actorId?, type, n, ts, data }` で、**同じ SSE に `event: ephemeral` として混ぜて流すが `seq` は持たない**。ログには入らず、リプレイにも出ない。確定した全文は必ず `*.completed`／`*.finished` が運ぶ。

#### イベントの一覧（必須項目）

**ランとグラフ**

| type | data |
|---|---|
| `run.created` | `pipeline{name, rev}`・**`graph`（下の GraphIR）**・`graphHash`・`cast`・`inputRef`・`trigger{kind, by}`・`parentRunId?`・`forkSeq?` |
| `run.started` | — |
| `run.finished` | `outcome: "succeeded"\|"failed"\|"cancelled"`・`port?`・`failure?{kind, message}`・`usage` |
| `graph.patched` | `addNodes[]`・`addEdges[]`（`map` の動的な展開） |

```ts
interface GraphIR {
  nodes: { id: string; kind: "ai" | "tool" | "gate" | "control";
           control?: "par" | "join" | "loop" | "branch" | "map" | "sub" | "start" | "end";
           name: string; label: string; role?: string; ports: string[];
           group: string[];            // 入れ子の経路。部屋・レーンの手がかり
           shadow?: true; capacity?: number }[]
  edges: { id: string; from: { node: string; port: string }; to: string; back?: true }[]   // back = ループの戻り辺
  loops: { id: string; max: number; body: string[] }[]
}
```

グラフをログの先頭に入れるので、リプレイはログだけで閉じる（n8n と xyflow は位相を別に持つ。それだと古いランを描くのに古い定義が要る）。

**ノード実行**（進行と結果を分ける）

| type | data |
|---|---|
| `node.queued` | `reason?: "slot"\|"workspace_lock"\|"harness_limit"`・`queueId` |
| `node.started` | `via?{edgeId, fromExecId, port}`（どこから来たか）・`cacheKey`・`workspaceId?` |
| `node.progress` | `done?`・`total?`・`label?` |
| `node.blocked` | `waitId`・`reason`（下）・`until?`・`waitingOn?: actorId`・`gateId?` |
| `node.unblocked` | `waitId`・`by`・`after: ms` |
| `node.retry_scheduled` | `nextAttempt`・`at`・`because: FailureKind` |
| `node.finished` | `outcome: "completed"\|"failed"\|"cancelled"\|"timed_out"\|"reused"\|"lost"`・`port?`・`failure?{kind, message}`・`durationMs`・`usage?`・`outputRef?`・`summary?` |
| `node.skipped` | `reason: "branch_not_taken"\|"not_applicable"\|"join_satisfied"\|"shadow_off"`（通らなかった枝を明示） |

待ちの理由（`reason`）は閉じた列挙：`"human"`・`"permission"`・`"rate_limit"`・`"quota"`・`"workspace_lock"`・`"retry_backoff"`・`"external"`（CI など）・`"timer"`・`"actor"`（ほかのアクター待ち）。

**辺・ループ・並列**

| type | data |
|---|---|
| `edge.traversed` | `edgeId`・`from{execId, port}`・`toNodeId`・`tokenId`・`count`（この辺の通算の通過回数） |
| `loop.iteration.started` | `loopId`・`index`・`max` |
| `loop.iteration.finished` | `loopId`・`index`・`decision: "repeat"\|"exit"\|"exhausted"`・`openFindings?` |
| `par.opened` | `parId`・`join: "all"\|"any"\|"quorum"\|"first"`・`need?`・`branches[{branchId, nodeId, tokenId}]` |
| `par.joined` | `parId`・`satisfiedBy[]`・`cancelled[]` |

`tokenId` は辺の上を流れる「荷物」。`par` で子に分かれ、`join` で戻る。ゲーム風ビューではベルトの上の箱になり、Canvas では通過のアニメの単位になる。

**アクター**（エージェント・サブエージェント・人）

| type | data |
|---|---|
| `actor.spawned` | `kind: "agent"\|"subagent"\|"human"`・`role`・`displayName`・`harness?`・`model?`・`effort?`・`sessionId?`・`parentActorId?`・`dispatchCallId?`・`mode?: "foreground"\|"background"`・`capabilities{turnBrackets, toolOutcome, subagentIds, permissionEvents, backgroundWork, usage, contextLimit}` |
| `actor.entered` | `nodeId`・`execId`（作業台に着いた。確定） |
| `actor.left` | `nodeId`・`execId` |
| `actor.activity` | `phase: "thinking"\|"responding"\|"tool"\|"waiting"\|"idle"`・`toolKind?`・`toolCallId?`・`target?{path?, line?, label?}` |
| `actor.message` | `to[]`・`gist`（アクター間の引き渡し。任意） |
| `actor.ended` | `outcome: "completed"\|"failed"\|"stopped"\|"lost"`（**必ず出す**。回復時はエンジンが `lost`・`inferred` で補う） |

**ターン・メッセージ・ツール**（Chat ビューの主食）

| type | data |
|---|---|
| `turn.started` | `turnId` |
| `turn.finished` | `turnId`・`reason: "end_turn"\|"max_tokens"\|"refusal"\|"interrupted"\|"cancelled"\|"error"` |
| `message.completed` | `messageId`・`role: "assistant"\|"user"\|"system"\|"human"`・`text`（大きければ `textRef`）・`turnId?` |
| `reasoning.completed` | `messageId`・`text` |
| `tool.started` | `toolCallId`・`kind: ToolKind`・`name`（生の名前。描画側は解釈しない）・`title?`・`target?` |
| `tool.finished` | `toolCallId`・`status: "completed"\|"failed"\|"cancelled"\|"refused"`・`exitCode?`・`outputRef?`・`truncated?`・`durationMs` |
| `usage.reported` | `tokens{input, output, cacheRead?, cacheWrite?}`・`cost?`・`context?{used, limit}`・`quota?{window, resetsAt?}` |
| `notice` | `code`・`message`・`severity`（`code` で分岐） |

一時経路：`message.delta{messageId, delta}`・`tool.output{toolCallId, chunk}`・`heartbeat{actorId, phase, sinceMs}`。

**ゲートと成果物**

| type | data |
|---|---|
| `gate.opened` | `gateId`・`waitId`・`title`・`body`・`options[{id, label, description?, intent?: "approve"\|"reject"\|"revise"\|"choice", artifacts[], form?: JSONSchema}]`・`artifacts[]`・`recommended?{optionId, by, rationaleRef}`・`bindsTo[]`（成果物の sha256、tree ハッシュ）・`expiresAt?`・`onExpire`・`policy{mode: "ask"\|"shadow"\|"auto", wouldChoose?}` |
| `gate.resolved` | `gateId`・`waitId`・`optionId`・`by: actorId`・`comment?`・`form?`・`auto: boolean`・`sawArtifacts?[]` |
| `gate.expired` | `gateId`・`then` |
| `artifact.created` | `artifactId`・`kind: "html"\|"image"\|"url"\|"diff"\|"report"\|"log"\|"json"\|"spec"`・`mime`・`title`・`uri`・`sha256?`・`bytes?`・`producedBy{execId, actorId?}`・`preview?{text?, thumb?}` |

**品質と資源**

| type | data |
|---|---|
| `check.finished` | `check`・`status`（4 値）・`enforcement`・`attempt`・`findingCount`・`evidenceRef`・`fingerprint`・`reused?` |
| `finding.reported` | `Finding`（4.3） |
| `findings.reconciled` | `agreed[]`・`solo[]`・`contested[]` |
| `verdict.rendered` | `by`・`verdict`・`basis[]` |
| `score.recorded` | `scorer`・`instrument`・`target`・`label`・`score`・`passing` |
| `overrule.recorded` | `gateId`・`recommended`・`chosen`・`by` |
| `queue.changed` | `queueId`（ノード、または `"harness:claude"`・`"workspace:…"`）・`depth`・`capacity?`・`oldestSince?` |
| `workspace.created`／`workspace.snapshot` | `workspaceId`・`branch`・`baseSha`／`treeHash` |
| `watchdog.fired`／`budget.exceeded` | `kind`・`limit`・`observed` |

#### 3 つのビューがどう描くか

| ビュー | 使うイベント | 導くもの |
|---|---|---|
| **① Chat＋承認カード** | `run.*`、`node.started/finished`（区切りの見出し）、`message.completed`、`tool.started/finished`、`gate.*`、`artifact.created`、`notice`、一時経路の `message.delta` | 吹き出し、ツールの折りたたみ行、**承認カード（選択肢・添付・推奨・期限）**、「いま誰の番か」 |
| **② Canvas** | `run.created.graph`、`graph.patched`、`node.*`、`edge.traversed`、`loop.iteration.*`、`par.*`、`gate.opened/resolved`、`queue.changed` | ノードの状態、**辺ごとの通過回数（`count`）**、ループの「2／3 周目」、通らなかった枝（`node.skipped`）、並列の合流待ち、詰まり（`queue.changed`・`node.blocked`） |
| **③ ゲーム風** | `run.created.graph`（作業台と部屋＝`group`）、`actor.*`、`edge.traversed.tokenId`（ベルトの箱）、`node.blocked`（吹き出しの理由）、`queue.changed`（行列）、`par.*`、`gate.*`（検問所）、`heartbeat` | **誰が（`actorId`・`role`・`harness`）どこで（`actor.entered`）何をしていて（`actor.activity.phase`・`toolKind`）何を待っているか（`node.blocked.reason`・`waitingOn`）**。親子（`parentActorId`）、並列（部屋に同時にいる人数）、詰まり（行列の長さと `oldestSince`） |

どのビューも、生のテキストを解析しない。`ToolKind` → アニメや作業台の対応表、`role` → 見た目、`group` → 部屋の割り当ては、**描画側の設定**として持つ（age-of-agents の編集できる対応表）。

AG-UI を話すクライアントをつなぎたくなったら、Chat の投影から変換する：`message.*` → `TEXT_MESSAGE_*`、`tool.*` → `TOOL_CALL_*`、`gate.opened` → `RUN_FINISHED{outcome: interrupt}`、残りは `CUSTOM`。Canvas とゲーム風は自前のイベントだけを読む。

#### 読み取りの口（再接続・途中参加・リプレイ）

```
GET /runs/:id/events?after=<seq>&view=<chat|canvas|world|raw>     (SSE、id: は seq)
GET /runs/:id/snapshot?view=<…>&at=<seq>                          (JSON)
GET /events?after=<gseq>                                          (全ランの要約イベント。ダッシュボード用)
POST /gates/:gateId/resolve   { optionId, comment?, form?, idempotencyKey }
```

- **再接続**：`Last-Event-ID`（＝`after`）の次から送る。`seq` は密なので、抜けは受け手が検出できる。
- **途中参加**：`after` が無ければ、まず制御フレーム `snapshot{asOfSeq, view, state}`、続いて `seq > asOfSeq` のイベント、追いついたら `caught_up{seq}`。スナップショットには**開いている待ち・開いているゲート・各アクターの現在の活動**を必ず含める（pixel-agents #513 の失敗）。
- **リプレイ**：`after=0` から読み、`ts` の差を好きな倍率で再生する。`at=<seq>` のスナップショットでシークできる（スナップショットは K 件ごとに保存し、そこから畳み直す）。一時経路は再生されないので、リプレイは軽い。
- **制御フレーム**（保存しない）：`snapshot`・`caught_up`・`truncated{firstSeq}`（古い分を省いた）・`closed`。「追いついた」と「閉じた」は別（Durable Streams）。
- **分岐**：`fork` は新しい `runId` を作り、`run.created` に `parentRunId` と `forkSeq` を持つ。ビューは親の `0..forkSeq` と子のログをつなげて描ける。
- **ゲートの回答は冪等**。同じ `idempotencyKey` の再送は同じ結果を返す。期限前に届いた回答は溜める。

#### 規則（守らないと 3 ビューのどれかが推測を始める）

1. **保存してから流す。** 追記・投影・採番を 1 トランザクションで。
2. **連番は密・単調・戻らない。**
3. **始まったものは必ず終わる。** `node.started` → `node.finished`、`actor.spawned` → `actor.ended`、`turn.started` → `turn.finished`、`tool.started` → `tool.finished`、`gate.opened` → `gate.resolved｜expired`、`node.blocked` → `node.unblocked`。落ちたときは、回復処理が `lost`・`inferred` で閉じる。
4. **進行（queued・running・blocked・retrying）と結果（completed・failed・cancelled・timed_out・skipped・reused・lost）を混ぜない。**
5. **同一性は ID で。** 名前・順番・セッションで人や実行を見分けない。全イベントに、分かる限りの `execId` と `actorId` を付ける。
6. **待ちは「開く・閉じる」の対で、理由は閉じた列挙。**
7. **ツールは分類（`ToolKind`）で流し、生の名前は不透明な添え物。**
8. **時刻と期限を流し、アニメの長さは流さない。**
9. **構造の ID（周回・並列・枝・試行）は封筒の第一級の項目。**
10. **確定と観測を混ぜない。** エージェントの自己申告を状態の源にしない。
11. **版は足すだけ。** 型の一覧は Effect の `Schema` から JSON Schema（必要なら AsyncAPI）を生成して公開する。知らない `type` は読み飛ばせること。独自の拡張は `x-` 接頭辞。
12. **適合テストを持つ。** 録ったランのログを 3 つの投影に通し、結果のスナップショットを固定する。スキーマを変えたら、古いログがまだ描けることを CI で確かめる（cezar の「古い NDJSON を永久に再生できる」という約束）。
13. **本文は参照で。** プロンプト・出力・差分は blob に置き、イベントには要約と参照だけ。秘密の伏せ字は書き込み時に行う。

#### 例：レビューのループ 2 周目で人のゲートに出るまで（抜粋）

```jsonl
{"seq":41,"type":"loop.iteration.started","path":["feature","review-loop"],"iter":[2],"data":{"loopId":"review-loop","index":2,"max":3}}
{"seq":42,"type":"edge.traversed","iter":[2],"data":{"edgeId":"e7","from":{"execId":"x18","port":"fix"},"toNodeId":"implement","tokenId":"t1","count":2}}
{"seq":43,"type":"node.started","nodeId":"implement","execId":"x19","iter":[2],"attempt":1,"data":{"via":{"edgeId":"e7","fromExecId":"x18","port":"fix"},"cacheKey":"9f2c…","workspaceId":"w1"}}
{"seq":44,"type":"actor.entered","actorId":"a-builder","execId":"x19","data":{"nodeId":"implement"}}
{"seq":45,"type":"actor.activity","certainty":"observed","actorId":"a-builder","execId":"x19","data":{"phase":"tool","toolKind":"edit","toolCallId":"c88","target":{"path":"src/gate.ts"}}}
{"seq":52,"type":"check.finished","execId":"x19","data":{"check":"test/unit","status":"pass","enforcement":"required","attempt":1,"findingCount":0,"evidenceRef":"blob:ab12…","fingerprint":"77e0…"}}
{"seq":53,"type":"node.finished","nodeId":"implement","execId":"x19","iter":[2],"data":{"outcome":"completed","port":"done","durationMs":412000}}
{"seq":54,"type":"par.opened","data":{"parId":"p3","join":"all","branches":[{"branchId":"b1","nodeId":"review@x","tokenId":"t1.1"},{"branchId":"b2","nodeId":"review@y","tokenId":"t1.2"},{"branchId":"b3","nodeId":"mutation","tokenId":"t1.3"}]}}
{"seq":71,"type":"finding.reported","actorId":"a-reviewer-y","execId":"x21","data":{"id":"F-3a91","state":"persists","severity":"major","claim":"期限切れの回答を受理してしまう","location":{"path":"src/gate.ts","lines":[88,97]},"basis":"model"}}
{"seq":74,"type":"findings.reconciled","execId":"x23","data":{"agreed":[],"solo":["F-3a91"],"contested":[]}}
{"seq":80,"type":"gate.opened","nodeId":"ask-human","execId":"x25","data":{"gateId":"g2","waitId":"wt9","title":"同じ指摘が 2 周続きました","options":[{"id":"fix-once-more","label":"もう 1 周直す","intent":"revise"},{"id":"accept","label":"このまま進める","intent":"approve"},{"id":"stop","label":"止める","intent":"reject"}],"artifacts":[{"artifactId":"ar7","kind":"diff"}],"recommended":{"optionId":"fix-once-more","by":"a-judge"},"bindsTo":["tree:5c1e…"],"expiresAt":"2026-12-25T04:00:00Z","onExpire":"hold","policy":{"mode":"ask"}}}
{"seq":81,"type":"node.blocked","execId":"x25","data":{"waitId":"wt9","reason":"human","gateId":"g2","waitingOn":"human:owner"}}
```

この 12 行だけで、Chat は承認カードを、Canvas は「ループ 2／3、戻り辺 e7 を 2 回通過、単独の指摘 1 件、ゲートで停止中」を、ゲーム風は「builder が実装台で編集 → 3 つの検査台に箱が分かれる → 検問所で人待ちの吹き出し」を描ける。

### 4.3 ③ 品質・採点・暴走防止

#### (a) 先出しの機械検査

AI の報告・レビューより前に、決定的な検査を走らせる。順番は安いものから。

```
format → lint → typecheck → AST 衛生（コメントアウトの削除など）→ 単体テスト
      → 差分ミューテーション → 形式検証（Quint／TLA+、当てはまる差分だけ）
```

```ts
type CheckStatus = "pass" | "fail" | "not_applicable" | "error"     // TAKT の 4 値
type Enforcement = "required" | "advisory" | "shadow"                // shadow は記録だけ（Archon）

interface Evidence {
  check: string                 // "hygiene/no-commented-code"
  status: CheckStatus
  enforcement: Enforcement
  attempt: number
  findings: Finding[]
  fingerprint: string           // 検査が読んだソースの指紋。変わらない間は pass を使い回す
  exitCode?: number
  logs: BlobRef
  covers: string[]              // 「機械がもう見た点」。レビュー役のプロンプトに自動で入れる
  durationMs: number
}
```

規則：

1. **`fail`（成果が悪い）は同じ実装セッションへ戻す。`error`（検査が動かなかった）は戻さない**。ランを止めるか、検査を直す（cezar `retryOn`）。
2. **`error` と `not_applicable` を `pass` と混ぜない**。必須の検査が `error` なら先へ進めない。
3. 合格した検査の `covers` を、レビュー役の入力に「これは機械が確かめた。見直さなくてよい」として入れる。文言は手で書かず、定義から作る（TAKT `covers`・`{{machine_check}}`）。
4. 新しい検査は `shadow` → `advisory` → `required` の順に上げる。
5. **検査そのものを試す**：どの検査にも「それに違反する最小の入力」を 1 つ付け、検査が本当に落ちることを CI で確かめる（`nicolasmelo1/software-factory` の `sf verify`）。方針の変更は「締める方向だけ自動で通る」。
6. 検査の方針は**基点コミットから読む**。変更が自分の検査を弱められないようにする（AgentRail）。
7. 差分ミューテーション：StrykerJS の `--incremental` は git の差分と連動しないので、`git diff` から `--mutate file:行範囲` を自分で作る。結果は「殺した／生き残り／証拠なし」の 3 つに分ける（3.3 の調査より）。

#### (b) 異種モデル合議：非対称の役割と不一致の抽出

役割は対称にしない。

| 役割 | やること | やらないこと | 配役の制約 |
|---|---|---|---|
| 提案者 ×N | 案を独立に出す | 互いの案を見ない | ベンダーを散らす |
| 批評者 | 匿名化してシャッフルした案の欠陥を、構造化して出す | 案を書かない。誰の案か知らない | 提案者と別ベンダー |
| 判定者 | 列挙の判定（`adopt`・`revise`・`ask_human`）と根拠の参照を返す | 案もコードも書かない | 提案者の過半と別ベンダー |
| 実装者 | 採用された案で実装する | — | — |
| レビュアー ×N | 差分・検査の証拠・受け入れ基準だけを読んで指摘を返す | **実装者の説明文は読まない**。新しいコンテキストで動く | 実装者と別ベンダーを最低 1 人 |
| 反証者 | 指摘を 1 つずつ潰そうとする（再現テストを書く、コードを読む） | 新しい指摘を足さない | — |
| 監査者（任意） | 空のディレクトリ＋標準入力で、拒否権だけを持つ | ツールを使わない | 実装者と別ベンダー |

指摘の型と寿命：

```ts
interface Finding {
  id: string                         // 安定 ID = hash(正規化した場所, 規則／不変条件)
  state: "new" | "persists" | "resolved"     // TAKT
  severity: "blocker" | "major" | "minor" | "note"
  claim: string                      // 何が破れているか（要求・契約・不変条件）
  location?: { path: string; lines?: [number, number] }
  evidence: string                   // 失敗する条件、再現手順、該当コード
  suggestedFix?: string
  by: ActorId
  basis: "machine" | "model"
}
```

不一致の抽出は、まず機械でやる（`reconcile` ステップ、決定的）。

1. 指摘を ID と場所の重なりで束ねる。
2. 束を 3 つに分ける：**合意**（2 人以上、または機械の指摘）、**単独**（1 人だけ）、**対立**（片方が指摘し、もう片方が同じ箇所を「問題なし」と明言）。
3. **単独と対立は多数決で捨てない**。反証者に回し、再現テストや実行で確かめる。確かめられたら合意へ、反証できたら却下（理由つきで記録）、どちらでもなければ人のゲートへ。
4. 判定者に渡すのは、束ねて反証を通したあとの一覧だけ。

これで Canvas には「合意 3・単独 2（反証中 1）・対立 1」が数字で出せ、ログには「どのモデルが単独で正しい指摘をしたか」が残る。配役を見直す材料になる。

判定の受け取り方：構造化出力を強制できるハーネスではスキーマで受ける。できないハーネスでは最後のメッセージから取り出し、**無ければ `malformed_output` の失敗**にする（催促は 1 回まで）。エージェントが「判定を出すツールを呼ぶこと」に道を預けない（ralph の Codex 批評役の失敗）。

注意：異種合議の効果は、公開されている証拠がまだ弱い（zeroshot は比較実験を出していない。Amp は検査役を増やして悪化した）。**合議を既定にする前に、自分の過去の PR で「単独レビュー」と比べる**（下の (d)）。

#### (c) 堂々巡りと暴走を止める

| 仕掛け | 中身 | 出どころ |
|---|---|---|
| ループ上限 | すべての循環に `max` と `onExhausted`（定義時に検査） | cezar、Kiro、Dagu |
| 同じ指摘の打ち切り | 同じ `Finding.id` が証拠も変わらず 2 周 `persists` したら、その周回を止めて人のゲートへ | TAKT |
| 収束の判定 | ループが閾値に達したら、**新しいセッションの第三者**が「収束・停滞・発散」を証拠の差で判定する | TAKT `loop_monitors` |
| ランの予算 | 壁時計の時間、ステップ数、ベンダーごとの枠の取り分。超えたら `budget.exceeded` で止める | Archon `budget`、Symphony |
| 心拍と無音の監視 | `heartbeat` が `idleTimeout` を超えて途絶えたら止める。ターンの上限とは別に持つ | Archon、Symphony `stall_timeout_ms` |
| `settled` で終える | 裏の作業が残っている `result` ではノードを終えない | Archon |
| 枠切れは待ち | `rate_limited`・`quota_exhausted` は失敗ではなく `node.blocked{reason, until}`。配役の `fallback` があれば切り替える | Claude `api_retry.usage_limit.resets_at`、Dagu `fallback` |
| 終了コード 0 を信じない | AI ステップの後ろに必ず決定的な事後条件（差分があるか、検査が通るか、宣言した成果物があるか） | Factory・Antigravity・Codex・Claude の各文書 |
| 承認で無期限に止まらない | ゲートには期限と、期限切れの行き先（保留・既定の選択・失敗）を必須にする | Symphony、zeroshot、OFS `onAsk` |
| 出力の上限 | ツール出力はイベントに入れず blob に置き、要約と切り詰めの印だけ流す | Archon（16,384 コードポイント） |

#### (d) 裏で走る Scorer と評価

```ts
interface ScorerDef {
  id: string
  target: { kind: "run" | "node"; match: string }       // "build/implement" など
  kind: "deterministic" | "llm"
  rubric?: string                                        // llm のときのルーブリック（Markdown）
  labels: { value: string; score: number; description: string }[]   // 合格と不合格を最低 1 つずつ
  passing: number
  sampling: number                                       // 0〜100%
  cast?: RoleBinding                                     // 作業役とは別の既定（OFS scorerDefaults）
  instrument: string                                     // hash(rubric, labels, cast)。版が混ざらない（Archon パック）
}
```

- Scorer は**ランが終わったあと**、優先度の低い別キューで走る（人の操作 ＞ 通常のラン ＞ Scorer・巡回。止まっていた分はまとめて再生しない。TAKT）。ランの結果は変えない。`score.recorded` を同じログに書く。
- **読むのは読み取り専用のスナップショット**。ランの worktree も締め切りも共有しない（Machinist の反省）。
- **決定的な Scorer を先に作る**：マージ後 24 時間の CI、7 日以内の revert、人がゲートで AI の推奨を覆したか、直しの周回数、検査の再試行回数。これが LLM の Scorer を較正する物差しになる。
- **覆しの記録を自動で作る**：`gate.resolved` の選択が `recommended` と違ったら `overrule.recorded` を出す。種類（`scope`・`wrong`・`better_fix`・`policy`・`taste`）は人が後で付ける。これが評価ケースの候補になる（Archon パックの `evals/overrules`）。
- **ベンチ**：タスクを `{prompt, successCriteria, startingRef(40 桁の SHA)}` で固定し、配役表を差し替えて同じパイプラインを回す（OFS）。実行は、`origin` をローカルの bare ミラーに向けた作業コピーで行い、本物のリポに push もコメントもできないようにする（Archon パックの `evals/README.md`）。
- **自律度は稼ぐもの**：ゲートごとに `ask → shadow → auto` の段を持つ。昇格の条件は数字で書く（例：直近 30 件で人との一致率 95% 以上、14 日以内の revert が 0）。revert や事故で自動的に `ask` へ戻す（AgentRail、Archon `land_gate`）。
- 書き出し：ランの軌跡を ATIF v2 に変換できるようにしておくと、Harbor のビューアが使える（今日公開されたばかりなので、採用は様子見でよい）。

#### (e) サンドボックスの境界

前提：公式 CLI のサブスクのトークンは、CLI が動く場所に置くしかない（プロキシで前に立てる設計は使えない）。だから「CLI のログインは AI に見える」ことを受け入れ、**守るものを絞る**。

| 層 | 誰が動くか | 持つもの | 持たないもの |
|---|---|---|---|
| L0 エンジン | 工場のプロセス（専用 UID） | SQLite、GitHub の書き込み資格情報、秘密、パイプラインのコードと方針 | — |
| L1 AI ステップ | **別 UID、できればコンテナか microVM** | その worktree（読み書き）、そのベンダーの CLI ログインだけ、許可リストつきの外向き通信 | GitHub の書き込み資格情報、SSH 鍵、ほかのベンダーのログイン、エンジンの DB、方針ファイルへの書き込み |
| L2 ツールステップ | 別 UID | 読み取り専用の worktree（書くものは明示）、名前で宣言した秘密 | 既定ではネットワーク無し |
| L3 監査・採点 | 別 UID | 読み取り専用のスナップショット | ツール、ネットワーク、worktree |
| L4 実行役（`ship`） | エンジン内の決定的なコード | 書き込み資格情報 | AI の判断。受け取るのは型つきの「依頼」だけ |

- **AI は push も merge もしない**。`ship` が、検査の証拠と承認が**同じ tree ハッシュ**に結びついていることを確かめてから実行する（gh-aw の safe outputs、AgentRail、Factory Commits の「木が主語」）。
- プロセス単位のサンドボックス（Seatbelt・bubblewrap・`srt`）は「うっかり防止」であって境界ではない（Claude Code の公式文書）。境界にするなら UID の分離かコンテナ／VM。
- worktree はステップごとに排他。バインドマウントでホストの `node_modules` や `.git` を共有しない（Sandcastle #745・#854）。枝は別 worktree。
- 起動前の不変条件：`cwd` が worktree の中か、worktree が決めたルートの下か、ラン ID が安全な文字だけか（Symphony §9.5）。
- 他人の README・issue・Web ページは信頼できない入力。AI ステップがそれを読む場合、書き込みの道が L4 にしか無いことが最後の守りになる。

### 4.4 ④ やってはいけないこと

競合の実例つき。上ほど重い。

1. **設定ファイルの DSL を育てる。** Archon の言語仕様は 355KB、TAKT の設定文書は 181KB、Dagu の適合仕様は 100 本超。変数展開・条件式・継承・上書きを足すたびに独自言語になる。TypeScript で書く。
2. **自然言語や文章の手順で道を決める。** OFS の `when`、TAKT の `rules.condition`、Gas Town の散文の手順。Gas Town はモデルの更新で壊れた。再現もリプレイもできない。
3. **エージェントの行儀に道を預ける。** `CEZ:VERDICT` や `[MELCHIOR:APPROVE]` の文字列、`ralph emit` の呼び忘れ。判定は構造化出力で受け、無ければ失敗にする。
4. **流してから保存する／保存と配信を別経路にする。** Archon のプロセス内 `EventEmitter`。n8n は「1 回だけ送る」ので、クライアントが沈黙タイマーとポーリングで自分を直している。
5. **連番を途中で戻す。** n8n の `sequenceNumber` は再開で 0 に戻る。連番は密で単調、ランの寿命で 1 本。
6. **トークン差分を耐久ログに入れる。** リプレイが重くなり、圧縮が要る。差分は一時経路、確定した全文だけをログに（Restate、OpenAI の `done`、AI SDK の `transient`）。
7. **ビューの都合をエンジンに入れる。** 座標・スプライト・色・表示文言を流さない。流すのは意味だけ。逆に、ビューに推測させない（4.2）。
8. **グラフ（GUI）を原稿にする。** Rivet は休眠、Fusion はキャンバス・IR・エンジンを全部作って止まった。キャンバスはイベントの投影。
9. **書き込み可能な作業コピーを並列で共有する。** Archon パックの `FETCH_HEAD` 競合、Sandcastle #849・#854、ralph #430（既存の stash を消す）。
10. **同じ UID・同じ資格情報で AI を動かす。** 環境変数の unset は柵であって境界ではない。
11. **同じ系統のモデルに、作ることと確かめることを両方させる。** DUBS の事後分析（score 0% で緑のまま出荷）。レビュー役に実装役の作業メモを見せるのも同じ（ralph #414）。
12. **多数決の合議。** 少数の正しい指摘が消える。単独の指摘は検証に回す。
13. **検査が動かなかったことを合格にする。** Attractor の `auto_status`、終了コード 0 の過信。4 値で分ける。
14. **AI に、機械がもう見たものを見直させる。** トークンと時間の無駄で、手戻りの元。Factory の実行例では検証が時間の 37%。
15. **パイプラインの中のステップに採点させる。** 作業コピーと締め切りを共有していて、信頼できる観察者になれない（Machinist）。
16. **巨大な 1 ファイル。** cezar の `run.ts` は 729KB。ノードの実装はエンジンの外に出す。
17. **ストアを複数持つ。** Archon は SQLite・PostgreSQL・ファイル、cezar は `runs.json`、Fusion は SQLite から PostgreSQL へ移行。1 人なら SQLite 1 つ。
18. **業務概念をエンジンに入れる。** Archon の item・ask・hold・drain・claim。エンジンは 5 つの概念だけ。
19. **段を別々のワークフローにして、イベントの束ね（bindings）でつなぐ。** 82 本の binding は誰も頭に入らない。1 本のパイプラインは 1 つの式で読めるようにする。
20. **人が読まないまま回し続ける。** HumanLayer は 3〜4 か月の軽い監督で 3〜4 万行の「複雑すぎる状態機械」になり、コードベースを畳んだ。採点と覆しの記録は、人が読むためにある。
21. **他人の製品の成り行きに乗る。** Missions は 1 年もたず廃止、`amp review` は削除、Jules は終了、Vibe Kanban は終了予定、Daytona の公開リポは保守終了、Attractor と Kilroy は春から停止。依存するのは仕様と公式 CLI だけにし、ベンダー固有のものはアダプタに閉じる。
22. **サブスクの枠を前提に並列を広げる。** 規約上は「通常の個人利用」が前提で、執行は予告なし。同時数の上限・ベンダーごとの計量・API キーの予備の道を最初から持つ。
23. **最初から全部作る。** zeroshot は意味論の説明が数ページでメジャー版が 18。まず「直列＋ループ＋ゲート＋1 本のログ＋Chat ビュー」で 1 本のレシピを通し、並列と Canvas、ゲーム風ビューはそのあと。

### 4.5 作る順番の提案

1. **イベントログと投影**（`events` 表、`run_seq`、スナップショット、`?after=` の SSE）。ここだけは最初に固める。
2. **Step 契約とハーネス 1 つ**（`claude` の素のストリーム）、`tool` ステップ、直列、`loop`。
3. **ゲートと Chat ビュー**（承認カード、成果物の添付）。ここで 1 本のレシピが端から端まで通る。
4. **先出しの機械検査**と指摘の型。
5. 2 つ目以降のハーネス（`codex` の素のストリーム、`agy`・`devin` は ACP）、配役表、`par`。
6. **合議のレシピ**と `reconcile`。同時に決定的な Scorer と覆しの記録。
7. **Canvas ビュー**（`graph.declared` と `edge.traversed` があれば、xyflow でほぼ投影だけで描ける）。
8. サンドボックスの UID 分離と `ship` の分離（自動マージを任せる前に）。
9. **ゲーム風ビュー**、LLM の Scorer、ベンチ、分岐（タイムトラベル）。

---

## 5. 付録

### 5.1 確認の深さ

| 深さ | 対象 |
|---|---|
| **私が一次ソースを直接読んだ** | Archon（`provider-contract`・`chat-contract`・`workflows/event-emitter.ts`・ドキュメントの該当節）、公式工場パック（`pack.yaml`・`models/recommended.yaml`・`evals/`）、cezar（`workflows/types.ts`・`graph.ts`・`templates.ts`・`contract/events.ts`・`runs/store.ts` の該当箇所）、TAKT（`machine-checks/*`・`session-key.ts`・`loop-detector.ts`・`docs/workflows.md`・`formal-verification.md`・`observability.md`）、Open Factory Spec（`SPEC.md`・`docs/*`）。`other-project/docs/` |
| **サブ調査が一次ソースを読み、私が抜き取りで再確認した** | 3.1〜3.5 の各リポジトリの実在・スター・最終 push・ライセンス。Fabro のイベント方針の引用 3 つ。pixel-agents のタイマー定数。starnet のイベント名。Cursor のドキュメントの転送。Factory Missions の廃止予定の文面。Symphony・Multica・Dagu の基本情報 |
| **サブ調査の報告のまま（私は再確認していない）** | 3.1〜3.5 のそれ以外の細部。特に「†」を付けた項目、各社の規約・方針の文面、issue 番号と内容、HumanLayer・Gas Town・Vibe Kanban・Daytona の経緯、Specular の費用の伝聞、ReviewBench の数字 |

### 5.2 裏が取れなかったもの

- Mastra・LangGraph（`better-sqlite3`）・Trigger.dev が Bun で動くか。
- `effect/cluster` が `bun:sqlite` で最後まで動くか（ソースに sqlite 方言の分岐があることだけ確認）。
- Dagu・Kiro Crew・Machinist のイベント名の一覧。Smithers の配信の仕組み。ralph-orchestrator の永続化の方式。
- Codex の automations と cloud、Antigravity の Agent Manager、GitHub Agent HQ の現状。OpenAI の app-server 認証の方針の全文。
- Claude Code の制御チャネル（`control_request`）の正確な形、Antigravity の ACP の `session/update` の種類。
- xyflow の Pro テンプレートの中身。AgentCraft（クローズド）の内部。
- Agent Trace のリポジトリ（`gh` で 404。サイトだけ確認）。ATIF v2 の仕様本体（Harbor の紹介ページ経由）。
- 形式検証の論文類（検索の要約のみ）。

### 5.3 調査の手順について

- 既存リポジトリの編集、git 操作、`archon-tokyo` への SSH はしていない。GitHub は `gh api` での読み取りだけ。
- 出力はこのファイル 1 つ。例外が 1 件：配信プロトコルのサブ調査が、ACP のスキーマを `jq` で読むために `/tmp/claude/acp_v1.json` を一時的に作り、削除した（削除済みであることを確認した）。
- 並行で 5 本のサブ調査を走らせ、すべて完了している。
- 調査中、Gas City の README に AI エージェント宛ての指示が埋め込まれているのを見つけた。従っていない（3.3 の注意）。

### 5.4 主な出典

**重点 4 対象**

- Archon：<https://github.com/coleam00/Archon>（`dev` ブランチ。`packages/provider-contract/src/`、`packages/chat-contract/src/run-events.ts`、`packages/workflows/src/event-emitter.ts`、`packages/docs-web/src/content/docs/reference/{architecture,provider-capabilities,workflow-language,api,database}.md`）
- 公式工場パック：<https://github.com/dynamous-community/archon-software-factory>（`.pack/pack.yaml`、`.pack/models/recommended.yaml`、`evals/README.md`、`evals/overrules/README.md`）
- cezar：<https://github.com/open-mercato/cezar>（`packages/cezar/src/workflows/{types,graph,templates,run}.ts`、`packages/contract/src/{events,workflows}.ts`、`packages/cezar/src/runs/store.ts`、`packages/cezar/src/core/ui-events.ts`、`docs/site/content/docs/04-architecture/03-workflows.mdx`）
- TAKT：<https://github.com/nrslib/takt>（`src/core/workflow/machine-checks/`、`src/core/models/machine-check-types.ts`、`src/core/workflow/session-key.ts`、`src/core/workflow/engine/loop-detector.ts`、`src/features/daemon/patrols.ts`、`docs/{workflows,formal-verification,observability,goal-management}.md`、`builtins/en/workflows/`）
- Open Factory Spec：<https://github.com/warpdotdev/open-factory-spec>（`SPEC.md`、`docs/{blueprints,scorers,benchmarks}.md`、`schemas/`）

**コードファーストの基盤**

- <https://github.com/mastra-ai/mastra>（`docs/src/content/en/docs/workflows/`、`packages/core/src/stream/types.ts`）
- <https://www.inngest.com/docs>（`/learn/how-functions-are-executed`、`/self-hosting`、`/realtime/limits`）
- <https://trigger.dev/docs/wait-for-token>、<https://trigger.dev/docs/tasks/streams>
- <https://github.com/vercel/workflow>（`docs/content/docs/v5/how-it-works/event-sourcing.mdx`、`foundations/hooks.mdx`）
- <https://docs.restate.dev/develop/ts/external-events>
- <https://github.com/Effect-TS/effect>（`packages/effect/src/workflow/`、`src/cluster/SingleRunner.ts`）
- <https://github.com/langchain-ai/langgraph>（`libs/langgraph/langgraph/types.py`）、<https://docs.langchain.com/oss/javascript/langgraph/use-time-travel>
- <https://github.com/openworkflowdev/openworkflow>

**工場系ツールとベンダー**

- <https://github.com/owainlewis/machinist>、<https://github.com/dagucloud/dagu>、<https://kiro.dev/docs/workflows/>、<https://docs.factory.com/workstreams/overview>、<https://factory.com/news/missions-architecture>、<https://ampcode.com/manual/plugin-api>、<https://github.com/Runfusion/Fusion>、<https://github.com/Ironclad/rivet>、<https://github.com/multica-ai/multica>
- <https://code.claude.com/docs/en/workflows>、<https://code.claude.com/docs/en/headless>、<https://code.claude.com/docs/en/legal-and-compliance>、<https://code.claude.com/docs/en/sandboxing>、<https://support.claude.com/en/articles/15036540>
- <https://developers.openai.com/codex/noninteractive>、<https://github.com/openai/codex>（`codex-rs/exec/src/exec_events.rs`）、<https://help.openai.com/en/articles/20001542>、<https://github.com/openai/symphony>
- <https://antigravity.google/docs/cli/headless.md>、<https://docs.devin.ai/cli/reference/commands.md>、<https://docs.github.com/en/copilot/how-tos/github-agentic-workflows/creating-github-agentic-workflows>

**新規の発掘**

- <https://github.com/the-open-engine/zeroshot>、<https://zeroshot.sh/blog/multi-harness-review/>
- <https://github.com/smithersai/smithers>、<https://github.com/fabro-sh/fabro>（`docs/internal/events-strategy.md`）、<https://github.com/strongdm/attractor>
- <https://github.com/mattpocock/sandcastle>、<https://github.com/agentrail-co/software-factory>、<https://github.com/mikeyobrien/ralph-orchestrator>
- <https://github.com/gastownhall/gascity>、<https://simonwillison.net/2026/Aug/4/steve-yegge/>
- <https://github.com/nicolasmelo1/software-factory>、<https://github.com/DUBSOpenHub/dark-factory>、<https://github.com/doordash-oss/agentic-orchestrator>、<https://github.com/mitaku/andon>
- <https://github.com/os-factory/factory-commits>、<https://github.github.com/gh-aw/reference/safe-outputs/>、<https://github.com/specular-org/Specular>
- <https://github.com/harbor-framework/harbor>、<https://github.com/durable-streams/durable-streams>、<https://github.com/anthropics/sandbox-runtime>、<https://docs.docker.com/ai/sandboxes/>
- <https://addyosmani.com/blog/software-factories/>、<https://aaif.io/blog/dex-still-thinks-long-running-coding-agents-stink>、<https://atmarkit.itmedia.co.jp/ait/articles/2610/29/news008.html>

**プロトコル**

- AG-UI：<https://github.com/ag-ui-protocol/ag-ui>（`sdks/typescript/packages/core/src/generated/types.ts`、`docs/spec/1.0/`、`docs/concepts/{interrupts,serialization,subagents}.mdx`）
- ACP：<https://github.com/agentclientprotocol/agent-client-protocol>（`schema/v1/schema.json`、`schema/v2/CHANGELOG.md`、`docs/get-started/agents.mdx`）
- n8n：<https://github.com/n8n-io/n8n>（`packages/@n8n/api-types/src/push/execution.ts`、`packages/workflow/src/interfaces.ts`）
- <https://reactflow.dev/ui>、<https://github.com/durable-streams/durable-streams/blob/main/PROTOCOL.md>、<https://github.com/cloudevents/spec>

**可視化**

- <https://github.com/pixel-agents-hq/pixel-agents>（`core/src/provider.ts`、`core/asyncapi.yaml`、`server/src/constants.ts`、`server/src/transcriptParser.ts`、issue #513）
- <https://github.com/androoAGI/starnet>（`shared/events.js`）、<https://github.com/pixtuoid/pixtuoid>、<https://github.com/patoles/agent-flow>、<https://github.com/Lougarou/kcap-factory>、<https://github.com/BloopAI/vibe-kanban>、<https://github.com/Nearcyan/vibecraft>、<https://github.com/paulrobello/claude-office>、<https://github.com/Netflix/vizceral>

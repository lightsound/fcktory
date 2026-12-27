# 自作カスタムパイプライン×ヘッドレス工場：競合調査・アーキテクチャ設計抽出レポート

- **作成日**: 2026-12-18
- **担当**: Gemini 4 Neon（独立競合調査・アーキテクチャ設計抽出）
- **対象前提**: Bun + TypeScript（Effect 志向）+ SQLite ベース／手持ち複数サブスク公式 CLI（`claude` / `codex` / `agy` / `devin`）＋外部決定論ツール統合／ヘッドレス実行＋マルチビュー（Chat / Canvas / Game UI）ストリーミング配信
- **表記ルール**: 本文では **【確認済み事実】**（2026年12月時点の一次ソース URL・ファイルパス根拠つき）と **【設計上の推論・提案】** を明確に区別して記載する。

---

## 目次

1. [カテゴリ別・競合＆参照先の全体比較表](#1-カテゴリ別競合参照先の全体比較表)
2. [重点4対象から「盗むもの」と「捨てるもの」の精密仕分け](#2-重点4対象から盗むものと捨てるものの精密仕分け)
3. [追加発掘した競合・基盤・プロトコルからの重要知見](#3-追加発掘した競合基盤プロトコルからの重要知見)
4. [OWNER の自作工場向け：具体的設計レシピ（推奨ブループリント）](#4-owner-の自作工場向け具体的設計レシピ推奨ブループリント)
   - [4.1 カスタムパイプライン API 設計（統一 `Step` 契約と合成プリミティブ）](#41-カスタムパイプライン-api-設計統一-step-契約と合成プリミティブ)
   - [4.2 マルチビュー対応ヘッドレス配信スキーマ＆リプレイ設計](#42-マルチビュー対応ヘッドレス配信スキーマリプレイ設計)
   - [4.3 品質・採点・暴走防止・サンドボックス境界の設計](#43-品質採点暴走防止サンドボックス境界の設計)
   - [4.4 絶対にやってはいけないアンチパターン（競合の屍から学ぶ教訓）](#44-絶対にやってはいけないアンチパターン競合の屍から学ぶ教訓)
5. [一次ソース・参照 URL／ローカル根拠一覧](#5-一次ソース参照-urlローカル根拠一覧)

---

## 1. カテゴリ別・競合＆参照先の全体比較表

以下は 2026年12月18日時点の GitHub リポジトリ・公式仕様・ソースコードから一次確認した比較表である（【確認済み事実】）。

### A. 直接競合（ソフトウェアファクトリ / エージェントオーケストレータ）

| 対象（2026-12 時点の版・規模） | 定義方式 | 並列 / ループ制御 | 外部ツール統合 | イベント配信方式 | 状態永続化 | 盗むべき核 | 反面教師としての弱点 |
|---|---|---|---|---|---|---|---|
| **Archon** (`coleam00/Archon` v0.19.0, 24.1k★) ＋ **Archon Software Factory** (`dynamous-community/archon-software-factory`, 36 YAML) | YAML DAG＋Pack/Bindings（`.pack/pack.yaml` 1,371行） | `depends_on`, `trigger_rule` 4種, `loop`, `loop_group`（`until_bash` 統一＋`$LOOP_PREV`）, `fan-out`, `context: fresh/shared/same/{resume}` | `bash` ノード、`output_format` JSON Schema 検証、Provider Plugin Protocol 6（`@archon/provider-contract`） | DB 書き込み → Server ポーリング（`dashboard-event-poller.ts`）→ SSE（`sse-writer.ts`） | SQLite（既定14日保持）＋ Worktree | ①`observes: true`（状態機械を汚さない観測ラン）<br>②`land_gate: shadow\|policy`＆`shadows` 検証機構<br>③Protocol 6 のリクエスト単位設定＋インメモリ資格情報<br>④Stuck 診断（`owner_lost`/`causedBy`） | ①`.pack/pack.yaml` が **82 bindings** に肥大化しイベント連鎖がスパゲッティ化<br>②単一 UID 共有・無認証 `wait:`・`PrivateTmp` 越し Unix ソケット依存による `owner_lost`<br>③決定論機械ゲート（`reject_push`等）欠如・観測の `gh auth token` フォールバック事故 |
| **cezar** (`@open-mercato/cezar` v0.22.0, 1.27k★) | YAML v1 チェーン / **v2 グラフ**（Zod 定義 20種超の型付きノード＋ポート接続） | `fork`(2〜4枝), `join`(all/any), `loop`(max), `if`(diff-lines/files/paths-changed/output/branch), `session: { continue }` | `check` ステップ（`secrets` は `check` のみ許可・AIへは禁止）, `git.*`, `github.*`, `notify.webhook` | Hono SSE（`afterSeq`/`cursor`/`history-truncated`）＋`run.graphState.taken` から xyflow ライブ描画 | ローカルファイル（`.ai/cezar/` JSON + Append-only NDJSON、`node:fs` 同期書込） | ①`review-council`（3視点 fresh 並列→Judge 統合→元実装セッション継続修正→`gate.human`）<br>②`runOverlay` の通過エッジ回数＆直交レーンルーティング<br>③`secrets` を `check` 専用に隔離する型制約 | ①**極端な巨大モノリス**（`run.ts` 729KB, `server.ts` 717KB, `engine.ts` 452KB, `store.ts` 156KB）<br>②SQLite 無しで NDJSON バイトオフセットカーソルを 39.7KB 自前実装<br>③`CEZ:VERDICT` 生文字列センチネル＆`z.looseObject` の緩いイベント型 |
| **TAKT** (`nrslib/takt`, 1.52k★) | YAML ワークフロー＋Facet（Persona/Policy/Knowledge/Instruction/OutputContract）分離 | ステップ遷移 `rules`, `parallel`, Dynamic Parallel, `arpeggio`, `team_leader`, `workflow_call`, `session_key`, `loop_monitors` | **`machine_checks`**（言語別/AST/コマンド）, `quality_gates`（`run_at: before_report`, `covers`）, **Quint+Alloy 形式仕様検証 `/verify`** | OpenTelemetry（Trace/Metrics）＋ `monitor.json` ＋ **`takt-acp`**（ACP stdio JSON-RPC） | ローカル `.takt/` YAML/JSON＋ Worktree＋レポートファイル | ①`before_report` 機械検査＋ソース指紋一致で AI 指示を `Machine Checked` 置換する重複抑制<br>②`loop_monitors`（新鮮セッション Judge による停滞/発散検知）<br>③無音巡回（Goal Patrol の優先度キュー＋人間割込即中断）<br>④`workflow doctor` 静的検証＆Quint/Alloy 統合 | ①YAML＋Facet 参照解決（64ネスト/512参照・`docs/workflows.md` 124KB）の独自 DSL 複雑化<br>②ヘッドレス配信用の型付きマルチビュー・リアルタイムイベント層が薄い（OTel/TUI 寄り） |
| **Warp Factories ＆ Open Factory Spec** (`warpdotdev/open-factory-spec` v0.2.0, 1.62k★) | 宣言的 YAML（`factory.yaml`, `runners/`, `benchmarks/`）＋ Frontmatter Markdown（`worker.md`, `scorer.md`, `automation.md`） | `blueprint` 内の `stages`＋**自然言語 `when` 遷移**（Foreman LLM 判定）＋ `gates` | `runners/<name>.yaml`（サンドボックス抽象）、MCP サーバー宣言、**`scorers/<slug>/scorer.md`**、**`benchmarks/<suite>/suite.yaml`** | Spec 自体は宣言仕様のみ（Warp ランタイム側でストリーミング実装） | Git 完結の宣言定義（ランタイム永続化は `x-*` / プラットフォーム依存） | ①JSON Schema 2020-12 厳格コア＋`x-*` 拡張プレフィックス<br>②`scorer.md`（分類ラベル 0〜1・`passingScore`・`samplingRate`・独立 judge モデル）<br>③`suite.yaml`（worker/model/harness マトリクス定量比較）<br>④パス由来 ID と安定 slug 分離 | ①**自然言語 `when` 遷移 Blueprint**：制御フローが非決定論的で静的検証・再現デバッグが困難<br>②外部決定論ツール（AST/Mutation/形式検証）がファーストクラス Step ではない |

### B. 追加発掘・隣接ソフトウェアファクトリ / ADE 群

| 対象（2026-12 時点） | 定義方式 | 並列 / ループ制御 | 外部ツール統合 | イベント配信方式 | 状態永続化 | 盗むべき核 | 反面教師としての弱点 |
|---|---|---|---|---|---|---|---|
| **Fabro** (`fabro-sh/fabro`, Rust, 3,121 files) | **Graphviz DOT**（`.fabro`）＋ TOML＋**CSS 風モデルスタイルシート** | DOT グラフエッジ＋`shape=house` 子ワークフロー＋`manager.max_cycles`＋条件分岐 | シェル・テスト・Linter・LLM-as-judge をノード形状で統一、Docker/Daytona サンドボックス | Rust API サーバーによる Durable Event Stream（SSE） | **毎ノード成功後に自動 Git チェックポイント**＋永続イベントログ | ①**グラフ構造とモデル割当の分離**（CSS 風スタイルシート）<br>②毎ステップ自動 Git チェックポイント（巻き戻し・差分監査が容易）<br>③`fidelity="summary:high"` のようなエッジ単位コンテキスト伝達制御 | DOT 構文＋独自属性（`stack.child_workflow`等）は TypeScript エコシステムの型補完・合成性に劣る |
| **Machinist** (`owainlewis/machinist` v0.6.0, Go, 649★) | YAML パイプライン（ステップ列＋`gate:`＋`trigger:`＋`on_merge:`） | ジョブ間連鎖（`trigger:` / `on_merge:`）＋複数ランナー並列 | `claude`/`codex`/`pi`/`**agy**` 公式 CLI 統合、シェルテスト強制、Docker（**gVisor**）/K8s/VM ランナー | Web ライブエージェントログ＋Spend テレメトリ | Control Plane DB（Jobs/Spending/PR コスト集計） | ①`agy` を含む公式 CLI の統一ハーネス化<br>②gVisor 選択可能なランナー分離<br>③「**マージ済み PR あたりコスト**」などファクトリ KPI 可視化 | パイプライン表現が基本線形ステップ列寄りで、高度な合議 DAG・動的ファンアウト表現力は限定的 |
| **Multica** (`multica-ai/multica` v0.16.1, Go, **60.8k★**) | 共有ボード（Kanban/Issue）＋スキル再利用 | 複数ローカル/クラウド CLI ランタイム（Antigravity/Claude/Codex）をボード上で並列割当 | BYOA（Bring Your Own Agent）＋共有 Skill | チーム共有ボードのライブ同期 | セルフホスト DB | 複数マシン上の異種 CLI（Antigravity 含む）を 1 ボードへ束ねる UX | ワークフロー内部の厳密な決定論パイプライン制御より「チーム管理・割り当て」寄り |
| **OpenAI Symphony** (`openai/symphony`, Spec + Elixir 参照実装) | `SPEC.md` 仕様＋リポ内 `WORKFLOW.md` | Issue Tracker ポーリング常駐デーモンによるタスク単位の独立並列実行 | 隔離ワークスペース＋Agent Runner（Codex 等） | Agent Runner からのログ/進捗ストリーミング | Issue Tracker をコントロールプレーン（SSoT）化＋ローカル状態 | 「個別セッション監督→上流マネジメント」の責務分離思想、仕様書駆動の軽量オーケストレータ設計 | 単一 `WORKFLOW.md` 中心で、多段マルチモデル合議・決定論ゲート合成は自前拡張が前提 |
| **Kiro Workflows** (AWS) / **Factory.ai Droid Missions** / **Amp Code** (`@ampcode/plugin`) | Kiro: YAML Recipes（`steps`/`agents`/`artifacts`）<br>Droid: Mission 分解<br>Amp: TS プラグイン API | Kiro: 順次/並列＋検証ループ<br>Droid: マイルストーン分割＋fresh worker 起動<br>Amp: `amp.createAgent` 動的サブエージェント | Kiro: MicroVM/Worktree<br>Droid: CLI/CI/ブラウザ自動操作<br>Amp: カスタムツール/イベントフック | 各社マネージド/IDE ライブストリーム | クラウド/ローカルセッション永続化 | ①Kiro の「Artifact 出力契約つきレシピ」<br>②Droid Missions の「長大タスクでコンテキスト劣化を防ぐ fresh worker 切替」<br>③Amp の TypeScript プラグインによるツール＆フック拡張性 | ベンダーロックインが強く、手持ち複数ベンダーサブスク CLI の自由な横断合成ができない |
| **Dagu** / **Rivet** / **Runfusion** / **Pontia** / **Jaade** | Dagu: YAML DAG<br>Rivet: ビジュアルグラフ/TS<br>Runfusion: Kanban+Mesh<br>Pontia: Bot/Topic<br>Jaade: macOS ADE | Dagu: 汎用 DAG/スケジュール<br>Runfusion: マルチノード Mesh 並列<br>Pontia: Bot→Helper 並列 | Dagu: 任意 CLI/コマンド<br>Runfusion/Pontia/Jaade: Claude/Codex/Pi 等 worktree 隔離 | Rivet: ノード実行ストリーム<br>Pontia: E2EE リモート通知＋非同期 Todo キュー | Dagu: ファイル/SQLite<br>Jaade: 永続トランスクリプト/Wiki | ①Pontia の「質問を非同期 Todo キューへ集約＋E2EE リモート確認」<br>②Runfusion のマルチノード Mesh 発想<br>③Dagu のゼロ依存シングルバイナリ DAG 運用性 | Dagu は AI セッション/合議特化機能なし。Jaade/Pontia は ADE/UX 寄りでカスタム決定論パイプライン基盤としては不向き |

### C. コードファースト耐久パイプライン基盤

| 対象（2026-12 時点） | 定義方式 | 並列 / ループ制御 | 外部ツール統合 | イベント配信方式 | 状態永続化 | 盗むべき核 | 反面教師としての弱点 |
|---|---|---|---|---|---|---|---|
| **Effect** (`@effect/workflow` + `effect-machine`) | TypeScript コードファースト（`Effect<A, E, R>`, `Workflow`, `Activity`, `DurableClock`, `DurableDeferred`, `Schema`） | Fiber ベース構造化並行性（`Effect.all` 並列、`Scope` 資源安全、キャンセル伝播） | 任意 TS/Bun プロセス・外部 CLI を `Activity`＋`Layer` DI で統一 | `Stream` / `PubSub` / `Queue` による型安全バックプレッシャ配信 | ジャーナル/チェックポイント（SQLite ストア差し替え可） | ①**型付きエラー `E` と依存 `R` の完全追跡**（未型付け JSON の継ぎ目を排除）<br>②`DurableDeferred`（人間 Gate 待機に最適）<br>③`Scope` による子プロセス・worktree の確実な自動後始末<br>④Schema 駆動の状態機械→静的グラフ出力 | Effect Cluster フル構成は個人工場には重厚すぎ。コア思想（`Effect` + `Schema` + `Layer` + 自前 SQLite Journal）を軽量抽出するのが最適 |
| **Mastra** (`mastra-ai/mastra`) | TS コードファースト流暢 API（`createStep` / `createWorkflow` ＋ Zod I/O） | `.then()`, `.parallel()`, `.branch()`, ループ、**`suspend` / `resume`** | 任意 TS 関数・エージェントを Zod I/O `Step` として統一 | ステップ内ストリーミング＋**`resumeStream`**（suspend 越しのストリーム再開） | ストレージ抽象（LibSQL / SQLite 等）にスナップショット保存 | ①`.then/.parallel/.branch` の極上の TS DX と Zod 静的型推論<br>②`suspend`/`resume` と `resumeStream` の一貫設計 | 独自フレームワーク結合が強く、外部サブスク CLI（`claude`/`codex`/`agy`/`devin`）のプロセス管理や worktree 隔離は自前実装が要る |
| **Vercel Workflow DevKit (WDK)** (`"use workflow"` / `"use step"`) | TS ディレクティブ（`"use workflow"` / `"use step"`） | 通常の JS `Promise.all` / `while` / `await sleep()` がそのまま耐久化 | `"use step"` で任意の副作用を自動リトライ＆メモ化 | **Durable Streams**（`getWritable()` / `run.readable`：永続ストレージ裏付け） | Append-only イベントログ＋リプレイ（Worlds 抽象：Postgres/Redis 等） | **Durable Streams の概念**：ストリームを HTTP 接続ではなく永続ログ＋Run ID に紐付け、切断・再接続で途中から無欠損復帰 | コンパイラ変換（ディレクティブ書き換え）と専用ランタイム前提が重く、Bun + SQLite 単体への持ち込みは過剰 |
| **Inngest** (`step.run` / AgentKit) / **Restate** / **Trigger.dev** | Inngest/Trigger: TS SDK<br>Restate: Rust サーバ＋TS Durable Coroutines（ジェネレータ） | 通常のコード制御＋メモ化ステップ / 並列 `Promise.all` | 任意関数・LLM 呼び出し（`step.ai`） | Trigger.dev **Realtime Streams v2**（チャンク単位再接続レジューム＋React hook） | 外部オーケストレーションサーバ（Restate Journal / Inngest / Trigger Cloud） | ①ステップ出力のメモ化によるクラッシュ復帰<br>②チャンク単位シーク可能なストリーム再接続 | 外部インフラ（別プロセス/SaaS）依存が増える。ローカル SQLite 1 ファイルで完結したい個人工場にはオーバースペック |
| **LangGraph** / **LlamaIndex Workflows** | LangGraph: StateGraph（Node+Edge+Reducer）<br>LlamaIndex: 型付き `workflowEvent<T>()` ハンドラ | 条件エッジ・サイクル・動的 Send / イベント駆動ファンアウト | ノード/ハンドラ内で任意実行 | LangGraph **`stream_mode`**（`updates`/`messages`/`custom`/`checkpoints`/`debug` の **マルチチャネル分離**） | `SqliteSaver` 等の Checkpointer（**Time Travel / 任意チェックポイントから fork/replay**） | ①`stream_mode` の用途別ストリーム分離（UI が欲しい粒度だけ購読）<br>②チェックポイント履歴からのタイムトラベル＆分岐再実行<br>③LlamaIndex の型付きイベント駆動 | LangGraph は Python ファーストの抽象（Reducer/Channel）が重く、TS/Effect 文化とは噛み合いが薄い |

### D. ヘッドレス配信プロトコル＆マルチビュー可視化参照先

| 対象（2026-12 時点） | 仕様・方式 | 強み・設計の核 | 反面教師・限界 |
|---|---|---|---|
| **AG-UI Protocol** (`ag-ui-protocol/ag-ui` 2026-12-15版, 23.0k★) | Agent ↔ Frontend 標準イベント契約（全31 `EventType`、SSE/HTTP） | ①`STATE_SNAPSHOT`＋`STATE_DELTA`（RFC 6902 JSON Patch）による途中参加・再同期の標準解<br>②`STEP_STARTED/FINISHED`＋`TOOL_CALL_*`＋`REASONING_*`＋**`SUBAGENT_STARTED/FINISHED/ERROR`**（`subagentRunId` による階層化）<br>③`ACTIVITY_SNAPSHOT/DELTA`＋`CUSTOM`＋`rawEvent` 退避 | エージェント単体〜チャット UI 寄りで、ワークフロー DAG のエッジ通過・ループ回数・人間 N 択 Artifact Gate といった「工場固有概念」は `CUSTOM` / `STATE` へ独自拡張が必要 |
| **ACP (Agent Client Protocol)** | Editor/Client ↔ Coding Agent 間の JSON-RPC 2.0（stdio） | ①`session/update` による型付き進捗通知（思考・プラン・ツール実行・権限要求）<br>②ツールの **`read` vs `mutate` 分類**と `<childSessionId>:<toolCallId>` の親子階層<br>③`devin acp`・`takt-acp`・Zed 等が採用しており、CLI 呼び出しの入力側アダプタ標準として極めて有用 | 1 対 1 のエージェントセッション用プロトコルであり、マルチステップ工場全体のオーケストレーションや複数 View ブロードキャストにはそのまま使えない |
| **Pixel Agents** (`pablodelucca/pixel-agents` v1.7.0, 10.7k★) | ピクセルオフィス型マルチエージェント可視化（VS Code 拡張＋Standalone Web） | ①**`core/asyncapi.yaml` を SSoT に型を自動生成**（`core/src/messages.ts`）<br>②ツール名をハードコードせず **`ProviderCapabilities`（`readingTools`, `subagentToolNames`）** で行動分類<br>③キャラクター状態機械（`idle`/`walk`/`type`）＋`VisitStop`（他エージェントの席へ歩いて会話/受け渡し演出！）＋`awaitingInput` 吹き出し | CLI 本体を改造しない方針ゆえ、Claude Code の JSONL トランスクリプト監視や status 文字列プレフィックス逆算（`STATUS_TO_TOOL`）という苦肉の策が残る。自作工場ならランタイム自身がセマンティック行動を直接 emit すべき |
| **xyflow (`@xyflow/react` v12) ＋ n8n / cezar 方式** | ノード・エッジ Canvas ライブ可視化 | ①静的トポロジ（`nodes`/`edges`）と実行オーバーレイ（`nodeStatus`, `edgeTraversalCount`, `loopIteration`, `costUsd`）の完全分離<br>②cezar の `routeLanes` のようなループ戻りエッジの直交レーン自動配線 | 実行エンジン側が「どのエッジ（`fromPort -> toNode`）を通過したか」を明示イベントで出さないと、ループや分岐の通過回数をフロントエンドで正確に復元できない |

---

## 2. 重点4対象から「盗むもの」と「捨てるもの」の精密仕分け

### 2.1 Archon（`coleam00/Archon` v0.19.0）＋ Archon Software Factory（`dynamous-community/archon-software-factory`）

#### 【確認済み事実】
- `coleam00/Archon` v0.19.0（2026-12-10 リリース）の `packages/workflows/src/schemas/dag-node-base.ts`、`dag-node.ts`、`workflow.ts` にて、`depends_on`、`trigger_rule`（`all_success` / `one_success` / `none_failed_min_one_success` / `all_done`）、`context`（`fresh` / `shared` / `same` / `{ resume: nodeId }`）、`loop_group`（`until_bash` 統一・`$LOOP_PREV` 保持）、`output_format`（JSON Schema 契約）、`observes: true`（item の状態遷移・停止記録・最終ステップ読み取りから透明に除外される観測専用ワークフロー）が実装されている。
- `packages/provider-contract/` の Protocol 6 では、システムプロンプト・予算上限（`maxBudgetUsd`）・フォールバックモデル・`outputFormat`・資格情報をファイルではなくリクエスト単位・インメモリで渡す契約へ刷新された。
- `dynamous-community/archon-software-factory/.pack/pack.yaml`（1,371行）には **`bindings:` 配下に 82 個のバインディング**（1,184行）と 36 本の YAML ワークフローファイルが存在し、`run_ended` / `asks_settled` / `event` 連鎖でステージ間を接続している。また `land_gate: shadow | policy` と `shadows: off | on` を持ち、シャドー評価メトリクス（`sf.landgate_would_land` 等）を記録できる。
- OWNER 自身の実運用記録（`other-project/docs/official-factory-migration.md` および `docs/centralized-gate-design.md`）により、以下が実機確認されている：
  - `archon-server` と AI 子プロセスが同一 UID（`archon-srv`）を共有し、`/etc/archon/github-app.pem` や `/var/lib/archon/triggers/` に AI から到達可能。
  - HTTP API に `trigger fire` の口がなく、`systemd-run`＋`JoinsNamespaceOf=archon-server.service` で `/tmp/archon-<uid>/` Unix ソケットを共有しないと `owner_lost` が起きる。
  - サーバー側の forge 観測が App トークンを使わず `gh auth token` を探す仕様のため、ラッパー（`server-gh`）と `gh-shim` の相互呼び出しで 2,413 プロセスに膨らむ事故が発生。
  - 公式工場の `land` 判定は自然言語 `land_policy` の LLM 読解中心であり、OWNER が旧工場で実装した決定論的機械チェック（`scripts/factory-mech-gate.ts` の `reject_push` / 保護パス / 秘密漏洩 / バイナリ・symlink・テスト弱体化検知）に相当する強固な機械ゲートが欠如。

#### 精密仕分け
- **盗むもの（採用）**
  1. **`observes: true`（観測専用ワークフロー／ステップ属性）**：品質採点・メトリクス収集・シャドー判定のランが、本番タスクの状態機械（`lastStep` や `status`）を絶対に汚染しない分離機構。
  2. **`shadow` → `policy` 昇格パターン**：新しい自動判定・自動マージ条件・新モデルを本番に直結させず、`shadow` モードで「もし有効なら何を決定したか」を並行ログ採取してから昇格させる仕組み。
  3. **セッション継続スコープの 4 値モデル**：`fresh`（毎回白紙）／`shared`（直前ノード継承）／`same`（このノード自身の前回ループ回継承）／`{ resume: stepId }`（特定過去ステップをフォーク・継続）。
  4. **Provider Plugin Protocol 6 のリクエスト単位契約**：認証やシステムプロンプト・予算上限・出力スキーマを固定ファイルに書かず、ターン毎のリクエスト引数＋`ProviderCapabilities`（`outputSchema: 'enforced' | 'best-effort'` 等）で明示管理する設計。
  5. **Stuck Work Diagnostics（詰まり理由の構造化）**：単に `running` のまま放置せず、`waiting_for_slot` / `waiting_for_human` / `owner_lost` / `checkout_locked` 等と `causedBy` を状態として表現する発想（Game UI の「工場詰まり表現」に直結）。
- **捨てるもの（不採用）**
  1. **Pack + 82 Bindings のイベント連鎖による暗黙オーケストレーション**：1 つのフローを 36 YAML × 82 バインディングに粉砕し、`run_ended` データベース結合で繋ぐ設計は全体像の把握・ローカルテスト・組み替えコストが破綻する。コードファーストの明示的パイプライン合成へ置き換える。
  2. **DB ポーリング仲介の SSE 配信（`dashboard-event-poller.ts`）と `/tmp` ソケットによる生存監視**：同一ランタイム内の Event Bus → SQLite Append-Only Log 同時書き込み＋直接 SSE/WebSocket 配信に一本化する。
  3. **自然言語ポリシー任せのマージ判定と単一 UID 同居**。

---

### 2.2 cezar（`@open-mercato/cezar` v0.22.0）

#### 【確認済み事実】
- `packages/contract/src/workflows.ts`（347行）にて `version: 2` グラフワークフローを Zod の判別共用体で定義：`start`, `end`, `loop`, `agent`, `check`, `gate.human`, `ask-user`, `dispatch`, `fork`（2〜4枝）, `join`（`all` | `any`）, `if`（`diff-lines` / `diff-files` / `paths-changed` / `output` / `branch`）, `workflow`, `git.*`, `github.*`, `notify.webhook`。
- `packages/cezar/src/workflows/templates.ts` の `REVIEW_COUNCIL` テンプレートでは、`implement` → `fork(3)`（`correctness` / `security` / `tests` の 3 つの fresh `review: true` エージェント）→ `join(all)` → `judge`（`verdicts: ['ship', 'fix']` で重複除去＆統合裁定）→ `loop(max: 2)` → `address`（`session: { continue: 'implement' }` で元の実装セッションを再開して修正！）→ `gate.human` → `github.draft-pr` という極めて実践的な合議パターンを実装している。
- `packages/contract/src/workflows.ts` の `workflowStepDefSchema` において、`.refine((s) => !s.secrets || Boolean(s.command))` により**シークレットは決定論 `check` ステップにしか渡せず、AI `agent` ステップには絶対に渡せない**制約をスキーマ層で強制している。
- `packages/web/src/lib/workflow-graph.ts` の `runOverlay()` は、`run.graphState.taken`（`"from->to"` 配列）を集計して `edges: Map<string, number>`（通過エッジ回数）と `loops[nodeId]`（ループ回数）を算出し、xyflow 描画＋`routeLanes()` による戻りエッジの直交レーン自動配線を実現している。
- 反面、ソースコード規模の実測で極端な巨大モノリス化が確認された：
  - `packages/cezar/src/workflows/run.ts`: **729,284 バイト**
  - `packages/cezar/src/server/server.ts`: **717,126 バイト**
  - `packages/cezar/src/managers/engine.ts`: **452,028 バイト**
  - `packages/cezar/src/runs/store.ts`: **156,902 バイト**（3,049行）
- 永続化は SQLite を使わず `node:fs` の同期ファイル操作（`writeFileSync` / `appendFileSync` / `renameSyncWithRetry`）と NDJSON ログに依存し、`packages/cezar/src/runs/event-history.ts`（39,776 バイト）でファイルサイズとバイトオフセットをエンコードした独自カーソルページングを実装している。また `packages/cezar/src/workflows/graph.ts` ではエージェントの分岐選択をテキスト末尾の `CEZ:VERDICT <name>` 文字列でパースし、`packages/contract/src/events.ts` では `runEventSchema = z.looseObject({ seq, ts, stepId?, type: z.string() })` とイベント型が緩い。

#### 精密仕分け
- **盗むもの（採用）**
  1. **`review-council` の非対称合議トポロジ**：観点を分離した並列 fresh レビュワー（Correctness / Security / Tests 等）→ 重複除去＆裁定する独立 `Judge` → 修正時だけ元の `implement` セッションを `continue` して文脈コストを削減する構造。
  2. **Canvas 可視化用のエッジ通過トラッキング（`taken` / `edgeTraversalCount`）と直交レーン配線**：ループや分岐が「何回通ったか」をイベントから確実に導出し、xyflow 上にライブ描画する設計。
  3. **決定論的 `if` 条件プリミティブ**：AI に聞くまでもない分岐（`diff-lines`, `diff-files`, `paths-changed`, 構造化 `output` 比較）を純粋なコード述語で評価する設計。
  4. **Secrets の Step 種別隔離制約**：AI ステップへシークレット注入を型レベル・ランタイムレベルで禁止し、決定論コマンドステップのみに許可する原則。
  5. **プログレッシブ履歴ページング＋`history-truncated` 契約**：長大ランの途中参加時に古い全イベントを一度に流さず、境界 `seq` と切断通知を明示する配信プロトコル（ただし実装はファイルオフセットではなく SQLite `seq` インデックスで行う）。
- **捨てるもの（不採用）**
  1. **単一ファイル 700KB 超の巨大モノリス構造**：エンジン・ステップ実行・プロバイダ・永続化・配信を Effect の `Layer` / モジュール境界で厳密に分離する。
  2. **SQLite なしのファイル＋NDJSON バイトオフセット永続化**：クラッシュ耐性・トランザクション・横断クエリ・ページングがすべて SQLite（WAL モード）で劇的に簡素化される。
  3. **`CEZ:VERDICT` 生テキスト末尾センチネル＆`z.looseObject` の緩いイベント契約**：構造化出力スキーマ（JSON Schema / Effect Schema）＋厳格な判別共用体イベント型へ置き換える。

---

### 2.3 TAKT（`nrslib/takt`）

#### 【確認済み事実】
- `docs/workflows.md`（124KB）にて以下が仕様化・実装されている：
  - **`machine_checks`（外部決定論チェック）**：`check.yaml` に言語別実装（`builtin` / `command`）と `guidance` を定義。重要機能として、**「In read-only reviews, a matching source fingerprint from a required builtin check replaces only the verified part with `Machine Checked`」** により、ソース指紋が一致する機械検証済み項目を AI レビュワーのプロンプトから自動置換し、**AI レビューの重複指摘とトークン浪費を構造的に抑制**している。
  - **`quality_gates`（`type: command`, `run_at: before_report`, `covers: [...]`）**：エージェント作業完了後・レポート生成直前に決定論コマンドを実行し、失敗ならレポート生成に進まず診断結果を同一ステップへ差し戻す。`covers` により検証済みコマンドの重複実行も抑止。
  - **`session_key`**：同一ペルソナを使う複数ステップ間でのセッション分離・意図的共有を明示キーで制御。
  - **`loop_monitors`**：`cycle: [review, fix]`, `ignore_steps: [verify]`, `threshold: 3` でループ回数を監視し、**必ず fresh セッション（`session_key` 禁止）の `judge`** が `builtins/en/facets/instructions/loop-monitor-reviewers-fix.md` に従い、レポートの実行時系列・実際のコード差分・同一根本原因の反復を検査して「収束（converging）／停滞（stalled）／発散（diverging）」を判定・打ち切りまたは再計画へ分岐させる。
- `docs/formal-verification.md`（13.8KB）にて、要件精緻化時の `/verify` で **Quint**（`parse` → `typecheck` → `run` → `verify` with Apalache/TLC）および **Alloy Analyzer 6.2.0**（SHA-256 検証キャッシュ）を自動実行し、反例をセッションへ返して解釈させる形式仕様検証フローを公式内蔵している。
- `docs/goal-management.md` にて **Goal Patrol（無音巡回）** を実装：イベント処理優先度を「人間入力 > 通常イベント > Patrol」に固定し、人間入力が来たら実行中の Patrol を即中断（再試行・蓄積なし）、異常ゼロなら Slack 等へ一切通知しない。
- `docs/cli-reference.md` にて **`takt workflow doctor`**（参照切れ・ルーティング誤り・到達不能ステップの静的診断）および **`takt-acp`**（TAKT 自身を ACP エージェントとして公開）を実装。

#### 精密仕分け
- **盗むもの（採用）**
  1. **`before_report` 決定論チェック先出し＋ソース指紋 `Machine Checked` 置換**：OWNER の要件ど真ん中。AST/Linter・テスト・ミューテーション・形式検証の決定論結果を**ツリーハッシュ／ファイル指紋つき証跡**として先に確定させ、AI レビュワーには「検証済み項目は再指摘不要（`Machine Checked`）」と明示伝達する。
  2. **収束監視ジャッジ（`loop_monitors` の設計思想）**：単なる固定 `maxIterations` だけでなく、**新鮮セッション＋実行時系列確認＋「同一根本原因が反復していないか」**で停滞/発散を判定し打ち切る仕組み。
  3. **形式検証ツール（Quint / Alloy / TLA+ / Lean / Z3）の多段パイプライン化**：`parse → typecheck → simulate → model-check` のように安価な段階から失敗を弾き、反例（counterexample）を構造化 Artifact として AI 修正ステップへ返す設計。
  4. **無音巡回（Silent Patrol）と優先度割り込み**：人間操作を最優先し、異常なしなら通知ゼロで静かに終わる運用美学。
  5. **静的診断（`doctor`）**：パイプライン実行前にグラフ到達性・依存関係・利用可能 CLI 認証状態（`agy login --status` 等）・スキーマ整合性をドライラン検証するコマンド。
- **捨てるもの（不採用）**
  1. **超巨大な YAML + Facet 階層解決 DSL**：`docs/workflows.md` が 124KB に膨らみ、64段ネスト・512参照・symlink 検査など YAML 処理系自体の複雑性が本末転倒になりかけている。TypeScript コードファースト＋標準 import / 型検査に任せれば、この複雑性の 90% はそもそも存在しない。

---

### 2.4 Warp Factories ＆ Open Factory Spec（`warpdotdev/open-factory-spec` v0.2.0）

#### 【確認済み事実】
- `SPEC.md`（v0.2.0, 21.7KB）および `schemas/*.schema.json`（JSON Schema 2020-12）により、Factory を `factory.yaml` / `stages/` / `workers/` / `skills/` / `automations/` / `runners/` / `webhooks/` / `scorers/` / `benchmarks/` のリポネイティブ構造として定義。
- **厳格コア＋`x-*` 拡張**：全スキーマが `additionalProperties: false` と `patternProperties: { "^x-": {} }` を徹底し、ランタイム固有設定の汚染を防ぐ。
- **`scorers/<slug>/scorer.md`**（`docs/scorers.md`, `schemas/scorer.schema.json`）：完了した `workers` / `stages` / `scopeMode` に対し、`labels`（`value`, `score` ∈ [0, 1], `description`）、`passingScore`、`samplingRate`（0〜100%）と Markdown ルーブリックで独立モデル（`scorerDefaults`）が事後採点する。
- **`benchmarks/<suite-slug>/suite.yaml`**（`schemas/benchmark-suite.schema.json`）：固定 Git SHA に紐づくタスク群に対し、`configurations`（worker 毎の `model` / `harness` 上書きマトリクス）を並走させて定量比較する。
- **`docs/blueprints.md`**：`blueprint` のステージ間遷移を `to: [{ stage: spec, when: "A spec is needed, or the change spans multiple services..." }]` のように**自然言語条件**で記述し、オーケストレータ（`foreman` worker）に評価させる。

#### 精密仕分け
- **盗むもの（採用）**
  1. **Scorers（事後ルーブリック自動採点）のデータモデル**：本番のクリティカルパスを遅くせず、完了ラン／ステップを裏（`observes: true` 相当）で離散ラベル＋0〜1スコア＋`samplingRate` 採点し、SQLite に時系列蓄積する設計。
  2. **Benchmark Suite（`configurations` マトリクス比較）**：プロンプト・モデル配役（例：Claude vs Codex vs Devin vs Gemini）・パイプライン変更を、感覚ではなく同一タスク群で A/B 定量評価する枠組み。
  3. **Runner（サンドボックス実行環境）の宣言的抽象化**：ローカル Worktree / Docker / 隔離 UID / 空一時ディレクトリを Step 定義から切り離し、`runnerProfile` として宣言する考え方。
  4. **拡張名前空間（`x-*`）と安定 slug**：将来のスキーマ進化・ツール追加に耐える設計規律。
- **捨てるもの（不採用）**
  1. **自然言語遷移 Blueprint**：`when: "A spec is needed..."` のような曖昧な自然言語エッジを Foreman LLM に毎度判断させる構造は、再現性・単体テスト・デバッグ性・暴走防止の観点で致命的に弱い。遷移は必ず「決定論的述語（AST/exitCode/diff行数/構造化出力のフィールド）」または「厳格な JSON Schema を返す判定ステップの型付き列挙値」で行う。

---

## 3. 追加発掘した競合・基盤・プロトコルからの重要知見

### 3.1 新興ダークソフトウェアファクトリ勢（2026年12月時点の独自発掘）

1. **Fabro（`fabro-sh/fabro`：Rust 製グラフ型ダークソフトウェアファクトリ）**
   - 【確認済み事実】Graphviz DOT 形式の `.fabro` ファイルでワークフローを定義し、**CSS ライクなモデルスタイルシート**でステップへのモデル・ベンダー割当をワークフロー構造から分離している。さらに、**毎ノード成功後に自動で Git チェックポイントを作成**し、ノード間エッジに `fidelity="summary:high"` のようなコンテキスト要約粒度を指定できる。Docker / Daytona サンドボックス実行と Durable Event Stream を備える。
   - 【設計上の推論・提案】「**ワークフロー構造（何をするか）**」と「**モデル配役（どの CLI・どのモデルで回すか）**」を CSS スタイルシート／レイヤーのように完全分離する設計は、手持ち複数サブスク枠の残量や新モデル登場に応じて自在に組み替えたい OWNER の要件に抜群に効く。また**ステップ毎の自動 Git スナップショット（ref または worktree commit）**は、タイムトラベル再生・途中のやり直し・差分監査の決定打になる。

2. **Machinist（`owainlewis/machinist` v0.6.0：Go 製ジョブランナー）**
   - 【確認済み事実】`claude`, `codex`, `pi`, **`agy`（Antigravity CLI）** の 4 つの公式ハーネスをネイティブ統合。ランナーは Mac / VM / Docker（オプションで **gVisor**）/ K8s を統一抽象。`gate:` による明示的承認停止と、「**マージ済み PR あたりコスト**」「ハーネス・モデル別消費トークン」の Spending ダッシュボードを持つ。
   - 【設計上の推論・提案】公式 CLI 4 種を横並びに扱うハーネス設計と、「1 PR あたりコスト／手戻りラウンド数」を一次メトリクスとして記録する設計を SQLite 集計テーブルに組み込むべき。

3. **OpenAI Symphony（`openai/symphony`）＆ Multica（`multica-ai/multica` v0.16.1, 60.8k★）＆ Pontia**
   - 【確認済み事実】Symphony は「人間が同時監督できるエージェントは 3〜5 セッションが限界」という知見から、人間の役割を「個別セッション監視」から「上流タスク管理＋PR/判断ゲート処理」へ引き上げる `SPEC.md` 仕様を提示。Pontia はエージェントからの質問・承認要求を **非同期 Todo キュー** へ集約し、E2EE でスマホ/ブラウザから応答できる。
   - 【設計上の推論・提案】ヘッドレス工場の人間 Gate は「同期的に端末をブロックして待つ」のではなく、**永続化された非同期 Attention / Gate キュー**として設計し、Threadbear / Slack / Canvas UI / Game UI のどこからでも 1 回だけ冪等に回答できるようにする（二重回答・古い SHA への承認を楽観ロックで弾く）。

### 3.2 コードファースト耐久パイプライン基盤からの抽出知見

1. **Effect（`@effect/workflow` / `effect-machine`）**：
   - 【確認済み事実】`Effect<Success, Error, Requirements>` により期待されるエラー（リトライ可能／予算超過／人間拒否／機械ゲート失敗）と外部依存（CLI ランナー・Git・SQLite・EventSink）を型で完全追跡。`DurableDeferred` で外部シグナル（人間 Gate 回答）待機をモデル化し、`Scope` により異常終了や中断時の子プロセス・一時 worktree のリークを防止する。
   - 【設計上の推論・提案】OWNER の「Bun + TypeScript（Effect 志向）+ SQLite」構成では、分散クラスタ版の `@effect/cluster` まで担ぐ必要はないが、**`Effect` の型付きエラー・`Layer` DI・`Scope` 資源管理・`Schema` 契約**をパイプライン基盤の背骨にし、永続化だけ自前の軽量 SQLite Journal（約 300〜500 行）に落とすのが最も保守性・改造自由度が高い。

2. **Mastra（`mastra-ai/mastra`）× Vercel Workflow DevKit × LangGraph**：
   - 【確認済み事実】Mastra は `.then` / `.parallel` / `.branch` ＋ `suspend` / `resume` / `resumeStream` で直感的な TS 合成 API を提供。Vercel WDK は **Durable Streams**（ストリームを HTTP 接続ではなく永続ログ＋Run ID に紐付け、再接続でシームレス復帰）を確立。LangGraph は **`stream_mode=["updates", "messages", "custom", "checkpoints"]`** によるチャネル分離と、チェックポイント履歴からのタイムトラベル／分岐再実行を実現。
   - 【設計上の推論・提案】この 3 者の強みを合体させると最強になる：
     - **書き味**：Mastra 風の型安全 TS 合成 ＋ Effect の `Layer` / `Scope` / `Schema`
     - **配信の耐久性**：Vercel WDK 風の「SQLite 永続イベントログ ＝ ストリームの正本」設計（SSE/WS は単なるカーソル購読者）
     - **購読の柔軟性**：LangGraph 風のストリームカテゴリ購読（`topology` / `lifecycle` / `activity` / `token` / `artifact` / `gate`）で、Chat / Canvas / Game の各 View が不要なトークン洪水を受け取らずに済む。

### 3.3 ヘッドレス配信プロトコル＆ゲーム風可視化 OSS からの抽出知見

1. **AG-UI Protocol（`ag-ui-protocol/ag-ui` 2026-12-15版）× ACP（Agent Client Protocol）**：
   - 【確認済み事実】AG-UI は `STATE_SNAPSHOT`＋`STATE_DELTA`（RFC 6902 JSON Patch）＋`STEP_STARTED/FINISHED`＋`TOOL_CALL_*`＋`SUBAGENT_STARTED/FINISHED/ERROR`（`subagentRunId`）＋`ACTIVITY_SNAPSHOT/DELTA` を標準化。ACP は `session/update` でツールを `read` vs `mutate` に分類し、`<childSessionId>:<toolCallId>` で親子関係を表現する。
   - 【設計上の推論・提案】
     - **入力側（工場 → 公式 CLI）**：ACP 対応 CLI（`devin acp` 等）や stream-json CLI（`claude` / `codex` / `agy`）の差異を **Provider Adapter 層** で吸収し、工場内部イベントへ正規化する。
     - **出力側（工場 → 複数 View）**：AG-UI の「**初期 `STATE_SNAPSHOT` ＋ 以降の差分イベント（＋必要なら AG-UI 変換アダプタ）**」構造を採用することで、途中参加・ネットワーク瞬断・タイムトラベル再生を統一的に解決できる。

2. **Pixel Agents（`pablodelucca/pixel-agents` v1.7.0）から得た決定的な設計知見**：
   - 【確認済み事実】`core/asyncapi.yaml` を単一正本（SSoT）にして `core/src/messages.ts` の型を自動生成している。また初期の文字列プレフィックス逆算（`STATUS_TO_TOOL`）から脱却し、`ProviderCapabilities`（`readingTools`, `subagentToolNames`）によるツール意味分類へ移行した。さらに、エージェント間の受け渡しを `VisitStop`（対象キャラの隣へ歩いて吹き出しを出す）としてモデル化している。
   - 【設計上の推論・提案】ゲーム風 View を「テキストログの正規表現パース」で作ると必ず壊れる（Pixel Agents 自身がその辛さを踏んで `ProviderCapabilities` へ移行した）。自作工場では、**工場ランタイムが最初から「意味的アクティビティ種別（`activityKind`）」「役割・ステーション（`station`）」「成果物受け渡し（`handoff`）」「詰まり理由（`blockedReason`）」を構造化イベントとして emit する**。これにより、同じ 1 本のイベントストリームから Chat・Canvas・Game の 3 View が**生テキスト解析ゼロ**で駆動できる。

---

## 4. OWNER の自作工場向け：具体的設計レシピ（推奨ブループリント）

ここからは【設計上の推論・提案】として、OWNER の前提（Bun + TypeScript Effect 志向 + SQLite + 複数公式 CLI + 将来の軽量デザインファースト差し込み口）に最適化した具体的な設計レシピを提示する。

### 4.1 カスタムパイプライン API 設計（統一 `Step` 契約と合成プリミティブ）

#### 設計方針
1. **すべての構成要素を単一の `Step<In, Out, Err>` 契約へ統一する**
   - AI ステップ（単体・案出し・評価・レビュー）、決定論的外部ツールステップ（AST/Linter 衛生・差分ミューテーションテスト・Quint/Alloy/TLA+/Lean/Z3 形式検証）、人間ゲートステップ（成果物つき N 択承認）をすべて同じインターフェースで扱う。
2. **「何をするか（Pipeline トポロジ）」と「どのモデル/CLI で回すか（Role Binding / Stylesheet）」を分離する**（Fabro ＋ Archon `recommended.yaml` 方式）
   - ステップ定義には具体的なモデル名ではなく論理ロール（例：`role: "architect" | "builder" | "reviewer.security" | "judge" | "scorer"`）だけを書き、実行時に `ModelProfile`（Effect `Layer`）で `claude` / `codex` / `agy` / `devin` にバインドする。
3. **Artifact と Gate をファーストクラスの型にする**
   - 任意のステップが `ArtifactRef`（`html` / `image` / `markdown` / `diff` / `url` / `counterexample` / `mutation-report`）を返せ、人間 Gate がそれらをプレビュー付き N 択選択肢として提示できるようにする。これにより、Paper 風エディタを自作せずに、将来「HTML モック複数案生成（並列）→ 人間が N 択選択（Gate）→ 本実装」という軽量デザインファースト・レシピを 20 行で追加できる。

#### 具体的な TypeScript / Effect 契約イメージ

```ts
import { Effect, Schema } from "effect";

// 1. 統一 Step 種別とセマンティック属性（全 View の描画ヒントにもなる）
export type StepKind =
  | "ai"            // 公式 CLI / API を呼ぶ非決定論ステップ
  | "tool"          // AST / Linter / Mutation / 形式検証 / Build 等の決定論外部ツール
  | "human_gate"    // 成果物つき N 択承認・フィードバック待機（DurableDeferred 相当）
  | "control";      // 純粋 TS 関数による分岐・集約・変換

export type StationTag =
  | "intake" | "design" | "plan" | "build"
  | "lint_ast" | "test_mutation" | "formal_verify"
  | "review" | "judge" | "human_gate" | "land" | "score";

// 2. 成果物（将来の軽量デザインファースト HTML モック選択にも対応）
export const ArtifactRef = Schema.Struct({
  artifactId: Schema.String,
  kind: Schema.Literal(
    "diff", "markdown", "json", "html_preview",
    "image", "url", "test_report", "mutation_report", "formal_counterexample"
  ),
  title: Schema.String,
  mimeType: Schema.String,
  /** ローカル永続ストア上のコンテンツアドレス（SHA-256）または URL */
  uri: Schema.String,
  sha256: Schema.String,
  /** 比較案（案A/案B/案C）などを束ねるグループキー */
  variantKey: Schema.optional(Schema.String),
});
export type ArtifactRef = typeof ArtifactRef.Type;

// 3. セッション方針（Archon 4値 + TAKT session_key を統合）
export type SessionPolicy =
  | { readonly mode: "fresh" }
  | { readonly mode: "shared"; readonly key: string }
  | { readonly mode: "same_step" }
  | { readonly mode: "continue_from"; readonly stepId: string };

// 4. セキュリティ境界：AI ステップと決定論ツールステップの権限を型で分離
export type SandboxProfile =
  | "empty_readonly_dir"   // 別 AI 監査・設計評価用（リポに触らせない）
  | "worktree_readonly"    // 読み取り専用レビュー・形式検証用
  | "worktree_edit"        // 実装用（git push / secrets 禁止）
  | "isolated_container"   // 信頼できないコード実行・ミューテーションテスト用
  | "host_ship_privileged";// 出荷・GitHub API 専用（tool ステップのみ許可）

// 5. 統一 Step 定義インターフェース
export interface StepDef<I, O, E = StepError> {
  readonly id: string;
  readonly label: string;
  readonly kind: StepKind;
  readonly station: StationTag;
  readonly inputSchema: Schema.Schema<I>;
  readonly outputSchema: Schema.Schema<O>;
  /** true なら本番 item 状態機械を動かさない観測・採点ステップ（Archon observes 継承） */
  readonly observes?: boolean;
  /** 決定論チェックが対象とする検査カテゴリ（AI レビュー重複抑制用：TAKT covers 継承） */
  readonly coversChecks?: readonly string[];
  readonly sandbox: SandboxProfile;
  readonly timeoutMs?: number;
  readonly run: (ctx: StepContext<I>) => Effect.Effect<StepResult<O>, E, FactoryEnv>;
}

export interface StepResult<O> {
  readonly output: O;
  readonly artifacts?: readonly ArtifactRef[];
  /** ソース指紋つき機械検査証跡（後段 AI へ Machine Checked として注入） */
  readonly machineProofs?: readonly MachineProof[];
  /** ステップ完了時に Git チェックポイントを作成するか（Fabro 継承） */
  readonly checkpointCommit?: boolean;
}

export interface MachineProof {
  readonly checkId: string;        // e.g. "ast-comment-hygiene", "stryker-diff-mutation", "quint-verify"
  readonly treeSha: string;        // 検証した Git ツリーまたは diff の指紋
  readonly status: "passed" | "failed" | "advisory";
  readonly covers: readonly string[];
  readonly summary: string;
  readonly artifactId?: string;
}
```

#### 合成プリミティブと「カスタム組み替え」の実例（TypeScript コードファースト）

```ts
// 合成プリミティブ（静的トポロジ GraphDef を自動生成しつつ型安全に実行可能）
// 重要：実行前にグラフ構造（nodes/edges）を純粋データとして抽出できるため、
//       Canvas UI の初期描画と `factory doctor` 静的検証がゼロコストで成立する。
export const pipeline = definePipeline("feature-high-assurance", {
  input: IssueSpecSchema,
})
  // 1. 実装前：複数モデル並列案出し → 別モデル評価（低品質細切れ委譲ではなく高品質合議）
  .parallel("design_proposals", [
    aiStep("propose_claude", { role: "@architect.a", station: "design", sandbox: "worktree_readonly" }),
    aiStep("propose_gemini", { role: "@architect.b", station: "design", sandbox: "worktree_readonly" }),
  ])
  .then(aiStep("evaluate_designs", {
    role: "@judge.design",
    station: "judge",
    sandbox: "empty_readonly_dir",
    outputSchema: DesignDecisionSchema,
  }))
  // 任意差し込み口：HTML モック比較が必要なタスクだけ人間 Gate で N 択選択（将来の軽量デザインファースト）
  .branch("maybe_design_gate", [
    {
      when: (s) => s.evaluate_designs.requiresHumanChoice,
      then: humanGate("pick_design", {
        station: "human_gate",
        prompt: "設計案（または HTML モック）を選んでください",
        optionsFrom: (s) => s.evaluate_designs.choices, // 各選択肢に ArtifactRef (html_preview / image) を紐付け
      }),
    },
  ])
  // 2. 実装 ＋ 決定論ツール群（AST 衛生 → 差分ミューテーション → 形式検証）＋ 異種モデル並列レビューの収束ループ
  .loop("build_verify_review", {
    maxIterations: 3,
    convergenceMonitor: {
      // TAKT loop_monitors 継承：毎回 fresh セッションで「同一根本原因の堂々巡り」を検知・打ち切り
      role: "@judge.loop",
      abortOnStalled: true,
    },
    body: (loop) =>
      loop
        .then(aiStep("implement", {
          role: "@builder",
          station: "build",
          sandbox: "worktree_edit",
          session: { mode: "same_step" }, // 修正ラウンドは自分の前回文脈を継続
          checkpointCommit: true,         // Fabro 継承：毎回 Git チェックポイント作成
        }))
        // 先出し決定論ツール（並列実行・secrets 隔離・AI はスキップ不可）
        .parallel("deterministic_suite", [
          toolStep("ast_hygiene", {
            station: "lint_ast",
            sandbox: "worktree_edit",
            command: ["bun", "run", "tools/ast-strip-dead-comments.ts", "--diff-only"],
            coversChecks: ["commented-out-code", "unused-imports"],
          }),
          toolStep("mech_gate", {
            station: "lint_ast",
            sandbox: "worktree_readonly",
            command: ["bun", "--no-env-file", "tools/mech-gate.ts"], // reject_push / 保護パス / 秘密漏洩 / テスト改ざん
            coversChecks: ["secret-leak", "protected-paths", "test-tampering"],
          }),
          toolStep("diff_mutation", {
            station: "test_mutation",
            sandbox: "isolated_container",
            command: ["bun", "run", "tools/diff-mutation-test.ts"], // 差分行のみの高速ミューテーションテスト
            coversChecks: ["mutation-survivors"],
          }),
          toolStep("formal_check", {
            station: "formal_verify",
            sandbox: "worktree_readonly",
            optionalWhen: (ctx) => ctx.changedFilesMatch("**/*.{qnt,als,tla,lean}"),
            command: ["bun", "run", "tools/formal-verify.ts"], // Quint / Alloy / TLA+ / Z3
            coversChecks: ["state-invariants"],
          }),
        ])
        // 決定論ツールが失敗したら AI レビューを呼ばずに即修正ラウンドへ戻す（トークン節約＆手戻り短縮）
        .branch("after_tools", [
          { when: (s) => !s.deterministic_suite.allPassed, then: loop.retry("deterministic_failed") },
        ])
        // 異種モデル並列レビュー（MachineProof を自動注入し、検証済み項目を Machine Checked として重複抑制）
        .parallel("review_council", [
          aiStep("rev_correctness", { role: "@reviewer.codex", station: "review", sandbox: "worktree_readonly", session: { mode: "fresh" } }),
          aiStep("rev_security",    { role: "@reviewer.gemini", station: "review", sandbox: "empty_readonly_dir", session: { mode: "fresh" } }),
        ])
        .then(aiStep("review_judge", {
          role: "@judge.review",
          station: "judge",
          sandbox: "empty_readonly_dir",
          outputSchema: ReviewVerdictSchema, // { verdict: "approve" | "fix" | "escalate", disagreements: ..., blockingFindings: ... }
        }))
        .until((s) => s.review_judge.verdict === "approve"),
  })
  // 3. 裏で走る事後採点（observes: true で本体完了をブロックしない）
  .observe("post_run_scorers", [
    scorerStep("score_code_quality", { rubricFile: "scorers/code-quality.md", samplingRate: 100 }),
    scorerStep("score_efficiency",   { rubricFile: "scorers/efficiency.md",   samplingRate: 50 }),
  ])
  .build();
```

#### Role Binding（モデルスタイルシート）の分離例

```ts
// ワークフロー定義を一切書き換えずに、手持ちサブスク枠やベンチマーク結果に応じて配役を差し替えられる
export const defaultModelProfile: ModelProfile = {
  "@architect.a":     { provider: "claude-cli", model: "claude-opus-4-6", effort: "high" },
  "@architect.b":     { provider: "agy-cli",    model: "gemini-4-neon-high" },
  "@builder":         { provider: "codex-cli",  model: "gpt-5.4", effort: "high" }, // あるいは claude / devin
  "@reviewer.codex":  { provider: "codex-cli",  model: "gpt-5.4", effort: "medium" },
  "@reviewer.gemini": { provider: "agy-cli",    model: "gemini-4-neon-high" },
  "@judge.design":    { provider: "claude-cli", model: "claude-opus-4-6" },
  "@judge.review":    { provider: "claude-cli", model: "claude-opus-4-6" },
  "@judge.loop":      { provider: "agy-cli",    model: "gemini-4-neon-high" },
  "@scorer":          { provider: "devin-cli",  model: "swe-2-1-medium", freeOnly: true },
};
```

---

### 4.2 マルチビュー対応ヘッドレス配信スキーマ＆リプレイ設計

#### コア原則（生テキスト解析ゼロ × 3 View 完全駆動 × 再接続＆タイムトラベル耐性）
1. **Single Source of Truth = SQLite Append-Only Event Log**：
   - すべての状態変化はまず SQLite の `run_events` テーブルへ単調増加の `seq`（ラン内連番）付きで永続化され、コミット直後にインメモリ PubSub（SSE / WebSocket）へブロードキャストされる（Vercel WDK の Durable Streams 思想を SQLite 1 ファイルで実現）。
2. **初期 `run.snapshot` ＋ 以降の増分イベント（AG-UI 方式）＋ チャネルフィルタ（LangGraph 方式）**：
   - クライアント接続時は `GET /api/runs/:runId/stream?afterSeq=N&channels=topology,lifecycle,activity,gate,artifact` で接続。
   - `afterSeq` 未指定なら最初に完全な **`run.snapshot`**（静的グラフ構造 `topology`＋現在ノード状態＋通過エッジ回数 `edgeCounts`＋進行中 Gate＋各 Actor の現在ステーション/行動）を 1 フレーム送信し、その後は増分イベントのみ流す。
   - 切断後の再接続は `Last-Event-ID`（=`seq`）を送るだけで欠損ゼロ復帰。タイムトラベル再生は同じイベント配列を任意の `seq` までフロントエンドの純粋関数 `reduceRunState(snapshot0, events.slice(0, k))` に畳み込むだけで、**Chat・Canvas・Game の 3 View すべてが同じ時刻へ完璧に同期リプレイ**できる。
3. **「セマンティック行動（`activity`）」と「生ログ（`stream`）」の完全分離**：
   - トークン単位のテキストやコマンドの stdout は `channel: "stream"` に分離。Canvas View や Game View はデフォルトで `channels=topology,lifecycle,activity,gate,artifact` のみ購読すれば軽量・低遅延・生テキスト解析ゼロで動く。

#### SQLite テーブル設計（最小かつ堅牢）

```sql
CREATE TABLE runs (
  run_id        TEXT PRIMARY KEY,
  pipeline_id   TEXT NOT NULL,
  pipeline_ver  TEXT NOT NULL,
  item_key      TEXT NOT NULL,          -- e.g. "example/sample-app#213"
  observes      INTEGER NOT NULL DEFAULT 0, -- 1 = 観測/採点専用ラン
  status        TEXT NOT NULL,          -- queued|running|waiting_human|succeeded|failed|cancelled
  topology_json TEXT NOT NULL,          -- 静的グラフ (nodes, edges, stations)
  latest_seq    INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE run_events (
  run_id        TEXT NOT NULL,
  seq           INTEGER NOT NULL,       -- ラン内単調増加 (1, 2, 3...)
  ts_ms         INTEGER NOT NULL,
  channel       TEXT NOT NULL,          -- topology|lifecycle|activity|artifact|gate|stream|metric
  type          TEXT NOT NULL,          -- 判別共用体の event.type
  step_id       TEXT,                   -- 対象ノードID
  attempt       INTEGER,                -- ループ/リトライ回数 (1-based)
  actor_id      TEXT,                   -- 並列ワーカー/サブエージェント個体ID (Game UIキャラID)
  parent_actor  TEXT,                   -- サブエージェント親ID (AG-UI subagentRunId 相当)
  payload_json  TEXT NOT NULL,          -- 型検証済み JSON
  PRIMARY KEY (run_id, seq)
) WITHOUT ROWID;

CREATE INDEX idx_run_events_channel ON run_events(run_id, channel, seq);

CREATE TABLE gates (
  gate_id       TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL,
  step_id       TEXT NOT NULL,
  status        TEXT NOT NULL,          -- open|answered|expired|cancelled
  expected_sha  TEXT,                   -- 承認対象の Git HEAD SHA（古い状態への誤承認防止）
  prompt_json   TEXT NOT NULL,          -- 質問・選択肢・ArtifactRef一覧・推奨案
  answer_json   TEXT,                   -- 回答内容・回答者・回答時刻
  opened_at_ms  INTEGER NOT NULL,
  answered_at_ms INTEGER
);

CREATE TABLE scores (
  score_id      TEXT PRIMARY KEY,
  target_run_id TEXT NOT NULL,
  target_step   TEXT,
  scorer_slug   TEXT NOT NULL,
  label         TEXT NOT NULL,
  score         REAL NOT NULL,          -- 0.0 .. 1.0
  passed        INTEGER NOT NULL,
  rationale     TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
```

#### マルチビュー統一イベントスキーマ（TypeScript 判別共用体）

```ts
export type EventChannel =
  | "topology" | "lifecycle" | "activity" | "artifact" | "gate" | "stream" | "metric";

export interface EventEnvelope<TType extends string, TPayload> {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly seq: number;
  readonly tsMs: number;
  readonly channel: EventChannel;
  readonly type: TType;
  readonly stepId?: string;
  readonly attempt?: number;
  readonly actorId?: string;       // 例: "worker:rev_security#1"（並列稼働キャラ個体識別）
  readonly parentActorId?: string; // サブエージェント階層用
  readonly payload: TPayload;
}

// ゲーム風 UI / Canvas / Chat が共通で使えるセマンティック行動語彙（テキスト解析不要！）
export type ActivityKind =
  | "thinking"       // 推論・計画中
  | "reading"        // ファイル読込・検索・コードベース探索
  | "editing"        // コード編集・パッチ作成
  | "executing_tool" // テスト・Linter・AST・ミューテーション・形式検証実行中
  | "reviewing"      // 差分監査・レビュー中
  | "handoff"        // 次ステーション／別キャラへ成果物を受け渡し中（Pixel Agents VisitStop 相当）
  | "waiting_human"  // 人間 Gate 待ち（吹き出し・アラート表示）
  | "waiting_slot"   // 並列枠・レート制限待ち（詰まり表示）
  | "idle";

export type BlockedReason =
  | "human_gate" | "provider_rate_limit" | "concurrency_slot"
  | "ci_pending" | "loop_stalled" | "owner_lost";

export type FactoryEvent =
  // 1. 途中参加・再接続・リプレイ基準（AG-UI STATE_SNAPSHOT 相当）
  | EventEnvelope<"run.snapshot", {
      topology: PipelineTopology;       // 全ノード・全エッジ・ステーション定義
      runStatus: string;
      nodeStates: Record<string, NodeSnapshot>;
      edgeCounts: Record<string, number>; // key = `${fromNode}:${fromPort}->${toNode}`（cezar runOverlay 継承）
      loopCounts: Record<string, number>;
      actors: Record<string, ActorSnapshot>;
      openGates: GateSnapshot[];
      artifacts: ArtifactRef[];
    }>
  // 2. ライフサイクル＆グラフ遷移（Canvas のライブ点灯＆通過回数＋Game の部屋移動を直接駆動）
  | EventEnvelope<"run.started",   { pipelineId: string; itemKey: string; baseSha: string; observes: boolean }>
  | EventEnvelope<"run.finished",  { status: "succeeded" | "failed" | "cancelled"; totalCostUsd: number; durationMs: number; summary: string }>
  | EventEnvelope<"edge.traversed",{ fromNode: string; fromPort: string; toNode: string; edgeKey: string; traversalCount: number; reason?: string }>
  | EventEnvelope<"loop.iteration",{ loopId: string; iteration: number; maxIterations: number; convergenceStatus?: "converging" | "stalled" | "diverging" }>
  | EventEnvelope<"step.started",  { stepId: string; kind: StepKind; station: StationTag; label: string; role?: string; provider?: string; model?: string }>
  | EventEnvelope<"step.finished", { stepId: string; status: "passed" | "failed" | "skipped"; durationMs: number; costUsd?: number; checkpointSha?: string; outputSummary: string; machineProofs?: MachineProof[] }>
  // 3. アクター＆セマンティック行動（Game UI を生テキスト解析ゼロで駆動）
  | EventEnvelope<"actor.spawned", { actorId: string; role: string; displayName: string; provider?: string; model?: string; station: StationTag }>
  | EventEnvelope<"actor.activity",{ actorId: string; station: StationTag; activity: ActivityKind; targetPath?: string; toolCategory?: "read" | "mutate" | "exec" | "verify"; summary: string }>
  | EventEnvelope<"actor.handoff", { fromActorId: string; toActorId: string; toStation: StationTag; artifactIds: string[]; gist: string }>
  | EventEnvelope<"actor.blocked", { actorId: string; station: StationTag; reason: BlockedReason; detail: string; sinceMs: number }>
  | EventEnvelope<"actor.retired", { actorId: string; outcome: "done" | "failed" | "cancelled" }>
  // 4. 成果物＆人間 Gate（Chat の承認カード・デザイン案プレビュー・Canvas バッジ・Game 吹き出しを共通駆動）
  | EventEnvelope<"artifact.emitted", { artifact: ArtifactRef; producedByStep: string }>
  | EventEnvelope<"gate.opened",   { gateId: string; title: string; markdownBody: string; expectedSha?: string; options: GateOption[]; recommendation?: string; artifactIds: string[]; timeoutMs?: number }>
  | EventEnvelope<"gate.answered", { gateId: string; chosenOptionId: string; comment?: string; answeredBy: string }>
  // 5. 高頻度生ストリーム（購読オプトイン：詳細ログパネル・チャット追従用）
  | EventEnvelope<"stream.chunk",  { streamKind: "assistant_text" | "reasoning" | "tool_stdout" | "tool_stderr"; delta: string }>
  // 6. コスト・採点メトリクス
  | EventEnvelope<"metric.usage",  { provider: string; model: string; inputTokens: number; outputTokens: number; cachedTokens?: number; costUsd: number }>
  | EventEnvelope<"score.recorded",{ scorerSlug: string; targetStep?: string; label: string; score: number; passed: boolean; rationale: string }>;

export interface GateOption {
  readonly id: string;            // e.g. "design_a", "design_b", "approve", "send_back"
  readonly label: string;
  readonly description?: string;
  readonly style?: "primary" | "secondary" | "danger";
  readonly artifactIds?: readonly string[]; // 案AのHTMLモック等を直接紐付け
}
```

#### 同一イベントストリームから 3 つの View への射影マッピング

| イベント | ① Chat View（Threadbear / Slack 風） | ② Canvas View（n8n / xyflow 風） | ③ Game View（工場ライン / ピクセルオフィス風） |
|---|---|---|---|
| `run.snapshot` | 現在の進行サマリ＋未回答 Gate カードを復元 | 全ノード・全エッジ配置＋各ノード色＋エッジ通過回数バッジ＋直交レーン復元 | 工場マップ上の各ステーションに全キャラを現在位置・現在アニメで即座に配置 |
| `step.started` / `step.finished` | ステップ開始/完了の 1 行タイムライン＋所要時間・コスト・`Machine Checked` バッジ | ノードの `running` パルス点灯 → `passed`/`failed` 色変化、コスト/試行回数更新 | 対象ステーションのランプ点灯・機械稼働アニメ、完了時はチェックマーク演出 |
| `edge.traversed` / `loop.iteration` | ループ差し戻し時のみ「Round 2/3 へ差し戻し（理由）」を通知 | 対象エッジをライブアニメーション＋**通過回数（×2, ×3）バッジ**インクリメント | コンベア上のワークピース（荷物）が次ステーションへ移動、ループ時は戻りレーンへ運搬 |
| `actor.spawned` / `actor.activity` / `actor.retired` | 折りたたみ可能な進捗サマリ（例：`[Codex] 差分をレビュー中...`） | ノード内の並列サブワーカーチップ表示 | キャラ登場→`reading`(本/検索)・`editing`(タイピング)・`executing_tool`(検査機操作)・`reviewing`(虫眼鏡)アニメ切替 |
| `actor.handoff` | 「実装完了 → レビュー評議会へ引き継ぎ」 | エッジ上のパケット移動アニメーション | キャラが次担当キャラの席/ステーションへ歩いて成果物を渡す（Pixel Agents `VisitStop` 進化版） |
| `actor.blocked` | 滞留アラート（`loop_stalled` や `provider_rate_limit` 理由つき） | ノードに黄/赤の警告バッジ＋詰まり理由ツールチップ | キャラ頭上に渋滞/待機アイコン（時計・赤ランプ）、待ち行列が視覚的に溜まる |
| `artifact.emitted` / `gate.opened` / `gate.answered` | **プレビュー付き N 択承認カード**（HTMLモック/画像/diff 添付）→ クリックで API 応答 | Gate ノードが紫パルスで一時停止、クリックでサイドパネルに承認 UI と Artifact 展開 | キャラが「！」吹き出しを出して手を振る／承認台へ移動→クリックで承認モーダル表示 |
| `stream.chunk` | 詳細展開時のみライブテキスト表示（通常時は購読省略可） | ノード選択時のログドロワー内でのみ購読 | 基本購読しない（クリックで端末パネルを開いた時だけオンデマンド購読） |

> **AG-UI 互換性の確保**：外部の AG-UI 準拠クライアントへ接続したい場合も、`FactoryEvent → AG-UI Event` の薄い変換器（`step.started → STEP_STARTED`, `run.snapshot → STATE_SNAPSHOT`, `actor.spawned → SUBAGENT_STARTED`, `gate.opened → CUSTOM`）を 100 行程度書くだけで完全互換にできる。

---

### 4.3 品質・採点・暴走防止・サンドボックス境界の設計

#### ① 先出し決定論チェック ＋ `Machine Checked` 重複抑制（TAKT × OWNER 中央集約ゲート）
- **実行順の固定（AI 任せ禁止）**：
  1. `implement` 完了直後、AI レビューへ進む**前**に決定論ツール群（`ast_hygiene` / `mech_gate` / `test` / `diff_mutation` / `formal_check`）を並列実行する。
  2. `mech_gate` は OWNER の既存 `other-project/scripts/factory-mech-gate.ts` の 3 段階判定（`reject_push` / `hold_automerge` / `pass`）をそのままコアへ組み込む：
     - `reject_push`：AI 設定・指示ファイル変更、秘密情報/内部 URL 混入、自己 push 検知、ローカル検証失敗 → 即停止。
     - `hold_automerge`：保護パス接触、規模超過、バイナリ/symlink/サブモジュール、テスト削除・`.skip`/`.only`/`@ts-ignore` 追加 → 自動マージ不可（必ず人間 Gate へ）。
  3. **ソース指紋（`treeSha`）つき `MachineProof` の注入**：決定論ツールが Pass した項目は `coversChecks` と `treeSha` を記録し、後段の AI レビュワーのプロンプト自動生成時に「以下は同一ツリーで機械検証済み（`Machine Checked`）のため再指摘不要：コメントアウト残骸・型・秘密情報・差分ミューテーション生存率 0%・Quint 状態不変条件」と明示注入する。これにより AI レビュワーは**設計妥当性・仕様漏れ・エッジケース・セキュリティロジック**など人間に近い高度判断だけにトークンを集中できる。

#### ② 異種モデル合議の非対称ロールと不一致抽出
- **多数決は禁止**（OWNER の `self-improving-workflow.md` 方針と一致）。同じ傾向のモデル 2 つが同じバグを見逃しても意味がないため、**異ベンダー × 非対称観点**で配役する：
  - **実装前**：モデル A（例 Claude）とモデル B（例 Gemini）が独立に設計案を作成 → モデル C（例 Codex または Claude Judge）が「両案の**不一致点（disagreements）**・トレードオフ・リスク」を構造化抽出。不一致が大きい場合のみ人間 Gate を発火する。
  - **実装後レビュー**：実装モデルと**別ベンダー**の fresh レビュワーを観点別（Correctness / Security / Test Rigor）で並列実行 → 独立 `Judge` が重複除去・根拠検証を行い、**根拠つき `blocking`（`wrong`）が 1 件でもあれば自動マージ拒否権（veto）を発動**。
  - **修正ラウンドの文脈最適化**：レビュワーと Judge は毎回 `session: { mode: "fresh" }` で先入観を絶つ一方、修正担当（`implement`）だけは `session: { mode: "same_step" }` で前回セッションを継続させ、コードベース再探索の無駄を省く（cezar `review-council` 方式）。

#### ③ 暴走・無限ループ防止（多層フェイルセーフ）
1. **収束監視ジャッジ（TAKT `loop_monitors` 進化版）**：
   - ループ 2 回目以降、修正前後の `git diff` ハッシュと未解決指摘リストを比較し、**「前ラウンドと同一差分」または「同一根本原因の指摘が 2 回連続」**なら即座に `loop_stalled` で打ち切り、人間 Gate へエスカレーションする。
   - 判定ジャッジは必ず `fresh` セッションかつ `empty_readonly_dir` で実行。
2. **ハード上限（コスト・時間・イテレーション・停止ウィンドウ）**：
   - Step 単位 `timeoutMs`、Run 単位 `maxCostUsd` / `maxSteps`、さらに VM 運用時の停止前カットオフ（例 `00:20 JST` 以降は新規長大ランを起動せずキュー保留）をランタイム標準のミドルウェアとして組み込む。
3. **無音巡回（TAKT Goal Patrol 方式）**：
   - 定期チェック・バックログ監視を入れる場合も、人間操作より低優先度・異常ゼロなら通知ゼロ・重複蓄積なしを徹底。

#### ④ 裏で走る Scorer ＋ ベンチマーク比較 ＋ 失敗カプセル（OFS × Archon `observes` × OWNER 設計）
- **非同期 Scorer（`observes: true`）**：本番ラン完了後、`samplingRate` に従ってバックグラウンドでルーブリック採点（例：コード品質・テスト根拠・トークン効率・過剰変更度）を実行し、`scores` テーブルへ保存。採点失敗しても本番ランの成否や item 状態は一切変わらない。
- **Benchmark Suite（`suite.yaml` 相当）**：固定コミット SHA＋課題定義＋期待検証コマンドのセットを用意し、`ModelProfile` やパイプライン定義を変えた際に同一課題で「成功率・平均修正ラウンド数・PR あたりコスト・Scorer 平均点」を定量比較できるようにする。
- **失敗カプセルの自動永続化**：リトライ不能な失敗や人間が差し戻したケースは、サニタイズ済みの最小再現カプセル（数 KB JSON）を保存し、将来のベンチマークケースへ昇格させる。

#### ⑤ サンドボックス隔離境界（同一 UID の罠を踏まない）
- **最小権限の 4 境界**：
  1. **Secrets の Step 分離（cezar 教訓）**：GitHub App 秘密鍵・デプロイトークン等は **`tool`（出荷専用）ステップのプロセス環境変数にのみ短命注入**し、`ai` ステップには一切渡さない。
  2. **別 OS UID またはコンテナ隔離（Archon 教訓）**：オーケストレータ（SQLite・秘密鍵・ポリシー正本を所有）と、AI CLI 実行ワーカー（作業 worktree のみ書込可）を**別 UID（例 `factory-ctl` vs `factory-worker`）または Docker/gVisor コンテナ**で分離する。同一 UID が避けられないローカル開発時でも、ポリシー・ゲートスクリプトは `read-only` 領域に置き、別 AI 監査は**空の一時ディレクトリ（`empty_readonly_dir`）＋ stdin 差分渡し**で作業ツリーに触れさせない。
  3. **プロバイダ認証の事前チェック（OWNER 実機教訓）**：`agy login --status` や `devin` 無料モデル制約（`freeOnly: true`＋`.devin`/`.cognition` 混入拒否）をステップ起動前の preflight で機械検査し、ハングや意図しない有料課金を fail-closed で防ぐ。
  4. **出荷シーケンスの最終関門固定（OWNER `centralized-gate-design.md` 継承）**：`gh pr merge --auto` は必ず「既存予約解除 → push → PR 更新 → GitHub Rulesets API で Actions 固定必須 CI 確認 → `--match-head-commit <HEAD_SHA>` で最後の 1 手」に固定する。

---

### 4.4 絶対にやってはいけないアンチパターン（競合の屍から学ぶ教訓）

| # | アンチパターン | 踏んだ競合・一次根拠 | なぜ致命的か | OWNER 自作工場での回避策 |
|---|---|---|---|---|
| **1** | **YAML ＋ 暗黙イベントバインディングの爆発** | Archon Software Factory（`.pack/pack.yaml` に **82 bindings**・36 YAML 分断）、TAKT（`docs/workflows.md` 124KB・64段ネスト） | フローの全体像・型・到達性が読めなくなり、ちょっとしたレシピ変更で連鎖破壊が起きる | **TypeScript コードファースト**の合成 API（Effect 志向）で定義し、モデル配役だけ別ファイルに分離する |
| **2** | **自然言語エッジ遷移に制御を委ねる** | Warp Open Factory Spec（`blueprint` の自然言語 `when:` 遷移） | 毎回ルーティングが揺れ、ユニットテストも静的診断（`doctor`）も不能になる | 分岐はすべて**決定論述語**か**厳格な JSON Schema 出力の列挙値**に限定する |
| **3** | **巨大モノリス＋ファイル直書き永続化** | cezar（`run.ts` 729KB / `server.ts` 717KB / `store.ts` 156KB / NDJSON バイトオフセットカーソル 39.7KB） | 変更のたびに全体が壊れ、クラッシュ時の部分書込・並行ロック・履歴検索が地獄化する | **SQLite（WAL）の Append-Only Event Log**＋Effect `Layer` による厳密なモジュール分割（Engine / Store / Provider / Broadcaster / Gate） |
| **4** | **AI と制御プレーン・秘密鍵の同一 UID 同居＆無認証承認口** | Archon（`archon-srv` 同一 UID、無認証 `wait:`、`/tmp` ソケット `owner_lost`） | プロンプトインジェクションや暴走 AI が設定・トリガー・秘密鍵を書き換え可能になる | オーケストレータと AI ワーカーの UID/コンテナ分離、Secrets は決定論 `tool` ステップのみ、Gate 承認は SHA 固定＋認証必須 |
| **5** | **テキスト末尾センチネルやログ文字列パースへの依存** | cezar（`CEZ:VERDICT <name>` 文字列パース）、Pixel Agents 初期（`STATUS_TO_TOOL` プレフィックス逆算） | プロバイダや出力形式が少し変わるだけで分岐・UI 描画が静かに壊れる | 分岐は JSON Schema 構造化出力（best-effort 時は検証＋自動 reask）、全 View はランタイム発行の**型付きセマンティックイベント**のみ消費 |
| **6** | **決定論チェックなしの AI レビュー丸投げ＆単純多数決** | Archon 公式工場（機械ゲート欠如）、一般的なマルチエージェント多数決 | コメントアウト・型・秘密漏洩に高価な AI 枠を浪費し、同系モデルの共通盲点を見逃す | **先出し決定論ツール＋`Machine Checked` 置換**、および**異ベンダー非対称ロール＋根拠つき `wrong` 1件即拒否権** |
| **7** | **HTTP 接続寿命に縛られた一時ストリーム配信** | 従来の SSE 実装・DB ポーリング仲介（Archon `dashboard-event-poller.ts`） | ブラウザリロード・スマホのスリープ・ネットワーク瞬断で進捗が飛び、途中参加やリプレイができない | **SQLite `run_events` をストリーム正本**とし、`run.snapshot`＋`afterSeq` 再接続＋純粋関数リプレイを最初から組む |
| **8** | **失敗のたびにプロンプトへ無制限追記する自己改善** | `other-project/docs/self-improving-workflow.md` で整理済みの Goodhart / 指示矛盾リスク | 数週間でプロンプトが矛盾・肥大化し、肝心の制約を AI が無視し始める | 改善優先順を **①既存 lint/型 → ②回帰テスト → ③ast-grep/決定論チェック → ④行数予算つきプロンプト差し替え** に固定し、Scorer/Benchmark で定量検証する |

---

## 5. 一次ソース・参照 URL／ローカル根拠一覧

### GitHub リポジトリ・公式仕様（2026年12月18日 確認）
- **Archon**: https://github.com/coleam00/Archon (`v0.19.0`, `packages/workflows/src/schemas/{dag-node-base,dag-node,workflow}.ts`, `packages/provider-contract/src/`, `packages/server/src/adapters/web/{dashboard-event-poller,sse-writer,workflow-bridge}.ts`)
- **Archon Software Factory**: https://github.com/dynamous-community/archon-software-factory (`.pack/pack.yaml`, `.pack/models/recommended.yaml`, `README.md`)
- **cezar**: https://github.com/open-mercato/cezar (`v0.22.0`, `packages/contract/src/{workflows,events}.ts`, `packages/cezar/src/workflows/{run,graph,templates}.ts`, `packages/cezar/src/runs/{store,event-history}.ts`, `packages/web/src/lib/workflow-graph.ts`)
- **TAKT**: https://github.com/nrslib/takt (`docs/{workflows,goal-management,formal-verification,cli-reference,observability}.md`, `builtins/en/facets/instructions/loop-monitor-reviewers-fix.md`)
- **Open Factory Spec**: https://github.com/warpdotdev/open-factory-spec (`v0.2.0`, `SPEC.md`, `docs/{blueprints,scorers}.md`, `schemas/{factory,scorer,runner,benchmark-suite}.schema.json`)
- **Pixel Agents**: https://github.com/pablodelucca/pixel-agents (`v1.7.0`, `core/src/messages.ts`, `webview-ui/src/office/{types,toolUtils}.ts`)
- **AG-UI Protocol**: https://github.com/ag-ui-protocol/ag-ui (`release/2026-12-15`, `sdks/typescript/packages/core/src/generated/types.ts`)
- **Fabro**: https://github.com/fabro-sh/fabro (`README.md`, `.fabro/workflows/implement-issue/workflow.fabro`)
- **Machinist**: https://github.com/owainlewis/machinist (`v0.6.0`, `README.md`)
- **Multica**: https://github.com/multica-ai/multica (`v0.16.1`)
- **OpenAI Symphony**: https://github.com/openai/symphony (`SPEC.md`)
- **Mastra**: https://github.com/mastra-ai/mastra
- **Vercel Workflow SDK / DevKit**: https://workflow-sdk.dev/
- **Effect (`@effect/workflow`)**: https://effect.website/
- **LangGraph / Inngest / Restate / Trigger.dev / LlamaIndex Workflows / ACP**: 各公式ドキュメント（2026-12 Web 検索確認済み）

### ローカル運用ドキュメント根拠（読み取り専用参照）
- `/Users/me/ghq/github.com/example/other-project/docs/official-factory-migration.md`
- `/Users/me/ghq/github.com/example/other-project/docs/centralized-gate-design.md`
- `/Users/me/ghq/github.com/example/other-project/docs/self-improving-workflow.md`

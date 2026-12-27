# 自作カスタムパイプライン × ヘッドレス工場：競合参照・設計抽出レポート（Claude Opus 5.5 / 2026-12-18）

## 0. 調査方法と凡例

- 調査日：2026-12-18。GitHub の実ファイル（`gh api` で tree / contents / releases を参照、必要時のみ `mktemp -d` への浅いクローン、コード実行なし）、公式ドキュメント、リリースノート、Issue を一次情報として確認した。持ち主の既存資料 `other-project/docs/*.md` は読み取りのみ。
- 主要リポジトリの実在・更新日は最後に抜き取りで再確認済み（いずれも 2026-12 に push あり、archived なし）：`coleam00/Archon`（★24.1k）、`dynamous-community/archon-software-factory`（★39）、`open-mercato/cezar`（★1.27k）、`nrslib/takt`（★1.52k）、`warpdotdev/open-factory-spec`（★1.62k、`schemas/` に 9 スキーマ）、`ag-ui-protocol/ag-ui`、`agentclientprotocol/agent-client-protocol`、`pixel-agents-hq/pixel-agents`（★10.7k）、`vercel/workflow`、`Effect-TS/effect`（`packages/effect/src/workflow/` に `Activity`・`DurableDeferred`・`DurableQueue`・`WorkflowEngine` 等）。
- 凡例：**【事実】** は根拠（URL またはリポジトリ相対パス）つきで確認したもの。**【推論】** は設計上の解釈・提案。**【未確認】** は裏が取れなかったもの。
- ブリーフ記載の名称と実在名のずれ（重要）：
  - cezar の「v0.21+」：npm の `latest` は `0.20.0`（2026-11-15）。0.21 は CHANGELOG に `0.21.0 (2026-12-17)` があるが npm では PR プレビュー版のみ。`package.json` は既に `0.22.0`、`0.22.0-nightly.20261218` あり。
  - TAKT の「Goal Patrol」：その名前は確認できず。実在するのは manager の見回り（`manager.patrol_interval`、既定 1800 秒、`kind:'patrol'`、問題なしなら通知しない）。用語も「ピース」ではなく現在は `workflow` / `step`。
  - `@effect/workflow` は `effect` 本体に統合され `effect/workflow`（effect@4.2.x）。cluster も `effect/cluster`。
  - Factory.ai の Missions は deprecated、後継は Workstreams。Kiro の「Recipes」という独立機能名は確認できず（Workflows は 2026-09-30 発表）。
  - LlamaIndex の TS 版 `workflows-ts` は deprecated かつ archived。
  - `pablodelucca/pixel-agents` は `pixel-agents-hq/pixel-agents` に移転（旧 URL はリダイレクト）。

---

## 1. カテゴリ別・全体比較表

### 1-A. 直接競合（ソフトウェアファクトリ／エージェント工程エンジン）

| 対象 | 定義方式 | 並列 / ループ制御 | 外部ツール統合 | イベント配信 | 状態永続化 | 盗むべき核 | 反面教師としての弱点 |
|---|---|---|---|---|---|---|---|
| **Archon**（dev `8b3d77f`, v0.19.0） | YAML（zod スキーマ `workflowBaseSchema` / `dagNodeBaseSchema`）。ノードは `kind` 判別の合併型（`agent`/`exec`/`halt`/`wait`/`loop`/`loop_group`/`workflow`/fan-out） | 位相順「層」並列、`fan_out{items,as,max_parallel,join}`。`loop`（`until_bash`/`until_field`）、`loop_group`（`until_bash` のみ）、`max_iterations`、`on_exhausted` | `exec` ノード（`bash:`/`script:`、`runtime: bun|uv`）。プロバイダは `IAgentProvider` プラグイン（ACP v1＋`_archon/*`拡張、stdio） | SSE だが 3 方式混在（会話＝メモリバッファ 500 件/60 秒、ダッシュボード＝DB poller の「再取得合図」、attention＝`Last-Event-ID`）＋ provider events のカーソル pull（`attemptId`,`seq`） | SQLite/Postgres。`remote_agent_workflow_runs` / `_workflow_events(event_order…)` / item 系テーブル | `result`→必ず 1 回の `settled`、`heartbeat`、失敗クラス列挙、散文 `until` 廃止、事実は script・判定は AI・決定は script（landgate）、shadow モード | 配線主権が DAG と 82 本の binding に分裂、配信 3 方式、意味論の層過多、プラグインプロトコルが 3 週間で 6→8、単一 UID 同居 |
| **Archon Software Factory**（main `7c29c13`） | `.pack/pack.yaml`（1,371 行：`inputs`＋`bindings` 82 本）＋約 31 ワークフロー | ステージ間は `run_ended{workflow,outcome}` binding で連鎖。`land` は CI 赤待ち `loop_group`（`max_iterations: 96`） | script ノードで事実収集（`unchecked`/`sizes`/`ruling`/`policy`） | Archon 準拠 | Archon 準拠＋item テーブル | `land_gate: shadow|policy`、`drain: off|shadow|ask|auto`、`evals/` の段階別回帰セット | 工場の全体像が YAML DAG に現れない（`archon pack graph` が必要）、binding 登録の遅さ（#6361） |
| **cezar**（main `bc5936ed22`） | `.ai/cezar/workflows/*.yaml`、`version: 2` で `nodes`/`edges[{from:"node.port",to}]`/`layout`。22 ノード種別、ポートは種別ごとに固定（`NODE_PORTS`） | 同時実行ノードは常に 1（D1）。`fork`（2–4 ブランチ、各々別 worktree）/`join wait: all|any`。循環は `loop.repeat` 経由のみ（静的検査）、ループカウンタは run 中リセットなし（D18） | `check` ノード、`git.*`/`github.*`/`notify.webhook` 組み込みノード | SSE `GET /api/v1/runs/:id/events`（`{seq,ts,stepId?,type}`、`afterSeq`/`cursor` 再開）＋ workspace stream | `~/.cezar/runs.json`（全 run 索引、debounce 1 秒＋rename）＋ `runs/<id>.ndjson` | verdict＝出力ポート、`CEZ:VERDICT` 1 回だけ催促、`from.port->to` 遷移ログを UI で集計して `×N` 表示、ループ戻り辺の破線 | `run.ts` 13,382 行・`server.ts` 12,573 行のモノリス、JSON ファイル DB、辺通過がイベントで流れない、`taken` 500 件上限 |
| **TAKT**（npm `takt` 0.81.0） | YAML：`steps`（`persona`/`policy`/`instruction`/`session_key`/`machine_checks`/`rules`）、`loop_monitors`、facet マップ | `parallel:` 子 step＋親 `rules` で `all("approved")`/`any("needs_fix")`。`max_steps`、`LoopDetector`（既定 warn） | `machine_checks`（`executor: builtin|command`、`check.yaml`）、`quality_gates` | NDJSON ログ（`step_start`/`phase_*`/`workflow_*`）、OTel、Web UI は `fs.watch`→全体スナップショット SSE | `.takt/runs/<slug>/{meta.json,logs/*.jsonl,reports/,operations/journal.json}`、ファイルロック＋CAS | Phase1→**決定論チェック**→Phase2→判定、チェック fingerprint でレビュー重複指摘を抑制、`session_key` に provider/model を含める、`workflow doctor` | 同一指摘ループの打ち切りが AI judge 頼み、配信が全量スナップショット、設定層が深い |
| **Open Factory Spec / Warp Factories**（OFS v0.2.0） | `factory.yaml`＋`stages/*.md`・`workers/`・`runners/`・`scorers/`・`benchmarks/`。未知キー拒否、`x-` 拡張のみ | 遷移 `to: [{stage, when}]` の `when` は**自然言語**。並列・合流・反復上限の語彙なし（Issue #9 等） | `runners/*.yaml`（Docker イメージ、`instanceShape`、`setupCommands`）、`networkPolicy`、`hooks`（strict） | **仕様にイベント形式なし**。Warp API は run 状態の取得のみ（ストリーム未確認） | Warp SaaS 側 | Scorer（ルーブリック＋`labels`＋`passingScore`＋`samplingRate`）、`suite.yaml`（構成比較・SHA 固定タスク）、自己改善 PR（失敗 25 件 or 7 日で起動） | 散文遷移で再現不能、反復上限なし、公式サンプル 0/21 がスキーマ不通過（#2）、ログ取り出し口なし |

### 1-B. コーディング工場系（隣接）

| 対象 | 定義方式 | 並列/ループ | 配信 | 永続化 | 盗むべき核 | 弱点 |
|---|---|---|---|---|---|---|
| machinist（Go） | `factory.yaml` の `pipelines.<n>.steps[]`（`run`/`agent`/`gate`/`trigger`）、`extends`/`before`/`after` | 分岐・ループ・並列なし（`docs/factory.md`） | 単調 `sequence` 付き JSONL、`GET …/events?after=<seq>` | SQLite/Postgres、run リース 10 分＋heartbeat、`resume_from_step` | seq カーソル追いつき、リースによる run 引き継ぎ | DAG なし、ポーリング |
| dagu（`dagucloud/dagu`, v2.30.1） | YAML `depends`、`action:`（`harness.run`/`mcp.call`/`human.task`/`router.route`） | `parallel.items`、`repeat_policy{until,condition,limit}`、`retry_policy` | トピック多重化 SSE（`dagrun`/`steplog`）、10 秒 heartbeat | run ごと `status.jsonl` 追記 | エージェント CLI ストリームパーサ約 12 種、conformance テスト | GPL-3.0、エージェント意味論が薄い |
| AWS Kiro Workflows | `.kiro/workflows/*.workflow.yaml`：`step`/`sequence`/`repeat`/`parallel`/`watch`/`include` | `joinPolicy: all|allSettled|any`、`maxIterations`＋`onMaxIterations: abort|continue|pause`、`watch`（`github-pr`/`command`、`cursor` 付き） | `kiro-cli chat --no-interactive --output-format stream-json` | 【未確認】 | 小さく閉じたノード語彙、反復上限時の 3 択 | 永続化不明 |
| Factory.ai Droid | `droid exec -o stream-json|stream-jsonrpc|acp` | Workstreams（Missions の後継） | stream-json（`system`/`message`/`tool_call`/`tool_result`/`completion`/`error`） | SaaS | 出力用 stream-json と制御用 JSON-RPC の二層 | 主力機能の短命廃止 |
| Amp Code | `@ampcode/plugin`（Bun 実行、`amp.on('tool.call')`→allow/reject-and-continue、`agent.end`→continue） | なし（パイプライン層なし） | `amp -x --stream-json`、`--stream-json-input` で割り込み | SaaS | 型付きフック戻り値 | オーケストレーション層なし。Portals は実行環境の Web 公開でありパイプラインではない |
| Runfusion/Fusion（TS） | ビジュアル Workflow Editor、タスクごと worktree | 【推論】プロンプト駆動（ADR 自認） | `GET /api/events` 多重化 SSE、**再接続後に正本を取り直す契約** | 2026-07 に SQLite→Postgres 移行 | 再接続契約の明文化 | オーケストレーションが散文頼み |
| Ironclad/rivet | ノードグラフ IDE、循環は LoopController のみ | — | リモートデバッガ（WebSocket） | 【未確認】 | ループ専用ノード | 2025-08 以降実質休眠 |
| Pontia（Rust＋Bun/Svelte、★21） | JSON `nodes[]`＋`depends_on`、上流出力を `<dependency>` で注入 | DAG | 【未確認】 | SQLite | 実行中ノードへの割り込み `workflow send --node` | 小規模 |
| Jaade | macOS ADE（クローズド） | Automations、Wait Until | 【未確認】 | 実行ごとにプロンプト・モデル・差分・トークン保存 | 実行記録の粒度 | ヘッドレスなし |
| Multica（★60.8k） | Issue をエージェントに割当、ローカルデーモンが CLI 検出 | — | WebSocket | Postgres＋Redis | CLI 自動検出 | 決定論パイプラインなし |

### 1-C. 新規発掘（2026 年後半）

| 対象 | 要点 | 盗む | 注意 |
|---|---|---|---|
| Mastra Factory（`mastra-ai/template-factory`, 2026-10-27） | Issue→レビュー済み PR の TS テンプレート | TS 系最近接の競合として定点観測 | Postgres＋pgvector 必須、定義方式【未確認】 |
| SuperPlane 1.0（Go, ★10.6k） | リポジトリ内 YAML `kind: Automation`、各ステップは `bash`/`prompt`/`javascript` のどれか 1 つ。CI 失敗出力をエージェントへ戻すループ | **決定論ステップと LLM ステップを同じ階層に並べる**設計 | Go、汎用寄り |
| Optio（`jonwiggins/optio`, TS） | トリガー 15 種、K8s/ローカル worktree | セッション状態「再接続中/再開可能/喪失」の明示、**結果が不確かな実行の再試行前に人間判断を必須化** | Postgres＋Redis |
| SWE-AF（`Agent-Field/SWE-AF`） | 非同期 HTTP 投入口 | 失敗時に盲目的再試行せず DAG を作り直す | — |
| Orchestrator.inc（旧 ComposioHQ/agent-orchestrator, ★16k） | CI 失敗・レビューコメントを担当ワーカーへ自動差し戻し | 差し戻しのルーティング | — |

### 1-D. コードファースト耐久ワークフロー基盤

| 対象 | 定義 | 合成 | 人間入力 | 永続化モデル | ストリーム | 盗む | 避ける |
|---|---|---|---|---|---|---|---|
| Mastra（@mastra/core 1.90） | `createStep({id,inputSchema,outputSchema,resumeSchema,suspendSchema,stateSchema,execute})` | `.then/.parallel/.branch/.foreach/.dowhile/.dountil/.map/.sleep`→`.commit()`（`waitForEvent` は removed） | `suspend`/`run.resume({step,resumeData})`、`timeTravel` | スナップショット→`storageVersion: 2`（experimental）で `seq` 付き追記エントリに作り直し中 | `workflow-step-start/result/suspended/progress…`、payload は緩い型。`observeStream()` は同一プロセスでないと空 | 4 スキーマ Step、execute 引数の形 | 再接続がプロセス内メモリ依存、緩い型 |
| Inngest（4.28） | `step.run/sleep/waitForEvent/waitForSignal/invoke/ai/realtime.publish` | 関数内コード | `waitForEvent`/`waitForSignal` | ステップ結果メモ化（本体再実行） | 型付き `realtime.channel({topics})`、durable/ephemeral publish を API で区別 | topic 型定義の共有、永続/一時 publish の分離 | SaaS 前提 |
| Trigger.dev（v4.9） | task | — | `wait.createToken`→`wait.forToken`→外部 `wait.completeToken`（ブラウザからも完了可） | プロセス checkpoint（コード版固定） | Streams v2（`.pipe/.append/.read`、自動再開、input streams で双方向） | **承認を token ID 化** | checkpoint はインフラ依存 |
| Vercel Workflow DevKit（workflow 5.13） | `"use workflow"`/`"use step"`（SWC 変換） | 通常コード | `defineHook({schema}).create()`→外部 `.resume(token,payload)` | イベントログ再生。`world-local` は SQLite 1 本、**1 イベント＝1 トランザクションで状態ビューも更新** | `streams.get(runId,name,startIndex)`、チャンク連番、負 index で末尾相対 | **最良の参照実装**（World=Queue+Streamer+Storage＋capabilities） | コンパイラ変換依存、`REPLAY_DIVERGENCE`/`CORRUPTED_EVENT_LOG` と戦う宿命 |
| Restate（sdk 1.19） | `ctx.run(name, fn)` | `RestatePromise.all/race` | `ctx.awakeable`、`ctx.promise(name)`（DurablePromise） | サーバ側ジャーナル再生 | — | 名前付き durable promise、`ctx.rand`/`ctx.date` | 別サーバ必須 |
| Effect `effect/workflow` | `Workflow.make`、`Activity.make({name,success,error,execute})` | Effect そのもの | `DurableDeferred.make(name)`→`token`→外部 `succeed/fail` | Activity 結果を `(name, attempt)` キーで保存し本体再実行。`SingleRunner`＋SQL 保存（sqlite 方言あり） | 配信 API なし。`PubSub.unbounded({replay:n})`、`effect/eventlog` | 成功/失敗/再開をスキーマで持つ契約、`Suspended` を値で返す | `@stability unstable`、cluster 前提の重さ |
| LangGraph（JS） | StateGraph | ノード/エッジ | `interrupt(v)`→`new Command({resume})`、**ノード先頭から再実行**、index 突合 | Checkpointer スナップショット、time travel 分岐 | `StreamMode = values|updates|debug|messages|checkpoints|tasks|custom|tools` | **購読時にモード（チャネル）を選べる分離**、`Durability = exit|async|sync` の明示 | 副作用二重実行、index 突合 |
| LlamaIndex Workflows（Py） | `@step` Event→Event | イベント型ルーティング | — | `Context.to_dict()` スナップショット（at-least-once） | `stream_events(expose_internal=True)` | fan-in バッファ | 流れの静的可視化が困難。TS 版は archived |
| Temporal / DBOS / Absurd / OpenWorkflow / Hatchet | — | — | — | Temporal＝決定論サンドボックス、DBOS＝Postgres 専用、Absurd＝Postgres SQL 1 本（`ctx.step`/`ctx.awaitEvent`）、OpenWorkflow＝Bun＋`--backend sqlite`【詳細未確認】 | — | Absurd の構造の簡潔さ | Bun で Temporal 級の決定論強制は非現実的 |

### 1-E. ヘッドレス配信プロトコル・可視化

| 対象 | 要点（【事実】） | 盗む | 足りないもの |
|---|---|---|---|
| AG-UI（`PROTOCOL_VERSION="1.0"`、2026-09-17 固定） | `EventType` 31 種：`RUN_STARTED/FINISHED/ERROR`、`STEP_STARTED/FINISHED`、`TEXT_MESSAGE_*`、`TOOL_CALL_*`、`STATE_SNAPSHOT`/`STATE_DELTA(JsonPatch)`、`MESSAGES_SNAPSHOT`、`ACTIVITY_SNAPSHOT/DELTA`、`REASONING_*`、`SUBAGENT_*`、`CUSTOM`、`RAW`。割り込みは `RUN_FINISHED.outcome = interrupt{interrupts[]}`、再開は次ランの `resume[]` | ワイヤー互換性、`ACTIVITY_*`（カード用）、`CUSTOM{name,value}` | **seq・イベント ID・stepId・attempt がない**。`STEP_STARTED` は `stepName` のみ。割り込みが「ラン終了型」で並列工場と不整合 |
| ACP（Zed 系、schema v1.39.0 / v2.0.0-beta.8） | `session/update` の `sessionUpdate`：`agent_message_chunk`/`agent_thought_chunk`/`tool_call`/`tool_call_update`/`plan`/`usage_update`/`subagent_update` 等。`ToolKind = read|edit|delete|move|search|execute|think|fetch|switch_mode|other`、`ToolCallStatus = pending|in_progress|completed|failed`、`session/request_permission`（`allow_once|allow_always|reject_once|reject_always`） | **プロバイダ入力側の正規化語彙**（claude-agent-acp、codex-acp、`gemini --acp` 等が対応）、`ToolKind` を描画ヒントに流用 | 工場（グラフ）レベルの概念がない |
| A2A v1.0.1 / MCP / Vercel AI SDK | A2A `TaskState`（`INPUT_REQUIRED` 等）、`TaskArtifactUpdateEvent{append,last_chunk}`、`SubscribeToTask`。MCP tasks は 2026-07-28 版で拡張 `io.modelcontextprotocol/tasks` へ移動。AI SDK UI stream は `data-${name}{id?,data,transient?}` | アーティファクトの追記チャンク、`transient` フラグ | — |
| n8n | push：`executionStarted`/`nodeExecuteBefore{nodeName,sequenceNumber}`/`nodeExecuteAfter{itemCountByConnectionType}`（本体は後続 `nodeExecuteAfterData`）/`executionWaiting`/`executionFinished`。保存：`runData[nodeName]: ITaskData[]`（**配列添字＝runIndex＝ループ回数**）、`ITaskData.source[]{previousNode,previousNodeOutput,previousNodeRun}`＝**どのエッジを通ったか** | runIndex と source によるループ・辺の復元、メタと本体の分割送信 | イベント seq によるリプレイは弱い |
| React Flow / xyflow | `Edge.animated`、`NodeStatusIndicator`（`initial|loading|success|error`）、Animated SVG Edge | 描画部品 | — |
| Temporal UI / Dagster | `HistoryEvent{event_id 単調, event_type}`、`ActivityTaskStarted{scheduled_event_id, attempt}`。Dagster `STEP_UP_FOR_RETRY/RESTARTED/SUSPENDED/RESUMED` | 「予定→開始→完了」三段と attempt の分離 | — |
| pixel-agents（★10.7k） | 入力は Claude Code **hooks**（`SessionStart`/`PreToolUse`/`PermissionRequest`/`Stop` 等）、フォールバックで `~/.claude/projects/*.jsonl` をヒューリスティック解析。CLI 非依存の `AgentEvent`（`toolStart|toolEnd|turnEnd{awaitingInput}|subagentStart/End|permissionRequest|sessionStart/End`）に正規化。キャラ状態 `idle|walk|type`、読み系ツールで読むアニメ、吹き出し（…＝許可待ち、✓＝ターン完了） | **ドメインイベント→アバター状態の写像表**、正規化層 | JSONL 推測は脆い（hooks 優先は正しい） |
| claude-office / agent-flow / pixtuoid / disler observability | claude-office：hooks→FastAPI→WebSocket→PixiJS、boss/employee、コンパクション＝ゴミ箱演出、イベント行 ID キーで replay。agent-flow（★1.85k）：hooks＋Codex `rollout-*.jsonl` からノードグラフ＋タイムライン、JSONL 再生。disler：hooks→HTTP→Bun→SQLite→WebSocket→Vue | 同一ログから Graph と Timeline を両方出す、Bun＋SQLite 構成の実例 | いずれも単一エージェント観測で、工場の工程概念はない |

---

## 2. 重点 4 対象の「盗むもの」「捨てるもの」精密仕分け

### 2-1. Archon 本体＋Archon Software Factory

**盗むもの**

1. **完了シグナルの一本化（【事実】`packages/provider-contract/README.md`, `src/events.ts`）**：プロバイダストリームは `ProviderEvent*` → 任意 `session` → `result` → 必ず 1 回の `settled`。ノード完了は `settled` で判定し、`heartbeat` でアイドル監視。→ 自作の Step 実行も「結果確定」と「後始末完了」を分ける。
2. **失敗クラスの列挙と、再試行責任の所在（【事実】`failure.ts`）**：`auth | quota_exhausted | budget_exceeded | misconfigured | rate_limited | overloaded | transient | schema_unmet | unknown`。プロバイダは自分で再試行せず、エンジンがクラスで決める。→ そのまま Effect のタグ付きエラーにする。
3. **能力宣言と適合テスト（【事実】`capabilities.ts`, `src/conformance.ts`）**：`sessionResume`/`sessionFork`/`mcp`/`hooks`/`costReporting` 等。→ CLI アダプタ（claude/codex/agy/devin）ごとに能力を宣言させ、共通の conformance テストを通す。
4. **ACP 準拠のプロバイダイベント名（【事実】`agent_message_chunk`/`tool_call`/`tool_call_update`/`state_update`/`heartbeat`）**：入力側語彙を ACP に揃える判断は正しい。
5. **ループ終了判定の機械化（【事実】`schemas/loop.ts`、散文 `until:` 廃止）**：`until_bash`/`until_field` のみ。→ 自作では「ループの終了条件は Effect<boolean> の決定論チェックか、スキーマ化された出力フィールド」に限定する。
6. **事実収集と判定と決定の分離（【事実】ASF `landgate.yaml`）**：script ノードで `facts{checks,head,merges,size,protected}` を集め、AI `gate` は strict `output_format` で `failed[]` と `ruling` を返すだけ、最終 `land|ask` は script `end` が出す。持ち主の中央集約ゲート設計（「自動マージを許可できるのは機械チェックだけ、AI は veto のみ」）とも一致。
7. **shadow モードと replay eval（【事実】`land_gate: shadow|policy`、`drain: off|shadow|ask|auto`、`evals/`）**：新しい判定ロジックはまず影で走らせて記録だけし、データで比較してから昇格。
8. **人間承認フォームの固定（【事実】`schemas/wait-node.ts`）**：`wait: {attention, form: message|approval|select|multi_select, options, recommendation:{option,why,confidence}}`。推奨案と確信度を必ず添える形式は、N 択 Artifact Gate にそのまま使える。
9. **provider events のカーソル pull（【事実】`GET /api/workflows/runs/{runId}/provider-events?step&attemptId&afterSeq`、エンベロープ `attemptId`,`seq`,`observedAt`）**：細粒度チャンクを attempt 単位の別系列にする発想。

**捨てるもの**

1. **配線主権の分裂**：ステージ間の連鎖が YAML DAG の外（82 本の `run_ended` binding）にあり、`archon pack graph` を使わないと全体が見えない。持ち主の運用記録（`other-project/docs/official-factory-migration.md`）にある onboard・hold・webhook-sources 再生成・ラベル intake 取りこぼしの手間はここが源。→ **自作では「パイプライン全体が 1 つのコード（1 つの IR）に必ず現れる」ことを不変条件にする。**
2. **ライブ配信の 3 方式混在**（メモリバッファ／再取得合図／カーソル）。Issue #5212（SSE リプレイ欠落）。→ 単一の追記ログ＋seq カーソルに統一。
3. **意味論の層過多**：ノードモード 9 種、`trigger_rule` 4 種、`context` 4 種、ループ 2 種、`observes`、`include`、item と binding。→ 合成プリミティブは 6〜7 個に絞る（§4-①）。
4. **外部契約の不安定さ**：プラグインプロトコルが v0.19.0 の `6` から dev HEAD で `8`（`_archon/list_models` 必須化）、不一致は `PluginProtocolMismatchError`。【推論】持ち主の `own-agy-provider` は protocol 6 契約のため次リリースで切れる公算が高い。→ 自作では CLI アダプタは同一リポジトリ内の TS モジュールにし、プロセス間プロトコルを持たない。
5. **単一 UID でのサーバとランの同居**（`other-project/docs/centralized-gate-design.md` §8）：秘密鍵・`.env`・ループバックの認証エンドポイントに同一 UID から届く。→ §4-③ のサンドボックス境界。
6. **ゲート強制力の一部が AI の選ぶコマンドに依存**（`docs/factory-land-check.md`）。→ 出荷（push/merge）は AI が触れない制御プレーン側の Step だけが行う。
7. **SQLite 同時実行の詰まり**（Issue #6706、#3786）、**ラン `pending` 残留**（#6256）、**workflow source の非原子的書き込み**（#7851）。→ SQLite は単一ライター（1 プロセス 1 書き込みファイバ）＋WAL に設計で寄せる。

### 2-2. cezar

**盗むもの**

1. **verdict＝出力ポート（【事実】`packages/cezar/src/workflows/graph.ts` の `NODE_PORTS`、`run.ts`）**：ノードが宣言した verdict 集合がそのままポート名になり、エッジは `"node.port"` から張る。分岐が型として閉じる。→ 自作では AI Step の出力スキーマに `verdict: Literal<…>` を持たせ、ルーティングは verdict でのみ行う（散文解析なし）。
2. **マーカー欠落時の 1 回だけ催促**（`note: "no verdict marker — asking the agent once more"`、それでも無ければ `failed`）。→ 構造化出力の検証失敗時は「同一セッションで 1 回だけ修正依頼」→失敗クラス `schema_unmet`。
3. **未配線の失敗系ポート（`failed`/`fail`/`exhausted`/`reject`/`timeout`/`conflict`…）に出たら run 失敗**：暗黙の握りつぶしを防ぐ。
4. **循環は `loop.repeat` を通るもののみ（`graphIssues()` が repeat 辺を除いて DFS）＋ループカウンタは run 中リセットしない（D18）**：有限停止を静的に保証する最も安い仕組み。
5. **遷移ログ `from.port->to`（`graphState.taken`）を UI 側で集計し、2 回以上通った辺に `×N` を付けて太く、ループ戻り辺は破線（`loopEdges()`）、loop ノードに `n / max`**：Canvas ビューの表現仕様としてそのまま採用できる（ただしイベントで流す）。
6. **ノード表を zod 判別共用体で 1 か所に持ち、contract パッケージへ写して parity テスト**：→ Effect Schema で同様に。

**捨てるもの**

1. **13k 行の実行器・12k 行のサーバ**というモノリス。→ ランタイム・IR・アダプタ・配信を別パッケージに。
2. **JSON ファイルを DB 代わり**（`runs.json` 全量書き直し、1 秒 debounce でクラッシュ時欠落、複数 cockpit の lease＋再読込マージ）。
3. **辺通過がイベントとして流れない**（レコード再取得が必要）、`taken` の 500 件上限で長いループの `×N` が過小表示。→ `edge.traversed` を一級イベントにし、カウントは投影で無制限。
4. **同時実行ノード 1 つ（D1）**：単純さの代償として並列レビューが遅い。fork は子タスク化で回避しているが、自作では Effect の構造化並行性で素直に並列にする。
5. 【事実】review-council の 3 レビュアーは観点違いで、**組み込みの異種モデル合議ではない**（ノードごとに `runner`/`model` 指定すれば別モデル）。→ 「異種モデル」は自作の差別化点として明示的に設計する。

### 2-3. TAKT

**盗むもの**

1. **段階の分け方：Phase1（実行）→ 決定論チェック（`machine_checks`, `runAt === 'before_report'`）→ Phase2（レポート）→ Phase3（判定）**。AI に報告させる前に機械検査で落とす。required FAIL は同じ step へ差し戻し、`max_attempts` で `on_exhausted: abort|continue`。
2. **重複指摘の抑制（【事実】policy に `{{machine_check:<id>}}`、PASS かつ fingerprint 一致でレビュアーに `Machine Checked（id: …）`・`verified_current_source: true` を提示）**：「機械が保証した観点を AI に二度見させない」。→ 自作では機械チェック結果に `subjectHash`（対象ソースのハッシュ）を持たせ、レビュー Step のプロンプト生成時に「検証済み観点」として注入。
3. **証跡の保存形式**：`.takt/runs/<run>/machine-checks/.../attempts/<NNN>/{input,stdout,stderr,result}` と `summary.json`。→ 外部ツール Step の stdout/stderr を Artifact として content-addressed 保存。
4. **`session_key` 分離（`buildSessionKey()` が `session_key ?? persona ?? name` に provider と model を足したタプル）**：同じ役割でもモデルが違えばセッションを分ける。judge は常に新規セッション。
5. **指摘の同一性追跡（`finding_id` と `new/persists/resolved`）**。
6. **`takt workflow doctor`**（参照・ルーティング先・到達不能 step・レポート参照の静的検証）。→ 自作では IR に対する `factory doctor`（型・到達可能性・ループ上限・未配線失敗ポート・出荷 Step の位置）。
7. **無音の見回り**（`manager.patrol_interval`、別セッション、人間入力で中断、停止中分は取り戻さない、問題なしは通知しない）：工場の「詰まり検知」に流用。

**捨てるもの**

1. **同一指摘ループの打ち切りが AI judge 頼み**（`loop_monitors[].judge`、`LoopDetector` は既定 warn）。→ finding fingerprint の一致で**決定論的に**打ち切る。
2. **配信が全量スナップショット**（`fs.watch` ごとに全体を読み直し差分があれば送る）。
3. **設定の深い層**（facet マップ、persona/policy/instruction/knowledge/report_formats の継承）。→ コードの関数合成で置換。
4. ファイルロック＋CAS による中央状態。→ SQLite 1 ファイルで十分。

### 2-4. Open Factory Spec / Warp Factories

**盗むもの**

1. **Scorer（事後ルーブリック採点）の定義形（【事実】`schemas/scorer.schema.json`, `docs/scorers.md`）**：`labels[{value,score,description}]`（2 つ以上、合格と不合格を含む）、`passingScore`、`samplingRate`（0–100）、対象は `workers`/`stages`/`scopeMode: task` のいずれか 1 つ、本文＝ルーブリック。採点コストは全体の約 3%（Warp ブログ 2026-12-08）。→ 裏で走る Scorer として採用。ただし**出荷ゲートにはしない**（観測専用）。
2. **`suite.yaml` によるベンチマーク比較（【事実】`benchmark-suite.schema.json`）**：`configurations[{name, workers[{worker, model|harness}]}]` × `tasks[]`（`startingRepoRefs` は 40 桁 SHA 固定）× `correctnessScorer`。→ 「同じタスク群を構成 A/B で走らせて採点比較」をパイプライン変更の回帰テストにする。
3. **サンドボックス宣言の語彙（`runner.yaml`：`platform`, `instanceShape`, `setupCommands`、`networkPolicy{allowedHosts,deniedHosts}`（`{}` で全拒否）、`secrets` は名前のみ）**。
4. **ファクトリ全体の `hooks` は強制的に後置され、ワーカーから外せない／`strict:true` で失敗時拒否**：中央ポリシーを下位設定で外せない継承規則。
5. **自己改善ループ（Warp 実装、OFS 外）**：未レビュー失敗 25 件 or 最古 7 日で修正 run を起動し、プロンプト・スキル・設定の PR を「Regressions addressed」付きで出し、採用は必ず人間レビュー。持ち主の `self-improving-workflow.md`（Failure Capsule、台帳保留）と同型。
6. **未知キー拒否＋`x-` 拡張のみ**：スキーマを閉じる規律。

**捨てるもの**

1. **自然言語遷移**：`to: [{stage, when}]` の `when` は worker が評価する散文。同じ入力で経路が揺れ、再現・事後検証ができない（Issue #2 のコメントでは独自実行器が「散文評価を拒否し候補エッジを出して停止」する作りにした）。
2. **反復上限・タイムアウト・リトライの語彙がない**（`spec → spec` 自己ループ無制限）。
3. **`inputs`/`outputs` が散文**で、ステージ間データが型検証されない。
4. **並列・合流・外部イベント待ち・外部キャンセルがない**（#7/#8/#9/#10）→ 利用者が `x-collective.wait_for` 等で分裂。
5. **公式サンプル 21 件中 0 件がスキーマ不通過**（#2）：スキーマを CI で強制しないと仕様が腐る。
6. **イベント/ログ取り出し口がない**：ヘッドレス配信の観点ではゼロ点。

---

## 3. 追加発掘した競合・基盤・プロトコルからの重要知見

### 3-1. コードファースト Workflow から

1. **耐久実行の方式は 3 系統あり、本件には「ステップ結果キャッシュ型」が最適**【推論】
   - ジャーナル再生型（Temporal・Restate・Vercel）：本体を自由なコードで書けるが決定論の強制が必要。Vercel ですら `REPLAY_DIVERGENCE` の自動再リプレイと `CORRUPTED_EVENT_LOG` を持つ【事実】。Bun でサンドボックスやコンパイラ変換を自作するのは割に合わない。
   - ステップ結果キャッシュ型（Inngest・Absurd・DBOS・Effect `Activity`）：「Step の安定名（＋呼び出し順）→ 結果」をメモし、本体は再実行。SQLite の 1 テーブルで済み、名前の食い違いを即検出できる。
   - スナップショット型（Mastra v1・LangGraph・LlamaIndex）：保存が粗く blob が肥大。Mastra 自身が `storageVersion: 2` で `seq` 付き追記エントリに作り直し中【事実】。
   - 工場の Step は数分単位の粗い粒度（CLI 起動、ミューテーションテスト）なので、本体再実行のコストは無視できる。
2. **Vercel `world-local` が最良の参照実装**【事実】：SQLite 1 本（`bun:sqlite` 可）、`events.create` 1 回＝1 トランザクションでイベントと run/step/hook の状態ビューを同時コミット、ストリームのチャンクも同じトランザクションで採番、`streams.get(runId, name, startIndex)` で途中から読む。`World = Queue + Streamer + Storage` に `capabilities`。
3. **人間ゲートは「名前付き durable token」**【事実】：Trigger.dev `wait.createToken`/`completeToken`、Vercel `defineHook().create()`/`.resume(token)`、Restate `ctx.awakeable`、Effect `DurableDeferred.make(name)`→`token`。共通点は「ゲートを ID 化し、どの UI（Threadbear、Slack、Web、CLI）からでも同じ token で完了できる」こと。
4. **Effect の部品はほぼ揃っている**【事実】：`effect/workflow`（`Workflow.make`, `Activity.make`, `DurableDeferred`, `DurableClock`, `Result = Complete | Suspended`）、`SingleRunner`＋`SqlMessageStorage`（sqlite 方言）、`@effect/sql-sqlite-bun`、`PubSub.unbounded({ replay: n })`、`effect/eventlog`。すべて `@stability unstable` なので、**API の形を借りて実装は薄く自前**が安全【推論】。
5. **ストリームのチャネル分離と durability の明示**【事実】：LangGraph の `StreamMode`（`values|updates|messages|custom|debug|tasks|checkpoints|tools`）、`Durability = exit|async|sync`。Inngest の永続 publish（`step.realtime.publish`、メモ化される）と一時 publish の API 分離。→ 購読者がトピックを選び、トークン単位の差分は一時扱い。
6. **Step 契約は 4 スキーマ**【事実】：Mastra `createStep({inputSchema, outputSchema, suspendSchema, resumeSchema})`。人間ゲートの「何を見せて（suspend）何を受け取るか（resume）」を型にできる。

### 3-2. 配信プロトコルから

1. **AG-UI 1.0 はワイヤー形式として採用、ただしリプレイ・ループ可視化には不足**【事実＋推論】：seq・イベント ID・stepId・attempt がなく、`STEP_STARTED` は `stepName` だけ。割り込みはラン終了型（`RUN_FINISHED.outcome = interrupt`）で、複数ゲートが並列に開く工場と相性が悪い。→ AG-UI イベントを payload に丸ごと入れ、工場エンベロープを外側（または `metadata`）に載せる。工場固有は `CUSTOM{name:"fx.*"}`。
2. **ACP はプロバイダ入力側の正規化語彙**【事実】：claude（`claude-agent-acp`）、codex（`codex-acp`）、`gemini --acp`、Copilot、Cursor、OpenCode 等が対応。Archon も ACP 準拠。→ CLI アダプタの出力を ACP の `sessionUpdate` 語彙（`agent_message_chunk`/`tool_call`/`tool_call_update`/`plan`/`usage_update`）に正規化し、`ToolKind`（`read|edit|search|execute|think|fetch…`）を描画ヒントにする。ゲーム画面の「読む」「タイプする」アニメが生テキスト解析なしで決まる。agy・devin が ACP を話さない場合はアダプタで変換。
3. **n8n の保存構造がループ可視化の正解**【事実】：`runData[nodeName]: ITaskData[]` の添字＝runIndex＝ループ回数、`ITaskData.source[]{previousNode, previousNodeOutput, previousNodeRun}` で通過エッジを復元。push はメタ（`nodeExecuteAfter`）と本体（`nodeExecuteAfterData`）を分割。→ 自作では `iteration` と `edge.traversed` を一級イベントにする。
4. **Temporal の「予定→開始→完了」三段と attempt 分離**【事実】：`ActivityTaskScheduled/Started{scheduled_event_id, attempt}/Completed`。→ ノード状態に `queued`（予定）と `running` を分け、Game ビューで「キューで待つキャラ」を描ける。
5. **再接続後に正本を取り直す契約の明文化**（Fusion）と、**トピック多重化 SSE＋heartbeat**（dagu）【事実】。

### 3-3. ゲーム風・可視化 OSS から

1. **正規化層を必ず挟む**【事実】：pixel-agents は hooks と JSONL を CLI 非依存の `AgentEvent`（`toolStart|toolEnd|turnEnd{awaitingInput}|subagentStart/End|permissionRequest|sessionStart/End`）に落としてから描画。JSONL フォールバックはヒューリスティックで、hooks を既定にしている。→ 自作工場は最初から構造化イベントを出すので、この「推測」が不要になる点が最大の優位。
2. **アバター状態は少なくてよい**【事実】：pixel-agents は `idle|walk|type`＋読むアニメ＋吹き出し 2 種（許可待ち／完了）。claude-office は boss/employee、working/delegating/waiting、コンパクション＝ゴミ箱演出、ツール回数をホワイトボードに。→ ゲーム状態は `anim` 6 種程度＋`bubble` 3 種程度で十分表現力がある。
3. **同一ログから Graph とタイムラインを両方出す**（agent-flow）、**イベント行 ID キーの replay**（claude-office）、**hooks→Bun→SQLite→WebSocket**（disler）【事実】：Bun＋SQLite での観測基盤は実例あり。
4. 【推論】既存の可視化 OSS はすべて「単一エージェントの観測」で、**工程（ステージ・ゲート・ループ・並列合議）を持つ工場の可視化は空白**。自作工場が IR とイベントを持てば、ここは独自価値になる。

### 3-4. 市場の構造的な空白【推論】

- 状態を持つ競合は Postgres(+Redis) に寄っている（Fusion は SQLite から移行、Multica・Optio・Mastra Factory・DBOS・Absurd・Hatchet も Postgres）。**Bun＋SQLite＋Effect で TS ネイティブ、単一バイナリ級に軽い工場**は空いている。SQLite での同時実行詰まり（Archon #6706）は「単一ライター設計」で回避可能。
- 宣言型仕様（OFS）の利用者が求めている 4 点（コマンド判定ゲート、並列＋合流、外部イベント待ち、属性によるワーカー選択）は、コードファーストなら最初から書ける。

---

## 4. OWNER の自作工場に落とし込む設計レシピ（推奨ブループリント）

以下はすべて【推論・提案】。根拠となった競合の要素を括弧で示す。

### 全体像

```mermaid
flowchart LR
  subgraph CP["制御プレーン（Bun 単一プロセス・秘密を持つ）"]
    API["投入 API / Gate 回答 API"] --> RT["Runtime（Effect）: IR 解釈・Step キャッシュ・スケジューラ"]
    RT --> LOG[("SQLite WAL: events / step_results / gates / artifacts / snapshots / scores")]
    LOG --> HUB["Hub: PubSub + seq カーソル配信"]
    RT --> SHIP["Ship Step（push / PR / merge は ここだけ）"]
  end
  subgraph SB["実行サンドボックス（別 UID or コンテナ・秘密なし）"]
    AD["CLI アダプタ: claude / codex / agy / devin → ACP 語彙に正規化"]
    TL["外部ツール: AST・linter・mutation・TLA+/Lean/Z3"]
  end
  RT <-->|"Step 実行要求 / 正規化イベント"| SB
  HUB -->|SSE / WS| V1["Chat ビュー（Threadbear / Slack）"]
  HUB --> V2["Canvas ビュー（xyflow）"]
  HUB --> V3["Game ビュー（PixiJS 等）"]
  HUB --> AGUI["AG-UI アダプタ（純正クライアント向け）"]
```

不変条件（設計の背骨）：

1. **パイプライン全体は 1 つの IR に必ず現れる**（Archon の binding 分裂の反省）。
2. **ルーティングはスキーマ化された値（verdict）でのみ行う**。散文の遷移条件は禁止（OFS の反省）。
3. **すべてのループに静的な上限、カウンタは run 中リセットしない**（cezar D18）。
4. **事実は機械、判定は AI（スキーマ出力）、決定は機械**（ASF landgate、OWNER 中央集約ゲート）。
5. **追記専用イベントログが唯一の正、ビューはすべて純粋 reducer の投影**。
6. **秘密と出荷権限は制御プレーンだけが持つ**（単一 UID 同居の反省）。

---

### ① カスタムパイプライン API 設計

#### 方針：型付きビルダーで「実行可能かつ検査可能な IR」を作る

コードファースト Workflow 調査の結論は「Effect そのもので合成し、コンビネータを作らない」だったが、それだと **Canvas ビューに必要な静的グラフが得られない**（LlamaIndex の「イベント型ルーティングは静的可視化が困難」と同じ問題）。そこで次の折衷を推奨する。

- **外側（工程）**：小さな型付きビルダーで IR（ノードとエッジのデータ）を組む。IR は `factory doctor` で静的検査でき、`graph.defined` イベントとして配信できる。
- **内側（各 Step の中身）**：任意の Effect コード。AI 呼び出しも外部ツールも人間ゲートも、同じ `Step` 契約の `run` に収まる。
- **動的な広がり**（fan-out の件数が実行時に決まる等）は、IR 上は 1 ノード＋実行時に `graph.expanded` イベントで子インスタンスを生やす（Archon の `fan_out`、cezar の fork 子タスク）。

#### Step 契約

```ts
import { Effect, Schema } from "effect"

/** 失敗クラス（Archon failure.ts を踏襲）。再試行可否はエンジンが決める */
export type FailureClass =
  | "auth" | "quota_exhausted" | "budget_exceeded" | "misconfigured"
  | "rate_limited" | "overloaded" | "transient" | "schema_unmet"
  | "check_failed" | "human_rejected" | "timeout" | "unknown"

export class StepFailure extends Schema.TaggedError<StepFailure>()("StepFailure", {
  class: Schema.String as Schema.Schema<FailureClass>,
  message: Schema.String,
  evidenceArtifactIds: Schema.optional(Schema.Array(Schema.String)),
}) {}

export type StepKind = "ai" | "tool" | "gate" | "code" | "ship"

/** ACP ToolKind を描画ヒントとして共有 */
export type ActivityKind =
  | "read" | "edit" | "search" | "execute" | "think" | "fetch" | "review" | "wait" | "other"

export interface StepDef<I, O, R = never> {
  readonly id: string                 // IR 上の安定名（キャッシュキーの一部）
  readonly kind: StepKind
  readonly version: string            // プロンプト・設定・ツール版のハッシュ（変われば再実行）
  readonly input: Schema.Schema<I>
  readonly output: Schema.Schema<O>   // verdict を含むなら Literal union で閉じる
  readonly policy?: {
    readonly timeoutMs?: number
    readonly idleTimeoutMs?: number   // heartbeat 途絶の検知（Archon heartbeat）
    readonly retry?: { readonly max: number; readonly on: ReadonlyArray<FailureClass> }
    readonly budget?: { readonly usd?: number; readonly tokens?: number }
    readonly sandbox?: SandboxProfileId
  }
  readonly display?: { readonly label: string; readonly room?: string; readonly lane?: string; readonly activity?: ActivityKind }
  readonly run: (input: I, ctx: StepCtx) => Effect.Effect<O, StepFailure, R>
}

export interface StepCtx {
  readonly runId: string
  readonly stepKey: string            // `${nodeId}#${iteration}.${attempt}`
  readonly attempt: number
  readonly iteration: number
  readonly workdir: string            // サンドボックス内の worktree
  /** 構造化イベントを出す（生テキストではなく型付き） */
  readonly emit: (e: StepEmit) => Effect.Effect<void>
  /** 成果物を content-addressed で保存し ID を返す（HTML/画像/URL/diff/log/report） */
  readonly putArtifact: (a: ArtifactInput) => Effect.Effect<ArtifactRef>
  /** CLI エージェント呼び出し（アダプタ経由、ACP 語彙のイベントが自動で emit される） */
  readonly agent: AgentPort
  /** 外部コマンド実行（stdout/stderr は自動で Artifact 化） */
  readonly exec: (cmd: ExecSpec) => Effect.Effect<ExecResult, StepFailure>
  /** 人間ゲート：token を発行して suspend。回答は resume スキーマで検証 */
  readonly gate: <A>(req: GateRequest<A>) => Effect.Effect<GateAnswer<A>, StepFailure>
  readonly signal: AbortSignal
}

export interface ArtifactInput {
  readonly kind: "diff" | "log" | "report" | "html" | "image" | "url" | "json" | "finding_set"
  readonly title?: string
  readonly mime: string
  readonly bytes?: Uint8Array          // url の場合は省略し href を使う
  readonly href?: string
  readonly subjectHash?: string        // 対象ソースのハッシュ（TAKT fingerprint）
}
export interface ArtifactRef { readonly id: string; readonly sha256: string; readonly kind: ArtifactInput["kind"] }

/** N 択 Artifact Gate（Archon wait.attention + recommendation、ACP permission の語彙） */
export interface GateRequest<A> {
  readonly title: string
  readonly artifacts: ReadonlyArray<ArtifactRef>   // HTML モック複数案もここに載る
  readonly options: ReadonlyArray<{
    readonly id: string; readonly label: string; readonly artifactId?: string
  }>
  readonly multi?: boolean
  readonly recommendation?: { readonly optionId: string; readonly why: string; readonly confidence: number }
  readonly payload?: Schema.Schema<A>              // 自由記述の追加入力（修正指示など）
  readonly expiresInMs?: number
  readonly onExpire?: "reject" | "hold"            // 既定 hold（fail-closed）
}
export interface GateAnswer<A> {
  readonly optionIds: ReadonlyArray<string>
  readonly payload?: A
  readonly by: string
  readonly via: "threadbear" | "slack" | "web" | "cli"
}
```

#### Step の 4 種別の実装例

```ts
// AI ステップ：異種モデルで実装案を出す（出力は型付き）
const proposePlan = (vendor: Vendor) => defineStep({
  id: `plan.${vendor}`, kind: "ai", version: hash(PLAN_PROMPT, vendor),
  input: Task, output: PlanProposal,
  display: { label: `${vendor} が設計案`, room: "design", activity: "think" },
  policy: { timeoutMs: 20 * 60_000, retry: { max: 2, on: ["transient", "overloaded", "rate_limited"] } },
  run: (task, ctx) => ctx.agent.structured({ vendor, prompt: PLAN_PROMPT(task), schema: PlanProposal }),
})

// 決定論ツールステップ：差分対象のミューテーションテスト
const mutationOnDiff = defineStep({
  id: "check.mutation", kind: "tool", version: "stryker@9+cfg:abc123",
  input: DiffRef, output: CheckResult,   // { status: "pass"|"fail", score, findings[] }
  display: { label: "ミューテーション", room: "lab", activity: "execute" },
  run: (diff, ctx) => ctx.exec({ cmd: ["bunx", "stryker", "run", "--mutate", ...diff.files] })
    .pipe(Effect.map(parseStrykerReport)),
})

// 人間ゲート：HTML モック 3 案から選ぶ（将来のデザインファースト・レシピの差し込み口）
const pickDesign = defineStep({
  id: "gate.design", kind: "gate", version: "1",
  input: Schema.Array(ArtifactRefSchema), output: Schema.Struct({ chosen: Schema.String, note: Schema.optional(Schema.String) }),
  display: { label: "デザイン選択", room: "review-room", activity: "wait" },
  run: (mocks, ctx) => ctx.gate({
    title: "どの案で実装しますか？", artifacts: mocks,
    options: mocks.map((m, i) => ({ id: `opt${i}`, label: `案 ${i + 1}`, artifactId: m.id })),
    payload: Schema.String, onExpire: "hold",
  }).pipe(Effect.map((a) => ({ chosen: a.optionIds[0]!, note: a.payload }))),
})
```

#### 合成プリミティブ（7 個に限定）

| プリミティブ | 意味 | 由来 |
|---|---|---|
| `step(def)` | 単一 Step ノード | 全員 |
| `seq(a, b, …)` | 直列 | Mastra `.then`、Kiro `sequence` |
| `parallel({ a, b }, { join: "all" \| "allSettled" \| "any", maxConcurrent })` | 並列＋合流方針 | Kiro `joinPolicy`、Archon `fan_out.join` |
| `fanOut(items, (item) => node, { maxConcurrent, join })` | 実行時件数の並列（`graph.expanded` を出す） | Archon `fan_out`、dagu `parallel.items` |
| `route(node, { [verdict]: next })` | verdict によるルーティング。未配線の失敗系 verdict は run 失敗 | cezar ポート |
| `loop({ id, max, body, until, onExhausted: "fail" \| "gate" \| "continue" })` | 上限必須のループ。`until` は決定論チェックか出力フィールドのみ | Archon `until_bash`、Kiro `onMaxIterations`、cezar D18 |
| `council({ members, judge, policy })` | 異種モデル合議（§③）。内部は parallel＋集約 Step の糖衣 | cezar review-council＋OWNER 合議ルール |

`gate` は Step の一種なので独立プリミティブにしない。`watch`（外部イベント待ち、CI 待ち）は `kind: "gate"` の亜種として `ctx.gate` と同じ token 機構で実装する（Kiro `watch`、OFS #8 の要望）。

#### パイプライン例（レシピ）

```ts
export const standardChange = pipeline("standard-change", { input: Task }, (p) =>
  p.seq(
    p.council({                                  // 実装前：異種モデル案出し → 別モデル評価
      id: "design-council",
      members: [proposePlan("claude"), proposePlan("codex"), proposePlan("agy")],
      judge: judgePlans("devin"),                // 提案に参加していないベンダーが評価
      policy: { aggregate: "judge-picks", surfaceDisagreements: true },
    }),
    p.step(implement("claude")),
    p.loop({
      id: "hygiene-and-review", max: 3, onExhausted: "gate",
      body: p.seq(
        p.parallel({                             // 先出し機械検査（TAKT before_report）
          lint: p.step(astHygiene), types: p.step(typecheck),
          mutation: p.step(mutationOnDiff), tla: p.step(tlaIfSpecChanged),
        }, { join: "allSettled" }),
        p.council({
          id: "review-council",
          members: [review("codex", "correctness"), review("agy", "security"), review("claude", "tests")],
          judge: aggregateFindings,              // 決定論の集約 Step（AI ではない）
          policy: { aggregate: "any-evidenced-wrong-blocks", dedupeAgainstMachineChecks: true },
        }),
      ),
      until: (out) => out["review-council"].verdict === "ship",
      // 同一 finding fingerprint が 2 周連続で残れば即 exhausted（決定論的打ち切り）
      stallDetector: { by: "finding-fingerprint", rounds: 2 },
    }),
    p.route(p.step(landPolicy), {               // 事実→判定→決定
      land: p.step(shipAutoMerge),              // ship Step は制御プレーンでのみ実行
      ask: p.step(gateHumanLand),
      hold: p.step(shipPrOnly),
    }),
  ),
)
```

#### SQLite スキーマ（最小）

```sql
PRAGMA journal_mode = WAL;

CREATE TABLE runs (
  run_id TEXT PRIMARY KEY, pipeline_id TEXT NOT NULL, pipeline_rev TEXT NOT NULL,  -- IR のハッシュ
  status TEXT NOT NULL, input_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  parent_run_id TEXT, lease_owner TEXT, lease_until INTEGER                        -- machinist のリース
);

-- 唯一の正。追記専用。seq は run 内で単調・欠番なし
CREATE TABLE events (
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, event_id TEXT NOT NULL UNIQUE,  -- ULID
  ts INTEGER NOT NULL, kind TEXT NOT NULL, node_id TEXT, step_key TEXT,
  iteration INTEGER, attempt INTEGER, parent_id TEXT, caused_by INTEGER,
  durability TEXT NOT NULL CHECK (durability IN ('durable','coalesced')),
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

-- ステップ結果キャッシュ（durable execution の本体）
CREATE TABLE step_results (
  run_id TEXT NOT NULL, step_key TEXT NOT NULL, node_id TEXT NOT NULL,
  call_index INTEGER NOT NULL,              -- 呼び出し順。名前と順序の両方で食い違い検出
  step_version TEXT NOT NULL, status TEXT NOT NULL,   -- succeeded | failed
  output_json TEXT, failure_json TEXT, completed_seq INTEGER NOT NULL,
  PRIMARY KEY (run_id, step_key)
);

CREATE TABLE gates (
  token TEXT PRIMARY KEY, run_id TEXT NOT NULL, step_key TEXT NOT NULL,
  request_json TEXT NOT NULL, status TEXT NOT NULL,   -- open | answered | expired | cancelled
  answer_json TEXT, opened_seq INTEGER NOT NULL, closed_seq INTEGER, expires_at INTEGER
);

CREATE TABLE artifacts (
  artifact_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL,
  title TEXT, path TEXT, href TEXT, subject_hash TEXT, run_id TEXT NOT NULL, step_key TEXT NOT NULL
);

-- プロバイダの細粒度チャンク（トークン差分）。attempt ごとの別系列（Archon provider-events）
CREATE TABLE stream_chunks (
  run_id TEXT NOT NULL, step_key TEXT NOT NULL, attempt INTEGER NOT NULL, idx INTEGER NOT NULL,
  ts INTEGER NOT NULL, chunk_json TEXT NOT NULL,
  PRIMARY KEY (run_id, step_key, attempt, idx)
);

CREATE TABLE snapshots (   -- 投影のキーフレーム（途中参加・タイムトラベル用）
  run_id TEXT NOT NULL, at_seq INTEGER NOT NULL, projection_json TEXT NOT NULL,
  PRIMARY KEY (run_id, at_seq)
);

CREATE TABLE scores (      -- 裏で走る Scorer の結果（OFS Scorer＋rubric 版管理）
  run_id TEXT NOT NULL, scorer_id TEXT NOT NULL, rubric_hash TEXT NOT NULL,
  target TEXT NOT NULL, label TEXT NOT NULL, score REAL NOT NULL, reason TEXT, scored_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, scorer_id, target)
);
```

実装上の要点：

- **単一ライター**：書き込みは 1 つの Effect ファイバ（キュー）に集約し、`events` 追記と `step_results`/`gates` 更新を同一トランザクションで行う（Vercel `world-local`）。読み取りは並列可。Archon の SQLite 詰まり（#6706）を設計で回避。
- **再開**：プロセス再起動時、`status = running` の run を読み、IR を先頭から再解釈。`step_results` にヒットした Step は実行せず結果を返す（ステップ結果キャッシュ型）。`step_version` が変わっていれば、そこから先を再実行するか、run を `pipeline_rev` 固定で続行するかを選べる。
- **食い違い検出**：同じ `step_key` で `call_index` が一致しない＝IR が変わった → その run は `diverged` で停止し人間ゲートへ（Vercel の発散検出を、自動回復ではなく fail-closed で）。
- **実行中の結果不明**（プロセスが CLI 実行中に落ちた）：Optio に倣い、副作用ありの Step（push 等）は**自動再試行せず人間判断**、副作用なしの Step（レビュー・検査）は再実行。Step 定義に `sideEffect: "none" | "workdir" | "external"` を持たせて機械的に分ける。

---

### ② マルチビュー対応ヘッドレス配信スキーマ

#### 設計原則

- **1 本の追記ログ → 純粋 reducer → 投影 `FxProjection` → 3 ビュー**。Chat・Canvas・Game は同じ投影の別の描き方にすぎない。
- **描画に必要な意味はすべて型付きフィールドで運ぶ**：ノード状態、エッジ通過、ループ回数、attempt、アクター、活動種別（ACP `ToolKind` 互換）、部屋・アニメのヒント。描画側はテキストを解析しない。
- **ワイヤーは AG-UI 互換を保つ**：エージェントの会話系イベント（`TEXT_MESSAGE_*`、`TOOL_CALL_*`、`REASONING_*`）は AG-UI 型そのままを payload に入れ、工場固有は `CUSTOM{name:"fx.*"}`。AG-UI 純正クライアントには AG-UI アダプタで `STATE_SNAPSHOT`/`STATE_DELTA`・`RUN_FINISHED{outcome:interrupt}` を派生させる（正は二重化しない）。
- **durable と coalesced を区別**：トークン単位の差分は `stream_chunks`（attempt 別系列）に置き、メインログには `message.completed` だけを残す（Inngest の永続/一時分離、Archon provider-events）。ライブ購読者には両方、リプレイ既定は durable のみ（必要ならチャンクを再生）。

#### イベント・エンベロープとドメインイベント

```ts
import type { BaseEvent as AgUiEvent } from "@ag-ui/core"

export interface FxEnvelope {
  v: 1
  runId: string
  seq: number                 // run 内単調・欠番なし。SSE id / Last-Event-ID
  eventId: string             // ULID（冪等・重複排除）
  ts: number                  // 壁時計 ms（再生速度用。順序は seq が正）
  pipelineRev: string         // どの IR 版の run か
  nodeId?: string             // IR 上の静的ノード
  stepKey?: string            // 実行インスタンス `${nodeId}#${iteration}.${attempt}`
  iteration?: number          // ループ周回（n8n runIndex 相当）
  attempt?: number            // 再試行回数（Temporal attempt 相当、1 始まり）
  parentId?: string           // 親 stepKey / 子 run / toolCallId
  causedBy?: number           // 原因イベントの seq（エッジ・因果の可視化）
  actor?: FxActorRef          // Game のキャラ、Chat の発言者
  durability: "durable" | "coalesced"
  body: FxEvent
  hint?: FxHint
}

export interface FxActorRef {
  id: string                  // 例 "codex:review-security" / "human:owner" / "system:runtime"
  kind: "agent" | "tool" | "human" | "system"
  vendor?: "claude" | "codex" | "agy" | "devin" | string
  role?: string               // "implementer" | "reviewer.security" | "judge" ...
}

export interface FxHint {
  label?: string                                   // 表示用短文（描画側は解析しない）
  tone?: "info" | "success" | "warn" | "error"
  chat?: "hidden" | "inline" | "card"
  activity?: "read" | "edit" | "search" | "execute" | "think" | "fetch" | "review" | "wait" | "other"
  room?: string                                    // Game：部屋・ライン
  anim?: "idle" | "walk" | "type" | "read" | "wait" | "celebrate" | "stuck"
}

export type FxEvent =
  // ---- run / graph
  | { t: "run.started"; input: unknown; pipelineId: string }
  | { t: "run.finished"; status: "succeeded" | "failed" | "cancelled" | "diverged"; summary?: string }
  | { t: "graph.defined"; nodes: FxNode[]; edges: FxEdge[] }            // run 開始直後に必ず 1 回
  | { t: "graph.expanded"; parentNodeId: string; nodes: FxNode[]; edges: FxEdge[] } // fanOut の子
  // ---- node lifecycle（Temporal の予定→開始→完了）
  | { t: "node.queued"; reason?: "slot" | "dependency" | "lease" }
  | { t: "node.started"; sandbox?: string }
  | { t: "node.heartbeat" }
  | { t: "node.progress"; done?: number; total?: number; note?: string }
  | { t: "node.finished"; status: "succeeded" | "failed" | "skipped" | "cancelled";
      verdict?: string; failure?: { class: string; message: string }; outputRef?: string }
  | { t: "edge.traversed"; edgeId: string; from: string; to: string; port: string; fromStepKey: string; toStepKey: string }
  | { t: "loop.iteration"; loopId: string; iteration: number; max: number; reason: "repeat" | "stall" | "exhausted" }
  // ---- agent（ACP 語彙を正規化して搭載。会話は AG-UI 型をそのまま）
  | { t: "agent.session"; sessionKey: string; vendor: string; model?: string; resumed: boolean }
  | { t: "agent.agui"; event: AgUiEvent }                              // TEXT_MESSAGE_END, TOOL_CALL_* 等
  | { t: "agent.tool"; toolCallId: string; kind: FxHint["activity"]; status: "pending" | "in_progress" | "completed" | "failed";
      title: string; locations?: { path: string; line?: number }[] }
  | { t: "agent.usage"; inputTokens: number; outputTokens: number; usd?: number }
  // ---- quality
  | { t: "check.result"; checkId: string; status: "pass" | "fail" | "error"; subjectHash: string;
      findings: FindingRef[]; artifactIds: string[] }
  | { t: "council.member"; councilId: string; memberId: string; verdict: string; findings: FindingRef[] }
  | { t: "council.decided"; councilId: string; verdict: string; agreements: string[]; disagreements: Disagreement[] }
  | { t: "score.recorded"; scorerId: string; rubricHash: string; label: string; score: number }
  // ---- human gate
  | { t: "gate.opened"; token: string; title: string; options: { id: string; label: string; artifactId?: string }[];
      recommendation?: { optionId: string; why: string; confidence: number }; expiresAt?: number }
  | { t: "gate.resolved"; token: string; outcome: "answered" | "expired" | "cancelled"; optionIds?: string[]; by?: string; via?: string }
  // ---- artifacts / ship
  | { t: "artifact.created"; artifactId: string; kind: string; mime: string; title?: string; href?: string }
  | { t: "ship.action"; action: "push" | "pr_open" | "pr_update" | "automerge_armed" | "merged" | "held"; ref?: string; url?: string }
  // ---- game 専用の補助（なくても投影から導出可能）
  | { t: "actor.moved"; actorId: string; toRoom: string }

export interface FxNode { id: string; kind: "ai" | "tool" | "gate" | "code" | "ship" | "council" | "loop" | "parallel" | "route";
  label: string; room?: string; lane?: string; ports: string[]; loopMax?: number }
export interface FxEdge { id: string; from: string; port: string; to: string; kind: "normal" | "back" | "failure" }
export interface FindingRef { fingerprint: string; severity: "blocker" | "major" | "minor"; path?: string; line?: number; title: string }
export interface Disagreement { fingerprint: string; raisedBy: string[]; rejectedBy: string[]; title: string }
```

#### 投影（3 ビュー共通）

```ts
export interface FxProjection {
  atSeq: number
  run: { status: string; pipelineRev: string; startedAt: number }
  graph: { nodes: Record<string, FxNode>; edges: Record<string, FxEdge> }
  nodes: Record<string, { status: "idle" | "queued" | "running" | "waiting_human" | "succeeded" | "failed" | "skipped" | "cancelled";
    stepKey?: string; iteration: number; attempt: number; since: number; verdict?: string }>
  edges: Record<string, { count: number; lastSeq: number }>            // ×N と太さ（上限なし）
  loops: Record<string, { iteration: number; max: number }>            // n / max 表示
  actors: Record<string, { ref: FxActorRef; room?: string; nodeId?: string; anim: FxHint["anim"];
    bubble?: "gate" | "done" | "error" | "stuck"; lastHeartbeat?: number }>
  gates: Record<string, { status: "open" | "resolved"; nodeId: string; title: string }>
  messages: { id: string; actorId?: string; stepKey?: string; text: string; card?: { gateToken?: string; artifactIds?: string[] } }[]
  findings: Record<string, { status: "new" | "persists" | "resolved"; raisedBy: string[] }>  // TAKT finding 追跡
  usage: { tokens: number; usd: number }
}
export type Reducer = (s: FxProjection, e: FxEnvelope) => FxProjection   // 純粋・決定的
```

各ビューの導出（すべて投影からの読み取りのみ）：

| ビュー | 使うフィールド | 表現 |
|---|---|---|
| ① Chat / 承認カード | `messages`（`agent.agui` の `TEXT_MESSAGE_END` で確定）、`gates`、`hint.chat`、`council.decided.disagreements`、`ship.action` | 発言者＝`actor`、`gate.opened` は N 択カード（推奨案と確信度、Artifact プレビュー）。Threadbear への投稿は gate と run 終了だけ、などの粒度は `hint.chat` で制御 |
| ② Canvas（xyflow） | `graph`（`graph.defined`＋`graph.expanded`）、`nodes[].status`、`edges[].count`、`loops`、`edge.kind === "back"` | ノード色＝status、エッジ太さと `×N`＝count、戻り辺は破線、loop ノードに `n / max`、`waiting_human` は脈動、`attempt > 1` はバッジ |
| ③ Game | `actors`（room、anim、bubble）、`nodes[].status === "queued"`、`node.heartbeat` 途絶 | 部屋＝`FxNode.room`（design / workshop / lab / review-room / shipping）、キャラ＝`actor`、`activity` で read/type アニメ、queued は廊下で待機、heartbeat 途絶で `stuck`（頭上に煙）、gate で吹き出し「？」、ship で出荷トラック |

#### 途中参加・再接続・タイムトラベル

1. **購読 API**：`GET /runs/:id/stream?afterSeq=&topics=graph,agent,quality,gate&chunks=live|none` → SSE。`id:` に seq。トピックは LangGraph の stream mode に相当（Game ビューは `agent.agui` の本文を購読しない等）。
2. **初回 / 範囲外**：`snapshot(atSeq=S)` フレーム（`snapshots` の最新キーフレーム＋差分再適用で生成）→ `seq > S` のイベントを流す。
3. **再接続**：`Last-Event-ID` の seq 以降を DB から読み、**先に PubSub を subscribe してから DB を読み、seq で重複除去して合流**（取りこぼしなし）。クライアントは `seq <= last` を捨て、欠番を検知したら `gap` 応答で再スナップショット要求。
4. **キーフレーム**：`node.finished` ごと、または 200 イベントごとに投影を `snapshots` へ保存。
5. **タイムトラベル**：`GET /runs/:id/projection?atSeq=N` は「N 以前の最も近いキーフレーム＋再適用」。再生は `ts` 差を倍速で詰めて流す。reducer が純粋なので、**ブラウザ側でも同じ reducer でスクラブ可能**（reducer を共有パッケージにする）。
6. **heartbeat**：SSE に 10 秒ごとのコメント行（dagu）、ノードには `node.heartbeat`（Archon）。
7. **AG-UI 互換出力**：`/runs/:id/agui` は `RUN_STARTED{threadId: runId}` → 投影の `STATE_SNAPSHOT` → 以後 `STATE_DELTA`（JSON Patch）と `agent.agui` の素通し → ゲート時は `ACTIVITY_SNAPSHOT(activityType:"approval")`。純正 AG-UI クライアントでも最低限見える。

---

### ③ 品質・採点・暴走防止の仕組み

#### 1. 先出し機械検査（TAKT `before_report` の一般化）

- 実装 Step の直後、AI レビューの**前**に決定論チェックを並列実行：AST 衛生（コメントアウトされたコード・デバッグ出力・`@ts-ignore`/`.only`/`.skip` 追加の検出）、型検査、テスト、差分対象ミューテーション、仕様変更時のみ TLA+/Lean/Z3、持ち主の `factory-mech-gate.ts` 相当（保護パス、規模上限、秘密検知、AI 設定ファイル変更の `reject_push`）。
- `check.result` は `subjectHash`（対象ソースのハッシュ）を持つ。レビュー Step のプロンプト生成時、**現在のソースと一致する PASS 済みチェックは「機械検証済み観点」として注入し、その観点の指摘を禁止**（TAKT fingerprint 重複抑制）。逆に FAIL はレビューに回さず実装へ差し戻す（AI トークンの節約と、AI が機械で取れる問題を拾って満足する「レビューの浅さ」の防止）。
- チェックの `enforcement: "required" | "advisory"`。required FAIL は同 Step 差し戻し、上限で exhausted（TAKT）。

#### 2. 異種モデル合議：非対称ロールと不一致抽出

- **ロールの非対称化**：
  - 実装者と審査者は必ず別ベンダー（`council` の静的検査で強制：`members` と `judge` に実装 Step のベンダーが含まれたら doctor エラー）。
  - レビュアーは「観点 × ベンダー」の対角配置（correctness=codex、security=agy、tests=claude 等）。cezar の観点分割と、異種モデルの盲点ずらしを両取り。
  - 判定（judge）は**決定論の集約 Step**を既定にする。AI judge は「設計案の比較評価」のような価値判断にだけ使う。
- **出力契約**：各レビュアーは `FindingSet`（`{fingerprint, severity, path, line, claim, evidence: {kind: "test"|"trace"|"diff"|"doc", ref}, confidence}`）を返す。`fingerprint` は `normalize(path, rule-ish key, claim embedding なしの正規化テキスト)` のハッシュ（決定論）。
- **集約規則（OWNER `self-improving-workflow.md` の多数決禁止ルールを形式化）**：
  - 根拠（evidence）つきの `blocker` が 1 件でもあれば `fix`。
  - 根拠なし指摘は advisory 扱い（ループを回さない）。
  - **不一致抽出**：同じ fingerprint を A が指摘し B が明示的に「問題なし」とした項目を `disagreements` として `council.decided` に出す。不一致は自動で解決せず、(a) 第三のベンダーに「その 1 点だけ」を検証させる、または (b) ゲートでカード化。合意した項目は `agreements`。
- **設計前の案出し合議**：複数ベンダーが独立に `PlanProposal` を出し、提案に参加していないベンダーが比較表（観点ごとの採点＋選定理由）を作る。上位 2 案の差分が大きければ人間ゲートへ（デザインファースト・レシピと同じゲート機構）。

#### 3. 裏で走る Scorer（観測専用、出荷を止めない）

- OFS の Scorer 形式（`labels[{value,score,description}]`、`passingScore`、`samplingRate`、対象 Step/パイプライン、本文ルーブリック）をそのまま TS で定義。**ルーブリックの版ハッシュ（`rubric_hash`）と `pipeline_rev` を必ず記録**（OFS #4 の穴）。
- run 完了後に非同期・サンプリングで採点し `score.recorded` を出す。結果はダッシュボードと自己改善の入力にのみ使い、**出荷判定には使わない**（ゲートは機械＋veto のみ、という責務分離を崩さない）。
- **ベンチマーク**：`suite`（SHA 固定タスク × 構成 A/B × correctness scorer）で、パイプラインやプロンプトを変えたときの回帰比較。新しいゲート・チェックは **shadow 実行**（記録のみ）でスコア差を見てから有効化（ASF `land_gate: shadow`）。
- **自己改善**：失敗 run を Failure Capsule（差分・ログ・失敗クラス・該当 Step の入力）として保存し、閾値（件数 or 日数）で改善 run を起動 → プロンプト/設定の PR、採用は必ず人間（Warp self-improvement、OWNER の既存設計）。

#### 4. 暴走防止（すべて決定論）

| 機構 | 内容 | 由来 |
|---|---|---|
| ループ上限必須 | `loop.max` 未指定は doctor エラー。カウンタは run 中リセットなし | cezar D18、Archon `max_iterations` |
| 停滞検知 | 同一 finding fingerprint 集合が 2 周連続で残存 → `loop.iteration{reason:"stall"}` で即 exhausted | TAKT の AI judge を決定論化 |
| exhausted の扱い | `onExhausted: "fail" | "gate" | "continue"`、既定 `gate` | Kiro `onMaxIterations` |
| 予算 | run / Step ごとの tokens・USD・壁時計上限。超過は `budget_exceeded` | Archon `maxBudgetUsd` |
| アイドル監視 | `idleTimeoutMs` 中に heartbeat（CLI 出力・ツールイベント）なし → kill → `timeout` | Archon heartbeat |
| 再試行の判別 | 失敗クラスで再試行可否を決定。`sideEffect: "external"` の Step は結果不明時に自動再試行しない | Archon failure、Optio |
| 未配線失敗ポート | `fail`/`exhausted`/`reject`/`timeout` が未配線なら run 失敗 | cezar |
| 出荷は最後の 1 手 | `ship` Step は IR の末尾にしか置けない（doctor）。auto-merge 予約は全チェック後 | OWNER 中央集約ゲート |
| 同時実行枠 | ベンダー別スロット（サブスクのレート制限に合わせる）＋リポジトリ別 checkout ロック | Archon `resource_slots`、v0.19 の pending 待ち |
| 静的検査 | `factory doctor`：型整合、到達可能性、ループ上限、異種ベンダー制約、ship 位置、未配線ポート | TAKT doctor、cezar `graphIssues` |
| 見回り | 一定間隔で「長時間 running／open gate の放置／heartbeat 途絶」を検査し、問題時のみ通知 | TAKT manager patrol |

#### 5. サンドボックス隔離境界

- **制御プレーン（秘密あり）**：GitHub App 鍵、各 CLI の認証、SQLite。push / PR / merge を行う `ship` Step はここでのみ実行。
- **実行プレーン（秘密なし）**：AI CLI と外部ツールは別 UID（最低限）またはコンテナ（推奨：rootless Podman / Docker、`networkPolicy` で許可ホストのみ）で実行。worktree を bind mount、`.git` の remote 認証情報は渡さない（push 不能を構造で保証）。
- **CLI の認証の扱い**：サブスク CLI（claude / codex / agy / devin）は各自の認証ディレクトリを要求するため、実行プレーンに**そのベンダーの認証だけ**を読み取り専用でマウント（他ベンダー・GitHub の秘密は見えない）。ここは 持ち主環境で実測が必要【未確認】。
- **宣言形式**：OFS `runner.yaml` 相当を TS の `SandboxProfile`（`image`, `cpu`, `memGb`, `network: { allow: string[] }`, `mounts`, `secrets: name[]`）として定義し、Step の `policy.sandbox` で参照。
- 単一 UID で妥協する段階でも、**「AI が触れる環境変数・ファイルに GitHub 資格情報がない」**ことだけは初日から守る（OWNER の中央集約ゲート設計 §8 の「柵」を、構造的な境界へ格上げ）。

---

### ④ 絶対にやってはいけないアンチパターン（競合の屍から）

1. **配線をパイプライン定義の外に置く**（Archon の 82 binding）。全体像は常に 1 つの IR から描けること。
2. **散文で遷移・終了を決める**（OFS `when`、旧 Archon `until:`）。ルーティングはスキーマ値、終了は決定論チェックのみ。
3. **上限のないループ・リセットされるカウンタ**（OFS `spec→spec`）。
4. **同一指摘ループの打ち切りを AI に判断させる**（TAKT `loop_monitors`）。fingerprint で機械的に止める。
5. **多数決で合議する**。根拠つき反対 1 件で止め、不一致は抽出して人間かピンポイント検証へ。
6. **ライブ配信を複数方式に分ける／メモリバッファに頼る**（Archon の 3 方式、Mastra `observeStream`）。追記ログ＋seq だけ。
7. **全量スナップショットを毎回配る**（TAKT `fs.watch`）／**辺通過をレコードから後計算する**（cezar `taken` 500 件上限）。
8. **JSON ファイルを DB 代わりにする**（cezar `runs.json`）。SQLite＋単一ライター。
9. **巨大モノリス実行器**（cezar `run.ts` 13k 行）。IR・ランタイム・アダプタ・配信・ビューを分割し、reducer は共有パッケージ。
10. **プロセス間プラグインプロトコルを早期に公開・頻繁に改版する**（Archon protocol 6→8 で 3 週間）。自分用なら同一リポの TS モジュールで十分。
11. **秘密とランを同じ UID に置き、出荷を AI が叩くコマンドに任せる**（Archon 単一 UID、`factory-land-check.md`）。
12. **Scorer をゲートにする／ルーブリック版を記録しない**（OFS #4）。採点は観測、ゲートは機械。
13. **スキーマを CI で強制しない**（OFS サンプル 0/21 通過）。IR・イベント型・Step 契約は型と doctor で常時検証。
14. **主要概念を短期で入れ替える**（Factory Missions→Workstreams、Mastra snapshot→v2 journal）。最初から追記ログ型で作り、概念は 7 プリミティブから増やさない。
15. **生テキストを解析して状態を推測する**（pixel-agents の JSONL フォールバック、cezar のマーカー依存）。構造化出力を一次とし、マーカーは補助、欠落時は 1 回催促→`schema_unmet`。
16. **Postgres＋Redis 前提の重い基盤に寄せる**（Fusion の移行、Multica、Optio）。個人工場の価値は「Bun 単体＋SQLite 1 ファイルで全部動く」軽さ。

---

## 5. 段階導入の目安【推論】

| 段階 | 作るもの | 完了の目安 |
|---|---|---|
| 0 | Step 契約、IR ビルダー（7 プリミティブ）、`factory doctor`、SQLite スキーマ、単一ライター | 既存の `factory-mech-gate.ts` を `tool` Step として包み、単体で回る |
| 1 | CLI アダプタ（claude / codex を ACP 語彙へ）、ステップ結果キャッシュによる再開、`ctx.gate`（token）＋ Threadbear からの回答 | 1 本のレシピ（実装→機械検査→1 名レビュー→PR のみ）が再起動に耐える |
| 2 | イベントログ＋SSE（seq、snapshot、gap）、reducer 共有パッケージ、Chat ビュー | Threadbear に承認カードが出て、途中参加しても同じ状態が見える |
| 3 | council（異種合議・不一致抽出）、停滞検知、予算・アイドル監視、サンドボックス分離 | 合議レシピが shadow で既存 Archon 工場と並走できる |
| 4 | Canvas ビュー（xyflow、×N、ループ破線）、タイムトラベル | 過去 run をスクラブ再生できる |
| 5 | Scorer、suite、自己改善、Game ビュー、デザインファースト・レシピ | 構成 A/B のスコア比較で変更を採否できる |

## 6. 不確実な点・追加確認が要るもの

- Archon protocol 8 の正式リリース版（v0.20 か）【未確認】、SQLite `workflow_events` の完全 DDL【未確認】、ASF `stage-check` の verdict 分岐の詳細【未精読】。
- cezar 0.21 の正式 npm リリース時期、workspace stream が差分か全量か【未確認】。
- TAKT Phase3 のフォールバック順序の詳細【未精読】。
- Inngest Realtime のサーバ側リプレイ可否、AgentKit【未確認】。OpenWorkflow の SQLite backend の詳細【未確認】。
- Mastra Factory の定義方式、Jaade の永続化、Kiro Workflows の永続化【未確認】。
- agy・devin CLI が ACP を話すか、ヘッドレス時のストリーム形式【本調査では未確認。OWNER 環境の `own-agy-provider` / `own-devin-provider` の実装が一次情報になる】。
- サブスク CLI をコンテナ内で認証付きで動かす際の各ベンダーの規約・技術的可否【要実測】。

## 7. 主要ソース

- Archon：https://github.com/coleam00/Archon （`packages/workflows/src/schemas/*.ts`、`packages/provider-contract/src/{agent-provider,events,failure,capabilities,conformance}.ts`、`packages/workflows/src/store/event-types.ts`、`packages/server/src/adapters/web/workflow-bridge.ts`、Issues #5212 #6256 #6361 #6706 #7634 #7851）
- ASF：https://github.com/dynamous-community/archon-software-factory （`.pack/pack.yaml`、`landgate.yaml`、`evals/`）
- cezar：https://github.com/open-mercato/cezar （`packages/cezar/src/workflows/graph.ts`、`run.ts`、`templates.ts`、`packages/contract/src/{workflows,control-lines}.ts`）
- TAKT：https://github.com/nrslib/takt （`builtins/skill/references/yaml-schema.md`、`docs/workflows.ja.md`、`instruction/status-rules.ts`）
- OFS：https://github.com/warpdotdev/open-factory-spec （`SPEC.md`、`schemas/*.schema.json`、`docs/{blueprints,scorers}.md`、Issues #2 #4 #7 #8 #9 #10）、https://docs.warp.dev/factories/measure-and-improve/scorers/ 、https://docs.warp.dev/factories/measure-and-improve/self-improvement/ 、https://www.warp.dev/blog/using-llm-as-a-judge-scoring-to-measure-your-software-factory
- machinist https://github.com/owainlewis/machinist 、dagu https://github.com/dagucloud/dagu 、Kiro https://kiro.dev/docs/workflows/authoring/ 、Amp https://ampcode.com/manual/plugin-api 、SuperPlane、Optio https://github.com/jonwiggins/optio 、Multica https://github.com/multica-ai/multica
- Mastra https://github.com/mastra-ai/mastra （`packages/core/src/workflows`、`stream/types.ts`、`storage/domains/workflows/journal.ts`）、Inngest https://github.com/inngest/inngest-js 、Trigger.dev https://trigger.dev/docs/wait-for-token 、Vercel Workflow https://github.com/vercel/workflow （`packages/world/src`、`packages/world-local`）、Restate https://github.com/restatedev/sdk-typescript 、Effect https://github.com/Effect-TS/effect （`packages/effect/src/workflow`、`cluster/ClusterWorkflowEngine.ts`）、LangGraph https://github.com/langchain-ai/langgraphjs 、LlamaIndex https://github.com/run-llama/workflows-py 、Absurd https://github.com/earendil-works/absurd 、OpenWorkflow https://github.com/openworkflowdev/openworkflow 、effect-machine https://github.com/typeonce-dev/effect-machine
- AG-UI https://github.com/ag-ui-protocol/ag-ui （`sdks/typescript/packages/core/src/generated/types.ts`、`docs/concepts/interrupts.mdx`）、ACP https://github.com/agentclientprotocol/agent-client-protocol 、A2A https://github.com/a2aproject/A2A 、MCP https://github.com/modelcontextprotocol/modelcontextprotocol 、Vercel AI SDK https://github.com/vercel/ai 、n8n https://github.com/n8n-io/n8n （`@n8n/api-types/src/push/execution.ts`）、React Flow https://reactflow.dev/ui/components/node-status-indicator
- pixel-agents https://github.com/pixel-agents-hq/pixel-agents 、claude-office https://github.com/paulrobello/claude-office 、agent-flow https://github.com/patoles/agent-flow 、pixtuoid https://github.com/IvanWng97/pixtuoid 、disler observability https://github.com/disler/claude-code-hooks-multi-agent-observability 、ai-town https://github.com/a16z-infra/ai-town
- OWNER 既存資料：`other-project/docs/{centralized-gate-design,self-improving-workflow,official-factory-migration,factory-land-check}.md`

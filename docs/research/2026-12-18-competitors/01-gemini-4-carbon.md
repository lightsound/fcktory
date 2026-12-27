# 自作カスタムパイプライン × ヘッドレス工場：独立競合調査・アーキテクチャ設計抽出レポート（担当：Gemini 4 Carbon）

- **調査基準日**：2026年12月18日（全対象について GitHub 実コード・JSON/Zod スキーマ・npm レジストリ・公式仕様書、および `other-project` の実運用記録を一次情報として裏取り）
- **対象スタック前提**：**Bun (`bun:sqlite` / `Bun.serve` / `Bun.spawn`) + TypeScript (`effect@4.2.1` 志向) + SQLite (WAL + Litestream)**、手持ちサブスク公式 CLI（`claude` / `codex` / `agy` / `devin`）＋決定論的外部検証ツール（AST / `fallow` / Stryker 差分 Mutation / Lean 4・Quint・Z3 形式検証）＋マルチビュー・ストリーミング配信（Chat & 承認カード / n8n・xyflow 風 Canvas / ピクセル・ゲーム風工場画面）。
- **表記ルール**：各節において **【確認済み事実】**（2026年12月時点のリポジトリ URL・バージョン・ファイルパス・型/スキーマ根拠つき）と **【設計上の推論・提案】** を厳格に区別して記述する。

---

## 1. カテゴリ別・競合＆参照先の全体比較表

### 1-1. 直接競合（必須4対象）＆コーディング工場系ツール比較

| 対象（2026-12時点の版・規模） | 定義方式 | 並列 / ループ制御 | 外部ツール統合（機械検査） | イベント配信方式 | 状態永続化 | 盗むべき核（Steal） | 反面教師としての弱点（Avoid） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Archon + 公式工場 Pack**<br>`coleam00/Archon` `v0.19.0` + `dynamous-community/archon-software-factory` `v0.19.0` | YAML DAG + グローバル Trigger Bindings JSON（1リポ **116個**） | `depends_on` 静的層並列、`loop` / `loop_group` (`until_bash`, `until_field`, `$LOOP_PREV`)、`observes: true` | `bash`/`script` ノード＋stdout `output_format` Ajv検証あり。ただし**公式工場 Pack の build/check 段には確定 Lint/AST/Mutation ノードが皆無** | 2系統 SSE：①SQLite `event_order` ポーリングの軽量 `__dashboard__` cue、②メモリ内 `SSETransport`（500件/60秒リングバッファ） | `bun:sqlite` WAL（33+テーブル append-only 系）＋**`/tmp/archon-<uid>/*.sock` プロセス束縛所有権** | ・スロットを占有しない Run完了型 `asks`/`waits`＋checkout 引き継ぎ<br>・異種プロバイダレビュー＋コード非閲覧 `@verdict` 3分類統合<br>・使い捨て worktree での `combined` 結合木検査＋`own-diff` 承認継承<br>・Protocol v6 stdio JSON-RPC 分離と strict JSON Schema 課金前検査 | ・状態遷移の外出しによる **1リポ116 bindings 爆発**<br>・`/tmp/*.sock` 依存による **`owner_lost` 頻発と `unproven` 宙吊り**<br>・散文 `land.md` の LLM 解釈自動マージと LLM 抽出文字列の `bash -c` 実行<br>・`.git` 副作用を無視した並列 `git fetch` の **`FETCH_HEAD` 競合バグ（`#73`）** |
| **cezar**<br>`open-mercato/cezar`<br>npm `0.20.0` / nightly `0.22.0` (`main` `0.22.0`) | v2 Graph YAML（`.ai/cezar/workflows/*.yaml`、全22種ノード＋名前付き出力ポート） | `if`（5種条件）、`loop`（`repeat`/`exhausted`、単調増加カウンタ `D18`）、`fork`（2〜4枝・1枝1 agent 固定）→ `join` (`all`/`any`) | `check` ノード（`pass`/`fail` ポート、`retryOn: number[]` による再試行終了コード選別） | グラフ専用イベント無し。SSE `event: run` で `RunRecord.graphState` (`taken`, `loops`, `cursor`) をパッチ配信し UI の `runOverlay` が集計 | **DBゼロ方針**：単一巨大 `runs.json`（11MB超をメインスレッド同期 `readFileSync` / `writeFileSync`）＋ `.ndjson` | ・`<node>.<port>-><to>` 名前付きポートと `xyflow` `runOverlay`（通過太線、`×N` バッジ、`{loop}/{max}` ピル、衝突回避直交 `LaneEdge`、`SubtaskNodeCard`）<br>・`gate.human` で自由文返信を「1ターン修正指示付き承認」として扱う UX<br>・`loop.repeat` 必須の閉路 DFS 静的検査と `retryOn` 選別 | ・単一 `runs.json` 同期書換＋手書き 3-way マージと **`GRAPH_TAKEN_CAP=500` 切り捨てによる Canvas 履歴消失**<br>・**`CEZ:VERDICT` 末尾正規表現依存**（余計な1文字で失敗→追加1ターン課金 nudge）と 4,000文字切り詰め<br>・**`run.ts` 13,382行 / `server.ts` 12,573行** の超巨大 God File モノリス |
| **TAKT**<br>`nrslib/takt` `v0.81.0`（2026-12-16、`v0.80.0` で `machine_checks` 導入） | Workflow YAML（`provider`/`model` 書込を `z.never()` で禁止し `runtime.yaml` に完全分離）＋5種 Facet Markdown | `Parallel` / `Dynamic Parallel` / `Arpeggio`、5層ループ防御（`max_steps` + `LoopDetector` + `CycleDetector` + 別モデル `LoopMonitorJudge` + `review-adjudication`） | **`before_report` `machine_checks`**（Phase 1直後に確定実行、失敗時は AI レビュー前に同セッション差戻し、Quint 形式トレース再生対応、**`sourceFingerprint` 一致時のみ AI 重複指摘を抑制**） | 内部 `WorkflowEvents` / `StreamEvent` ＋ マスク済み NDJSON（正規化 `stack` 付与）＋ OpenTelemetry OTLP | 外部 DB ゼロ・`.takt/runs/<slug>/` ファイル永続化（`O_NOFOLLOW` + inode 検証、`workflow-bundle` SHA-256 同梱） | ・3-Phase 分離＋`before_report` 先出し機械検査＋`sourceFingerprint` 重複レビュー抑制<br>・`buildSessionKey` タプル分離＋`pass_previous_response: false`<br>・`Guarantees Not Adopted` 継承裁定＋別モデル Fresh `LoopMonitorJudge`<br>・無音巡回（Manager Patrol）と `takt workflow doctor` 静的グラフ/レポート参照解析 | ・YAML 上にチューリング完全級 DSL（7 step kind、64段 `uses`、`when()` 式、1,500行超仕様）を再発明し認知負荷が極大<br>・数百個の細切れ Markdown Facet と長文自然言語 `condition` の LLM 判定ブレ<br>・OS コンテナ隔離欠如、リポ横断 SHA 固定ベンチマーク不在 |
| **Warp Factories & Open Factory Spec**<br>`warpdotdev/open-factory-spec` `v0.2.0`（2026-12-14） | パス由来 ID のディレクトリツリー（`factory.yaml`, `workers/`, `stages/`, `runners/`, `scorers/`, `benchmarks/`） | `Blueprint`（ネスト Scope + `to` 配列）。**ただし遷移駆動は LLM の `transition_stage` 自己申告＋自然言語 `when`** | Blueprint 内に機械ゲートノード無し。v0.2.0 で Worker が削除できないルート強制 **`hooks`** を導入。事後 **`Scorers`** は非同期実行 | Warp Cloud 管理ストリーム（OFS 公開仕様にはストリーミングワイヤ規定なし） | Warp Cloud 管理 DB ＋ **Factory 定義・ベンチマーク・自己改善提案はすべて Git PR 管理** | ・`workerDefaults` と **`scorerDefaults` の継承チェーン完全分離**<br>・本編非ブロックの事後 **`Scorers`**（離散ラベル→`[0,1]` 写像＋`samplingRate`）<br>・40桁 SHA 固定 **`suite.yaml` / `tasks/*.yaml`** によるブランチ間 品質×コスト比較<br>・10件以上の失敗蓄積→Factory 定義 Git PR 起票の自己改善ループ | ・Blueprint 遷移が LLM の `transition_stage` ツール自己申告頼み（監視用に `Stage Transition Compliance` Scorer が要る本末転倒）<br>・ステージ間 I/O が散文のみでインライン機械検査ゲートが無い<br>・公式既定 Blueprint が `implement` と `review` を**同一セッションで自己レビュー**させる構造<br>・ローカル Direct 実行時の Worktree 隔離が外部 shell 頼み |
| **Machinist**<br>`owainlewis/machinist` `v0.6.1-nightly.20261216`（Go + React、`agy` 対応） | リポ内 `factory/factory.yaml`（直列ステップ）＋`agents/*.md`＋`scripts/*` | 直列パイプライン＋CI 失敗時に最大 N 回自動修正する `PR Steward`＋`on_merge` 連鎖 | `script` ステップ＋構造化判定 JSON（`review.json`, `merge-gate.json`） | Control Plane ポーリング Runner ＋ Web UI ストリーム | SQLite / PostgreSQL（**`run_checkpoints` に `BaseSHA` + diff ≤4MiB を退避し `gate:` 待機中は workspace 削除＆スロット即解放**） | ・**`gate:` 到達時の `BaseSHA`+diff DB退避＆workspace削除・スロット解放**<br>・ステップ内 Q&A 禁止＋`assumptions.md` 書き出し規約<br>・`idle_timeout`（15分無出力強制停止） | フラット直列 YAML のみで型付き分岐・ループ・N択構造化 Gate ペイロードが無い |
| **Dagu**<br>`dagucloud/dagu` `v2.30.1`（2026-12-16、Go 単一バイナリ） | YAML DAG（スクリプト側に SDK import 不要） | 依存 DAG 並列、条件分岐、サブルーチン、`humantask` の **`pushback` 差し戻しループ** | 任意の外部 CLI / スクリプトプロセスを疎結合実行 | Web UI ライブ DAG ＋ MCP / A2A ブリッジ | ローカルファイル永続化（CAS 状態遷移＋正規化 JSON 冪等完了検査） | ・`humantask` の **CAS アトミック遷移＋正規化入力ハッシュによる冪等再開**<br>・単なる Approve/Reject ではない第一級 **`pushback`（コメント付き上流差し戻し）** | ステップ間の複雑な型安全性が無く、2026年後半に70パッケージ超へ機能肥大化（GPL-3.0） |
| **Runfusion / Fusion**<br>`Runfusion/Fusion` `@runfusion/fusion@0.77.0`（2026-12） | TypeScript / Workflow IR ＋ Contract Assertions | マルチリポ一括 `git worktree` ＋ 検証ループ | **`static` / `behavioral` Contract Assertion**（クリーン checkout 上の Verification Run が通るまで AI Judge Pass を助言扱いに留める） | Workflow IR 主導の動的カンバン UI | ローカル状態ストア（ただし `board status` と `loop state` の二重管理が課題） | ・**敵対的デフォルト Fail**（AI Judge は助言のみ、隔離 Verification Run 必須）<br>・第一級ステータス **`inconclusive`**（環境不備等の判定不能を `fail` と分離し修正ループ暴走を防いで即人間へ昇格） | `board status` と `loop state` の二重状態不整合に苦しみ 15個超の禁止パターン検査スクリプトを抱える |
| **AWS Kiro / Factory.ai Droid / Amp Code** | Kiro: `.kiro/workflows/*.json` & Specs<br>Droid: `droid exec --mission`<br>Amp: `@ampcode/plugin` TS SDK | Kiro: `tasks.md` 依存解析による並列 **Execution Waves**<br>Droid: Worker × Validator 分離ループ<br>Amp: Subagents (`Oracle` 等) | Kiro: `Pre/PostToolUse` Hooks<br>Droid: 権限超過時 non-zero fail-fast<br>Amp: `tool.call` フック＋**Portals** ライブプレビュー | Droid: `text`/`json`/`stream-json`/`acp` 5出力形式<br>Amp: イベントフック＋Portals UI | 各社独自セッション管理 | ・Kiro の**ステップ毎フレッシュコンテキスト強制（成果物ファイルのみ受け渡し）**<br>・Droid CLI の ACP 対応＆権限超過時ハングせず即 fail-fast<br>・Amp **Portals** の HTML/ローカルプレビュー付き人間レビュー体験 | いずれもプロプライエタリ基盤に閉じており、決定論的外部検証（Mutation/形式検証）を含む自在なパイプライン合成基盤ではない |
| **Pontia (`v0.12.5`) / Jaade / Multica (`v0.16.1`) / Rivet (`1.26.0`)** | Pontia/Multica: タスク/Issue 駆動 Daemon<br>Rivet: GUI `.rivet-project` YAML | Jaade: Master が最大10並列 worktree Worker へ DAG 分解<br>Multica: 31種 CLI プール | CLI エージェント任せ | Multica: **実行中ランを止めずに割り込み指示を送る Live Steer**＋Inbox<br>Pontia: 非同期 Todos 集約 | Multica: Go + Postgres<br>Rivet: `.rivet-project` ファイル（2026-08以降開発停滞） | ・Multica の **Live Steer（走行中エージェントへの非破壊ステアリング注入）**<br>・Pontia の既存ローカル CLI ログイン再利用＋非同期 Todo 集約 | ・Jaade は macOS GUI 密結合でヘッドレス不可<br>・Multica は重厚なチーム用 SaaS/Postgres 構成<br>・Rivet は GUI 巨大 YAML の Git diff 破綻の典型例 |

---

### 1-2. 2026年12月時点で独自発掘した最新有力 OSS（必読の追加参照先）

| 発掘対象（2026-12時点の一次情報） | 核心アーキテクチャ | 自作工場へ盗むべき具体的設計 |
| :--- | :--- | :--- |
| **`strongdm/attractor`**（★1,378）<br>`attractor-spec.md`（「Dark Factory」仕様） | Graphviz DOT 構文をそのまま実行可能 DAG AST として解釈（ノード shape が `codergen` / `wait.human` / `tool` / `parallel` / `fan_in` に直結）。ヘッドレス HTTP/SSE サーバー内蔵 | ① **`goal_gate=true` ＋ `retry_target`**：終端到達時に必須ゲート未達なら完了を拒否し指定上流ノードへ決定論ジャンプ<br>② **CSS 風 `Model Stylesheet`**：グラフ構造からモデル指定を分離し `.critical_review { model: ... }` のようにクラス一括適用<br>③ ノード完了ごとの `CheckpointSaved(node_id)` イベント配信 |
| **`openai/symphony`**（★28,509）<br>`SPEC.md` / Elixir 参照実装 | リポ同梱 `WORKFLOW.md`（型付き YAML Front Matter + 厳格プロンプト）＋ 11フェーズ `RunAttempt` 状態機械 | ① **`max_concurrent_agents_by_state`**：全体上限だけでなく「実装枠2・Mutation検査枠1・レビュー枠3」のように**工程（ステーション）別の並列定員**を制御<br>② `stall_timeout_ms` による **`Stalled`** と、外部で Issue が閉じられた際の即時停止 **`CanceledByReconciliation`** の明示的終端状態 |
| **`garrytan/gstack`**（★144,689）<br>`docs/research/2026-12-four-week-factory-audit.md` | 4週間・4,552 PR（エージェント製 3,703 PR、本番 Revert 率 **0.03% = 1件**）の実運用ハーネス＆公開監査データ | ① **`/review --army`（異種セカンドモデル＋専門ロール合議）**：単一モデル2回読みで捕捉 0/30 だった重大バグを 33.3% 捕捉した実証根拠<br>② **ヘッドレス用 Destructive-Command Guard**（確認プロンプトは警告降格、ハードブロックのみ即停止）<br>③ スタック時のみの **Mid-flight Model Escalation**（Devin 無料枠スタック時に Opus へ途中昇格する救済ルートとして応用可） |
| **`paperclipai/paperclip`**（★122,732） | 複数プロバイダを役割・承認ゲート・コスト上限で統制するオーケストレータ | **予算サーキットブレーカー（Cost Control & Budget Pause）**：Run / 日次単位のトークン・USD 予算上限到達で自動一時停止し `RunPausedByBudget` イベントと承認カードを発行 |
| **`gastownhall/gastown`**（旧 `steveyegge/gastown`, ★19,142） | Go + Beads + TOML `Molecules` + 3層 Watchdog + **`Refinery`** | ① **`Refinery`（Bors 式二分探索マージキュー）**：並列 PR 群の結合木 CI が壊れた際、二分探索で原因 PR を自動特定・差し戻し<br>② **`gt seance` パターン**：イベントログから終了済み前任セッションの文脈へ後続ステップがワンショット質問できる仕組み |
| **`fallow-rs/fallow`**（★5,538）<br>**StrykerJS** `v10.1.1`（2026-10）<br>**`yamafaktory/formal`**（Rust + Lean 4） | 決定論的外部検証 CLI 群（OWNER 既存リポの `.fallowrc*` / `mutation.yml` とも直結） | ① `fallow dead-code --changed-since origin/main --format json` による爆速デッドコード・循環依存・複雑度ゲート<br>② Stryker の `git diff` 変更行限定ミューテーション検査（生存ミュータントを実装 AI への反例プロンプトに変換）<br>③ `yamafaktory/formal` の Mathlib 常駐 REPL + Plausible 反例探索 + Lean 4 カーネル証明検証（API キー不要の決定論ゲート） |

*(※なお、過去候補として名前が挙がりやすい `BloopAI/vibe-kanban` [★29,037] は README 冒頭で **"Vibe Kanban is sunsetting"** と終了告知済み、`dagger/container-use` [★4,121] も **"This project is archived"** でアーカイブ済みであることを一次情報で確認した)*

---

### 1-3. コードファースト耐久パイプライン基盤＆ヘッドレス配信／可視化プロトコル比較

| 基盤 / プロトコル / OSS（2026-12時点の版） | 方式・実行モデル | Bun + TS + Effect + SQLite 適合性 | 盗むべき設計エッセンス | 採用時の罠・反面教師 |
| :--- | :--- | :--- | :--- | :--- |
| **`effect` v4 コア統合版**<br>`effect@4.2.1` (`effect/workflow`, `effect/cluster/SingleRunner`) + `@effect/sql-sqlite-bun@4.2.1` + `@typeonce/effect-machine@0.48.0` | `Workflow.make` / `Activity.make` / `DurableDeferred`（ゼロメモリ人間待機）＋ `SqlMessageStorage` | **◎ 最高（本命基盤）**：v4 で `@effect/workflow` がコア統合され、`SingleRunner.layer({ runnerStorage: "memory" })` + `@effect/sql-sqlite-bun` で外部サーバ無しの単一プロセス SQLite 耐久実行が完結 | ・`DurableDeferred.token` による Fiber 即時中断・ゼロメモリ人間ゲート待機<br>・`Effect.Schema` による入出力・エラー・永続化の一元型検証<br>・`effect-machine` の Schema-first Statechart | 素の `effect/workflow` は**関数先頭からの決定論リプレイ方式**かつ静的トポロジが見えない。`git worktree` を伴う工場では、**上に静的検査可能な `Step` Graph IR ＋ Step Checkpoint Journal 層を被せて生副作用漏れと Replay Divergence を封じる**のが鉄則 |
| **Mastra**<br>`@mastra/core@1.90.0`（2026-12-17）+ `@mastra/libsql@1.35.1` | `.then/.parallel/.branch/.dountil/.foreach` ＋ Storage v2 **`RunJournal`** | **△ 参考のみ（依存追加は非推奨）**：`@libsql/client` 前提かつ `@mastra/core` 単体に Hono/PostHog/AI-SDK 3世代を抱える巨大モノリス | ・**`SuspendBrand` 型**による `return suspend(payload)` 書き忘れのコンパイル時強制<br>・`suspendSchema` × `resumeSchema` の対称型契約<br>・Storage v2 **`RunJournal`（変更ステップ追記＋差分パッチ閾値スナップショット＋`RunFence` 世代リース）** | 環境変数 `MASTRA_WORKERS` による暗黙エンジン切替マジック、宣言的 `.map()` で型が `any` に退化する穴 |
| **LangGraphJS**<br>`@langchain/langgraph@1.8.1` | Pregel スーパー・ステップ状態グラフ ＋ Checkpointer | **△ 参考のみ**：公式 SQLite Checkpointer が Node C++ アドオン `better-sqlite3` 依存 | ・**`StreamMode` 8チャンネル多重化分離**（`updates`, `messages`, `tools`, `custom`, `checkpoints` 等）<br>・`interrupt(val, { responseSchema })` で UI 側に動的フォーム用 JSON Schema を配信する設計 | `interrupt()` が内部例外 throw でノード先頭から再実行する罠、LangChain 特有の抽象層の重さ |
| **Vercel Workflow (`5.13.0`) / Inngest (`4.28.0`) / Restate (`v1.19.0`) / Trigger.dev (`v4.9.9`) / DBOS TS (`v5.8`)** | 決定論リプレイ（Vercel は SWC + 隔離 VM、Inngest/Restate は外部サーバ）または CRIU（Trigger.dev） | **× 不適合**：Vercel は SWC 変換必須で素の `bun run` 不可。Inngest/Restate/Trigger は外部サーバ必須。**DBOS TS `v5.8` は依然 PostgreSQL (`pg`) 専用で真の suspend も Enterprise 有償限定** | Vercel `createHook<T>()` / Restate `ctx.awakeable<T>()` の型安全 Webhook 再開 API 設計のみ参考価値あり（なお LlamaIndex `@llamaindex/workflow-core@1.3.4` は公式 **Deprecated** 確認済） | ローカル `git worktree` 上で CLI 子プロセスを回す工場に関数全体リプレイを持ち込むと、ファイル状態変化で分岐が壊れる |
| **AG-UI Protocol (`ag-ui-protocol/ag-ui`, v1.0) ＆ ACP v2 (`agentclientprotocol`, v2 preview)** | AG-UI: 全30種 SSE イベント＋JSON Patch `STATE_DELTA`＋`Interrupt`<br>ACP v2: 双方向 JSON-RPC `session/update`＋`ToolKind` 10分類＋構造化 `diff`＋`Terminal` | **◎ 2層分離で採用**：<br>・**内部 CLI 駆動＝ACP v2 相当**<br>・**外部マルチビュー配信＝単調増加 `seq` 付き工場イベント（AG-UI 射影互換）** | ・ACP v2 の **`ToolKind` 10分類・`locations`（絶対パス＋行番号）・構造化 `diff`・エージェント所有 `Terminal` ストリーム**<br>・AG-UI の `ACTIVITY_SNAPSHOT`/`DELTA` と `compactEvents` 履歴畳み込み | AG-UI 単体には **①通し `seq` 番号、②DAG の `nodeId`/`runIndex`/接続元エッジ・件数、③並列 Fan-out 構造、④ゲーム用正規化アクティビティ分類** が欠けており、そのままでは Canvas と Game が描けない |
| **n8n Push Stream ＋ `pixel-agents` (`pixel-agents-hq/pixel-agents`) ＋ `age-of-agents` (`agentsmill/age-of-agents`) ＋ `vibecraft`** | n8n: `nodeExecuteBefore/After` + `useExecutionPushRepair`<br>pixel-agents: 71種 AsyncAPI + 3状態 FSM + `Errand` 歩行<br>age-of-agents: 座標レス `Snapshot` + 宣言的 `MappingRule` | **◎ マルチビュー設計の直接の手本** | ・n8n の**「軽量件数完了イベント (`outputCounts`)」と「重いデータ (`artifactRef`)」の2段階分離**＋`isSequenceGap` 自動修復<br>・`age-of-agents` の**座標レス正規化状態＋宣言的 `MappingRule`（ツール種別→施設マッピング＆施設別トークン集計）**<br>・`pixel-agents` の **`idle/walk/type(read)` 3状態 FSM・連動設備点灯・8近傍リング Subagent・メッセージ歩行配達 (`gist80`)** | `pixel-agents` が CLI Hooks 非対応環境向けに持つ「7秒無応答で承認待ちと推測するヒューリスティックタイマー」や JSONL 生パースは、自作工場ではエンジン側が厳密イベントを出すことで**完全に不要化**すべき |

---

## 2. 重点4対象から「盗むもの」と「捨てるもの」の精密仕分け

### 2-1. Archon 本体 (`v0.19.0`) ＋ Archon Software Factory (`v0.19.0`)

#### 【確認済み事実（一次ソース＋`other-project` 実運用記録）】
1. **Bindings 爆発の実数**（`dynamous-community/archon-software-factory/.pack/pack.yaml` L242–1425, `coleam00/Archon/packages/workflows/src/schemas/resource-start.ts` L969–1065）：
   - `.pack/pack.yaml` に宣言された 82 個の binding が、`runEndedTriggerSchema` / `asksSettledTriggerSchema` の「1ファイル1スカラー `outcome`/`option` 制約」と「リポジトリ別 `cwd` ハードコード制約」により、**1リポジトリあたり実体 116 個（トリガ JSON 111本 ＋ GitHub event binding 5本）** に展開される。`other-project` の 6 リポジトリ運用では実に **696 個** のバインディング管理が発生する。
2. **`/tmp/archon-<uid>/*.sock` 所有権と `owner_lost` の構造的原因**（`packages/core/src/services/run-owner-endpoint.ts`, `run-live-owner.ts`, および `other-project/docs/official-factory-migration.md` L83, L436）：
   - DAG を進めるループが起動プロセスのメモリに束縛され、生存確認を `/tmp/archon-<uid>/<sha256(runId)>.sock` の Unix ソケット IPC で行う。そのためサーバー再起動、systemd `PrivateTmp` 名前空間の不一致（SSH からの CLI 実行時に全稼働ランが `owner_lost` に誤認される問題）、OS の `/tmp` 掃除、または IPC バックログ飽和（2,000ms タイムアウトで `unproven` 宙吊り）に極めて脆弱。
3. **散文ポリシー AI 判定と LLM 抽出コマンドの `bash -c` 実行**（`landgate/landgate.yaml`, `.shared/scripts/landing.ts` L1533–1547, `land/land.yaml` L853–880, `.shared/scripts/combined.ts` L87）：
   - `land_gate: policy` では `@land-gate` (Claude Opus) が自然言語 `policy/land.md` を読んで `failed: []` を返せば無人マージへ進む。さらに `land` 段の `combined-command.md` は **LLM に `land.md` から検証コマンド文字列を抽出させ、`combined.ts` が `spawnSync('bash', ['-c', command])` でそのままシェル実行**する（`other-project/docs/factory-land-check.md` L40 でも、AI が木の外の `/opt/other-project/scripts/factory-land-check.ts` ラッパーを勝手に外して共有 `$HOME` でコマンドを流しても合格に見えてしまう危険性が記録されている）。
4. **機械検査ノードの欠如と `FETCH_HEAD` 並列競合バグ**（`stage-check/stage-check.yaml`, Issue `#73`, PR `#71`）：
   - `stage-build` / `stage-check` には Lint / 型検査 / AST / Mutation を確定実行するスクリプトノードが1つも無く、いきなり高価な 3並列 Codex レビューが走る。
   - `landed/landed.yaml` で `policy.ts` と `runs.ts` が共に `mutates_checkout: false` として**同一 worktree で並列起動**され、双方が `git fetch` で `.git/FETCH_HEAD` を 0 バイト truncate し合うため 4〜5回に1回クラッシュ（本番 18回中4回、再現試験 300回中94回失敗）。しかも `observes: true` のため `attention` に一切出ずサイレントに消滅する（`v0.19.0` `main` ブランチでは未修正のまま残存）。
5. **単一 UID 共有と観測トークン問題**（`other-project/docs/centralized-gate-design.md` §8, `official-factory-migration.md` L158–174）：
   - サーバーと全 AI 子プロセスが同一 `archon-srv` UID と同一 `$HOME` (`/var/lib/archon`) を共有するため、あるリポのテストが `~/.config/spacetime` に書いたトークンが次ランを破壊し、また AI から `/etc/archon/github-app.pem` に到達可能。さらにサーバー観測が GitHub App トークンを使わず `gh auth token` を探すため `gh-shim` と無限再帰（2,413 プロセス爆発）を起こすなど、ラッパー保守コストが限界に達している。

#### 【設計上の仕分け】
- **盗むもの（Steal）**：
  1. **ゼロ・スロット待機の耐久 `Gate` / `Wait`**：人間承認待ちや GitHub CI 待ちの間、ワーカープロセスも並列スロットも完全に解放して SQLite に待機レコードだけを残し、イベント到着時に同一 worktree SHA と `sessionId` を引き継いで次ステップを起動するライフサイクル。
  2. **異種ベンダー並列レビュー ＋ コードを読まない統合審判（`@verdict` 相当）**：実装者（例：Claude Opus / Devin）と異なるベンダー（Codex / Gemini）で並列レビューし、統合役は構造化レポートのみを読んで **`blocking_findings`（修正必須）/ `notes`（非ブロッキング記録）/ `out_of_scope_discoveries`（別 Issue 起票候補）** に3分類する構造。
  3. **マージ直前の Combined-Tree 使い捨て worktree 検証 ＋ `own-diff` 実質差分比較**：最新 `origin/main` と PR head を一時 worktree で仮マージして検証コマンドを通し、ベース追従マージだけで実質差分が変わっていなければ過去の承認を失効させない仕組み。
  4. **課金前の JSON Schema 厳格プリフライト**：OpenAI / Codex strict mode の `requiresAllPropertiesRequired` 等のプロバイダ固有制約をパイプライン登録時（`doctor`）に静的検証して実行時 HTTP 400 を防ぐ仕組み。
- **捨てるもの（Discard）**：
  1. トリガ JSON 群への状態遷移の外出し（116 bindings × N リポ）。
  2. `/tmp` Unix ソケットによるプロセス束縛型 Run 所有権（SQLite 上の TTL 付き `RunFence` 世代リースへ置換）。
  3. 散文 Markdown ポリシーの LLM 読解による自動マージ許可、および LLM 抽出コマンドの `bash -c` 実行（`other-project` 旧工場で確立した「自動マージ許可権は決定論的機械ゲートのみ、AI 監査は拒否権のみ」の原則へ完全回帰させる）。
  4. `.git` 副作用を無視した同一 worktree 並列実行と `FETCH_HEAD` 依存（Git 取得は必ず `git ls-remote` → `git fetch --no-write-fetch-head origin <40桁SHA>` に統一）。

---

### 2-2. cezar (`@open-mercato/cezar` `v0.20.0` / `main` `v0.22.0`)

#### 【確認済み事実】
1. **v2 グラフエンジンと名前付きポート**（`packages/cezar/src/workflows/graph.ts`, `run.ts` L8970–9920）：
   - 全22種ノードが明示的な出力ポート（`check` → `pass|fail`、`loop` → `repeat|exhausted`、`gate.human` → `approve|reject|timeout`、`agent` → `[...verdicts, 'failed']`）を持ち、`edges: [{ from: "<node>.<port>", to: "<target>" }]` で結線。
   - `graphIssues` により「`loop.repeat` を通らないサイクル」を DFS で保存時拒否し、`loopCounts` を Run 全体で単調増加（`D18`）させることで停止性を強制。ただし `fork` は「各ポート直後に単独 `agent` 1個のみ・全枝が同一 `join` に直結」という極端な固定形状（`forkShapeIn` L1641）しか許さない。
2. **`review-council` と `CEZ:VERDICT` の脆さ**（`templates.ts` L13585, `graph.ts` L1188, `run.ts` L9335）：
   - 既定テンプレートの3並列レビュアーはモデル未指定（手動変更しない限り同一モデルのまま3プロンプトが走る）。
   - 分岐判定は JSON Schema ではなく最終行の正規表現 `/CEZ:VERDICT[ \t:=]+([A-Za-z0-9][A-Za-z0-9_-]*)\s*$/` に依存。末尾に句点や閉じフェンスや補足が1文字でも付くと失敗し、セッション再開による **追加1ターン課金（nudge）** が走る。ノード間受け渡しも 4,000 文字切り詰めのフラット文字列マップのみ。
3. **`xyflow` ライブ実行表示の実装**（`packages/web/src/lib/workflow-graph.ts` L3408, `task-graph.tsx` L1881）：
   - `graphState.taken: string[]`（`"<from>.<port>-><to>"`）を UI の `runOverlay` が畳み込んでエッジ別通過回数 `count` を算出し、`count >= 1` で太線強調（2.5px）、`count > 1` で `×{count}` バッジ、`loop` ノード下に `{loopCount}/{max}` ピル、後退辺にノード矩形を避ける直交角丸 `LaneEdge`、`fork` 子 Run に `SubtaskNodeCard`（カード内ライブコスト＆進行ドット＋ドリルダウン）を描画。
4. **永続化破綻と超巨大モノリス**（`packages/cezar/src/runs/store.ts` L607, `run.ts`）：
   - 「Zero Database」を掲げて全 Run を単一 `runs.json`（11MB超）でメインスレッド同期読み書き＋手書き 3-way マージした結果、`GRAPH_TAKEN_CAP = 500` で古い通過エッジを切り捨ててしまい長期実行で Canvas 表示が巻き戻る。さらに **`run.ts` 13,382行（729KB）・`server.ts` 12,573行（717KB）** の神ファイル化と Zod スキーマの手動二重ミラーに陥っている。

#### 【設計上の仕分け】
- **盗むもの（Steal）**：
  1. **名前付き出力ポート（`pass` / `fail` / `inconclusive` / `approve` / `pushback` / `exhausted`）による明示的なグラフ配線**（暗黙の例外ジャンプではなく全分岐がエッジとして Canvas に見える）。
  2. **`xyflow` オーバーレイ視覚設計**（未通過減光・通過太線・`×N` 通過回数バッジ・`{iter}/{max}` ループピル・直交バックレーン `LaneEdge`・並列サブタスクのインライン進行カード）。
  3. **`gate.human` における「軽微な修正指示つき承認（Amend & Continue）」UX** と、`check` ノードの **`retryOn` 終了コード選別**（テスト失敗 `exit 1` のみ AI 修正へ回し、設定/環境異常 `exit 2+` は即座に `inconclusive` 停止）。
- **捨てるもの（Discard）**：
  1. 単一 JSON ファイル永続化と `taken.slice(-500)` 切り捨て（SQLite イベントログ＋インクリメンタル集計テーブルなら 10万遷移でも O(1) で欠損ゼロ）。
  2. `CEZ:VERDICT` テキスト末尾正規表現と 4,000 文字文字列バケツリレー（すべて `Effect.Schema` / JSON Schema 構造化出力＋Artifact ID 参照にする）。
  3. `fork` 直後に1ノードしか置けないトポロジ制限と 1万行超の God File 構造。

---

### 2-3. TAKT (`nrslib/takt` `v0.81.0`)

#### 【確認済み事実】
1. **`workflow.yaml` からの `provider`/`model` 追放と 3-Phase 実行**（`src/core/models/workflow-schemas.ts` L830, `StepExecutor.ts`）：
   - ワークフロー定義に `provider`/`model` を書くと `z.never()` でロード拒否し、抽象 `capabilities` (`readonly` / `edit`) と `persona` のみを記述させて `runtime.yaml` でモデルを解決。
   - 各 Step を `phase1_execute`（作業）→ **`before_report`（`machine_checks` 確定実行）** → `phase2_report`（証跡に基づく読取専用レポート生成）→ `phase3_structured`（遷移判定）の 3 フェーズに分離。`edit: false` ステップではエンジンが編集ツールを物理剥奪する。
2. **`machine_checks` の先出し差し戻しと `sourceFingerprint` 重複指摘抑制**（`src/core/workflow/machine-checks/{runner.ts,review-results.ts,guidance.ts,source-fingerprint.ts}`）：
   - Phase 1 直後に差分（`task_diff`）へ確定チェック（内蔵 AST チェック、外部コマンド、形式仕様 **Quint ITF トレース再生 `quint_replay`**）を実行。`required` が `FAIL` の間はレポートも後続 AI レビュアーも一切起動せず同一実装セッションへ最大 `max_attempts`（既定3回）差し戻し、尽きたら専用 `WorkflowAbortKind = 'machine_check'` で即停止。
   - `PASS` 時は対象ファイル群の内容ハッシュ `sourceFingerprint` と拡張子を記録。後続レビュアー起動時に現在のファイルハッシュと完全一致（`verified_current_source: true`）した拡張子に限り、レビュアープロンプトから該当検査指示を削って `Machine Checked (id: ...) — .ts` に自動置換する。
3. **`buildSessionKey` 分離と 5層ループ打ち切り**（`session-key.ts`, `cycle-detector.ts`, `LoopMonitorJudgeRunner.ts` L407）：
   - `[sessionKey ?? persona ?? stepName, normalizedProvider, model, mcpIdentity]` タプルでセッションを厳格分離し、レビュー・修正間は `pass_previous_response: false` で構造化レポートのみを渡す。
   - 同一モデル自己監視で 56周・9時間暴走した実測事故から、サイクル検知時の `LoopMonitorJudge` は**必ず別モデル・Fresh Session・過去2世代レポート比較**で駆動。さらに並列レビュー直後の `review-adjudication` が前回不採用とした過剰指摘 **`Guarantees Not Adopted`** を次周へ自動継承して無限ループを断つ。
4. **無音巡回（Manager Patrol）と `takt workflow doctor`**（`src/features/daemon/patrols.ts`, `workflowDoctorGraph.ts`）：
   - Patrol は別セッション・30分周期・人間発言時の即プリエンプト・異常なし時は通知ゼロ（無音）で、「経過時間」ではなく「ゴール受け入れ条件からの合意逸脱」を監査。
   - `doctor` は BFS 到達不能ステップ、`loop_monitors` 整合性、サブルーチン型契約、**未生成レポートの先行参照エラー**を実行前に静的検出。実行時は全定義・スクリプトを `workflow-bundle/` に SHA-256 コンテンツアドレス保存し、`O_NOFOLLOW` + inode 一致検証で symlink 攻撃を防ぐ。

#### 【設計上の仕分け】
- **盗むもの（Steal）**：
  1. **`before_report` 先出し機械検査 ＋ `sourceFingerprint` 一致時のみの AI レビュアー重複指摘抑制**（トークン節約とレビュー精度向上の両面で今すぐ採用すべき最高峰の発明）。
  2. **`session_key` タプル隔離 ＋ 生会話遮断（構造化 Artifact 受け渡し）**。
  3. **`Guarantees Not Adopted`（不採用指摘台帳）を引き継ぐ裁定ステップ ＋ 別モデル Fresh `LoopMonitorJudge`**。
  4. **無音 Patrol（プリエンプト可能・異常時のみ通知）** と **`pipeline doctor`（未到達ノード・未生成出力参照の実行前静的検査）＋ 実行開始時バンドル固定**。
- **捨てるもの（Discard）**：
  1. **YAML 上の独自プログラミング言語化**（TypeScript + Effect で書けば標準の関数・型推論・IDE 補完で済むものを YAML DSL に押し込めた結果、仕様が肥大化している）。
  2. 数百ファイルに分裂した散文 Facet と Phase 3 の長文自然言語ルール判定。

---

### 2-4. Warp Factories ＆ Open Factory Spec (`v0.2.0` / `v1alpha1`)

#### 【確認済み事実】
1. **クリーンな宣言構造と 2系統モデル継承チェーン**（`SPEC.md` §1–§5, `schemas/factory.schema.json`）：
   - `factory.yaml` にて本番作業用の `workerDefaults` と採点 Judge 用の **`scorerDefaults` の継承チェーンを完全分離**。v0.2.0 では工場ルートの `hooks` が全 Worker 末尾に削除不能で強制追加されるガバナンス機構と、`networkPolicy: {}` によるデフォルト全外部 egress 遮断仕様を持つ。
2. **事後非同期 `Scorers` と 40桁 SHA 固定 `suite.yaml`**（`schemas/scorer.schema.json`, `benchmark-suite.schema.json`, `benchmark-task.schema.json`）：
   - `Scorers` は本編完了後に `samplingRate`（0〜100%）で非同期起動。連続点数ではなく**離散分類ラベル（2個以上、合格・不合格双方必須）を選ばせて固定重み `score ∈ [0, 1]` に写像**する。
   - `benchmarks/<suite>/tasks/*.yaml` は `startingRepoRefs` で **40桁 Git SHA を厳密ピン留め**し、本番ランからのタスク追加も工場リポへの PR として起票。工場定義の別ブランチ同士を反復実行して「品質スコア × 平均コスト・時間」でパレート比較できる。
3. **自己改善ループと Blueprint の4大非決定性**（`examples/warp-default-blueprint/factory.yaml` L334–481, `Stage Transition Compliance/scorer.md` L591–632）：
   - 自己改善は「単発失敗でのプロンプト追記」を禁じ、**10件以上の失敗蓄積**を閾値に `runners/*.yaml`（不足パッケージ追加等）や `SKILL.md` への証跡リンク付き Git PR を出す。
   - 一方、ランタイム本編の `Blueprint` は **①エージェント自身の `transition_stage` ツール自己申告と自然言語 `when` 解釈に依存**（逸脱監視用の `Stage Transition Compliance` Scorer が別途要る）、**②ステージ間 I/O が散文文字列のみで機械検査ゲートノードが無い**、**③ループ上限スキーマが無い**、**④公式既定 Blueprint が `implement` と `review` を同一セッションで走らせ「自分が書いたコードだが補正せよ」とプロンプトで懇願している**という重大な限界を持つ。

#### 【設計上の仕分け】
- **盗むもの（Steal）**：
  1. **本編非ブロックの事後 `Scorers`（離散分類ラベル→`[0, 1]` スコア写像＋サンプリング実行＋本番モデルと独立した `scorerDefaults`）**。
  2. **40桁 Git SHA 固定の `Benchmarks` (`suite.yaml` 相当)** による「パイプライン改修前後の品質×トークン消費」定量回帰比較（`other-project/docs/self-improving-workflow.md` の Failure Capsule 事前リプレイ設計と完全に噛み合う）。
  3. **工場ルートの削除不能ガバナンス `hooks`** と、10件以上の失敗エビデンス蓄積を条件とする Git PR ベース自己改善。
- **捨てるもの（Discard）**：
  1. LLM のツール自己申告（`transition_stage`）に状態遷移を委ねる Blueprint 実行モデル。
  2. 同一セッション自己レビューと散文ステージ I/O。

---

## 3. 追加発掘した競合・基盤・プロトコルからの重要知見

### 3-1. コードファースト Workflow 基盤からの核心的発見：「なぜ関数全体リプレイではなく『静的 Graph IR ＋ Step Checkpoint Journal』なのか」
- **一次情報の裏付け**：2026年12月時点で `effect@4.2.1`（`effect/workflow` コア統合＋`@effect/sql-sqlite-bun@4.2.1`）は単一プロセス Bun + SQLite で動く強力な基盤となったが、`packages/effect/src/workflow/Activity.ts` の `@Gotchas` が明記する通り、素の決定論リプレイ方式はサスペンド再開時に関数先頭から再実行される（Vercel Workflow `5.13.0` がそれを防ぐためだけに SWC コンパイラ変換＋Node/Bun グローバル剥奪 VM を強制しているほど罠が深い）。
- **自作工場への決定的示唆**：
  1. **`git worktree` 変更との衝突回避**：ソフトウェア工場の各ステップは worktree 上のファイルや Git コミットを激しく書き換える。完了済みステップを二度と再実行せず、SQLite の `step_journal` に確定した `{ stepRunId, outputJson, gitHeadSha }` から次ノードだけを起動する **Step Checkpoint Journal 方式**（Mastra v1.90.0 Storage v2 `RunJournal` + `RunFence` リース方式）の方が圧倒的に安全でデバッグも容易である。
  2. **マルチビュー（xyflow Canvas / Game マップ）と `pipeline doctor` の両立**：通常の `async function` の中に `if` や `while` を直書きしてしまうと、**実行が始まるまで「この先にどんな分岐・人間ゲート・ループがあるか」の全体図を Canvas にも Game マップにも描画できず、静的到達性検査（`doctor`）も不可能**になる。
  3. **最適解**：**TypeScript + Effect の型安全なコンビネータ（`Pipeline.start(...).then(...).parallel(...).loop(...).gate(...)`）で記述し、それがメモリ上で『検査可能な静的 `PipelineGraphIR`（AST）』を生成すると同時に、実行時は `Effect` ランタイムが SQLite Step Journal 上で駆動するハイブリッド設計**を採る。これにより「YAML 地獄からの脱却（100% TypeScript 型推論・関数分割・単体テスト可能）」と「Canvas/Game への事前トポロジ配信＆静的 `doctor` 検証」を同時に達成できる。

### 3-2. ヘッドレス配信プロトコル（ACP v2 × AG-UI × n8n）からの核心的発見：「2層プロトコル分離」と「軽量メタ／重量 Artifact 分離」
- **内部ドライバ層（工場エンジン ⇄ `claude` / `codex` / `agy` / `devin` 子プロセス）には ACP v2 モデルを採用**：
  - 各 CLI の方言（`claude` stream-json、`codex app-server` JSON-RPC、`agy -p --output-format stream-json`、`devin acp`）を薄い Provider Adapter で吸収し、ACP v2（`agent-client-protocol-schema/src/v2/tool_call.rs`）の正規化セマンティクス――**`ToolKind` 10分類（`read` | `edit` | `delete` | `move` | `search` | `execute` | `think` | `fetch` | `switch_mode` | `other`）、`locations: [{ path, line }]`、構造化 `diff`、表示専用 `Terminal` チャンク、`usage_update`**――へ変換してエンジンに渡す。これにより後段の全ビューから「正規表現による生テキスト解析」を 100% 追放できる。
- **外部マルチビュー配信層（工場エンジン → Chat / Canvas / Game ビュー）には SQLite `seq` 採番 Event Log を採用**：
  - AG-UI（全30イベント）が欠いていた **①単調増加 `seq` カーソル、②n8n 式エッジ接続元 `sources: [{ fromNodeId, fromPort, fromRunIndex }]` と `outputCounts`、③並列グループ/ループ周回メタデータ、④ゲーム用座標レス空間セマンティクス** を単一 Envelope に統合する。
  - さらに n8n（`packages/@n8n/api-types/src/push/execution.ts`）に倣い、**巨大な diff・テストログ・HTML モック本体はイベントストリームに直接流さず `Artifact` テーブル／ファイルに書いて `artifactId` と軽量サマリだけを即時ストリーム配信**する。これで 5MB の HTML モック3案が生成されても Canvas と Game は 1ms の遅延もなく 60fps で動き続ける。

### 3-3. ゲーム風／ピクセルオフィス可視化 OSS（`pixel-agents` × `age-of-agents` × `vibecraft`）からの核心的発見
- **サーバーは絶対に XY 座標を送らない（`age-of-agents` の宣言的 `MappingRule` 原則）**：
  - 工場エンジンが出すイベントは「誰が（`workerId`, `role`, `parentWorkerId`）」「どの工程ノードで（`nodeId`, `station`）」「どんな状態・行動種別か（`workerState`, `activityCategory`, `targetLocations`）」という純粋なドメイン事実のみとする。
  - ゲーム View 側が共有 `StationMapping` テーブルに従って、それを **「設計室（Spec/Plan）」「鍛冶場（Implement/Edit）」「図書館（Read/Search）」「精密検査ラボ（AST/Fallow/Mutation/Lean4）」「合議評議室（Cross-Vendor Review）」「管制塔（Human Gate）」「出荷ドック（Refinery/Land）」** の部屋・設備へマッピングする。副産物として、`age-of-agents` の `building-stats.ts` と同じく**「どの部屋（工程）で何分・何ドル・何トークン費やしたか」のボトルネックヒートマップ**が自動算出される。
- **最小 FSM で最大の生命感を出す（`pixel-agents` の 3状態＋連動設備＋リング配置＋歩行伝言）**：
  - キャラの基本アニメは `idle` / `walk` / `work (typing | reading | inspecting)` の3状態＋`Errand[]`（移動スタック）だけで十分。
  - **並列と親子**：並列ブランチの独立 Worker は各ステーションの専用デスクに着席（着席中のみ PC／検査装置の稼働スプライトが自動点灯）。その Worker が内部で呼んだ Subagent は椅子を消費せず親の周囲8近傍リング（`ringsAround`）に立って補助アニメを行う。
  - **受け渡しと詰まりの直感表現**：エッジ遷移（`EdgeTraversed`）時に前工程キャラが次工程ステーションへ成果物箱を運ぶ（またはコンベア上を箱が流れる）。`GateRequested` や `StepRetrying` 連続発生時は**該当ステーションのコンベアが一時停止して黄色/赤色パトランプが回転し、キャラ頭上に承認カード吹き出し＋空間オーディオのチャイム（`vibecraft` 方式）**が鳴る。これで遠くから画面を一瞥するだけで「今どのリポのどの工程が人間待ち／テスト苦戦中か」が0.5秒で把握できる。

---

## 4. OWNER の自作工場に落とし込むべき「具体的な設計レシピ（推奨ブループリント）」

以下は、ここまでの一次情報から抽出した「盗むべき核」だけを統合し、持ち主の制約（**Bun + TypeScript + `effect@4.2.1` + `bun:sqlite` WAL、外部依存最小、複数サブスク CLI 活用、細切れ安モデル分割なし、Paper 風巨大エディタは作らず Artifact Gate 差し込み口を残す**）に最適化した設計レシピである（【設計上の推論・提案】）。

```mermaid
flowchart TB
    subgraph Def["1. コードファースト定義層 (TypeScript + Effect Schema)"]
        DSL["Pipeline Combinator DSL<br/>(.then / .parallel / .branch / .loop / .gate)"]
        IR["静的 PipelineGraphIR (AST)<br/>＋ pipelineDoctor() 実行前検査"]
        Prof["Role Profile (models.ts)<br/>workerRoles × scorerRoles 完全分離"]
        DSL --> IR
    end

    subgraph Engine["2. ヘッドレス実行コア (Bun + Effect v4 + bun:sqlite WAL)"]
        J["Step Checkpoint Journal<br/>(RunFence TTLリース・関数リプレイなし)"]
        PF["before_report 機械検査ランナー<br/>(bun check / fallow / ast-grep / Stryker diff / Lean4・Quint)"]
        ACP["内部 CLI ドライバ層 (ACP v2 正規化)<br/>claude / codex / agy / devin<br/>(isolated-home + --no-env-file)"]
        GATE["ゼロスロット耐久 Gate & Checkpoint<br/>(BaseSHA+diff退避・CAS冪等再開・pushback対応)"]
        SC["非同期 Scorer & Benchmark Runner<br/>(本編非ブロック・40桁SHAリプレイ)"]
        IR --> J
        Prof --> ACP
        J --> PF
        J --> ACP
        J --> GATE
        J -.->|"完了後 sampling"| SC
    end

    subgraph Stream["3. 単一 Event Log & マルチビュー配信 (Bun.serve SSE/WS)"]
        EV["Append-only events テーブル (厳密単調増加 seq)<br/>＋ 軽量 Snapshot API ＋ Artifact Store 分離"]
        V1["① Chat & 承認カード View<br/>(Threadbear show_options / asks・Slack)"]
        V2["② Live DAG Canvas View<br/>(xyflow: ポート・通過×N・{loop}/{max}・LaneEdge)"]
        V3["③ Game / Pixel Factory View<br/>(座標レス MappingRule・3状態FSM・コンベア詰まり演出)"]
        J --> EV
        PF --> EV
        ACP --> EV
        GATE --> EV
        EV --> V1
        EV --> V2
        EV --> V3
        V1 -->|"CAS Resume / Amend / Pushback"| GATE
    end
```

---

### 4-1. ① カスタムパイプライン API 設計（統一 `Step` 契約と合成プリミティブ）

#### A. 設計の急所：4種の `Step` を単一の型付きポート契約に統一する
AI 呼び出し・AST/Mutation/形式検証 CLI・成果物つき人間選択ゲート・Git 出荷操作をすべて **`Step<Id, In, OutByPort, R>`**（名前付き出力ポートを持つ型付きステップ）として統一する。
- **TAKT から盗む点**：ステップ定義自体には具体的なモデル名をハードコードせず、`role: "@planner" | "@builder" | "@reviewer_codex" | "@reviewer_gemini" | "@adjudicator" | "@loop_judge"` と `capabilities: "readonly" | "edit_worktree"` だけを宣言する。
- **Runfusion + cezar から盗む点**：外部検証ツールステップは例外を投げて落ちるのではなく、必ず **`pass` / `fail` / `inconclusive` の3ポート**を持つ。テスト失敗やミュータント生存は `fail`（AI 修正ループへ）、ツール未導入・認証切れ・環境破損は `inconclusive`（修正ループを回さず即人間 Gate へ）に決定論分岐させる。
- **TAKT `v0.80.0` から盗む点**：編集系 AI ステップには `preflightChecks`（`before_report` 機械検査配列）を直接アタッチでき、通過したチェックは `{ checkId, sourceFingerprint, verifiedExtensions }` を出力メタデータに刻印して後段 AI レビュアーの重複指摘を自動抑制する。

#### B. 具体的な TypeScript / Effect v4 型定義イメージ

```typescript
import { Effect, Schema } from "effect";

// 1. ゲーム画面の部屋・Canvasアイコンに直結する論理ステーション分類（座標は一切持たない）
export type StationKind =
  | "spec_room"       // 仕様・設計案出し
  | "forge"           // 実装・修正（Worktree編集）
  | "lab_static"      // 型・Lint・AST・fallow（高速機械検査）
  | "lab_destructive" // 差分ミューテーション（Stryker）・プロパティテスト
  | "lab_formal"      // Lean 4 / Quint(TLA+) / Z3 形式検証
  | "council_chamber" // 異種モデル並列レビュー・Adjudication
  | "control_tower"   // 人間承認・N択Artifact選択ゲート
  | "shipping_dock";  // Combined-Tree検証・PR・Auto-Merge

// 2. 成果物（Artifact）参照：HTMLモック・画像・Diff・形式検証反例トレース・Preview URLを統一表現
export const ArtifactRefSchema = Schema.Struct({
  artifactId: Schema.String,
  kind: Schema.Literal(
    "git_diff",
    "html_mockup",      // 単一ファイル自己完結HTML（Threadbear show_options / Web iframe対応）
    "image",
    "preview_url",      // Amp Portals風のローカル/ステージングURL
    "check_report",     // fallow / ast-grep JSON結果
    "mutant_survivors", // Stryker生存ミュータント一覧
    "formal_trace",     // Quint ITF反例トレース / Lean4未証明ゴール
    "assumptions_md",   // Machinist流：対話ブロックせず記録した前提条件
    "review_verdict"
  ),
  title: Schema.String, // 日本語表示タイトル
  mimeType: Schema.String,
  byteSize: Schema.Number,
  sha256: Schema.String,
  storagePathOrUrl: Schema.String,
  summary80: Schema.optional(Schema.String), // Game吹き出し・Canvasバッジ用80字要約
});
export type ArtifactRef = typeof ArtifactRefSchema.Type;

// 3. 先出し機械検査（before_report）の証跡とFingerprint（TAKT方式＋3値拡張）
export const MachineCheckEvidenceSchema = Schema.Struct({
  checkId: Schema.String, // 例: "hygiene/no-commented-code", "deadcode/fallow-diff", "mutation/stryker-diff"
  verdict: Schema.Literal("pass", "fail", "inconclusive", "not_applicable"),
  enforcement: Schema.Literal("required", "advisory"),
  sourceFingerprint: Schema.String, // 検査対象ファイル群のSHA-256（レビュアー重複指摘抑制の鍵）
  verifiedExtensions: Schema.Array(Schema.String),
  findingsCount: Schema.Number,
  reportArtifactId: Schema.optional(Schema.String),
  durationMs: Schema.Number,
});

// 4. 人間選択ゲート（Artifact Gate）の対称スキーマ（Threadbear show_options と 1:1 互換）
export const GateOptionSchema = Schema.Struct({
  id: Schema.String,             // "plan_a", "mock_b", "land", "pushback"
  title: Schema.String,          // 日本語ラベル
  note: Schema.optional(Schema.String),
  recommended: Schema.optional(Schema.Boolean),
  artifacts: Schema.optional(Schema.Array(ArtifactRefSchema)), // HTMLモックやスクショ群（shots相当）
  referenceOnly: Schema.optional(Schema.Boolean),              // 比較用現行画面（選択不可）
});

export const GateSuspendPayloadSchema = Schema.Struct({
  title: Schema.String,
  leadMarkdown: Schema.String,
  mode: Schema.Literal("single_select", "multi_select", "approve_or_amend"),
  options: Schema.Array(GateOptionSchema),
  allowFreeTextAmend: Schema.Boolean, // cezar流「ここだけ直して続行」を許すか
  allowPushbackTo: Schema.optional(Schema.Array(Schema.String)), // Dagu流：指定上流ノードへの差し戻し
});

export const GateResumePayloadSchema = Schema.Struct({
  chosenOptionIds: Schema.Array(Schema.String),
  action: Schema.Literal("proceed", "amend_and_proceed", "pushback", "abort"),
  pushbackTargetNodeId: Schema.optional(Schema.String),
  humanComment: Schema.optional(Schema.String),
  annotations: Schema.optional(
    Schema.Array(
      Schema.Struct({
        artifactId: Schema.String,
        box: Schema.Tuple(Schema.Number, Schema.Number, Schema.Number, Schema.Number), // [x0,y0,x1,y1]
        note: Schema.String,
      })
    )
  ),
  actor: Schema.String, // "owner"（自動マージ許可等の権限境界検証用）
  idempotencyKey: Schema.String,
});

// 5. 統一 Step ADT（静的 Graph IR のノード定義と Effect 実行器を兼ねる）
export type PortMap = Record<string, Schema.Schema.AnyNoContext>;

export interface BaseStepDef<Id extends string, In, Ports extends PortMap> {
  readonly id: Id;
  readonly title: string;
  readonly station: StationKind;
  readonly inputSchema: Schema.Schema<In>;
  readonly outputPorts: Ports; // 例: { pass: PassSchema, fail: FailSchema, inconclusive: InconclusiveSchema }
  readonly timeoutMs: number;
  readonly idleTimeoutMs?: number; // Machinist/Symphony流：無出力ハング検知（既定300_000ms）
}

export type StepDef<Id extends string, In, Ports extends PortMap, R = never> =
  | (BaseStepDef<Id, In, Ports> & {
      readonly kind: "ai";
      readonly role: `@${string}`; // "@planner" | "@builder" | "@reviewer_a" ...
      readonly capabilities: "readonly_empty_dir" | "readonly_worktree" | "edit_worktree";
      readonly sessionPolicy:
        | { readonly mode: "fresh" } // Kiro/TAKT流：原則フレッシュ（文脈汚染ゼロ）
        | { readonly mode: "continue_key"; readonly sessionKey: string }; // Builder実装→修正のみ継続可
      readonly preflightChecks?: ReadonlyArray<ToolStepDef<string, unknown>>; // Phase1直後に確定実行
      readonly suppressVerifiedCheckGuidance?: boolean; // trueならsourceFingerprint一致チェックの指摘を抑制
      readonly buildPrompt: (input: In, ctx: StepPromptContext) => string;
    })
  | (BaseStepDef<Id, In, Ports> & {
      readonly kind: "tool"; // AST / fallow / ast-grep / Stryker / Lean4 / Quint / Z3
      readonly mutatesWorktree: boolean; // trueなら並列実行を静的禁止（FETCH_HEAD事故根絶）
      readonly retryableExitCodes?: ReadonlyArray<number>; // 例: [1] のみfailポート、2以上はinconclusiveポート
      readonly execute: (input: In, ctx: ToolExecutionContext) => Effect.Effect<PortOutput<Ports>, never, R>;
    })
  | (BaseStepDef<Id, In, Ports> & {
      readonly kind: "gate"; // ゼロスロット待機＋BaseSHA/diff退避＋CAS冪等再開
      readonly buildGate: (input: In) => typeof GateSuspendPayloadSchema.Type;
      readonly routeResume: (input: In, resume: typeof GateResumePayloadSchema.Type) => PortOutput<Ports>;
    })
  | (BaseStepDef<Id, In, Ports> & {
      readonly kind: "system"; // Worktree準備・Combined-Tree検証・GitHub PR/Auto-Merge
      readonly execute: (input: In, ctx: SystemExecutionContext) => Effect.Effect<PortOutput<Ports>, never, R>;
    });

export type PortOutput<Ports extends PortMap> = {
  [K in keyof Ports & string]: {
    readonly port: K;
    readonly data: Schema.Schema.Type<Ports[K]>;
    readonly artifacts?: ReadonlyArray<ArtifactRef>;
  };
}[keyof Ports & string];
```

#### C. パイプライン合成イメージ（標準高品質レシピ ＆ 将来の「HTMLモック選択→実装」レシピ）
YAML を一切書かず、通常の TypeScript 関数としてステップ部品を組み替えられる。かつ `.build()` 時点で **`PipelineGraphIR`（全ノード・名前付きポート・エッジ・ループ上限の JSON 構造）** が出力されるため、`pipelineDoctor(ir)` で「未到達ノード」「`loop` 境界を通らない閉路」「同一 worktree での `mutatesWorktree` 並列衝突」「Codex strict JSON Schema 違反」を**1トークンも消費する前に `bun test` で 100% 静的検査**できる。

```typescript
// レシピ例1：決定論ツール先出し＋異種モデル非対称合議パイプライン
export const highAssuranceFeaturePipeline = Pipeline.create("high-assurance-feature", OrderInputSchema)
  // ① 複数モデル並列設計案出し（Claude Opus × Gemini Carbon）→ 統合設計
  .parallel("design_council", {
    opusPlan: aiStep({ id: "plan_opus", role: "@planner_claude", capabilities: "readonly_worktree", ... }),
    geminiPlan: aiStep({ id: "plan_gemini", role: "@planner_gemini", capabilities: "readonly_worktree", ... }),
  })
  .then(synthesizePlanStep) // 矛盾点・エッジケースを統合、曖昧仕様ならここで早期 Gate 分岐

  // ② 実装＋先出し機械検査（before_report）＋異種レビュー収束ループ（最大3周・別モデルLoopJudge監視つき）
  .loop("build_verify_loop", { maxIterations: 3, loopJudgeRole: "@loop_judge_gemini" }, (sub) =>
    sub
      .then(
        aiStep({
          id: "implement",
          role: "@builder", // Claude Opus または Devin SWE-2.1
          capabilities: "edit_worktree",
          sessionPolicy: { mode: "continue_key", sessionKey: "builder-main" },
          // Phase 1完了直後にエンジンが強制実行。FAILならレビュアーを呼ばず即 builder に最大2回自己修復させる
          preflightChecks: [
            bunVerifyStep,          // bun fmt --check && bun lint && bun check && bun test
            astCommentHygieneStep,  // ast-grep: コメントアウト放置・.skip/.only/@ts-ignore 追加を拒否
            fallowDiffCheckStep,    // fallow dead-code --changed-since origin/main --format json
            strykerDiffMutateStep,  // git diff 変更行限定のミューテーション検査（生存ミュータント反例抽出）
          ],
          ...
        })
      )
      // ③ 異種ベンダー並列レビュー（空ディレクトリまたは読取専用スナップショット・Fresh Session強制）
      //    ※ preflightChecks で sourceFingerprint が一致している検査項目はプロンプトから自動除外！
      .parallel("cross_vendor_review", {
        codexCorrectness: aiStep({
          id: "rev_codex",
          role: "@reviewer_codex", // gpt-6.2-sol
          capabilities: "readonly_worktree",
          sessionPolicy: { mode: "fresh" },
          suppressVerifiedCheckGuidance: true,
          ...
        }),
        geminiAdversarial: aiStep({
          id: "rev_gemini",
          role: "@reviewer_gemini", // gemini-4-carbon-high / neon-high
          capabilities: "readonly_empty_dir", // 差分＋生存ミュータント証跡のみ審査
          sessionPolicy: { mode: "fresh" },
          suppressVerifiedCheckGuidance: true,
          ...
        }),
      })
      // ④ コードを読まない統合裁定（TAKT流 Guarantees Not Adopted 継承＋Archon流 3分類）
      .then(adjudicateFindingsStep) // ports: { clean, needs_fix, human_escalation }
      .repeatOn("needs_fix")
  )
  // ⑤ 出荷ゲート（機械ポリシーのみが auto_merge 許可権を持ち、AI 監査は拒否権のみ持つ）
  .then(centralMechPolicyStep) // ports: { auto_land, ask_owner, reject_push }
  .branch({
    auto_land: combinedTreeLandStep, // 使い捨てworktreeで main+PR 結合木を isolated-home 検証→auto-merge
    ask_owner: ownerApprovalGateStep.thenOn("proceed", combinedTreeLandStep),
    reject_push: haltRejectedStep,
  })
  .build();

// レシピ例2：将来の「軽量デザインファースト（HTMLモック3案 → 人間選択 → 本実装）」も部品差し替えだけで完成
export const designFirstUiPipeline = Pipeline.create("design-first-ui", UiOrderInputSchema)
  .parallel("generate_html_mocks", {
    minimal: htmlMockStep("A", "情報密度重視のコンパクト案"),
    split:   htmlMockStep("B", "左右ペイン比較案"),
    cards:   htmlMockStep("C", "カードグリッド案"),
  })
  // GateStep が ArtifactRef(kind: "html_mockup") 3件を添付してサスペンド（スロット即解放）
  // → Threadbear View アダプタはこれをそのまま `show_options` に変換して提示！
  .then(visualOptionGateStep)
  .thenOn("selected", highAssuranceFeaturePipeline.asSubpipeline())
  .build();
```

#### D. `bun:sqlite` WAL 最小テーブル設計（7テーブル・Litestream 完全互換）
Archon の 33+ テーブルや cezar の 11MB 単一 `runs.json` を反面教師とし、以下の **7 テーブル** に凝縮する。
1. `runs`：`run_id`, `item_key`, `repo`, `pipeline_id`, `pipeline_bundle_sha256`, `graph_ir_json`, `status` (`queued|running|waiting_gate|waiting_ci|paused_budget|completed|failed|stalled|canceled`), `base_sha`, `current_head_sha`, `budget_limit_usd`, `cost_usd_accum`, `owner_instance_id`, `lease_generation` (`RunFence`), `lease_expires_at_ms`。
2. `step_journal`：`step_exec_id`, `run_id`, `node_id`, `node_run_index` (0,1,2...), `status`, `selected_port`, `input_json`, `output_json`, `machine_checks_json` (`sourceFingerprint` 含む), `git_head_sha`, `session_key`, `provider_session_id`, `started_at_ms`, `finished_at_ms`。
3. `events`（**マルチビュー配信の単一正本**）：`run_id`, `seq` (`INTEGER` 1始まり厳密単調増加，`PRIMARY KEY (run_id, seq)`), `global_seq` (`INTEGER UNIQUE`), `ts_ms`, `channel`, `event_type`, `node_id`, `node_run_index`, `worker_id`, `payload_json`。
4. `edge_stats`（Canvas O(1) 初期描画用マテリアライズ集計）：`run_id`, `edge_id` (`<from>.<port>-><to>`), `traverse_count`, `last_seq`（cezar の 500 件上限消失問題を根絶）。
5. `artifacts`：`artifact_id`, `run_id`, `step_exec_id`, `kind`, `title`, `mime_type`, `byte_size`, `sha256`, `blob_or_path`, `summary_80`。
6. `human_gates`：`gate_id`, `run_id`, `step_exec_id`, `node_id`, `status` (`open|resolved|expired|superseded`), `suspend_payload_json`, `response_schema_json`, `resume_payload_json`, `canonical_input_sha256`（Dagu 式 CAS 冪等検証用）。
7. `worktree_checkpoints` ＆ `scorer_runs`：Gate 待機時の `base_sha` + `patch_zstd` 退避（Machinist 方式）と、本編完了後の非同期 `Scorer` 採点結果格納。

---

### 4-2. ② マルチビュー対応ヘッドレス配信スキーマ（3画面ゼロ生テキスト解析＋完全リプレイ）

#### A. 単一イベント Envelope と判別共用体スキーマ
すべてのイベントは SQLite `events` テーブルへの書き込みトランザクション内で `seq` が確定してから SSE / WebSocket へ fan-out される。**生テキストを正規表現で削る必要は一切ない**。

```typescript
export interface FactoryEventEnvelope<T extends FactoryEventPayload = FactoryEventPayload> {
  readonly v: 1;
  readonly runId: string;
  readonly itemKey: string;         // 例: "sample-app#220"
  readonly repo: string;            // 例: "example/sample-app"
  readonly seq: number;             // Run内 1, 2, 3... 厳密単調増加（欠落検知・リプレイカーソル用）
  readonly globalSeq: number;       // 工場横断ダッシュボード購読用カーソル
  readonly ts: number;              // Unix epoch ms
  readonly channel: "lifecycle" | "dag" | "worker" | "gate" | "stream" | "telemetry";
  readonly nodeId?: string;         // PipelineGraphIR 上のノードID
  readonly nodeRunIndex?: number;   // そのノードの何周目の実行か（0, 1, 2...）
  readonly parallelGroup?: {
    readonly groupId: string;
    readonly branchId: string;
    readonly branchIndex: number;
    readonly branchCount: number;
  };
  readonly payload: T;
}

export type FactoryEventPayload =
  // [1] Run ライフサイクル（初期トポロジ配信を含む）
  | {
      readonly type: "run.started";
      readonly pipelineId: string;
      readonly graphIr: PipelineGraphIR; // Canvasのノード/ポート/エッジ配置とGameの部屋構成を即確定！
      readonly parentRunId?: string;     // タイムトラベル分岐元
      readonly parentCheckpointSeq?: number;
    }
  | {
      readonly type: "run.status_changed";
      readonly status: "running" | "waiting_gate" | "waiting_ci" | "paused_budget" | "completed" | "failed" | "stalled" | "canceled";
      readonly reasonCode?: string;
      readonly summary?: string;
    }
  // [2] DAG / Canvas 遷移軸（n8n + cezar + Attractor 統合）
  | {
      readonly type: "node.entered";
      readonly stepExecId: string;
      readonly kind: "ai" | "tool" | "gate" | "system";
      readonly station: StationKind;
      readonly sources: ReadonlyArray<{
        readonly fromNodeId: string;
        readonly fromPort: string;
        readonly fromRunIndex: number;
      }>;
      readonly loopState?: { readonly loopId: string; readonly iteration: number; readonly maxIterations: number };
    }
  | {
      readonly type: "node.completed"; // 軽量メタ即時通知（重い出力はartifacts参照のみ）
      readonly stepExecId: string;
      readonly selectedPort: string;   // "pass" | "fail" | "inconclusive" | "clean" | "needs_fix" ...
      readonly durationMs: number;
      readonly gitHeadSha?: string;
      readonly checkpointSaved: boolean;
      readonly artifactRefs: ReadonlyArray<ArtifactRef>;
    }
  | {
      readonly type: "edge.traversed";
      readonly edgeId: string;         // "<fromNodeId>.<port>-><toNodeId>"
      readonly fromNodeId: string;
      readonly fromPort: string;
      readonly toNodeId: string;
      readonly traverseCount: number;  // サーバ確定の累積通過回数（切り捨て無し）
      readonly isBackEdge: boolean;    // ループ逆行辺フラグ（Canvas破線・Game差し戻し演出用）
    }
  // [3] ワーカー＆ゲーム空間セマンティクス軸（pixel-agents + age-of-agents + ACP v2 統合、座標ゼロ！）
  | {
      readonly type: "worker.spawned";
      readonly workerId: string;
      readonly parentWorkerId?: string;
      readonly hierarchyRole: "station_lead" | "parallel_peer" | "subagent"; // 着席 vs 親周囲8近傍リング配置を決定
      readonly displayName: string;    // 例: "Builder (Opus)", "Reviewer (Codex)"
      readonly provider: "claude" | "codex" | "agy" | "devin" | "deterministic_tool";
      readonly model?: string;
      readonly station: StationKind;
      readonly worktreeBranch?: string;
    }
  | {
      readonly type: "worker.state_changed";
      readonly workerId: string;
      readonly workerState: "idle" | "thinking" | "working" | "awaiting_human" | "retrying" | "escalated" | "error";
      readonly activity: {
        readonly toolKind: "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "verify_formal" | "git_ops" | "other";
        readonly stationOverride?: StationKind; // 例: Forge所属キャラが一時的に図書館(read)へ調べに行く演出用
        readonly title: string;                 // ACP v2 人間可読タイトル（例: "src/auth.ts を編集"）
        readonly locations?: ReadonlyArray<{ readonly path: string; readonly line?: number }>;
      };
      readonly attempt?: { readonly current: number; readonly max: number }; // 連続失敗時の汗/赤灯演出用
    }
  | {
      readonly type: "worker.message_delivered"; // pixel-agents流：キャラ間歩行伝言（審査結果引き渡し等）
      readonly fromWorkerId: string;
      readonly toWorkerIds: ReadonlyArray<string>;
      readonly gist80: string;
      readonly artifactId?: string;
    }
  | {
      readonly type: "worker.despawned";
      readonly workerId: string;
      readonly outcome: "done" | "failed" | "interrupted";
    }
  // [4] 人間承認・N択 Artifact Gate 軸（ストリームを閉じない非終端イベント）
  | {
      readonly type: "gate.requested";
      readonly gateId: string;
      readonly reason: "human_gate" | "inconclusive_check" | "budget_limit" | "loop_exhausted";
      readonly request: typeof GateSuspendPayloadSchema.Type;
      readonly responseJsonSchema: Record<string, unknown>; // LangGraph/AG-UI流：汎用フォーム自動生成用
      readonly workspaceReleased: boolean;                  // Machinist流：スロット解放済み通知
    }
  | {
      readonly type: "gate.resolved";
      readonly gateId: string;
      readonly resolution: typeof GateResumePayloadSchema.Type;
    }
  // [5] ライブ詳細ストリーム軸（詳細ドロワーを開いているViewのみ購読可：`?channels=...` でフィルタ可能）
  | {
      readonly type: "stream.chunk";
      readonly workerId: string;
      readonly streamKind: "assistant_text" | "reasoning_text" | "terminal_stdout" | "structured_diff";
      readonly delta: string;
    }
  // [6] コスト・品質・事後Scorer軸
  | {
      readonly type: "telemetry.usage";
      readonly workerId: string;
      readonly station: StationKind; // age-of-agents流：施設（工程）別コスト集計に直結
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cachedInputTokens: number;
      readonly costUsdDelta: number;
      readonly runCostUsdTotal: number;
      readonly budgetRemainingUsd?: number;
      readonly contextFillRatio?: number; // pixel-agents流：コンテキスト残量ゲージ (0.0〜1.0)
    }
  | {
      readonly type: "telemetry.machine_check";
      readonly evidence: typeof MachineCheckEvidenceSchema.Type;
    }
  | {
      readonly type: "telemetry.scorer_recorded"; // 本編完了後に非同期到着
      readonly scorerId: string;
      readonly label: string;
      readonly score: number; // 0.0〜1.0
      readonly passed: boolean;
      readonly rationale: string;
    };
```

#### B. 3画面すべてが「生テキスト解析ゼロ」で描画できるフィールド対応証明

| イベント / フィールド | ① Chat ＋ 承認カード View（Threadbear / Slack 風） | ② n8n / xyflow 風 Live Canvas View | ③ ゲーム風 / ピクセル工場 View（`pixel-agents` × `age-of-agents` 風） |
| :--- | :--- | :--- | :--- |
| `run.started` (`graphIr`) | スレッド見出し・対象リポ・パイプライン概要行を表示 | **実行開始 0ms で全ノード・名前付き出力ポート・エッジ・ループ枠を自動レイアウト描画**（未到達ノードは `opacity: 0.4`） | `graphIr` に登場する `station` 種別から工場フロアの部屋（設計室・鍛冶場・検査ラボ・評議室・管制塔・出荷ドック）とコンベア接続を生成 |
| `node.entered` (`sources`, `loopState`) | 折りたたみ作業行（例：「`[2/3周目]` 異種モデル並列レビューを実行中…」）を更新 | 対象ノードに紫パルスリング点灯、流入元 `sources` エッジをアクティブ発光、`loop` ピルを **`{iteration}/{maxIterations}`** に更新 | コンベア上のワークアイテム箱が前ステーションから対象部屋へ移動し、部屋の稼働ランプが点灯 |
| `worker.spawned` / `worker.state_changed` (`hierarchyRole`, `toolKind`, `locations`, `attempt`) | サブステップ進捗リストに `activity.title` とクリック可能な `file://` 行番号リンクを表示 | ノードカード内に稼働モデルバッジと並列ブランチ `SubtaskNodeCard` の進行ドットをライブ表示 | ・`station_lead`/`parallel_peer` は部屋のデスクに着席（PC/検査機スプライト自動点灯）、`subagent` は親の8近傍リングに立ち配置<br>・`toolKind: "read"|"search"` → **読書スプライト**、`"edit"` → **鍛冶/タイピングスプライト**、`"verify_formal"` → **実験装置アニメ**<br>・`attempt.current > 1` でキャラに汗エフェクト |
| `worker.message_delivered` (`fromWorkerId`, `toWorkerIds`, `gist80`) | レビュアーから裁定者・実装者への申し送り要約を1行引用表示 | ノード間エッジ上に吹き出しツールチップを一時ポップアップ | **送信キャラが `Errand` 経路探索で相手キャラの隣タイルまで実際に歩いて行き、到着時に `gist80` 台詞バブルを表示** |
| `telemetry.machine_check` & `edge.traversed` (`traverseCount`, `isBackEdge`) | 機械検査の合否バッジ（例：`✓ fallow 0件 / ✗ Stryker 生存2件`）とレポートリンクを表示 | 通過エッジを `2.5px` 実線化（失敗ポートは赤、逆行 `isBackEdge` は直交角丸 `LaneEdge` 破線）、`traverseCount > 1` で **`×N` バッジ**を描画 | `fail` 逆行時は検査ラボから鍛冶場へ返却シューターで箱が戻り、成功時は緑ランプ点灯＋軽快な通過SE |
| `gate.requested` (`request.options[].artifacts`, `responseJsonSchema`) | ・`html_mockup` / `image` 付きなら **Threadbear `show_options` 比較キャンバス**を起動<br>・テキスト判断なら選択肢＋自由文修正欄付き承認カードを表示 | `gate` 六角形ノードがアンバー色に点滅し「OWNER 承認待ち（スロット解放済）」バッジを表示 | **管制塔のコンベアが一時停止＋黄色パトランプ回転＋キャラ頭上に承認カード吹き出し＋空間チャイム音**（クリックで直接承認/比較モーダルが開く） |
| `telemetry.usage` (`station`, `costUsdDelta`, `contextFillRatio`) | フッターに累計コスト・トークン内訳を表示 | 各ノードカード下に `×{runs} · ${cost}` を表示（cezar 方式） | キャラ頭上のコンテキスト残量バー（`ContextBar`）と、**部屋ごとの累計消費トークン/滞在時間ヒートマップ**（`age-of-agents` 方式）を更新 |

#### C. 再接続・途中参加・タイムトラベル再生（リプレイ）のプロトコル契約
1. **途中参加・再接続（O(1) 初期復元 ＋ 差分ストリーム）**：
   - クライアントは最初に `GET /api/runs/:runId/snapshot` を叩く。サーバーは最新確定 `lastSeq` 時点の `{ graphIr, runStatus, nodeStates, edgeCounts (edge_stats全件), activeWorkers, openGates, artifacts, costByStation }` を **1 JSON（数KB〜数十KB）** で即返す（最初から数万イベントを全再生する必要がない）。
   - 直後に `GET /api/runs/:runId/events?afterSeq={lastSeq}&channels=lifecycle,dag,worker,gate,telemetry`（SSE または WebSocket。一覧画面やゲーム俯瞰画面では `stream` チャンネルを省いて帯域を 95% 削減可能！）を接続する。
   - クライアント側には n8n `useExecutionPushRepair` 相当の **`seq` ギャップ検知**（`incoming.seq !== localSeq + 1`）を入れ、万一のネットワーク瞬断時は自動で `?afterSeq={localSeq}` を再要求して欠損ゼロを保証する。
2. **タイムトラベル再生 ＆ 任意チェックポイントからの分岐（Fork）**：
   - SQLite `events` テーブルに全 `seq` が残っているため、UI のシークバーを `seq = 1 .. N` の任意位置に動かすだけで、当時の Canvas エッジ回数もゲーム画面のキャラ配置も決定論的に完全再現できる。
   - さらに `node.completed` (`checkpointSaved: true`, `gitHeadSha` 記録済) の任意ノードを選び、「ここから別モデル／別指示でやり直す（`POST /api/runs/:runId/fork { fromSeq, overrideRoleModels?, humanHint? }`）」を実行すると、`gitHeadSha` から新しい worktree と `parentRunId` を持つ分岐 Run が起動する。

---

### 4-3. ③ 品質・採点・暴走防止・隔離境界の仕組み

1. **先出し機械検査（`before_report`）＋ `sourceFingerprint` 重複指摘抑制**：
   - 実装 AI が「完了」を申告した瞬間、AI レビュアーを呼ぶ前に必ず同一ステップ内で決定論ツール群を実行する：
     - **第1関門（ミリ秒〜数秒）**：`ast-grep`（コメントアウトされたコード塊の放置、`.skip`/`.only`/`.todo`/`@ts-ignore`/`eslint-disable` 追加、秘密鍵・`*.ts.net` 混入の即時拒否）＋ `fallow dead-code --changed-since origin/main --format json`（新規デッドコード・循環 import・複雑度悪化の検知）＋ `bun run verify`。
     - **第2関門（数十秒・差分限定）**：StrykerJS（または対象言語のミューテーションツール）を **`git diff` 変更行のみに限定**して実行。生存ミュータントがあれば「行番号・変異内容・生存理由」を構造化反例として同一実装セッションに差し戻し、形式的なカバレッジ稼ぎテストを許さない。
     - **第3関門（高信頼モジュール用の選択的レシピ）**：状態遷移・排他制御・課金ロジック等の重要変更レシピでは、Quint（TLA+ 互換 TS 親和仕様）のモデル検査または `yamafaktory/formal`（Lean 4 カーネル＋Plausible 反例探索）を `ToolStep` として挟み、反例トレースが出たら実装へ差し戻す。
   - これらが `pass` した項目は `sourceFingerprint` を記録し、後続の Codex / Gemini レビュアーのプロンプトからフォーマット・未使用コード・単純境界値などの重複チェック指示を自動削除し、**「仕様整合性・設計の妥当性・セキュリティ境界・非機能リスク」だけに高価な推論枠を集中**させる。
2. **異種モデル合議の「非対称ロール」と「多数決禁止・拒否権原則」**：
   - **同じプロンプトを3モデルに投げて多数決を採る設計は禁止**（共通の盲点を見逃しトークンを3倍食うだけ）。
   - 必ず非対称な役割を与える：例として **Reviewer A（Codex `gpt-6.2-sol`）＝「コード差分＋テストの厳密性・エッジケース検証」**、**Reviewer B（Gemini `agy` 空ディレクトリ実行）＝「依頼仕様と差分のみからのスコープ逸脱・破壊的変更・セキュリティ敵対的監査」**。
   - 統合役 **Adjudicator** はコード本体を読まず両レポートと前回までの **`Guarantees Not Adopted`（根拠つきで不採用確定済みの過剰指摘リスト）** だけを突き合わせ、①修正必須（`blocking`）、②矛盾・判断割れ（**AI が勝手に丸めず不一致のまま人間 Gate カードへ抽出提示**）、③対象外発見（`out_of_scope` → 別 Issue 候補）、④却下済みノイズ、に仕分ける。
   - そして最終出荷では `other-project` の鉄則通り、**「自動マージを許可できるのは中央集約の決定論的機械ポリシー（保護パス・行数上限・必須 CI 実在確認）のみであり、AI 監査は拒否権（veto → 人間レビュー降格）のみを持つ」** 構造を厳守する。
3. **本編非ブロックの事後 `Scorers` と 40桁 SHA 固定ベンチマーク自己改善**：
   - パイプライン完了後、裏の非同期ジョブとして Open Factory Spec 式の **`Scorers`**（本番とは独立した `scorerRoles` モデルを使用、離散分類ラベル→`[0, 1]` 変換、サンプリング率設定可）を回し、「手戻り回数あたりの有効修正率」「過剰エンジニアリング有無」「Adjudicator が弾いたノイズ指摘率」を SQLite `scorer_runs` に蓄積する。
   - 失敗や手戻りが起きた Run からは `Failure Capsule`（対象リポの **40桁 `base_sha`** ＋依頼文＋失敗分類）を自動抽出し、10件以上溜まったパターンだけを `other-project/docs/self-improving-workflow.md` の **5段階ラダー（①型/Lint強化 ＞ ②回帰テスト ＞ ③プロンプト行数予算120行内の差し替え ＞ ④`ast-grep` 裏カウント `warn` ルール ＞ ⑤Issue起票のみ）** に従って Git PR 化し、過去カプセル群の Red→Green＆退行ゼロを事前リプレイ証明してから提案する。
4. **5層暴走防止 ＋ サンドボックス・プロセス隔離境界**：
   - **暴走・コスト遮断**：①パイプライン総ステップ上限、②同一ノード連続上限、③`preflightChecks` 連続失敗上限（AI レビュアーを呼ばず即停止）、④サイクル検知時の**別モデル Fresh `LoopJudge`**（実装モデル自身の自己健全性判定は厳禁）、⑤Paperclip 式の **Run 単位 / 日次 USD・枠クォータ上限サーキットブレーカー** ＋ Symphony 式の **`idleTimeoutMs`（無出力ハング強制停止）** ＋ GCP `archon-tokyo` の **00:20 JST ドレインカットオフ**。
   - **隔離境界（`other-project` の教訓のコア組み込み）**：
     - 全ツール・監査ランナーは `bun --no-env-file --config=/dev/null` 相当で対象リポの `.env` / `bunfig.toml` 自動読込を完全遮断。
     - 各 Step 実行は `isolated-home.ts` 方式の**使い捨て `$HOME` / `XDG_*`**（パッケージ/Playwright キャッシュのみ読取共有、認証情報環境変数はホワイトリスト以外全剥奪、独立プロセスグループで終了時に子孫プロセス一掃）で起動。
     - 空ディレクトリ監査（`capabilities: "readonly_empty_dir"`）と、読取専用ステップでの編集ツール物理剥奪＋事後 Git ツリー SHA-256 無変更検証をエンジン標準機能として強制。
     - Git 取得は **`FETCH_HEAD` 使用を全面禁止**し、`git ls-remote --exit-code origin refs/heads/<branch>` → `git fetch --no-write-fetch-head origin <40桁SHA>` に統一。工場エンジン本体（秘密鍵・SQLite・ポリシー所有 UID）とワーカー実行 UID（または rootless コンテナ）を分離し、ワーカーから GitHub App 秘密鍵へ直接到達できない境界を敷く。

---

### 4-4. ④ 絶対にやってはいけないアンチパターン（競合の屍から学ぶ10の教訓）

1. **【Warp Blueprint の屍】状態遷移やゲート通過を LLM のツール呼び出し自己申告（`transition_stage`）や自然言語 `when` に委ねること**
   - エージェントは遷移ツールを呼び忘れ、開いている Gate を踏み抜く。「遷移を守ったか採点する別の LLM Scorer」が必要になる本末転倒を避け、状態遷移・ループ上限・ゲート停止は 100% 外側の決定論ランタイム（Effect + SQLite）が所有せよ。
2. **【Archon Factory の屍】自然言語 Markdown（`land.md`）を LLM に読ませて自動マージ可否を決めさせたり、抽出したコマンド文字列を `bash -c` に渡すこと**
   - 1行の読み落としが本番ブランチ破壊に直結し、プロンプトインジェクションで検証ラッパーも外される。保護パス・サイズ上限・必須 CI・検証コマンドは必ず型付き設定と決定論コードで評価せよ。
3. **【cezar の屍】`CEZ:VERDICT ship` のような生テキスト末尾正規表現で分岐判定したり、4,000文字切り詰め文字列でレビュー結果をバケツリレーすること**
   - 末尾に句点や補足が1文字付いただけでパースが壊れ、追加1ターンの無駄課金（nudge）が発生する。プロバイダの JSON Schema 強制（非対応 CLI はエンジン側の厳格スキーマ検証＋Fresh 再要求）と型付き Artifact 参照だけを信頼せよ。
4. **【TAKT / Rivet / Archon Bindings の屍】YAML 上にチューリング完全な独自 DSL を再発明したり、状態遷移を 116×N 個のトリガ JSON ファイルに展開すること**
   - 分岐・ループ・再利用が増えた瞬間に YAML は 1,500 行の独自言語と化す。パイプライン合成は最初から TypeScript の型付きコンビネータで書き、そこからの出力として静的 `PipelineGraphIR` を自動導出せよ。
5. **【Warp Default Blueprint & TAKT 実測事故の屍】実装セッションと同じセッションに自己レビュー・ループ健全性判定をさせること**
   - 「自分が書いたコードだが他人のつもりで読め」というプロンプト説得は確証バイアスに勝てず、同一モデルのループ自己判定は **56周・9時間** 暴走した。レビューと Loop Judge は必ず「異種モデル × Fresh Session × 生会話遮断」を型レベルで強制せよ。
6. **【cezar の屍】「DB ゼロで手軽だから」と単一 JSON ファイル（`runs.json`）で状態を同期読み書きし、配列上限（500件）で履歴を切り捨てること**
   - 11MB の毎回パースでメインスレッドが詰まり、手書き 3-way マージ地獄と長期ループでの Canvas エッジ表示消失を招く。最初から `bun:sqlite` WAL の `events`（追記）＋`edge_stats`（集計）を使え。
7. **【Archon の屍】Run の所有権を `/tmp` の Unix ソケットや起動プロセスのメモリに束縛すること（`owner_lost`）**
   - サーバー再起動や `PrivateTmp` の違いだけで稼働中ランが孤児化する。Run の進行状態はすべて SQLite `step_journal` に置き、生存管理は SQLite 上の TTL 付き `RunFence`（世代番号つきハートビートリース）で行え。
8. **【Temporal / 素の関数リプレイ系の罠】`git worktree` を書き換える工場に「無制約なワークフロー関数先頭からの決定論リプレイ」を持ち込むこと**
   - ステップ外に1行でも `fs` や `git` 参照が漏れると再開時に分岐が壊れ、かつ実行前に全体グラフを Canvas/Game に描けない。「静的 Graph IR ＋ 完了ステップを再実行しない Step Checkpoint Journal」を採れ。
9. **【Archon Factory の屍】機械検査（Lint/型/AST/差分Mutation）を挟まずにいきなり高価な並列 AI レビューを回すこと、および `.git` 副作用（`FETCH_HEAD`）を無視して同一 worktree で並列コマンドを走らせること**
   - 機械検査は必ず `before_report` で先出しし、`sourceFingerprint` 一致分は AI レビュー対象から外せ。また同一 worktree 上の並列変更・`FETCH_HEAD` 依存はエンジンレベルで禁止せよ。
10. **【cezar `run.ts` 13,382行 & Runfusion 二重状態の屍】エンジン・Git・プロセス隔離・HTTP/SSE 配信を単一 God File に混ぜること、およびカンバン状態と実行ループ状態を二重管理すること**
    - 状態機械の単一正本（SSoT）は SQLite の `runs` / `events` のみとし、Chat・Canvas・Game の3画面はすべて同じ `events` ストリームからの純粋な射影（Projection）として完全に疎結合に保て。

---

## 5. 主要一次情報ソース一覧（2026年12月18日確認）
- **Archon 本体 (`v0.19.0`)**: `https://github.com/coleam00/Archon` (`packages/workflows/src/schemas/*`, `packages/provider-contract/src/*`, `packages/core/src/services/run-owner-endpoint.ts`, `packages/server/src/adapters/web/workflow-bridge.ts`)
- **Archon Software Factory (`v0.19.0`)**: `https://github.com/dynamous-community/archon-software-factory` (`.pack/pack.yaml`, `.pack/models/recommended.yaml`, `stage-check/stage-check.yaml`, `landgate/landgate.yaml`, `land/land.yaml`, `.shared/scripts/{landing,combined,policy}.ts`, Issue `#73` / PR `#71`)
- **OWNER 実運用設計・検証記録**: `/Users/me/ghq/github.com/example/other-project` (`CLAUDE.md`, `docs/official-factory-migration.md`, `docs/factory-land-check.md`, `docs/centralized-gate-design.md`, `docs/self-improving-workflow.md`, `scripts/lib/isolated-home.ts`, `scripts/factory-ai-audit.ts`)
- **cezar (`0.20.0` / `0.22.0-nightly.20261218.158`)**: `https://github.com/open-mercato/cezar` (`packages/cezar/src/workflows/{graph,run,templates,gate-reply}.ts`, `packages/cezar/src/runs/store.ts`, `packages/web/src/lib/workflow-graph.ts`, `packages/web/src/routes/workflow-graph/task-graph.tsx`)
- **TAKT (`v0.81.0`)**: `https://github.com/nrslib/takt` (`src/core/models/{workflow-schemas,machine-check-types}.ts`, `src/core/workflow/machine-checks/*`, `src/core/workflow/session-key.ts`, `src/core/workflow/engine/{StepExecutor,LoopMonitorJudgeRunner,cycle-detector}.ts`, `src/features/daemon/patrols.ts`, `src/infra/config/loaders/workflowDoctorGraph.ts`)
- **Warp Open Factory Spec (`v0.2.0`) & Examples**: `https://github.com/warpdotdev/open-factory-spec` (`SPEC.md`, `schemas/*.schema.json`), `https://github.com/warpdotdev/warp-factory-examples` (`examples/warp-default-blueprint/*`), `https://docs.warp.dev/factories/`
- **コードファースト基盤**: `https://github.com/Effect-TS/effect` (`effect@4.2.1`, `packages/effect/src/{workflow,cluster}/*`, `@effect/sql-sqlite-bun@4.2.1`), `https://github.com/typeonce-dev/effect-machine` (`@typeonce/effect-machine@0.48.0`), `https://github.com/mastra-ai/mastra` (`@mastra/core@1.90.0`, `packages/core/src/workflows/*`), `https://github.com/langchain-ai/langgraphjs` (`@langchain/langgraph@1.8.1`), `https://github.com/vercel/workflow` (`workflow@5.13.0`), `https://github.com/dbos-inc/dbos-transact-ts` (`v5.8`)
- **プロトコル・可視化・2026新規発掘 OSS**: `https://github.com/ag-ui-protocol/ag-ui` (`sdks/typescript/packages/core/src/generated/types.ts`), `https://github.com/agentclientprotocol/agent-client-protocol` (`agent-client-protocol-schema/src/v2/*`), `https://github.com/n8n-io/n8n` (`packages/@n8n/api-types/src/push/execution.ts`, `useExecutionPushRepair.ts`), `https://github.com/pixel-agents-hq/pixel-agents` (`core/asyncapi.yaml`, `webview-ui/src/office/*`), `https://github.com/agentsmill/age-of-agents`, `https://github.com/Nearcyan/vibecraft`, `https://github.com/strongdm/attractor`, `https://github.com/openai/symphony`, `https://github.com/garrytan/gstack`, `https://github.com/paperclipai/paperclip`, `https://github.com/gastownhall/gastown`, `https://github.com/owainlewis/machinist`, `https://github.com/dagucloud/dagu`, `https://github.com/Runfusion/Fusion`, `https://github.com/fallow-rs/fallow`, `https://github.com/stryker-mutator/stryker-js` (`v10.1.1`), `https://github.com/yamafaktory/formal`

# 4モデル競合調査統合 ＆ 自作カスタムパイプライン×ヘッドレス工場ブループリント

- **調査・統合日**: 2026-12-18
- **関連技術詳細（v5 最終確定版：全5ラウンド5モデル監査・実機検証統合済）**: [technical-decisions.md](./technical-decisions.md)（Node.js 26 `node:sqlite` 一本化・2 UID + `systemd` + `bwrap` / Mac Seatbelt `SandboxDriver`・4社規約適合ガードレール・スナップショット先行 `run_check`・`McpServer.registerToolSource` ポート別提出・Graceful Seal 終了規約・`HttpApiSchema.StreamSse` 購読先行 SSE・Gate `pushback` 静的ループ表現）
- **技術監査・実機検証原本**: [research/2026-12-18-technical-reviews/](./research/2026-12-18-technical-reviews/) ／ [research/2026-12-18-v3-final-audits/](./research/2026-12-18-v3-final-audits/) ／ [research/2026-12-18-toolchain-benchmarks/](./research/2026-12-18-toolchain-benchmarks/) ／ [research/2026-12-18-runtime-tos-sandbox-streaming/](./research/2026-12-18-runtime-tos-sandbox-streaming/)
- **独立調査モデル原本**:
  - **調査ブリーフ**: [00-brief.md](./research/2026-12-18-competitors/00-brief.md)
  - **Gemini 4 Carbon**: [01-gemini-4-carbon.md](./research/2026-12-18-competitors/01-gemini-4-carbon.md)
  - **Claude Opus 5.5**: [02-claude-opus-5-5.md](./research/2026-12-18-competitors/02-claude-opus-5-5.md)
  - **Claude Mythos 5.2**: [03-claude-mythos-5-2.md](./research/2026-12-18-competitors/03-claude-mythos-5-2.md)
  - **Gemini 4 Neon**: [04-gemini-4-neon.md](./research/2026-12-18-competitors/04-gemini-4-neon.md)

> [!IMPORTANT]
> **4モデル完全一致（4/4）の結論**
> 1. **既存のワークフローエンジンは埋め込まず、Node.js 26 LTS（`vp` 管理）+ TypeScript（Effect v4）+ `node:sqlite`（WAL・単一ライター・C++ アドオンゼロ）で薄い自前ランナーを書くのが最適。** 既存基盤はいずれも「描画ストリームが二級市民」かつ「長時間サブスク CLI＋数日待つ人間ゲート＋作業木変更」と噛み合わない。
> 2. **「原稿は TypeScript コード、実行・検査対象はポート付き静的グラフ IR（`GraphIR`）、唯一の状態正本は追記専用 SQLite イベントログ」** の 3 点セットにする。これで「自在なパイプライン組み替え（YAML 地獄回避）」と「実行前の Canvas 全体図描画・`doctor` 静的検査・関数リプレイ発散の回避」が同時に成立する。
> 3. **既存の配信規格（AG-UI 1.0 / ACP / n8n）は単体では 3 画面（Chat・Canvas・Game）を描けない。** 入力側（CLI 正規化）には **ACP の `ToolKind` 語彙** を借り、出力側（マルチビュー配信）は **連番 `seq` 付き構造イベント（耐久ログ）＋生チャンク（一時経路）の 2 層** を自前定義し、3 画面すべてを「生テキスト解析ゼロの純粋 `reduce(state, event)` 投影」として実装する。

---

## 0. 現在地（2026-12-28）

この文書は 2026-12-18 の設計で、下の本文は当時のまま（追補を除く）。今の位置は次のとおり。

| 項目 | 状態 |
|---|---|
| M1〜M4（イベント正本と IR、単一 CLI と隔離、Gate と出荷、3 社の横並びと合議） | 済み。M4 で確かめた範囲と残りは [`review/ledgers/2026-12-24-m4-acceptance.md`](./review/ledgers/2026-12-24-m4-acceptance.md) |
| M5・M6 のうち、見る画面（`fcktory ui`：生の SSE・ワークフロー図・ゲーム工場の 3 画面とシークバー。閲覧専用） | 入った（2026-12-28）。設計は [`design/m5-viewer.md`](./design/m5-viewer.md)。画面の依存は `packages/ui/` に閉じている |
| M5・M6 の残り（並べた試作の取り込み、画面からの操作と `fork`、Scorer とベンチ） | main には無い |
| **`fcktory do`**（文章で仕事を頼む入口。§5 の計画には無かった） | 追加した。`src/do` は `src` で一番大きい。設計は [`design/do-command.md`](./design/do-command.md) |
| **クラウドの機械で仕事を動かす** | 追加した。内蔵の工程を Claude で動かす所まで。設計は [`design/cloud-vm.md`](./design/cloud-vm.md) |
| ディレクトリと用語の案内 | [`AGENTS.md`](../AGENTS.md) の「今の姿」 |

本文と今のコードで違う主な点：`README.md` と `tech-stack.md` は消した（2026-12-27）。画面は見るだけで、承認などの操作は CLI とチャットから行う。

---

## 1. 競合・参照先の横断マップ（30+ ツール・基盤の要点比較）

### 1-1. 直接競合（重点 4 対象）の一次裏取り比較

| 対象（2026-12 実測） | パイプライン定義・制御 | 外部ツール・品質ゲート | イベント配信・永続化 | 盗むべき設計（Steal） | 捨てるべき反面教師（Avoid） |
|---|---|---|---|---|---|
| **Archon + 公式工場 Pack**<br>`coleam00/Archon` `v0.19.0` (★24.1k)<br>`archon-software-factory` `v0.19.0` | YAML DAG（言語仕様 355KB）＋ `pack.yaml` 定義 **82 bindings**（1リポ展開実体 **116 JSON**） | `bash`/`script` ノードあり。ただし**公式 Pack の build/check 段に確定 Lint/AST/Mutation ノードがゼロ** | 配信3方式混在（メモリ 500件 / DB ポーリング合図 / `Last-Event-ID`）。SQLite/PG/File 3実装＋`/tmp/*.sock` 所有権 | ・プロバイダ契約の **`result` と `settled` 分離**＋`heartbeat`＋閉じた **`FailureClass`**<br>・課金前の能力＆JSON Schema 厳格プリフライト<br>・**`observes: true` / `shadow` 並走評価**と人間が判定を覆した **`overrules` ログ**<br>・異種ベンダー並列レビュー＋コード非閲覧 `@verdict` 3分類＋一時 worktree 結合木検査 | ・配線主権が DAG 外の 82 bindings に分裂<br>・`/tmp/*.sock` プロセス束縛による `owner_lost` 頻発<br>・散文 `land.md` の LLM 解釈マージ＆抽出コマンド `bash -c` 実行<br>・同一 worktree 並列 `git fetch` の `FETCH_HEAD` 競合（#73）<br>・単一 UID 同居、3週間で 6→8 に変わる外部プラグイン RPC |
| **cezar**<br>`open-mercato/cezar`<br>npm `0.20.0` / main `0.22.0` (★1.27k) | v2 **名前付きポート付きグラフ** YAML（22種ノード、`from: "node.port"`、閉路は `loop` 必須・単調増加 `D18`） | `check` ノード（**`retryOn: number[]`** で再試行対象の終了コードを選別、**`secrets` は `check` のみ許可**） | Run 単位 SSE（`afterSeq` / `history-truncated`）＋`graphState.taken` から xyflow 描画。DB ゼロ（単一 `runs.json` 11MB＋NDJSON） | ・**判定＝名前付き出力ポート**（全分岐が型と辺に現れる）<br>・`retryOn` による「成果失敗（exit 1→AI修正）」と「環境異常（exit 2+→即停止）」の分離<br>・**AI ステップへの `secrets` 注入をスキーマで禁止**<br>・xyflow の通過 `×N`・`{iter}/{max}` ピル・直交戻り辺 `LaneEdge`・自由文「微修正付き承認」Gate UX | ・`run.ts` 729KB / `server.ts` 717KB の超巨大 God File<br>・単一 `runs.json` 同期書換と `GRAPH_TAKEN_CAP=500` 切り捨てによる Canvas 履歴消失<br>・`CEZ:VERDICT` 末尾正規表現依存（1文字ズレで追加課金 nudge） |
| **TAKT**<br>`nrslib/takt` `v0.81.0` (★1.52k) | YAML＋5種 Facet 分離（設定仕様 181KB、`workflow.yaml` への `model` 直書きを `z.never()` で禁止） | **`before_report` `machine_checks`**（4値結果、`sourceFingerprint`、**Quint / Alloy 形式検証**内蔵） | NDJSON＋OpenTelemetry＋`fs.watch` 全量スナップショット SSE。`.takt/runs/` ファイルロック＋CAS | ・**AI レビュー前の決定論チェック先出し＋`sourceFingerprint` 一致時の `Machine Checked` 自動注入（重複指摘抑制）**<br>・指摘の寿命追跡（`finding_id`: `new\|persists\|resolved`）と不採用指摘台帳 `Guarantees Not Adopted`<br>・`[role, provider, model, mcp]` タプルの `session_key` 分離<br>・`workflow doctor` 静的検査と無音巡回（人間割込で即中断・異常ゼロは無通知） | ・YAML 上のチューリング完全級 DSL と数百個の Facet ファイル分裂<br>・自然言語 `rules.condition` の遷移判定<br>・同一指摘ループの打ち切りを AI Judge に委ねる点（指紋一致で機械的に切るべき） |
| **Warp Open Factory Spec**<br>`warpdotdev/open-factory-spec` `v0.2.0` (★1.62k) | `factory.yaml`＋Markdown 群。`blueprint` の `to[].when` は **Foreman LLM が解釈する自然言語** | ルート強制 `hooks`、`runners/*.yaml`（`networkPolicy: {}` 全遮断）、**事後 `Scorers`**、**`suite.yaml` ベンチ** | **ストリーム仕様・永続化仕様ともに無し**（Warp SaaS 依存） | ・本番と独立した `scorerDefaults` による**非ブロック事後 `Scorers`**（離散ラベル→`[0,1]` 写像・`samplingRate`）<br>・**40桁 Git SHA 固定 `suite.yaml`** による配役・パイプライン A/B 回帰比較<br>・失敗蓄積（10〜25件）→証跡つき Git PR の自己改善規律<br>・未知キー拒否＋`x-*` 拡張名前空間 | ・自然言語 `when` と LLM の `transition_stage` ツール自己申告に頼る非決定論遷移<br>・反復上限なし、散文 I/O、公式サンプルの自己セッションレビュー構造 |

---

### 1-2. 4モデルが発掘・検証した隣接競合・耐久基盤・可視化 OSS の「盗むべき核」一覧

| カテゴリ | 対象（2026-12 確認） | 盗むべき一点突破の設計（Steal） | 反面教師・注意点 |
|---|---|---|---|
| **新興ダークファクトリ** | **`fabro-sh/fabro`** (Rust, ★2.0k) | **「保存してから流す」イベント3原則**（追記・投影更新・連番採番を1トランザクション完結）、**CSS 風モデルスタイルシート**（構造と配役の分離）、毎ステップ成功後の自動 Git チェックポイント、ローカル/Docker/Daytona での ACP stdio 駆動 | DOT 構文は TS 型補完に劣り、特権分離ブローカー・複合 Subject 証跡・3画面投影は自前が適する |
| **新興ダークファクトリ** | **`the-open-engine/zeroshot`** (Rust, ★2.4k, v18) | サブスク公式 CLI（`claude`/`codex`/`agy`/`pi`）横並び駆動、`par(all\|any\|quorum\|first)`、`--validate-only`、`par`/`map` 配下の無秩序な人間ゲート禁止 | JSON グラフが冗長すぎて人間が直接書けない |
| **Effect×SQLite 先行例** | **`smithersai/smithers`** (TS, Effect 4.1 + SQLite) | `Flow` を不活性ランナーで1回空回しして実行前に計画グラフを出す `--plan`、**内容アドレスの Step キャッシュキー**（上流出力・対象ファイル境界が変わらなければ再実行スキップ） | まだ RC、対話 CLI の PTY ラップは脆い |
| **ゲート＆自律度設計** | **`agentrail-co/software-factory`** (Bun + SQLite) & **`gh-aw`** | **承認と検査証跡を正確な Git Tree/Commit SHA に束縛（`binds_to`）**、ゲート方針は信頼できる Base SHA から読む、**`safe-outputs`**（AI は書込権限ゼロで依頼だけ出し、`ship` だけが push/merge）、実績に応じた `ask→shadow→auto` 昇格と revert 即降格 | AgentRail のモデルプロキシ前提はサブスク CLI と不整合 |
| **運用制御・実証データ** | **`strongdm/attractor`** / **`openai/symphony`** / **`garrytan/gstack`** / **`Machinist`** / **`Dagu`** / **`Runfusion`** | ・Attractor: 必須通過ノード **`goal_gate=true`**<br>・Symphony: **ステーション（工程）別の並列定員**＋無出力 `stall_timeout_ms`<br>・gstack: 3,703 PR 実証（単一モデル2回読みで 0/30 だった重大バグを異種モデル専門合議が 33% 捕捉）<br>・Machinist: **Gate 待機中に `BaseSHA`+diff だけ DB 退避して worktree とスロットを解放**<br>・Dagu: Gate からの指定上流ノードへの **`pushback`（差し戻し）**＋CAS 冪等再開<br>・Runfusion: **`pass \| fail \| inconclusive` 3ポート分離** | Attractor/Symphony は更新停滞、Dagu は GPL-3.0、Runfusion は二重状態管理で停滞 |
| **コードファースト基盤** | **`effect@4.2.1`** + **`Vercel Workflow (world-local)`** + **`Mastra v1.90`** + **`LangGraph`** | ・Effect: `Schema` / `TaggedError` / `Layer` / `Scope`（子プロセス確実回収）<br>・Vercel `world-local`: SQLite 1本でイベント追記と状態ビュー更新を1トランザクション化<br>・Mastra: `input/output/suspend/resume` の **4スキーマ Step 契約**＋`RunFence` 世代リース<br>・LangGraph: **`stream_mode` チャネル購読分離**＋履歴を上書きしない**分岐型 Time-Travel (`parentRunId`)** | **関数先頭からの決定論リプレイ方式は `git worktree` 変更と衝突して `REPLAY_DIVERGENCE` を起こすため不採用**（Step 結果キャッシュ／ジャーナル型にする） |
| **配信＆マルチビュー可視化** | **`ACP` (v1.39/v2)** × **`AG-UI 1.0`** × **`Durable Streams`** × **`DBOS`** × **`Codex App Server`** × **`Inspect AI`** × **`n8n`** × **`pixel-agents`** × **`age-of-agents`** × **`starnet`** | ・ACP / Codex App Server: 入力 CLI 正規化の **`ToolKind` 10分類**＋`locations[{path,line}]`・`thread→turn→item` 双方向制御<br>・Durable Streams / DBOS / n8n: `offset` 追いつきと live tail の統一カーソル読み出し＋軽量メタと大出力の分離<br>・Inspect AI: 実行エージェントと検証者所有テスト・固定トレース回帰評価の分離<br>・age-of-agents / starnet / pixel-agents: **座標レス `StationMapping`**＋荷物 `tokenId`・待ち行列 `queue.changed`＋キャラ間歩行伝言 | 標準プロトコル単体では工場固有の `loop`・合流・`SubjectDigest` 束縛の意味が決まらない。`pixel-agents` の無音タイマー推測は確定イベントで不要化する |

---

## 2. 4モデル突合で固まった「自作工場の推奨アーキテクチャ」

```mermaid
flowchart TB
  subgraph Authoring["1. パイプライン記述層（TypeScript コードファースト → 純JSON GraphIR）"]
    Code["TypeScript 7コンビネータ（step / seq / par / on / map / loop / shadow）"]
    Cast["配役スタイルシート（Role → CLI / Model / Effort / Fallback）"]
    IR["純データ GraphIR（NodeIR 4種判別共用体）＋ factory doctor 事前検査"]
    Code --> IR
    Cast --> IR
  end

  subgraph ControlPlane["2. 制御プレーン（fck-control UID・秘密鍵と正本を専有）"]
    Scheduler["GraphIR スケジューラ ＋ Decider（effect-machine 純粋遷移）"]
    DB[("node:sqlite (WAL + 常時 synchronous=FULL)\nWrite 1接続 / Read(readOnly) 分離\nevents(正本) / proof_cache / attestations / blobs")]
    Ship["冪等 Shipper（Attestation 照合 → fcktory/<runId> PR / Merge Queue）"]
    Scorer["低優先度バックグラウンド Scorer & 固定SHA Benchmark"]
    Scheduler <--> DB
    Scheduler --> Ship
    DB -.-> Scorer
  end

  subgraph ExecutionPlane["3. 実行ワーカー層（fck-worker UID・特権分離 MCP Broker・GitHub 秘密ゼロ）"]
    Harnesses["AI Box (SandboxDriver: Linux systemd+bwrap / Mac Seatbelt)\n1ベンダー永続HOME・Unixソケット許可プロキシ・fs_*/run_check/submit_<port> MCP"]
    Tools["ToolRunner (TreeRef入力): 認証ゼロ・通信遮断・RO node_modules（将来 Fly Sprites 2 差替可）"]
  end

  subgraph Views["4. マルチビュー投影層（同一イベントログの純粋 Reducer・Effect 非依存で接続可）"]
    Hub["標準 W3C SSE 配信（HttpApiSchema.StreamSse: Snapshot + 耐久 id:<seq> + 一時 id無し同居）"]
    V1["① Chat & N択 Artifact 承認カード（Threadbear / Slack / AG-UI 変換）"]
    V2["② Live DAG Canvas（xyflow: ポート・通過×N・loop n/max・戻り破線）"]
    V3["③ Game / Pixel Factory（部屋マッピング・荷物コンベア・行列/パトランプ・歩行伝言）"]
    DB --> Hub
    Hub --> V1
    Hub --> V2
    Hub --> V3
    V1 -->|"冪等 Gate 解決 / 微修正承認 / Pushback"| Scheduler
  end

  IR --> Scheduler
  Scheduler <--> Harnesses
  Scheduler <--> Tools
```

### 設計を貫く 8 つの不変条件（背骨）

1. **原稿は TypeScript（`StepDef` DSL）、実行・検査対象は純データ `GraphIR`（`NodeIR`）、正は SQLite `events`**：信頼済み原稿を1回評価してクロージャを含まない JSON グラフデータを出力してから解釈実行する。ワークフロー関数の先頭リプレイはしない（`worktree` 副作用との衝突を根絶）。また AI ステップや Gate の汎用キャッシュは持たず、クラッシュ再開は `events` 再生、再利用キャッシュは決定論検査の `proof_cache` のみに限定する。
2. **AI・外部ツール・人間ゲート・出荷はポート付き `NodeIR`（4種判別共用体）契約**：すべての分岐と差し戻し（Human Gate からの `pushback` / `amend` 含む）は静的宣言された名前付きポート＋外側 `loop` の戻り辺だけで決まる（任意ノードへの動的ワープ・自然言語遷移・末尾正規表現マーカーは全面禁止）。
3. **保存してから起床ベルを鳴らす（Write/Read 分離 ＋ 購読先行 SRW 原則）**：`WriteSql`（1接続・常時 `synchronous=FULL`）の短い同期 1 トランザクションで `events` 追記・単調連番 `seq` 採番・投影更新をコミットした直後に非ブロック起床ベルを鳴らし、配信側は `ReadSql`（`readonly: true` 別接続）から `WHERE seq > cursor` をページ読み出しする。
4. **耐久イベントと一時ストリーム（Ephemeral）の分離**：トークン delta やコマンドの大量 stdout は `seq` を持たない一時チャンネルへ逃がし、耐久 `events` は数 KB 以下の意味イベント＋`BlobRef`（SHA-256 内容アドレス参照）だけに保って全ビューへ欠番なく配信する。
5. **スナップショット先行機械検査 ＋ 重複レビュー抑制**：検査実行時は不変スナップショット `T_snap` に対して決定論ツールを走らせて `proof.issued` を記録する（`T_sealed === T_snap` なら再実行ゼロで公式証跡化）。`fail`（成果不良）は同セッション差し戻し、`inconclusive`/`error`（環境不良）は即停止。`pass` した検査の `covers` は対象ツリー SHA と共に後段 AI レビュアーへ自動注入する。同じ木への審査そのものは省かない（`design/m4-council-replay.md` §2。審査の指紋 `sourceFingerprint` は、記録の欄だけあって書いていない）。
6. **非対称ロールの異種モデル合議（多数決禁止・実行時プロバイダ照合）**：提案・実装と審査・裁定は**必ず別コンテキスト（別の実行・新しいセッション）**で行い、**既定では別ベンダー**にする（`doctor` 静的検査＋フォールバック時の実プロバイダ記録で二重強制。`policy.reviewIndependence: "context"` で同じベンダーも許し、同じ会社が両方をしたら Gate にそう出す）。意見の不一致（単独指摘・対立指摘）は多数決で丸めず、反証ステップまたは人間 Gate カードにそのまま抽出する。
7. **ゲートはゼロスロット待機 ＋ `Attestation`（証明書）束縛**：人間 Gate 到達時は専有 bare Git に Pin Ref を打ってプロセスも並列枠もゼロ解放する。人間承認（`human_approval`）は対象 `sourceTree`（または選択肢 `artifactDigest`）に、機械証跡（`machine_proof`）は検査対象 `treeSha`＋検査定義＋ツールチェーンにそれぞれ独立の `Attestation` として束縛される。
8. **AI に秘密と出荷権限を渡さない（`SandboxDriver` 特権分離 ＋ 封印直後スキャン）**：Linux では `fck-control`（秘密鍵・DB）と `fck-worker` を 2 UID 分離＋`systemd` cgroup 委譲＋`bwrap --unshare-all`（Mac 単独モードでは Seatbelt＋`realpathSync` 正規化）で包み、AI Box は対象 1 ベンダー永続 HOME のみ可視＋Unix ソケットドメイン許可プロキシ経由の API 限定通信で動かす。封印木 `T_sealed` 確定直後にシークレット検査と `protectedPaths`（検査設定改ざん検知）を走らせ、任意コマンドへの生 `secrets` 注入は一切行わない。`git push` / PR / Merge Queue 投入は制御プレーンの冪等 `ship` だけが `Attestation` 充足と `base` 整合を確かめて実行する。

---

## 3. 具体的なコア型定義（統合リファレンス）

### 3-1. 統一 `Step` 契約と合成コンビネータ（TypeScript + Effect）

```ts
import { Effect, Schema } from "effect";

/** ゲーム画面の部屋・Canvas レーンに対応する論理ステーション（座標は一切持たない） */
export type StationKind =
  | "design_room"     // 複数モデル設計案出し・軽量デザインモック生成
  | "forge"           // 実装・修正（worktree 書き込み）
  | "lab_fast"        // format / lint / typecheck / ast-grep / fallow diff
  | "lab_deep"        // Stryker 差分ミューテーション / Quint・Alloy・Lean4 形式検証
  | "council_room"    // 異種ベンダー並列レビュー・不一致抽出・裁定
  | "control_tower"   // 人間 N 択 Artifact Gate（承認・微修正続行・上流差し戻し）
  | "shipping_dock";  // 結合木（Combined-Tree）検証・PR・Auto-Merge

/** 内容アドレス保存される成果物（HTMLモック・画像・URL・Diff・反例トレースを統一、effect@4.2.1 Schema API準拠） */
export const ArtifactRefSchema = Schema.Struct({
  artifactId: Schema.String,
  kind: Schema.Literals([
    "git_diff", "html_mockup", "image", "preview_url",
    "check_report", "mutant_survivors", "formal_trace", "review_findings", "log"
  ]),
  title: Schema.String,
  mimeType: Schema.String,
  byteSize: Schema.Number,
  sha256: Schema.String,
  uri: Schema.String,
  subjectTreeSha: Schema.optional(Schema.String), // 検証対象ソースの Git Tree SHA
  summary80: Schema.optional(Schema.String),
});
export type ArtifactRef = typeof ArtifactRefSchema.Type;

/** 基盤障害の閉じた列挙（「テスト落ち・レビュー差戻し」は障害ではなく出力ポートで返す！） */
export type FailureKind =
  | "timeout" | "idle_stalled" | "crash" | "no_submit" | "schema_unmet" | "refusal"
  | "sandbox_violation" | "secret_detected" | "cli_version_mismatch" | "lease_lost"
  | "auth_required" | "rate_limited" | "quota_exhausted" | "budget_exceeded" | "cancelled";

export type PortSchemas = Readonly<Record<string, Schema.Codec<unknown, unknown>>>;

export type PortResult<Ports extends PortSchemas> = {
  [P in keyof Ports & string]: {
    readonly port: P;
    readonly output: Ports[P]["Type"];
    readonly artifacts?: ReadonlyArray<ArtifactRef>;
    // ※ 公式の検査証跡 (machine_proof) は AI が自己申告できず、エンジン側で Attestation 台帳に独立記録する
  };
}[keyof Ports & string];

/** 人間承認と機械証跡を循環なく独立に束縛する証明書（Attestation） */
export type Attestation =
  | {
      readonly kind: "human_approval";
      readonly gateId: string;
      readonly port: string;
      readonly selectedKey?: string;
      readonly sourceTreeSha?: string;
      readonly artifactDigest?: string;
      readonly policyDigest: string;
      readonly seq: number;
    }
  | {
      readonly kind: "machine_proof";
      readonly checkId: string;
      readonly checkSpecDigest: string;
      readonly toolchainDigest: string;
      readonly depsDigest: string;
      readonly treeSha: string;
      readonly treeKind: "source" | "combined";
      readonly status: "pass";
      readonly covers: ReadonlyArray<string>;
      readonly seq: number;
    };

/**
 * 1. Authoring DSL 層（信頼済みパイプライン原稿コード内での型推論用）
 *    起動時にコンパイルされ、関数クロージャを一切含まない純 JSON の NodeIR（4種判別共用体）に変換される。
 */
export type NodeIR =
  | {
      readonly kind: "ai";
      readonly id: string;
      readonly executorId: string;
      readonly executorDigest: string;
      readonly label: string;
      readonly station: StationKind;
      readonly role: `@${string}`;
      readonly workspace: "empty" | "readonly" | "isolated_write" | "write_exclusive";
      readonly inputJsonSchema: Record<string, unknown>;
      readonly portJsonSchemas: Readonly<Record<string, Record<string, unknown>>>;
      readonly advisoryChecks?: ReadonlyArray<string>;
      readonly timeoutMs: number;
      readonly idleTimeoutMs?: number;
      readonly retry?: { readonly max: number; readonly on: ReadonlyArray<FailureKind> };
    }
  | {
      readonly kind: "tool";
      readonly id: string;
      readonly checkId: string;
      readonly checkSpecDigest: string;
      readonly label: string;
      readonly station: StationKind;
      readonly exitCodePortMap: Readonly<Record<string, string>>; // 例: { "0": "pass", "1": "fail", "default": "inconclusive" }
      readonly covers: ReadonlyArray<string>;
      readonly gitMetadata?: "none" | "sanitized_ro_head";
      readonly exclusiveResources?: ReadonlyArray<string>;
      readonly timeoutMs: number;
    }
  | {
      readonly kind: "gate";
      readonly id: string;
      readonly label: string;
      readonly station: "control_tower";
      readonly portJsonSchemas: Readonly<Record<string, Record<string, unknown>>>; // approve / amend / redo_* / reject
      readonly amendMode?: "reopen_gate" | "auto_after_checks";
    }
  | {
      readonly kind: "ship";
      readonly id: string;
      readonly label: string;
      readonly station: "shipping_dock";
      readonly action: "create_pr" | "enqueue_merge";
      readonly capabilities: readonly ["github_ship"]; // ship 以外は型レベルで保持不能！
      readonly requiredChecks: ReadonlyArray<string>;
      readonly portJsonSchemas: Readonly<Record<"shipped" | "conflict" | "blocked", Record<string, unknown>>>;
    };
```

**合成プリミティブは最小の 7 個に絞る**（これ以上増やさないことで Archon/TAKT の言語肥大化を防ぐ）：
1. `step(def)` — 単一ステップ（AI / 外部ツール / 人間 Gate / Ship）
2. `seq(a, b, ...)` — 直列合成
3. `on(node, { portA: nextA, portB: nextB })` — 名前付きポートによる決定論分岐（未配線の失敗ポートは終端失敗）
4. `par({ a, b, ... }, { join: "all" | "allSettled" | "unopposed" | "any" | "quorum", maxConcurrent })` — 並列実行と合流（書き込み worktree の共有は静的禁止）
5. `map(items, itemStep, { keySelectorId, maxItems, maxConcurrent })` — 実行時リスト展開（検証済みサブグラフテンプレートを `map.expanded` イベントで決定論キー展開）
6. `loop({ id, maxAuto, maxHuman, maxTotal, stallFingerprints: 2, onExhausted }, body, { repeatOn })` — 上限必須ループ（自動修正予算 `maxAuto` は人間 Gate からの差し戻し `carry` 到着時にリセットしつつ Run 全体の `maxTotal` を厳守。Gate からの `pushback` / `amend` もすべてこの戻り辺として静的結線する）
7. `shadow(step)` — 本編の進行・成否に一切影響を与えない並走観測ステップ（内部では `par` の `shadow: true` 低優先度観測枝へコンパイル）

（※ `council` や `designFirst` はエンジン組み込み構文にせず、上記 7 プリミティブを組み合わせた**普通の TypeScript 高階関数**として書くことでエンジンを極小に保つ。）

#### GraphIR のコンテナと `doctor` の構造検査（M2 W0b 追補）

`compileGraph` は `nodes` に加えて、`loops` / `pars` / `maps`（いずれも ID をキーにした辞書、値の `id` はキーと一致）と `edges` を出力する。ID には `__proto__` や `constructor` を含む任意の文字列を使え、辞書はすべて own property として書き出す。

```ts
/** loop・par・map の直接の外側。トップレベルでは省略。par の中なら枝名も持つ。 */
export type ContainerRef =
  | { readonly kind: "loop" | "map"; readonly id: string }
  | { readonly kind: "par"; readonly id: string; readonly branch: string };

// LoopIR / ParIR / MapIR はそれぞれ readonly parent?: ContainerRef を持つ
```

- **入れ子は `parent` で表す**：メンバー集合（`nodeIds`）だけでは `loop(map(x))` と `map(loop(x))` を区別できないため、各コンテナが直接の外側を持つ。`seq` が `shadow` を包んで作る `par_shadow_*` も通常の par と同じく親子関係に入る。`onExhausted` の流れはループの外（ループと同じ親の下）に置く。
- `doctor` は次を `MALFORMED_GRAPH_IR` として拒否する：辺 ID の重複（このときは必須検査の支配判定を行わない）／ループの `backEdgeIds` が、そのループに結ばれた戻り辺の集合と一致しない／`repeatOn` が空・重複あり・戻り辺のポートを含まない／コンテナの `id` が辞書のキーと違う／`parent` が存在しないコンテナや枝を指す・循環する・自分のノードを含まない／ノードを共有する 2 つのコンテナのどちらも他方の祖先でない／ループの `entryNodeIds` が自分の `nodeIds` に含まれない、`onExhaustedEntryNodeIds` がループの中にある／`onExhausted` 辺が、文字列の `loopId` で実在するループに結ばれていない・同じ `(loopId, fromNodeId, fromPort)` の戻り辺を伴わない・`isBackEdge` も立っている／`parent` の `kind`・`id` が文字列でない（直列化の前に型を確かめ、暗黙の文字列変換はしない）／par の枝名が重複する。戻り辺の `loopId` も文字列でなければ、どのループにも結ばれない。
- 前進グラフに閉路があれば `ILLEGAL_CYCLE` を 1 件（閉路上の最小 ID）出す。閉路上とその先（入口から到達できない閉路も含め、前進グラフ全体で閉路から辿れるノード）の ship の必須検査は支配判定を保留して「その checkId の tool がグラフにあるか」だけを見る（到達できない ship と同じ扱い）。
- **`doctor` の答えの同一性**：答えは、各診断の構造化した項目（`code`・`nodeId`・`edgeId`・`port`・`checkId`）の多重集合として定義する。配列の順とメッセージの文言は契約に含めない（ただしメッセージは空でない）。この多重集合は、辺・ノード・ポート・プロパティの並び順で変わらない。明示的に保証する例外は 2 つだけ：`CONFLICTING_CHECK_SPEC` は checkId 順、その中はノード ID 順に並ぶ。ポートスキーマの診断の理由文は、スキーマのキーの並び順で変わらない。
- Gate の `pushback` / `amend` に、戻り辺でも `onExhausted` 辺でもない前進辺があれば `FORWARD_PUSHBACK_EDGE`（不変条件 2・上の 6 の静的結線規約）。
- 出力ポートの JSON Schema は、OpenAI strict 規則（`isStrictJsonSchema`）に加えて、実行時の提出検証と同じ `compilePortSchema`（`src/ir/port-schema.ts`）で compile できることを `doctor` が確かめる（`#/definitions/…`・`#` への `$ref`・不正な `pattern`・変換ライブラリが扱えない `contains` などは実行前に `STRICT_SCHEMA_INCOMPATIBLE`、`port` 付き）。`compilePortSchema` は、配列の順を保ったままオブジェクトのキーをコード単位順にそろえてから変換ライブラリに渡す。
- **ポート表は順序なし**：`portJsonSchemas` / `exitCodePortMap` のキー順は意味を持たない。ノードのポートの列挙は `src/ir/ports.ts` の `portsOfNode`（重複なし・コード単位順）1 本を通すので、ポートの書き順だけが違う原稿は、後続ノードがあっても同じ GraphIR・同じ `graphDigest` になる。並びが必要なものは配列で運ぶ（`on` / `par` の枝の順は対象外。`ParIR.branches` は配列として digest に入る）。
- **checkId ごとに検査定義は 1 つ**：同じ `checkId` の tool は、証跡に効く項目（`checkSpecDigest`・`exitCodePortMap`・`covers` の集合）がすべて同じでなければならない。表は `src/ir/check-specs.ts` の `checkSpecTable` 1 本で作り、食い違えば `doctor` が関係する全ノードに `CONFLICTING_CHECK_SPEC` を出す（到達できないノードも対象。checkId 順、その中はノード ID 順）。simulate と実エンジンも同じ表を使う（#18 以降）。

---

> **M2 W0c 追補（2026-12-20）**：GraphIR を実行するのは純関数 `decide(plan, state)` と薄い駆動部 `drive` で、状態はイベントの畳み込み（`RunState`＋`Trail`）だけから作る。クラッシュ後は畳み込み直して続きから進む。並行 par・map の枝は入った時点のツリーを起点にし、兄弟の書き込みは合流まで見えない。合流は枝の結果の集合だけで決まる。詳細は [`docs/design/m2-w0c-engine.md`](./design/m2-w0c-engine.md)。

### 3-2. マルチビュー対応ヘッドレス配信スキーマ（1本のログ → 3画面純粋投影）

#### 封筒（Envelope）と 2 層チャンネル

- **耐久イベント（`events` テーブル保存・`seq` 密連番あり・全ビュー共通配信）**：`run.*`, `map.expanded`, `join.resolved`, `node.*`, `exec.sealing`, `exec.sealed`, `seal.drift`, `proof.issued`, `edge.traversed`, `loop.iteration.*`, `actor.*`, `check.finished`, `findings.reconciled`, `gate.*`, `ship.*`, `artifact.created`, `usage.reported`, `score.recorded`。
- **一時イベント（`event: ephemeral`・`seq`/`id` なし・リプレイ対象外）**：`message.delta`（トークン差分）、`tool.output_chunk`（標準出力ストリーム）、`advisory_check.output`, `heartbeat`。

```ts
export type Seg =
  | { readonly kind: "loop"; readonly node: string; readonly iteration: number; readonly humanRound: number }
  | { readonly kind: "map"; readonly node: string; readonly key: string }
  | { readonly kind: "par"; readonly node: string; readonly branch: string; readonly shadow?: boolean };

export interface EventEnvelope<T extends string = string, D = unknown> {
  readonly v: 1;
  readonly runId: string;
  readonly seq: number;          // Run 内 1..N 密単調連番（再開しても絶対に戻らない）
  readonly gseq: number;         // 全 Run 横断ダッシュボード用連番
  readonly id: string;           // ULID（重複排除用）
  readonly ts: number;           // Unix ms
  readonly type: T;
  readonly scope: ReadonlyArray<Seg>; // タグ付き構造化ネスト経路（loop・map・par・callを一意識別）
  readonly nodeId?: string;      // GraphIR 上のノード ID
  readonly execId?: string;      // (scope, nodeId, attempt) ごとの一意実行 ID
  readonly attempt?: number;     // リトライ試行番号 (1..)
  readonly actorId?: string;     // ワーカー個体 ID（Game のキャラ・Chat の発言者）
  readonly parentActorId?: string; // Subagent の親キャラ ID
  readonly causedBy?: number;    // 因果元イベントの seq
  readonly data: D;
}
```

#### 3 画面（Chat・Canvas・Game）が「生テキスト解析ゼロ」で描ける対応表

| イベント種別（抜粋） | 主な型付きデータ | ① Chat＋承認カード View | ② n8n / xyflow 風 Canvas View | ③ ゲーム風 / 工場ライン View |
|---|---|---|---|---|
| `run.created` | `graph: GraphIR`, `cast`, `parentRunId?`, `forkSeq?` | スレッドヘッダ・対象リポ・配役サマリ表示 | **開始 0ms で全ノード・出力ポート・戻り破線エッジを自動配置** | `graph` 内の `station` から部屋（設計室・鍛冶場・検査ラボ・評議室・管制塔・出荷口）とコンベアを生成 |
| `node.queued` / `node.started` | `station`, `viaEdgeId?`, `reason?` | 工程見出し行を更新 | 対象ノードを `queued`（点滅枠）→ `running`（パルス発光）へ更新 | 待ち行列（`queue`）への並び、または部屋の稼働ランプ点灯 |
| `edge.traversed` | `edgeId`, `fromPort`, `toNodeId`, `count`, `tokenId`, `isBackEdge` | 差し戻し逆行時のみ「2周目へ差し戻し」を1行表示 | 通過エッジを太線化＋**`×{count}` バッジ**更新（500件上限なし） | コンベア上の仕掛品ボックス（`tokenId`）が次の部屋（または返却シューター）へ流れる |
| `actor.spawned` / `actor.activity` / `actor.handoff` | `role`, `harness`, `toolKind` (`read\|edit\|search\|execute\|think...`), `locations`, `toActorId`, `gist80` | 折りたたみ作業行に人間可読タイトルと `file://` 行リンクを表示 | ノードカード内に稼働モデルチップと並列進行ドットを表示 | キャラが部屋の机に着席（Subagent は親の周囲リング配置）、`toolKind` で読書/鍛冶/検査アニメ切替、`handoff` で相手席へ歩いて台詞バブル表示 |
| `check.finished` / `findings.reconciled` | `status` (`pass\|fail\|inconclusive`), `covers`, `agreed[]`, `solo[]`, `contested[]` | 機械検査バッジと「合意・単独・対立」の審査サマリ表示 | ノード下に合否バッジと指摘件数ピルを表示 | 検査ラボの緑/赤ランプ演出、評議室のホワイトボードに未解決指摘数を表示 |
| `gate.opened` / `gate.resolved` | `gateId`, `options[{id,label,artifacts[],form?}]`, `recommended`, `bindsTo` | **N択承認カード**（HTMLモック添付時は比較ビューア直結、微修正コメントや上流 `pushback` も可） | Gate ノードがアンバー色に脈動し「承認待ち（枠解放済）」表示 | **管制塔コンベア停止＋黄色パトランプ回転＋キャラ頭上に「！」吹き出し**（クリックで承認モーダル） |
| `usage.reported` / `score.recorded` | `station`, `tokens`, `costUsd`, `contextRatio`, `scorer`, `label`, `score` | フッターに累計トークン・コスト・事後スコアを表示 | 各ノード下に累計所要時間・コストを表示 | キャラ頭上のコンテキスト残量ゲージと、**部屋ごとの滞在時間・トークン消費ヒートマップ**を更新 |

#### 再接続・途中参加・タイムトラベル再生の仕組み
- **途中参加**: `GET /runs/:id/snapshot`（`ReadSql` の同一読取 TX 内で生成）で最新 `asOfSeq` 時点の畳み込み状態を 1 JSON で即取得し、続けて **購読先行（SRW）規約** により `GET /runs/:id/events?after=<asOfSeq>&ephemeral=0|1` に繋ぐ（耐久イベントは軽量なため `seq` に穴を開けず全件送り、Game や Canvas は `ephemeral=0` でトークン差分・大量 stdout を購読しないため帯域を大幅削減）。
- **瞬断復帰**: SSE の `Last-Event-ID`（=`seq`）から欠損ゼロで再開。クライアント側で `seq` の飛びを検知したら自動で差分再取得。
- **タイムトラベル再生＆分岐**: サーバーとフロントエンドで同じ純粋関数 `reduceRun(state, event)` を共有するため、スライダーで任意の `seq` にシークするだけで **Chat・Canvas・Game の 3 画面すべてが当時の状態へ同期巻き戻し・倍速再生** できる。さらに任意のチェックポイント `seq`（Git Tree SHA 記録済み）から別配役・別指示で `fork`（`parentRunId` 付き新 Run 起動）できる。

---

## 4. 競合の屍から学ぶ「絶対にやってはいけない 10 のアンチパターン」

1. **YAML や独自設定ファイルでパイプライン言語を育てるな**（Archon 355KB・TAKT 181KB・82 bindings の惨状。必ず TypeScript コードで書き、`GraphIR` データを導出せよ）。
2. **自然言語の条件や AI のツール自己申告に状態遷移を委ねるな**（Warp OFS `when`・`ralph emit` 呼び忘れ事故。道を決めるのは外側のエンジンのみ）。
3. **生テキスト末尾の正規表現マーカー（`CEZ:VERDICT` 等）で分岐するな**（1文字の余計な出力で壊れて無駄課金が発生する。スキーマ構造化出力＋1回再要求→`schema_unmet` 失敗にせよ）。
4. **散文ポリシーの AI 読解に自動マージ許可権を与えるな**（自動マージ許可は決定論コードのみ、AI 監査は拒否権（veto）のみ、`ship` 以外は push 権限ゼロ）。
5. **単一 JSON ファイル永続化や複数 DB 対応を抱えるな**（cezar `runs.json` 11MB 同期書換＆500件切り捨て、Archon 3ストア保守。個人工場は Node 26 内蔵 `node:sqlite` WAL 単一ライター 1 本が最強）。
6. **1 万行の God File を作るな**（cezar `run.ts` 13,382行。`ir` / `engine` / `store` / `harnesses` / `stream` / `reducer` を明確にパッケージ分割せよ）。
7. **「先にメモリ配信して後で DB 保存」にするな**（落ちた瞬間に画面と DB が食い違う。必ず 1 トランザクション保存→配信の順を守れ）。
8. **書き込み可能な `git worktree` を並列ステップで共有するな、また `FETCH_HEAD` を使うな**（Archon `#73` 競合クラッシュ。書き込みは排他、並列変更は別 worktree、fetch は SHA 指定 `--no-write-fetch-head`）。
9. **実装モデルと同じセッションにレビューやループ収束判定をさせるな、また多数決を採るな**（TAKT 56周9時間暴走・DUBS score 0% 出荷。必ず Fresh セッション（既定は異種ベンダー。緩めるのは `policy.reviewIndependence` だけ）＋指紋による機械的打ち切り＋不一致抽出にせよ）。
10. **最初から 3 画面＋全機能を一度に作ろうとするな**（Runfusion/Fusion が Canvas・IR・複数エンジンを同時開発して停滞した典型例）。

---

## 5. ゆっくり確実に育てる推奨ビルド順序（M0 ＋ 6 マイルストーン）

| 段階 | 作るもの（スコープ） | 完了したときの体験（ゴール） |
|---|---|---|
| **M0a / M1: イベント正本と最小 IR** | Node.js 26 `node:sqlite`（Write `FULL` / Read `readOnly` 分離・`HttpApiSchema.StreamSse` 購読先行 SSE）、`EventEnvelope`（`scope: Seg[]`）、純粋 `reduceRun`、`effect-machine` スナップショット往復、`McpServer.registerToolSource` 単体検証、7 コンビネータ → 純データ `GraphIR`（`NodeIR`）と `factory plan` / `factory doctor` | トークンを 1 つも使わずに、TypeScript で組んだパイプライン（Gate 差し戻しループ含む）のグラフ静的検証と擬似イベント再生（`simulate`）が 100% 決定論で通る |
| **M2: 単一 CLI ＋ 特権分離ブローカー（＋M0b カナリア）** | `SandboxDriver`（Linux `2 UID + systemd + bwrap` ＆ Mac 単独 `MacSeatbeltDriver`）、`claude -p` アダプタ（Unix ソケット許可プロキシ・Graceful Seal & Drain・封印直後シークレット検査）、`QuotaLedger` 基盤、スナップショット先行 `run_check`（`proof_cache`）と `.git` 非公開差分検査（`vp check` / `oxc-parser` / `fallow --diff-file`） | 「AI 内側テストループ → スナップショット証跡再利用 → 失敗時差し戻しループ」が TOCTOU ゼロ＆クラッシュ再開込みで Mac 単独でも東京 VM でも完走し、標準 SSE で全イベントが流れる |
| **M3: 耐久 Gate ＋ 冪等 PR 出荷** | ゼロスロット `gate`（静的戻りポート `pushback`/`amend`・`carry` 伝播・`ArtifactRef` 添付・`Attestation` 記録）、`SurfaceAdapter` 基本 API（Threadbear / 最小 Chat View）＋ 冪等 `ship`（`fcktory/<runId>` PR upsert、Merge Queue 連携） | 人間の N 択選択・微修正指示・上流差し戻し（将来の HTML モック比較も同じ口）を経て、未承認・未検査コードが絶対に出荷されない端から端までの 1 本が通る |
| **M4: 3 CLI 横並び（`claude`・`codex`・`agy`）＋ `map` ＋ 異種モデル合議（＋M0c カナリア）** | `codex`（＋ブローカー `fs_*`）/ `agy`（`AcpPermissionFirewall`）アダプタ（`devin` は 2026-12-23 に M4 から外して後回し）、配役 `Cast`、`par`、`map`（項目は「Run が変えたファイル」の 1 種類。`isolated_write` の成果をパッチとして本編へ入れる結合は 2026-12-24 に M4 から外し、M5 の独立した単位へ：持ち主決定）、重複レビュー抑制（機械が確かめた範囲・前の指摘・進まない周の停止。`sourceFingerprint` での省略はしない）、非対称合議＆不一致抽出 `reconcile` | 「複数モデル設計案コンペ → 選んだ 1 案の試作 → 差分ミューテーション/形式検証ツール → 異種モデル監査」のカスタムパイプラインの部品が揃い、3 社の実装・審査・確かめが本物の 1 つの Run で終わりまで通る（確かめた範囲と限界は `review/ledgers/2026-12-24-m4-acceptance.md`。4 段を全部つないだ Run は未実施） |
| **M5: Live Canvas View ＆ タイムトラベル** | **並べた試作の取り込み**（`isolated_write` の成果をパッチとして本編へ入れる結合。競合の扱い・証跡・審査の対象の設計から。2026-12-24 に M4 から移した）、xyflow ベースの観測専用 Canvas（`GraphIR` 自動配置、通過 `×N`、ループ `{iter}/{max}`、戻り破線、シークバー再生、`fork` 再実行） | 稼働中も過去ランも n8n 風ライブ図で一目瞭然になり、任意のステップから別配役でやり直せる |
| **M6: Game View ＆ 裏 Scorer・ベンチ** | 座標レス `StationMapping` によるピクセル/工場ライン Game View（コンベア荷物・行列/パトランプ・部屋別コストヒートマップ）＋ 非同期 `Scorer` ＆ 40桁 SHA ベンチマーク | 複数並列ラインの詰まりが周辺視野と音で 0.5 秒で分かり、パイプライン改良の良し悪しを過去タスクのスコアで定量判定できる |

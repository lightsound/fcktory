# 自作カスタムパイプライン×ヘッドレス工場：競合参照・設計抽出ブリーフ（2026-12-18）

## 1. 持ち主の最新の前提と作りたいもの
- **前提の転換**：工場を使い始めるのは急いでいない（普段のプロダクト開発は通常どおり回っている）。他人の思想に縛られる Archon のラッパー保守を続けるより、**納得のいく自分用のソフトウェアファクトリ（カスタムパイプライン基盤）をゆっくり自作して育てたい**。
- **技術スタック・制約**：
  - **Bun + TypeScript（Effect 志向）+ SQLite** ベース。
  - 手持ちの余裕ある複数サブスクを活かすため、公式 CLI（`claude` / `codex` / `agy` / `devin`）および必要に応じた API / 外部 CLI を呼び出せること。
  - 「タスクを細切れにして安いモデルに振る」方向は**不要**（手戻りで逆に時間とトークンを浪費するため、適材適所の高品質マルチモデル合議・監査で手戻りを減らす方針）。
  - 「Paper 風の巨大 HTML/CSS Canvas エディタ」の自作はスコープ過大のため**初期スコープから除外**。ただしステップ成果物（Artifact）と人間選択ゲート（Gate）に HTML/画像/URL を添付できる差し込み口だけ残し、将来「軽量デザインファースト（HTMLモック複数案→人間選択→本実装）」を1レシピとして載せられるようにする。

## 2. 実現したい 2 大コア要件
1. **自在に組み替えられる「カスタムパイプライン」基盤**：
   - Skill（自然言語手順書）では保証もベンダ横断制御も無理があるため、外側の決定論的ランタイムとして構築する。
   - **AI ステップ**（実装前の複数モデル案出し → 別モデル評価、複数モデル並列コードレビュー等）、**決定論的外部ツールステップ**（AST/Linter によるコメントアウト削除・コード衛生、差分対象のミューテーションテスト、TLA+/Lean/Z3 等の形式検証など）、**人間ゲートステップ**（成果物つき N 択承認）をすべて**統一された部品（Step）**として扱え、新しいツールや手法が出たら都度パイプラインをコード等で組み直せること。
2. **ヘッドレス実行 ＋ マルチビュー・ストリーミング配信**：
   - 工場自体は画面を持たない**ヘッドレス**で動き、動いている様子を逐一ストリーミング配信して、**描画側（View）が好き勝手に表現できる**ようにする。
   - 描画の例：
     - ① チャットテキスト＋承認カード表示（Threadbear / Slack 風）
     - ② Canvas ベースのワークフロー図（n8n / xyflow 風のライブノード・通過エッジ回数・ループ可視化）
     - ③ ゲーム風の表示（工場ライン・ピクセルキャラ・部屋移動などで並列稼働や詰まりを直感可視化）
   - 再接続・途中参加・タイムトラベル再生（リプレイ）にも耐えるイベント設計。

## 3. 調査・分析してほしい競合・参照対象（必ず 2026年12月時点の一次情報を確認）
※ ローカルファイルの編集・git 操作・東京 VM（`archon-tokyo`）への SSH 操作は**一切禁止（読み取り専用）**。`/Users/me/ghq/github.com/example/other-project` の既存ドキュメント参照は可。

### A. 必須の直接競合（深掘り必須）
1. **Archon 本体（`coleam00/Archon` v0.19+）＋ Archon Software Factory（`dynamous-community/archon-software-factory`）**
   - DAG 制御（`depends_on`, `loop_group`, `observes: true`, `output_format`）、プロバイダプラグイン契約、SSE/DB ブリッジ、`land_gate: policy`、および反面教師（82 bindings の複雑化、機械検査欠如、単一 UID 共有など）。
2. **cezar（`@open-mercato/cezar` v0.21+）**
   - v2 グラフエンジン（`if`, `loop`, `fork`, `join`, `gate.human`）、`review-council`、`CEZ:VERDICT`、xyflow ライブ実行表示（通過エッジ回数等のイベント構造）、および反面教師（巨大モノリス・永続化の弱さ）。
3. **TAKT（`nrslib/takt`）**
   - `machine_checks`（`before_report` での決定論チェック先出し＋AIレビュー重複抑制）、`session_key` 分離、同一指摘ループ打ち切り、無音巡回（Goal Patrol）、`workflow doctor`。
4. **Warp Factories ＆ Open Factory Spec（`warpdotdev/open-factory-spec`）**
   - `factory.yaml` / Blueprint、**Scorers（事後ルーブリック自動採点）**、`suite.yaml`（ベンチマーク比較）、サンドボックス抽象、自己改善ループ、および自然言語遷移 Blueprint の限界。

### B. 過去の検討候補・隣接カテゴリ・最新OSS/プロトコル（広く探索し、盗める設計を厳選）
- **コーディング／エージェント工場系**：`Machinist` (`owainlewis/machinist`), `Mastra` (`mastra-ai/mastra` の TypeScript コードファースト Workflow `.then/.parallel/.branch/suspend/resume` と streaming), `Dagu` (`dagu-org/dagu`), `Kiro` (AWS Workflows/Recipes), `Factory.ai` (Droid Missions), `Amp Code` (`@ampcode/plugin` hooks / SDK / Portals), `Runfusion/Fusion`, `Rivet` (`Ironclad/rivet`), `Pontia`, `Jaade`, `Multica` 等。
- **コードファースト耐久パイプライン基盤**：`Inngest` (`step.run` / AgentKit), `Trigger.dev`, `Vercel Workflow DevKit` (`"use workflow"`), `Restate`, `Effect` (`@effect/workflow` / `@typeonce/effect-machine`), `LangGraph` (`stream_mode` の複数ストリーム分離＋Checkpoint), `LlamaIndex Workflows`（イベント駆動ステップ）等。
- **ヘッドレス配信プロトコル＆マルチビュー（Canvas / Game UI）参照先**：
  - `AG-UI Protocol` (`ag-ui-protocol/ag-ui`), `ACP (Agent Client Protocol)`, n8n / xyflow 実行ストリーム設計。
  - エージェントの動きをゲーム風／ピクセルオフィス風にリアルタイム描画している実例（例：`pablodelucca/pixel-agents` 等、コーディングエージェントの状態イベントをゲーム画面へマッピングする OSS・事例）。
- **さらに見落としている 2026年12月時点の有望な新規競合・OSS** があれば積極的に発掘すること。

## 4. レポートに必ず含める構成
1. **カテゴリ別・競合＆参照先の全体比較表**（定義方式、並列/ループ制御、外部ツール統合、イベント配信方式、状態永続化、盗むべき核、反面教師としての弱点）。
2. **重点4対象（Archon / cezar / TAKT / Open Factory Spec）から「盗むもの」と「捨てるもの」の精密仕分け**。
3. **追加発掘した競合・基盤・プロトコル（コードファースト Workflow / AG-UI / ゲーム風可視化 OSS 等）からの重要知見**。
4. **OWNER の自作工場に落とし込むべき「具体的な設計レシピ（推奨ブループリント）」**：
   - ① **カスタムパイプライン API 設計**（AI・AST/Mutation/形式検証ツール・人間 Artifact Gate を統一する `Step` 契約と合成プリミティブの具体イメージ）
   - ② **マルチビュー対応ヘッドレス配信スキーマ**（Chat・n8n風 Canvas 図・ゲーム風画面の **3つすべて** が生テキスト解析なしで描画でき、かつリプレイ可能なイベント型・必須フィールドの具体案）
   - ③ **品質・採点・暴走防止の仕組み**（先出し機械検査、異種モデル合議の非対称ロールと不一致抽出、裏で走る Scorer、サンドボックス隔離境界）
   - ④ **絶対にやってはいけないアンチパターン（競合の屍から学ぶ教訓）**

# GPT 6.3 Astra 独立調査 ＆ v2 技術設計レッドチーム批判レビュー・ブリーフ（2026-12-18）

## 1. 背景とあなたの役割
持ち主の次世代・自作カスタムパイプライン×ヘッドレス・マルチビュー配信ソフトウェアファクトリ **`fcktory`**（`/Users/me/ghq/github.com/lightsound/fcktory`）について、これまで Claude 系（Opus 5.5 / Mythos 5.2）と Gemini 系（Neon / Carbon）の 4 モデルで競合調査と技術設計レビューを行い、親スレッドが統合ブループリントと **v2 確定技術設計書** をまとめました。

今回、OpenAI / Codex 陣営の最新モデルである **GPT 6.3 Astra** として、**独立した視点から「① 競合・先行OSS・配信プロトコルの見落とし発掘」と「② v2 技術設計（全6論点＋東京VM/Mac実行トポロジ）への忖度ゼロの批判レビュー・実機検証」** を行ってください。

## 2. 読んでよいファイルと「読んではいけないファイル」（独立性担保）
### 必ず最初に読むファイル（読み取り専用）
1. `/Users/me/ghq/github.com/lightsound/fcktory/docs/architecture-blueprint.md`（全体ブループリント・競合統合表・型定義・イベント封筒）
2. `/Users/me/ghq/github.com/lightsound/fcktory/docs/technical-decisions.md`（**主審査対象：v2 技術設計書**・6大論点と特権分離 MCP ブローカー等の解決策）
3. `/Users/me/ghq/github.com/lightsound/fcktory/docs/research/2026-12-18-competitors/00-brief.md`（当初の競合調査要件）

### 独立性のための閲覧禁止ルール
- `/Users/me/ghq/github.com/lightsound/fcktory/docs/research/` 配下の **`01-*`〜`04-*`（他モデルの個別レポート）は読まないでください**。他モデルの結論に引きずられず、GPT 6.3 Astra 自身の知識・一次情報検索・ローカル CLI / npm 実測だけで独立に検証・批判してほしいからです。

### 安全境界（絶対厳守）
- **完全読み取り専用**：`/Users/me/ghq/github.com/lightsound/fcktory` や `/Users/me/ghq/github.com/example/other-project` を含む既存リポジトリの編集・git 操作・本番 VM（`archon-tokyo`）への SSH・各 CLI のログイン認証状態の変更は**一切禁止**です。
- ローカルでの読み取り専用コマンド（`codex --help`, `codex exec --help`, `claude --help`, `agy --help`, `devin --help`, `npm view ...`, Web / GitHub 一次情報確認）は積極的に実行して裏取りしてください。

## 3. 持ち主の確定前提（尊重すべき要件）
- リポジトリ：`lightsound/fcktory`（急がず、プロダクト開発と並行してじっくり筋の良いものを作る）。
- やりたいこと：複数モデルでの設計案出し＆別モデル評価、形式検証（Quint/Alloy/Lean 4/Z3等）、差分ミューテーションテスト、異種モデル並列コードレビュー、AST コメント削除・コード衛生ツールなど、新しい手法やツールが出るたびに自在にパイプラインを組み直せるカスタムパイプライン工場。かつ稼働状況をヘッドレスでリアルタイム配信し、チャット・n8n風ワークフロー図・ゲーム風画面など好きなビューで生テキスト解析ゼロで描画できるようにする。
- 「タスクを細かく分解して安いモデルに振る」は不要。Paper 風のフル Canvas エディタ自作も初期スコープ外（Human Gate に HTML モック等の `ArtifactRef` を添付できる差し込み口のみ確保）。
- **Effect v4 フル採用（`@stability unstable` 解禁）＋ `@typeonce/effect-machine` 採用**（持ち主はコードを一切読まないため、人間の認知負荷への妥協は不要。型安全性・不正状態の表現不能化・機械検証性に全振りする）。

## 4. 検証・批判してほしい 2 大テーマ

### テーマ A：競合・隣接 OSS・プロトコル視点での見落とし・反証
- `architecture-blueprint.md` の競合分析（Archon, cezar, TAKT, Warp Open Factory Spec, Fabro, zeroshot, Smithers, AgentRail, Attractor, Symphony, Mastra, Vercel Workflow, LangGraph, AG-UI, ACP, pixel-agents 等）に**事実誤認・過大評価・見落としている重要 OSS / 仕様（特に Codex / OpenAI エコシステム周辺、最新の Durable Execution、サンドボックス基盤、マルチエージェント検証ツール等）**はないか？
- 8 つの不変条件・7 つの合成プリミティブ・`EventEnvelope` 設計に構造的な欠陥や表現力不足はないか？

### テーマ B：v2 技術設計（`technical-decisions.md` 全 6 論点）への徹底レッドチーム批判
v2 設計はすでに一度ブラッシュアップされていますが、「まだ残っている盲点・エッジケース・過剰設計・実機仕様との矛盾」を容赦なく突いてください：

1. **論点 1（実行トポロジ：Control Plane + Pull Worker + Zero-Secret Satellite Mirror、東京VM常駐との関係）**：
   - Sticky Worker Lease + Fencing Token、`git write-tree` + 増分 `git bundle`（CAS）、ベンダー別永続 `$HOME` の設計にまだ穴はないか？（例：東京 VM が 01:00 JST に自動停止する直前の Lease 解放・スナップショット退避、Satellite Mirror と Control Plane 間の Gate 回答競合・リプレイ攻撃や Tree SHA 不一致時の扱い、単一マシン vs 分散の複雑性コスト等）。
2. **論点 2（認証維持 × サンドボックス隔離：「Split-Privilege Execution Broker」＋ エンジン専有 `--git-dir` ＋ 設定 RO マスク）**：
   - **特に Codex CLI 自身のリアルな仕様を実機 `--help` 等で裏取りせよ！** `technical-decisions.md` では Codex に対して「`CODEX_HOME` 分離 ＋ `--disable shell_tool` ＋ MCP ブローカー登録」と書いているが、**手元の実機 `codex` バイナリで本当に `--disable shell_tool` というフラグや feature 名がそのまま通り、ローカルコマンド実行が完全に止まりつつ Streamable HTTP MCP ツール（`exec_sandbox` / `submit_<port>`）だけが動くか？** 他の 3 CLI（`claude`, `agy acp --no-server`, `devin acp --process-model in-process`）も含め、バイパス経路（内蔵ファイル書き込みでの symlink 攻撃、`package.json` 書き換え、LSP/エディタフック等）が残っていないか検証せよ。
3. **論点 3（4 種 CLI 駆動 × 出力ポート別 MCP `submit_<port>`）**：
   - `submit_pass` / `submit_fail` 等のポート別 MCP ツール方式に落とし穴はないか？（例：AI が `submit_pass` を呼んだ後にさらに同じターンで別の `submit_fail` を呼んだりファイル編集を続けた場合のキャンセル／レース制御、HTTP MCP の Bearer トークン漏洩防止、Codex / OpenAI ツールスキーマの細かな制約、`effect/ai` `McpServer` の Bun 互換性など）。
4. **論点 4（Effect v4 `4.2.1` + `@typeonce/effect-machine@0.48.0` 単一正本設計）**：
   - `effect/workflow` を外して SQLite `events` 単一正本＋純粋 `Machine.toStep()` にした v2 判断は妥当か？ `effect@4.2.1` と `@typeonce/effect-machine@0.48.0` / `@effect/sql-sqlite-bun@4.2.1` を Bun で動かす際の具体的な罠（トランザクション境界、マイグレーション、PubSub バックプレッシャ、クラッシュリカバリ時の in-flight ステップ再実行規約）はないか？
5. **論点 5（動的 `map` / `fanOut`：`keyBy` + `map.expanded` + `scope: PathSeg[]`）**：
   - `scope: PathSeg[]` と静的テンプレート展開 `map.expanded` で本当にすべての実用パイプライン（例：変更パッケージごとの並列検証、複数モデル設計コンペ→上位 N 案の並列試作など）が綺麗に表現・再開できるか？
6. **論点 6（並列 `worktree`・XFS `reflink=always` / APFS `clonefile`・`bwrap --unshare-net`・`exclusiveResources`）**：
   - `git clone --shared --no-checkout` ＋ エンジン専有 `--git-dir` で AI Box / Tool Box 内から `.git` が見えない場合、**`git diff` や `ast-grep` / `fallow` / `Stryker`（差分検出に Git を呼ぶツール群！）が Tool Box 内で動かなくなる罠**が起きていないか？！（← こういう実運用で爆発する矛盾を徹底的に見つけ出し、解決策を示してください！）

## 5. 出力手順
1. 詳細レポート全文（字数制限なし・一次情報の証拠と具体的な修正コード／設計案つき）を `/Users/me/.gemini/antigravity-cli/brain/76706151-849c-4d86-b714-56976e8f8215/scratch/review_gpt_6_3_astra.md`（もし書けなければ `/tmp/review_gpt_6_3_astra.md`）に書き出し、**保存したフルパスを最終返答の1行目に明記**してください。
2. スレッドの最終返答には **2,000 文字以内の濃い要約（①追加発掘した競合/知見、②v2技術設計で見つけた致命的矛盾・穴、③論点1〜6の具体的な修正提案）** を日本語で書いてください。
3. サブエージェントを残さず、必ず `end_turn(needs: "nothing", archive: true)` で終了してください。

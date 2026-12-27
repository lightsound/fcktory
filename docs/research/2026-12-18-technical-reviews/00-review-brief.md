# 親スレッドの技術設計（論点 1〜6 ＆ 銀の弾丸案）に対する独立批判レビュー・再設計ブリーフ（2026-12-18）

## 1. 背景とあなたの役割
持ち主の次世代・自作カスタムパイプライン×ヘッドレス配信工場 **`fcktory`**（`/Users/me/ghq/github.com/lightsound/fcktory`）について、親スレッドが 6 つの技術論点に対する推奨設計と「銀の弾丸」案をまとめました。

あなたの役割は、親スレッドの提案に**忖度・追従せず、批判的・実証的に穴（成立しない前提、OS/CLI/パッケージの仕様矛盾、実用上の破綻、隠れたエッジケース）を突き、より優れた現実解または真の銀の弾丸を提示すること**です。

## 2. 必ず最初に読むファイル（読み取り専用）
1. `/Users/me/ghq/github.com/lightsound/fcktory/docs/technical-decisions.md`（**今回の主審査対象**：論点 1〜6 と銀の弾丸案）
2. `/Users/me/ghq/github.com/lightsound/fcktory/docs/architecture-blueprint.md`（全体設計の前提）

※ **厳守**：`fcktory` や `other-project` など既存リポジトリのファイル編集・git 操作・本番 VM（`archon-tokyo`）への SSH・CLI ログイン状態の変更は**一切禁止**です。ローカルの CLI `--help` 確認、npm レジストリ（`npm view` 等）のメタデータ確認、GitHub API / Web 検索による一次情報確認は推奨します。また、サブエージェントの大量並列起動は避け、あなた自身がピンポイントに一次情報を検証して深く思考してください。

## 3. 持ち主が確定させた前提（ここは所与の要件として尊重しつつ技術整合性を検証すること）
- リポジトリ：`lightsound/fcktory`
- **Effect フル採用（`unstable` モジュール使用 OK）＋ `@typeonce/effect-machine` 採用**
- 持ち主自身はコードを一切読まないため、「人間にとってのコードの読みやすさ・認知負荷」に配慮した妥協は不要（型安全性・不正状態の表現不能化・機械検証性に全振りしてよい）。
- 工場を使い始めるのは急いでいないため、場当たり的な妥協ではなく将来拡張に耐える筋の良い設計にしたい。

## 4. 論点ごとの徹底検証・批判ポイント（全 6 論点を評価すること）

### 論点 1：実行トポロジ（「Control Plane ＋ 外向き Pull Worker」論理 2 層分離、初期は単一プロセス同居起動）
- 親案の評価（賛成点・見落とし・破綻リスク）。
- **特に突くべき急所**：Control Plane と Worker が別マシン（例：常時起動の小サーバー vs Mac / 東京 GCP VM / クラウド Sandbox）に分かれた瞬間、**① `git worktree` や中間ファイル状態、② 修正ループで `resume` したい各 CLI のローカルセッション履歴（`~/.claude/projects/...` 等）、③ 数 MB〜数十 MB の Artifact（HTML モックや diff）** はどこに置かれ、Worker を跨いだときにどう引き継ぐのか（Sticky Worker 束縛にするのか、Git ref / bundle で受け渡すのか、それとも別のトポロジが優れるのか）？

### 論点 2：サブスク CLI ログイン維持 × サンドボックス隔離（親の銀の弾丸：「無権限 AI `claude --restricted` 等で推論・編集のみ ＋ 無認証・網遮断 `tool` 箱でコード実行 ＋ `srt` ベンダー別包囲」）
- **ここは最も厳しく検証せよ！**
- ① コーディングエージェント（`implement` ステップの Claude / Codex / `agy` / Devin）から Bash / テスト実行権限を剥奪（`--restricted` 等）して「編集だけ」に閉じ込めた場合、**エージェント自身の自律フィードバックループ（書いて→その場で型チェック/単体テストを叩いて→直す）が死に、パイプライン外側のループ往復が激増して実装品質と速度が崩壊しないか？**
- ② OS レベルの現実検証：macOS の Seatbelt（`sandbox-exec` / `@anthropic-ai/sandbox-runtime`）で包んだとき macOS Keychain（Mach IPC `com.apple.SecurityServer`）や各 CLI の OAuth トークン更新は本当に壊れないか？ Linux（Ubuntu 24.04 系 GCP VM）では AppArmor の非特権 userns 制限下で `bwrap` がどう動くか？
- ③ この矛盾（「実装 AI には高速にテスト・型チェックを叩かせたい」vs「悪意あるテスト/`postinstall` からサブスク OAuth トークン・GitHub 鍵・他ベンダー認証を抜かれたくない」）を本当に両立する**真の銀の弾丸**（例：AI 自身とテスト実行ランナーの分離 RPC / 読み取り専用テストデーモン / microVM / 認証プロキシ等、実在技術で成立する案）は何か？

### 論点 3：4 種 CLI（`claude` / `codex` / `agy` / `devin`）の統一駆動と構造化出力強制（親の銀の弾丸：「一時インプロセス MCP `submit_step_result` ツール同一ターン自己検証 ＋ ネイティブ `--json-schema` ＆ `jsonrepair` フォールバック」）＋ 有望 OSS
- ① 親が実機 `--help` で見つけたフラグ（`agy -p --json-schema --settings`、`claude -p --mcp-config --strict-mcp-config --json-schema`、`codex exec --output-schema -c`、`devin acp`）に**罠や競合**はないか？（例：`--json-schema` と MCP ツール呼び出しを同時に有効にしたときの挙動、`agy -p --settings` で一時 MCP サーバーを本当にセッション限定注入できるか、`devin acp` にセッション限定 MCP をどう渡すか、stdio MCP サーバー終了時のハング等）。
- ② 一時 MCP ツール方式 vs **ローカル Unix ソケット / HTTP を叩く 1 コマンド CLI（例：`fcktory-submit <json>` を Bash で呼ばせる方式）** vs ネイティブ `--json-schema` ＋ Schema-Aligned Parsing のどれが最も堅牢でシンプルか？
- ③ 親が見落としている **2026年12月時点の便利な実在 OSS**（CLI 統合ハーネス、ACP ツール、構造化出力バリデータ/パーサ等）はないか？（`npm view` や GitHub で実在確認すること）。

### 論点 4：Effect フル採用（`unstable` 解禁）＋ `@typeonce/effect-machine` 採用
- **必ず実パッケージの依存関係・API を一次確認せよ！**（`npm view effect version`、`npm view @typeonce/effect-machine version peerDependencies dependencies`、`npm view @effect/sql-sqlite-bun` 等）。
- **`effect` v4（`4.2.x` 系など）と `@typeonce/effect-machine@0.48.0` の間にバージョン互換性の壁（Effect v3 系依存 vs v4 系依存、`@effect/schema` vs `effect/Schema` の分裂など）が存在しないか？** もし存在するならどう解決・構成すべきか？
- `effect/workflow`・`effect/eventlog`・`@typeonce/effect-machine`・自前 `GraphIR` の責務境界をどう切れば「二重状態管理」にならず最も美しく噛み合うか？

### 論点 5：動的ノード展開（`map` / `fanOut`・入れ子サブパイプライン）の実装コストと設計陷阱
- 親の「エンジン側 +300〜450行（+10〜15%）で最初から入れてよい」という見積もりに**見落とし**はないか？（動的ノードのキャッシュキー、5 並列中 1 つだけ失敗して再実行する際の部分再開、並列ブランチが同時にイベントを吐くときの `seq` 順序とリプレイ決定性、型推論の破綻ポイントなど）。

### 論点 6：並列実行と `worktree` 問題（親案：`git worktree` ＋ CoW `cp -c` / `reflink` / `OverlayFS` ＋ Linux `bwrap --unshare-net` / Mac `portless`）＋ 他プロダクトの解決策
- **OS・ファイルシステム・パッケージマネージャの現実を突け！**
  - ① GCP 東京 VM（標準 Ubuntu ブートディスク＝**`ext4`**）では `cp --reflink` は非対応で失敗し、非特権 `OverlayFS` にも制約がある（Btrfs/XFS パーティションを切るのか、そもそも **Bun のグローバルキャッシュ＋ハードリンク `bun install --frozen-lockfile` は CoW 無しでも何秒なのか**、あるいは Jujutsu `jj` / `git clone --shared` が良いのか）？
  - ② Linux `bwrap --unshare-net` で完全オフライン＋独立 `lo` にすると、外部通信不要のテストや固定ポート `:3124` 問題は確かに消えるが、Playwright / ローカル DB / Unix ソケット等でハマる罠はないか？ Mac ローカル開発時のポート衝突の現実解は本当に `portless` か、それとも別の方法か？
  - ③ 他プロダクト（Conductor / Superset / Cursor / Dagger / Ona(旧Gitpod) / Codex Cloud / Claude Code `-w` 等）の実装からさらに盗むべき工夫はないか？

## 5. 出力手順
1. 詳細な批判レビュー＆改善提案全文（確認した一次情報の根拠つき）を指定の scratch ファイルに保存する。
2. スレッドの最終返答には **1,800 文字以内の鋭い要約（親案の誤り・見落とし → 各論点の修正結論）** を日本語で書く。
3. サブエージェントを残さず、`end_turn(needs: "nothing", archive: true)` で終了する。

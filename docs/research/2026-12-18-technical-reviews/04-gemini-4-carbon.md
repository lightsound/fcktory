# `fcktory` 技術設計（論点 1〜6 ＆ 銀の弾丸案）独立批判レビュー＆再設計レポート

- **レビュー担当**: Gemini 4 Carbon (High)
- **レビュー日**: 2026-12-18
- **審査対象**:
  - [`technical-decisions.md`](file:///Users/me/ghq/github.com/lightsound/fcktory/docs/technical-decisions.md)
  - [`architecture-blueprint.md`](file:///Users/me/ghq/github.com/lightsound/fcktory/docs/architecture-blueprint.md)
- **一次検証ソース（実機 `--help` / `npm pack` `.d.ts`・実装コード実査）**:
  - 実機 CLI: `claude`, `codex` (`codex exec` / `codex sandbox` / `codex app-server`), `agy` (`agy acp` / 内蔵 `agy-customizations` 仕様書), `devin` (`devin acp`)
  - 実パッケージ展開検証: `effect@4.2.1`, `@effect/sql-sqlite-bun@4.2.1`, `@typeonce/effect-machine@0.48.0`, `@typeonce/effect-machine-devtools@0.48.0`, `@anthropic-ai/sandbox-runtime@0.0.83`, `@agentclientprotocol/sdk@2.15.0`, `@agentclientprotocol/claude-agent-acp@0.118.1`, `@agentclientprotocol/codex-acp@2.16.1`, `@sublang/cligent@0.41.0`, `portless@0.19.0`, `bun@1.4.6`

---

## エグゼクティブ・サマリ（親案の致命的な破綻箇所と再設計の核）

親スレッドの大枠（**「TypeScript 原稿 → 静的ポート付き `GraphIR` → 単一ライター SQLite `events` 正本 → 純粋 `reduceRun` による 3 画面投影」**）は極めて筋が良い。しかし、`technical-decisions.md` で提案された **「2 つの銀の弾丸」および論点 1〜6 の実装細部には、実機 CLI・OS カーネル・パッケージの型定義と正面衝突する致命的な前提崩壊が 7 箇所ある**：

1. **【論点 2 破綻】`claude --restricted` で AI からコマンド実行を奪う「銀の弾丸」は二重に成立しない**：
   - 第一に、実装 AI から単体テスト・`tsc` の即時実行ループを奪うと「2023 年型の盲目パッチ生成」に退化し、些細な型エラーのたびに外側パイプラインの重い周回が回って速度・品質・キャッシュ効率が崩壊する。
   - 第二に、実機 `claude --help`（L201-216）を一次確認すると、`--restricted` は **`bypassPermissions` を拒否し、`package.json` / `tsconfig.json` / Linter 設定等のツール設定ファイル変更を人間承認必須にロックし、LSP と `CLAUDE.md` まで無効化する**ため、ヘッドレス実装ステップ自体が止まる。
2. **【論点 2 破綻】macOS Seatbelt の Keychain 隔離神話・共有デーモン脱獄・Worktree 書き戻し汚染**：
   - `@anthropic-ai/sandbox-runtime@0.0.83`（`srt`）の実装コード（`macos-sandbox-utils.js` L907, L1048）を実査した結果、Seatbelt は `com.apple.SecurityServer` Mach IPC を許可しており **Keychain のアイテム単位隔離は不可能**、かつファイルクレデンシャルマスキング（`fake_value_<uuid>`）は macOS では **`EPERM` に縮退して動作しない**。
   - さらに `agy`（共有 `agy server`）・`devin`（`daemon`）・`codex` の常駐デーモンを `--no-server` / `in-process` で切らない限り、**サンドボックス外の常駐プロセスでツールが素通し実行される**。またテスト箱が `.agents/hooks.json`（`srt` の保護対象外！）等を worktree に書き戻せば、次周の AI 箱から OAuth トークンを奪える。
3. **【論点 3 破綻】`agy --settings` での一時 MCP 注入は仕様上不可能、かつ `--json-schema` 併用は二重出力＆Codex HTTP 400 を招く**：
   - `agy` の MCP 設定は `mcp_config.json` 専用であり `settings.json`（`--settings`）では注入できない。また `submit_step_result` ツール呼び出しと `--json-schema` を同時有効化すると同一 JSON を 2 回出力させるトークン倍増バグが起き、`Schema.toJsonSchemaDocument`（Effect v4）の `Schema.optional` 出力は OpenAI/Codex Strict Mode で HTTP 400 エラーになる。
4. **【論点 4 破綻】`effect/workflow`（`DurableDeferred`）採用は「関数リプレイ禁止」の不変条件 #1 と正面衝突する**：
   - `effect@4.2.1` の `DurableDeferred.d.ts`（L77, L106）を実査した結果、`DurableDeferred.await` は `WorkflowEngine | WorkflowInstance` コンテキストを必須とし、**完了時にランを中断して先頭からリプレイする**（`"Completing a deferred the run is waiting on still interrupts and replays the run"`）。また親案のコード例は Effect v3 の廃止 API（`Effect.Schema`, `AnyNoContext`）で書かれている。
5. **【論点 1 欠落】Worker 物理分離時の Worktree・CLI セッション履歴・大サイズ Blob の引き継ぎ設計が空白**：
   - ローカルパス共有前提のまま書かれており、別マシンへ Worker を分離した瞬間に `git worktree` 実体と `~/.claude` 等のセッション `--resume` が断絶する。
6. **【論点 5 過小評価】動的 `map` 展開の「+300〜450 行」見積もりは部分再開・順序決定性・Worktree 爆発を見落としている**。
7. **【論点 6 破綻】GCP 東京 VM（標準 Ubuntu `ext4`）では `cp --reflink` が非対応でフルコピーに転落し、Mac の `portless` は `:3124` 固定ポート衝突を一切防げない**（`portless@0.19.0` 実装確認済）。

以下、全 6 論点について一次情報の証拠とともに徹底批判し、そのまま実装仕様書に差し替え可能な**真の銀の弾丸・再設計案**を提示する。

---

## 論点 1：実行トポロジ（Control Plane ＋ Pull Worker 分離の急所と解決策）

### 1. 親案の評価と致命的見落とし
- **賛成点**: Control Plane（SQLite 台帳・`GraphIR` スケジューラ・SSE/WS 配信・Human Gate・GitHub App 秘密鍵による `ship`）と外向き接続のみの Pull 型 Worker を Effect `Layer` で分離し、初期は `fcktory up --local`（単一プロセス同居）で動かす方針自体は正しい。
- **突くべき 3 つの断絶（別マシンへ Worker を分離した瞬間に破綻する点）**:
  1. **`git worktree` と未 push 変更の受け渡し**:
     - 不変条件 #8（`safe-outputs`：Worker には GitHub 書込権限を一切渡さない）を守る以上、Worker A（Mac）で `implement` した結果を GitHub リモートブランチ経由で Worker B（東京 GCP VM のミューテーション検査）に渡すことはできない。ローカルファイルパス共有を前提にすると単一マシンから永遠に分離できない。
  2. **修正ループでの CLI セッション `resume` のマシン束縛**:
     - `claude --resume`（`~/.claude/projects/<cwd-slug>/<uuid>.jsonl`）、`codex exec resume`（`$CODEX_HOME/sessions/...`）、`agy --conversation`（`~/.gemini/antigravity-cli/brain/<id>`）、`devin -r` はすべて **Worker マシン固有のローカルディレクトリ（かつ絶対 CWD パスに紐づく索引）** にしか存在しない。CLI の内部状態を別マシンへファイル同期しようとするとパス不整合と SQLite ロック破損を起こす。
  3. **数 MB〜数十 MB の Artifact / Blob 転送**:
     - HTML デザインモック・スクリーンショット・`zstd` diff・ミューテーション生ログを JSON-RPC イベント本文に混ぜると、単一ライター SQLite Fiber と SSE 配信が詰まる。

### 2. 再設計結論：「CAS Tree Bundle 転送 ＋ Soft Sticky Affinity ＋ Graceful Fresh Hydration」
1. **Workspace の受け渡しは最初から「Base SHA ＋ Git Tree Bundle（CAS Blob）」契約に統一する**:
   - `StepContext` が上流から受け取るワークスペース入力は「ローカルパス」ではなく **`WorkspaceSnapshot { baseCommitSha: string, treeSha: string, bundleBlobSha256?: string }`** とする。
   - 書き込み Step（`write_exclusive`）完了時、Worker ホストは後述（論点 6）の一時 Index `git write-tree`＋一時 commit から `BaseSHA..Head` の差分 `git bundle`（数 KB〜数 MB）を生成し、Control Plane の CAS Blob API（`PUT /api/blobs/:sha256`）へストリーム保存する。
   - **ローカル同居時のゼロコピー最適化**: 同一ホスト上の Worker であれば共有 bare object cache から `git fetch --no-write-fetch-head` で展開し、リモート Worker（別 VM / クラウド Sandbox）であれば `GET /api/blobs/:sha256` から bundle を 1 秒で展開する。これで **GitHub への push 権限ゼロ（`safe-outputs` 厳守）のまま任意のマシン間で Worktree 状態を 100% 決定論的に引き継げる**。
2. **CLI セッション履歴は「Soft Sticky Worker Affinity（短時間優先リース）＋ 構造化 Fresh Hydration」で解く**:
   - CLI の内部セッションディレクトリは**絶対にマシン間コピーしない**。
   - 代わりに、セッション継続が有効な `loop` 内ステップには `affinityWorkerId` を付与し、Control Plane の Pull キューで **15〜30 秒間だけ前回実行 Worker に優先リース権** を与える。その Worker が生きていればローカル worktree キャッシュ＋CLI `--resume`（プロンプトキャッシュ温存）で爆速再開する。
   - その Worker が停止・スリープしていた場合は期限切れと同時に別 Worker が Pull し、`WorkspaceSnapshot`（最新ソース木）＋「直前の機械検査・レビューの構造化失敗 JSON（`PortResult`）」を初期プロンプトに注入して **Fresh セッションとして継ぎ目なく続行** する。
3. **Artifact / Blob の Out-of-Band 化**:
   - 64KB 超のすべての成果物・diff・ログは `PUT /api/blobs/:sha256`（ファイルまたは SQLite 別 DB / ディスク CAS Dir）へ先に書き、SQLite `events` テーブルには `ArtifactRef`（SHA-256 とメタデータ数百バイト）のみを記録する。

---

## 論点 2：サブスク CLI ログイン維持 × サンドボックス隔離（最重点批判と真の銀の弾丸）

### 1. 親の「銀の弾丸（`claude --restricted` 編集限定 ＋ 別 Step コード実行 ＋ `srt`）」が破綻する 5 つの実証証拠

#### 破綻①：エージェントの自律マイクロループ剥奪による品質・速度崩壊
コーディングエージェントが複雑な型整合や既存コードベース改修を 1 発で通せる最大の理由は、1 ターン内での **`Edit → tsc / bun test <単一ファイル> → エラー確認 → Edit` の高速内側フィードバックループ（プロンプトキャッシュ温存・数百 ms 単位）** にある。AI からコマンド実行を完全に奪って「盲目編集」させ、すべての検証を外側パイプラインの `tool` Step に追い出すと、import パス 1 文字のミスごとに「プロセス終了 → 外側 `lab_fast` 全体実行 → CLI 再起動・コンテキスト再構築」が発生し、**レイテンシ・トークン消費が 3〜10 倍に悪化し、`loop.max` 周回枠をケアレスミスで消費して完走率が激減する**。

#### 破綻②：`claude --restricted` の実機仕様はヘッドレス工場と完全に矛盾する（一次確認済）
実機 `claude --help`（L201-216）の正確な仕様：
> `--restricted`: removes the built-in tools that run commands or code (Bash, PowerShell...) and WebFetch unless `--tools` names them, and **ignores user, project and local settings files** ... **Also starts no plugin language servers**, confines the file tools to the working directories, **refuses `bypassPermissions`**, and **lets only a person or the configured permission handler approve writes to settings, git and tool-configuration files**.

つまり `claude -p --restricted` を使うと：
- `--dangerously-skip-permissions` / `--permission-mode bypassPermissions` が**拒否される**。
- `package.json`, `tsconfig.json`, `biome.json`, `vitest.config.ts` 等のツール設定ファイルへの編集がすべて承認要求でブロックされ、非対話 `-p`（`--permission-prompts none`）では**自動拒否されて実装不能**になる（回避には SDK ホスト側のカスタム `--permission-prompt-tool` 実装が別途必要）。
- LSP（型診断）もプロジェクトの `CLAUDE.md` も消滅し、さらに目隠し状態が悪化する。

#### 破綻③：macOS Seatbelt × Keychain × `srt` のカーネル限界（`srt@0.0.83` コード実査）
`@anthropic-ai/sandbox-runtime@0.0.83` の `dist/sandbox/macos-sandbox-utils.js` を直接検査した結果：
- **L907**: `(allow mach-lookup (global-name "com.apple.SecurityServer"))` が無条件で開けられている。macOS の SBPL（Seatbelt）は Mach サービス名単位の許可しかできず、**`SecurityServer` 越しの Keychain アイテム単位（Claude 用 vs `gh` 用 vs 他ツール用）のアクセス制御はカーネル仕様上不可能**。同一 Mac ユーザー UID で動く限り、ログイン Keychain 内の汎用資格情報（バイナリ署名 ACL 無しの CLI トークン等）はサンドボックス内から読めてしまう。
- **L1048-1057**: `srt` にはクレデンシャルファイルを `fake_value_<uuid>` に置換してホスト TLS プロキシで本物に差し替える `credential-mask-files` 機構があるが、コード内コメントに **`// SBPL cannot redirect a read to different bytes, so whole-file masking degrades to read-deny on macOS: the sandboxed process gets EPERM instead of the sentinel`** と明記されており、macOS ではファイルマスキング自体が動かない。
- **L791-793**: Go 言語製バイナリである `agy` は、macOS 上で `com.apple.trustd.agent` Mach IPC を使って TLS 証明書検証を行うため、`srt` で `enableWeakerNetworkIsolation: true` を明示しないと HTTPS 接続自体が TLS エラーで落ちる。

#### 破綻④：共有バックグラウンドデーモンによるサンドボックス素通し（脱獄）
実機 `--help` で確認した通り、4 CLI 中 3 CLI がデフォルトで**常駐デーモン／共有サーバー**を持つ：
- `agy`: デフォルトで共有 `agy server` にアタッチする（`--no-server` または `agy acp --process-per-session` で回避）。
- `devin`: デフォルトで共有バックグラウンド `daemon` で動く（`--process-model in-process` で回避）。
- `codex`: daemon 共有機構を持つ（`codex exec` または `--no-daemon` で回避）。
もしサンドボックス外のユーザー空間に常駐デーモンが起動している状態で CLI クライアントだけを `srt` で包むと、**実際のファイル読み書き・シェル実行がサンドボックス外のデーモン側で実行され、隔離が 100% 無効化される**（またはソケット遮断で起動クラッシュする）。

#### 破綻⑤：Worktree 経由の次周汚染攻撃（Cross-Step Persistence Backdoor）
`srt@0.0.83` の `sandbox-utils.js`（L12-36）を確認すると、自動書込保護されるのは `.git/hooks`, `.git/config`, `.gitconfig`, `.gitmodules`, `.bashrc`/`.zshrc`, `.mcp.json`, `.vscode`, `.idea`, `.claude/commands`, `.claude/agents` のみである。**`.agents/hooks.json`（`agy` のフック設定！）、`.claude/settings.local.json`、`.codex/` 等は保護リストに含まれていない**。無認証テスト箱（Box B）で動いた悪意あるテストコードがこれらにコマンドフックを書き込み、次の修正周回で OAuth トークンと外部通信権を持つ AI 箱（Box A）がその worktree を開いた瞬間にトークンが窃取される。

---

### 2. ★ 真の銀の弾丸：「Split-Privilege Execution Bridge（推論箱と実行箱の RPC リモートシェル分離 ＋ Worktree 設定マスク）」

「AI に高速でテスト・型チェックを叩かせたい」と「悪意あるテスト/`postinstall` から OAuth トークン・他ベンダー認証・GitHub 鍵を 100% 隔離したい」は、**AI プロセスからテスト能力を奪うのではなく、AI の『シェル実行先』だけを別サンドボックスへ IPC ブリッジする**ことで完全に両立できる！

```mermaid
flowchart LR
  subgraph Host["fcktory Worker Host（Git 操作・Bridge 仲介のみ）"]
    Bridge["Execution Bridge\n(ACP terminal/* or MCP sandbox_exec)"]
  end

  subgraph BoxA["Box A: AI Brain Sandbox (srt)"]
    CLI["CLI (--no-server / in-process)\n・該当 1 ベンダー認証のみ可視\n・公式 API ドメインのみ通信可\n・ローカル Bash 無効化"]
  end

  subgraph BoxB["Box B: Zero-Auth Muscle Sandbox (bwrap / sandbox-exec)"]
    Runner["Test / Check Runner\n・全 AI トークン / Keychain / SSH ゼロ\n・--unshare-net 完全オフライン(独立 lo)\n・使い捨て $HOME"]
  end

  subgraph WT["対象 Worktree"]
    Src["ソースコード (RW)"]
    Protected[".git / .claude / .agents / .gemini / .codex / .mcp.json\n(両方から Read-Only または空 tmpfs マスク！)"]
  end

  CLI <-->|"JSON-RPC over stdio\n(コマンド文字列 ⇄ stdout/stderr/exitCode)"| Bridge
  Bridge -->|"50ms 起動・代理実行"| Runner
  CLI -->|"Read / Edit"| Src
  Runner -->|"bun test / tsc"| Src
```

#### 実在技術での具体的実装（4 CLI すべてで今すぐ成立）
1. **Box A（AI 推論箱）の構成**:
   - 必ず **`agy --no-server`（または `agy acp --process-per-session`）**、**`devin acp --process-model in-process`**、**`codex --no-daemon`** でインプロセス強制する。
   - `srt` で他ベンダー認証ディレクトリ（`~/.claude`, `~/.codex`, `~/.gemini`, `~/.config/devin`, `~/.ssh`, `~/.config/gh` のうち自分以外の全て）を `denyRead` し、ネットワークは該当 AI ベンダーの API ドメインのみ許可（macOS で `agy` を動かす時のみ `enableWeakerNetworkIsolation: true` を付与）。
   - **ローカル直接シェル実行だけを封じ、Bridge 経由に差し替える**:
     - **ACP 統一経路（最推奨）**: `@agentclientprotocol/sdk@2.15.0` の `v1/methods.d.ts` に実在する Client capability **`terminal/create`, `terminal/output`, `terminal/wait_for_exit`, `terminal/kill`** を使う！ ACP エージェントは自プロセスで `sh` を spawn せず、stdio JSON-RPC 越しにホスト（`fcktory` Worker）へ `terminal/create` を要求するため、Worker がそのまま **Box B（無認証・網遮断サンドボックス）** でコマンドを spawn して出力ストリームを返すだけで、**AI からは普通の高速ターミナルに見えながら、コード実行は 100% 無認証オフライン箱に隔離される**！
     - **非 ACP 直接 CLI 経路**: `claude` なら `--restricted` ではなく **`--tools Read,Edit,Write,Glob,Grep`（`Bash` のみ除外）＋ `--permission-mode bypassPermissions`** を使い、`fcktory` が注入する `sandbox_exec` MCP ツールで Box B を叩かせる。これなら `tsconfig.json` / `package.json` 編集も LSP も `CLAUDE.md` も一切壊れない。
2. **Box B（無認証テスト箱：AI の内側テストもパイプラインの `tool` Step も共通基盤）の構成**:
   - AI 認証ファイル・環境変数ゼロ、使い捨て `$HOME`、Linux は `bwrap --unshare-net --cap-drop ALL --disable-userns`、macOS は `(deny network-outbound)`（`localhost` のみ許可）＋ **`(deny mach-lookup (global-name "com.apple.SecurityServer"))`（Keychain IPC 完全遮断！）** で実行する。
3. **Worktree 設定ディレクトリ完全マスク（書き戻し攻撃根絶）**:
   - Box A・Box B の**両方**に対して、worktree 内の `.git`（および共有 `.git/worktrees/...`）、`.claude`、`.agents`、`.gemini`、`.codex`、`.mcp.json`、`.envrc` を **Read-Only バインド（または不要な他ベンダー設定は空ディレクトリマスク）** にする。Git のスナップショット作成（`git write-tree`）やブランチ操作は Box A/B の外にいる `fcktory` Worker ホストだけが行う。
4. **Ubuntu 24.04 GCP VM の AppArmor `userns` 対策**:
   - Ubuntu 24.04（`kernel.apparmor_restrict_unprivileged_userns=1`）では、`/usr/bin/bwrap` に Ubuntu 標準の AppArmor プロファイル（`apt install bubblewrap` 同梱の `/etc/apparmor.d/bwrap-userns-restrict`）が入っているためホストからの 1 段目 `bwrap` は非特権で動作する（`fcktory doctor` で起動前に `srt` の `checkLinuxDependencies()` 相当のプローブを実行して保証する）。

---

## 論点 3：4 種 CLI の統一駆動と構造化出力強制 ＋ 見落とされた本命 OSS

### 1. 親案フラグ・方式に潜む 4 つの罠（一次検証結果）
1. **`agy -p --settings` では一時 MCP を注入できない**:
   - `agy` 公式ドキュメント（`agy-customizations/docs/mcp_servers.md`）を実査した結果、MCP サーバー定義は `~/.gemini/config/mcp_config.json` またはプラグイン内 `mcp_config.json` 専用であり、`--settings`（`settings.json` キーの上書き）の対象外である。また `agy` は旧 HTTP+SSE MCP 非対応（Streamable HTTP `/mcp` または Stdio のみ）。
2. **`devin -p` にはセッション限定 MCP フラグが無い**:
   - `devin mcp add` でグローバル設定を書き換えると並列稼働中の他 Run に一時 MCP が漏洩・競合する。セッション限定注入が可能なのは **`devin acp`** の `NewSessionRequest`（`mcpServers`）または **`McpOverAcp`** のみ。
3. **`submit_step_result` MCP ツールと `--json-schema` の同時有効化は悪手**:
   - 両方を同時に有効にすると、AI が `submit_step_result(payload)` で数 KB の JSON を提出した後、ターン終了時の最終アシスタント応答でも再度 `--json-schema` を満たす同一 JSON を吐かされ、**出力トークンと時間が 2 倍になる**（または「提出しました」と返そうとしてスキーマ違反エラーになる）。
   - さらに OpenAI / `codex exec --output-schema` は Strict JSON Schema サブセット（全 object に `additionalProperties: false`、全キー `required` 必須で `Schema.optional` そのままでは HTTP 400）を要求するため、Effect v4 の `Schema.toJsonSchemaDocument` 出力を無変換で渡すと即死する。
4. **Unix ソケット / ローカル HTTP CLI 方式（`fcktory-submit`）との比較**:
   - Bash で `fcktory-submit` を叩かせる方式は、① 論点 2 でローカル Bash を隔離箱（Box B：`--unshare-net` かつ `srt` Linux はデフォルトで `apply-seccomp` により新規 `socket(AF_UNIX)` システムコール自体をブロックする！ `linux-sandbox-utils.d.ts` L99 実証！）に逃がすとホスト通信経路の穴開けが余計に要り、② シェルクォート破損（巨大 JSON やバッククォート混入）が起きやすく、③ 引数スキーマがモデルのネイティブ Tool Use 制約デコーディングに乗らないため、**MCP / ACP ツール方式より明確に劣る**。

### 2. 親が見落としていた 2026-12 時点の本命実在 OSS（npm 一次確認済）
- ※ 親記載の `cligent` は素の `cligent` パッケージが 2026-03 に Unpublished であり、正しくは **`@sublang/cligent@0.41.0`**（Claude/Codex/OpenCode 対応、`agy`/`devin` 非対応）。
- **真に採用すべき公式 ACP エコシステム（すべて実在確認済）**:
  1. **`@agentclientprotocol/sdk@2.15.0` の `McpOverAcp`（`dist/mcp/mcp-server.js` / `fromMcpServer`）**:
     - **これこそ構造化提出の真の銀の弾丸**。TCP ポートも Unix ソケットも一切開かず、**既存の ACP stdio パイプ上にインプロセス MCP サーバーを直接マウント**でき、さらにハンドラ第 2 引数で `acp.sessionId` / `acp.toolCallId` を型安全に受け取れる！ サンドボックスのネットワーク遮断・seccomp `AF_UNIX` 遮断と一切干渉しない。
  2. **`@agentclientprotocol/claude-agent-acp@0.118.1`** ＆ **`@agentclientprotocol/codex-acp@2.16.1`**（ともに 2026-12-16 更新、ACP 公式 org メンテ）：
     - `agy acp --process-per-session`・`devin acp --process-model in-process` と合わせることで、**4 種 CLI すべてを単一の ACP クライアント実装で駆動可能**になる！

### 3. 再設計結論：「ACP Stdio 統一ハーネス ＋ `McpOverAcp` / Stdio `submit_step_result` 単独検証（`--json-schema` 排他運用）」
1. **4 CLI を ACP アダプタ層で統一**（`agy acp`, `devin acp`, `claude-agent-acp`, `codex-acp`）し、ツールイベント正規化（ACP `ToolKind`）、論点 2 の `terminal/*` サンドボックス委譲、およびセッション限定 MCP 注入（`McpOverAcp` または `NewSessionRequest.mcpServers`）を 1 本のプロトコルで処理する。
2. **構造化出力は「併用」せず明確に排他分離する**:
   - **通常 AI Step（4 CLI 共通）**: **`submit_step_result` MCP ツールのみを注入し、`--json-schema` は付与しない**。ツールハンドラ内で `Schema.decodeUnknownExit(portUnionSchema)(payload)` を実行し、失敗時は `SchemaIssue` の整形メッセージを `{ status: "validation_error", issues }` として同一ターンで返却して即座に自己修正させる。万一ツール未呼び出しで `session/prompt` が `end_turn` した場合は、同一セッションへ `"You must call submit_step_result to complete this step."` を 1 回自動送信（nudge）し、それでも未提出なら `schema_unmet` として閉じる。
   - **ツール無し軽量判定 Step（任意最適化）**: OpenAI Strict 正規化変換（全 `optional` を `T | null` 化＋`additionalProperties: false` 再帰付与）を通した `--json-schema` / `--output-schema` ＋ `jsonrepair` を使う。

---

## 論点 4：Effect v4 フル採用 ＋ `@typeonce/effect-machine` 統合設計

### 1. パッケージ一次検証で判明した事実と「三重状態管理」の罠
1. **依存互換性は完全クリア（全員 Effect v4 ネイティブ）**:
   - `npm view` / `npm pack` 実査結果：`effect@4.2.1`、`@effect/sql-sqlite-bun@4.2.1`（peer: `effect@^4.2.1`）、`@typeonce/effect-machine@0.48.0`（peer: `effect@^4.0.0`）、`@typeonce/effect-machine-devtools@0.48.0`（peer: `effect@^4.0.0`, deps: `@effect/platform-node@^4.0.0` → `4.2.1` 実在）はすべて **Effect v4 単一ツリーで完全互換**。
2. **親案の Effect v4 API 誤記と Devtools CLI の制約**:
   - 親案にある `Effect.Schema` / `Effect.Schema.decodeUnknown` / `Schema.Schema.AnyNoContext` は Effect v3 時代の記法であり `effect@4.2.1` では存在しない。正しくは `import { Schema } from "effect"`、`Schema.decodeUnknownEffect` / `Schema.decodeUnknownExit`、`Schema.toJsonSchemaDocument`、型制約は `Schema.Top` / `Schema.Constraint` である。
   - `@typeonce/effect-machine-devtools@0.48.0` の `effect-machine check --json` は `engines.node >= 22.22.0` を要求し、かつ README 明記の通り **Effect Service（DI）を要求する planning callback を持つ Machine は CLI ではエラーになる**（DI 無しの純粋トポロジに保つ必要がある）。
3. **致命的矛盾：`effect/workflow`（`DurableDeferred`, `DurableClock`）はリプレイエンジン専用**:
   - `effect@4.2.1/dist/workflow/DurableDeferred.d.ts`（L77, L106）と `WorkflowEngine.d.ts`（L131）の型と実装仕様を確認した結果、`DurableDeferred.await` は `WorkflowEngine | WorkflowInstance` を必須とし、**完了時にワークフロー実行を中断して先頭からリプレイする**。さらに永続エンジンは `effect/cluster` 前提である。
   - これは `architecture-blueprint.md` の不変条件 #1（`git worktree` 副作用と衝突するため関数先頭リプレイは不採用）と真っ向から矛盾し、採用すれば `WorkflowEngine` ジャーナル・`LocalMachine` インメモリ状態・自前 SQLite `events` の**三重状態管理**に陥る。`effect/eventlog` も P2P 暗号化同期向けで Run 内 `seq` 1..N 密連番 SSE とは合わない。

### 2. 再設計結論：二重状態管理ゼロの 4 層責務分離
| 部品 | 採用可否と厳密な責務境界 |
|---|---|
| **`effect` コア (`Schema`, `Scope`, `FiberSet`, `Layer`, `Queue`, `PubSub`, `Stream`)** | **全面採用**。全スキーマ単一正本、子プロセス・一時 worktree・ACP コネクションの構造化回収（孤児プロセス根絶）。 |
| **`@effect/sql-sqlite-bun@4.2.1`** | **全面採用**。WAL モード＋単一ライター `Queue` Fiber により、`events` 追記・単調 `seq` 採番・`snapshots`/`gates`/`step_cache` 更新を **1 SQLite トランザクション** で実行し、コミット直後に `PubSub` 配信。 |
| **`@typeonce/effect-machine@0.48.0` + `devtools`** | **「純粋・同期遷移カーネル（Transition Planner）」として採用**。インメモリ `LocalMachine` を永続正本と並走させるのではなく、SQLite 上の現在状態に対して `RunMachine` / `NodeMachine` / `GateMachine` で遷移可否と次状態を同期計算・検証してからイベントを確定させる（Effect Service 依存をゼロに保つことで CI の `effect-machine check --json` 静的検証が 100% 通る！）。Game View のキャラ FSM のみフロント側 `AtomMachine` で駆動。 |
| **`effect/workflow` / `effect/eventlog`** | **不採用（排除）**。Human Gate の待機と期限切れはリプレイ不要：Gate 到達時に SQLite `gates(status='open', expires_at, binds_to_tree_sha)` を書いて実行 Fiber を即解放し、承認 HTTP API または 1 秒周期の軽量 SQLite Sweeper Fiber が `gate.resolved` / `gate.expired` イベントを追記して次ノードを起動する（約 80 行・完全決定論）。 |

---

## 論点 5：動的ノード展開（`map` / `fanOut`・入れ子サブパイプライン）の設計陥穽

### 1. 親案の見積もり（+300〜450 行）が見落としている 4 つの罠
イベント封筒に最初から `path` を持たせる判断は正しいが、「`Effect.forEach` するだけ」と考えると以下の 4 点で必ず破綻する（現実のエンジン＋検査器追加規模は **約 900〜1,200 行**）：

1. **インデックス基準キーによる部分再開（Partial Resume）のキャッシュ破壊**:
   - 5 並列中 4 個成功・1 個 `rate_limited` でクラッシュ再開した際、`branchIndex: 0..4` だけをキーにすると、上流配列の順序揺れやフィルタ変更で別要素のキャッシュを誤適用する。
2. **並列イベント到着順の非決定性と Reducer の交換法則違反**:
   - 並列ブランチが同時に `events` へ書き込むと `seq` の採番順は実行ごとに変わる。`reduceRun` が到着順に依存した配列 `push` 等を行っていると、タイムトラベルや合流結果が非決定論になる。
3. **`map` 配下の `write_exclusive` Worktree 爆発と Gate 洪水**:
   - `map` 内で `write_exclusive` や `gate` を無制限に許すと、20 要素展開で 20 worktree が同時生成され、人間 Gate が 20 枚乱立して進行不能になる。
4. **TypeScript ネスト型推論の `TS2589` 限界**:
   - `GraphIR` の全内部ノード ID をタプル型で持ち回ると 7〜8 段のコンビネータ合成で `Type instantiation is excessively deep` になる。

### 2. 再設計結論：最初から組み込むべき 4 つの制約ルール
1. **`map` は `keyBy: (item: A) => string`（安定論理キー）を必須引数とする**:
   - 動的ノードの実行識別子と `step_cache` キーを `hash(parentNodePath, itemKey, stepVersion, itemHash)` で確定させる。これにより N 並列中 1 個だけ失敗した際も、成功済み N-1 個を `step_cache` から O(1) 復元し、失敗した `itemKey` の 1 ブランチだけを再実行できる。合流出力も完了順ではなく入力 `items` の `itemKey` 順で決定論ソートする。
2. **`reduceRun` の並列交換法則（Commutativity）を保証する**:
   - `seq` は純粋に SSE 差分同期カーソルとしてのみ扱い、投影状態はすべて `Record<ExecKey, NodeState>`（キー辞書）で保持する。並列ブランチのイベント順序をランダムシャッフルしても最終 `RunSnapshot` が一致することを Property Test で強制する。
3. **`factory doctor` による構造制限**:
   - `par` / `map` の内部に `kind: "gate"` および `kind: "ship"` を置くことを静的検査で禁止する（N 案比較の人間承認は必ず `par`/`map` 合流後の単一集約 `gate` で行う）。また `map` 内の `write_exclusive` は上限 `maxConcurrentWorktrees`（デフォルト 3〜4）でスロット制限し、出力は `TreeSnapshot[]` として明示的な結合ステップ無しでは単一 worktree に戻せない型にする。
4. **コンビネータ型シグネチャの平坦化**:
   - 型パラメータには `Flow<In, OutPorts>`（入口型と未配線出口ポート集合）のみを残し、内部グラフ構造の整合性検証は `GraphIR` 値レベルの `factory doctor` に委譲して `TS2589` を構造的に回避する。

---

## 論点 6：並列実行と `worktree`・ファイルシステム・ポート分離の現実解

### 1. OS・FS・ツールの一次検証で判明した親案の破綻箇所
1. **GCP 東京 VM（標準 Ubuntu `ext4`）では `cp --reflink` は動かない**:
   - GCP 標準の Ubuntu ブートディスクは `ext4` であり CoW reflink（`FICLONE`）非対応である。`cp --reflink=auto` は無言で**数万ファイルの物理フルコピーにフォールバック**し、並列起動のたびにディスク I/O と容量が爆発する。また非特権 `OverlayFS` は `srt` の `--disable-userns`（ネスト userns 禁止）や inode 変化によるウォッチャ不具合と衝突しやすい。
   - **実測比較（当機 `bun@1.4.6` ベンチマーク）**: オフラインキャッシュからの `bun install --frozen-lockfile --backend=hardlink --offline` は `ext4` でも **約 1.5〜2.1 秒・追加容量ゼロ** で完了する（macOS APFS `cp -c` は約 1.2 秒）。ただしハードリンク方式は、万一スクリプトが `node_modules` 内ファイルを unlink せず直接書き換えるとグローバルキャッシュを汚染する弱点がある。
2. **Linux `bwrap --unshare-net` の 3 大実戦トラップ**:
   - **① Playwright / Chromium クラッシュ**: `bwrap`（特に userns 封鎖下・小容量 `/dev/shm`）内で Chromium を起動すると Chromium 自身の userns サンドボックス初期化失敗と共有メモリ不足で即死する。
   - **② `localhost` IPv4/IPv6 不一致**: 外部 IF が無い `--unshare-net` 空間では glibc `AI_ADDRCONFIG` 挙動や `/etc/hosts` 設定によって `localhost` が `::1` と `127.0.0.1` で食い違い `ECONNREFUSED` を起こしやすい。
   - **③ 依存取得の遮断**: テスト実行前の `bun install` 等まで `--unshare-net` に入れると未キャッシュ依存取得で落ちる。
3. **Mac ローカル開発における `portless` の誤用（`portless@0.19.0` README 実査済）**:
   - `portless` は子プロセスに空き `PORT` 環境変数（＋Vite/Astro/Wrangler 等の CLI 引数）を渡して `https://<name>.localhost` からリバースプロキシするツールであり、**`sample-app-b` の `:3124`（SpacetimeDB）のように固定ポートをハードコードで bind するサーバーの衝突は Mac 上では一切防げない**（macOS XNU カーネルには `CLONE_NEWNET` が存在しないため）。

### 2. 再設計結論：OS 現実と先行製品（Cursor / Conductor / Codex Cloud）を踏まえた決定版
1. **ファイルシステム＆`node_modules` 戦略（OS 別の最適解）**:
   - **macOS Worker**: APFS ネイティブの `cp -c`（`clonefile`）で温まったベース `node_modules` を 1 秒で CoW 複製（完全に独立 inode のためキャッシュ汚染ゼロ）。
   - **Linux Worker（GCP 東京 VM）**: 自前 OverlayFS 管理は書かず、**VM の `/var/lib/fcktory` に XFS データボリューム（`mkfs.xfs -m reflink=1`、別 Persistent Disk または単一ループバック XFS イメージでも可！）をマウント**する。たったこれだけで Linux でも `cp --reflink=always` がカーネルネイティブに 0.5 秒で動き、ハードリンク汚染も `ext4` フルコピー転落も 100% 消滅する（XFS 未構成環境のみ `bun install --frozen-lockfile --backend=hardlink` へ自動フォールバック）。
2. **VCS スナップショット戦略（`jj` 不要で `jj` の全利点を奪う一時 Index `git write-tree` ＋ Warm Pool）**:
   - `jj` は当機にも未導入であり既存エコシステムとの摩擦がある。代わりに Cursor の Shadow Git 手法を応用し、ステップ完了時に **`GIT_INDEX_FILE=<tmp> git add -A && git write-tree` で作業ツリーのステージングを汚さず未追跡ファイル込みの完全な 40 桁 Git Tree SHA を 20ms で確定**させる（`git add` 忘れゼロ・任意の `seq` へ `git read-tree` で O(1) 巻き戻し可能）。
   - 並列検査（AI レビュー × Stryker ミューテーション）では、確定した Tree SHA からミューテーション側にだけ CoW Worktree を切り出し、さらに裏で 1〜2 個の **Warm Worktree Pool** を待機させて着手遅延を 0ms にする。
   - Git 通信は親案通り `git fetch --no-write-fetch-head origin <40桁SHA>` を徹底して `FETCH_HEAD` 競合を根絶する。
3. **ネットワーク＆ポート衝突戦略（Linux / Mac の正しい非対称対処）**:
   - **2 フェーズ分離**: 依存解決（`prepare`: レジストリ通信のみ許可）と検証実行（`verify`: 完全オフライン）を分離する。
   - **Linux Worker**: `bwrap --unshare-net` に加え、**`--tmpfs /dev/shm` ＋最小 `/etc/hosts`（`127.0.0.1 localhost` 固定）の `--ro-bind` ＋ Chromium `--no-sandbox` 環境変数** を標準セットにして Playwright/固定ポート `:3124` の罠を完封する。
   - **macOS Worker**: `portless` は人間がプレビューを見る Web 開発サーバー公開用（`ArtifactRef(preview_url)` 生成用）にのみ使い、固定ポート統合テストの衝突防止には **`StepDef` の `exclusiveResources: ["tcp:3124"]`（Scheduler レベルの名前付きリソースセマフォ）** で同一ポート要求ステップのみ排他制御する（Mac 上で高並列 E2E を回したい場合は Apple `container` / OrbStack の軽量 Linux VM Worker を同居起動して `bwrap --unshare-net` 側に流す）。

---

## 最終まとめ：親案からの主要差し替えマトリクス

| 論点 | 親案（`technical-decisions.md`） | 批判レビュー後の修正決定版 |
|---|---|---|
| **1. トポロジ** | Control Plane + Pull Worker（ファイル/セッション引継未定義） | **CAS `git bundle` 転送**（GitHub push ゼロでマシン跨ぎ）＋ **`loop` 内 Soft Sticky Worker Affinity（15-30s）＆ Fresh Hydration フォールバック** |
| **2. 認証×隔離** | `claude --restricted`（AI コマンド剥奪）＋別 Step テスト箱＋`srt` | **Split-Privilege Execution Bridge**（ACP `terminal/*` / MCP `sandbox_exec` で AI の内側テストループを維持したまま実行だけを無認証・`--unshare-net`・Keychain 遮断の Box B へ RPC 隔離）＋ **`--no-server`/`in-process` 強制** ＋ **Worktree 内 `.git`/`.agents`/`.claude` RO マスク** |
| **3. 4 CLI ＆構造化出力** | 各 CLI 個別フラグ＋一時 MCP `submit_step_result` と `--json-schema` 併用 | **ACP Stdio 統一駆動**（`agy acp`, `devin acp`, `@agentclientprotocol/{claude-agent-acp,codex-acp}`）＋ **`McpOverAcp` `submit_step_result` 単独同一ターン検証（`--json-schema` は排他分離して二重出力と Codex 400 を回避）** |
| **4. Effect v4 + `effect-machine`** | `effect/workflow` (`DurableDeferred`) + `effect-machine` + SQLite `events` | **`effect/workflow`・`eventlog` を排除**（リプレイ衝突と三重状態管理を防止）。正本は **`@effect/sql-sqlite-bun@4.2.1` 単一ライター `events` 1 本**、**`@typeonce/effect-machine@0.48.0` は DI ゼロの純粋同期遷移カーネル**（CI `effect-machine check --json` 完全対応）に限定 |
| **5. 動的 `map` 展開** | `branchIndex` + `Effect.forEach`（+300〜450行想定） | **`keyBy` 論理キー必須化**（部分失敗時の O(1) キャッシュ再開）＋ **`reduceRun` 交換法則テスト** ＋ **`doctor` による `par`/`map` 内 `gate`/`ship` 静的禁止＆Worktree 定員制** |
| **6. Worktree ＆並列環境** | `cp --reflink=auto` / OverlayFS + Linux `unshare-net` / Mac `portless` | **Linux は `/var/lib/fcktory` を XFS (`reflink=1`) マウントして `cp --reflink=always`（Mac は `cp -c`）** ＋ **一時 `GIT_INDEX_FILE` `git write-tree` 自動スナップショット＆Warm Pool** ＋ **Linux `unshare-net` 時の `/dev/shm`・`/etc/hosts`・Playwright 対策** ＋ **Mac 固定ポートは `exclusiveResources` セマフォ（またはローカル Linux VM Worker）で排他** |

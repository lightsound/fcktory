# fcktory 技術設計（論点 1〜6 ＆ 銀の弾丸案）独立批判レビュー＆再設計レポート

- **レビュー担当**: Gemini 4 Neon（独立批判レビュー）
- **レビュー日**: 2026-12-18
- **審査対象**:
  - [technical-decisions.md](file:///Users/me/ghq/github.com/lightsound/fcktory/docs/technical-decisions.md)
  - [architecture-blueprint.md](file:///Users/me/ghq/github.com/lightsound/fcktory/docs/architecture-blueprint.md)
- **検証方法**: 読み取り専用環境にて、実機 CLI（`claude 2.1.352` / `codex 0.171.0` / `agy 1.6.0` / `devin 3000.17.20` / `bun 1.4.6`）の `--help`、npm レジストリおよび実パッケージ展開（`effect@4.2.1` / `@typeonce/effect-machine@0.48.0` / `@anthropic-ai/sandbox-runtime@0.0.83` / `@agentclientprotocol/sdk@2.15.0`）、Antigravity カスタマイズ公式仕様、GitHub Issue・一次情報を直接照合。

---

## エグゼクティブサマリー：親案の致命的な穴（上位 6 件）

親案は全体骨格（TypeScript コード原稿 → `GraphIR` → 単一ライター SQLite イベント正本 → 純粋 Reducer 3 画面投影、Control Plane / Pull Worker 分離）の方向性は優れている。しかし**「銀の弾丸」と銘打った中核技術と Effect/OS/CLI の実装詳細に、実装フェーズで必ず破綻する前提誤認が 6 箇所ある**：

1. **【論点 2・致命的】`claude --restricted` 等による「編集のみ AI」は実装品質を破壊するうえ、実機フラグ仕様も誤認**：`claude --restricted` は Bash と LSP を剥奪するだけでなく `bypassPermissions` を拒否し、設定ファイル編集を人間/ハンドラ承認待ちにする。一方 `codex -s workspace-write` や `agy --sandbox` はシェル実行を許可するため「編集のみ」にならない。
2. **【論点 2・致命的】macOS の `srt`（Seatbelt）は Keychain を隔離できない**：`@anthropic-ai/sandbox-runtime@0.0.83` の実コード（`macos-sandbox-utils.js` L785, L907）は `com.apple.SecurityServer` と `com.apple.securityd.xpc` を無条件許可しており、`denyRead` は Keychain 経由の認証窃取を防げない。また `srt` のファイルクレデンシャルマスキングも macOS 非対応（`deny` へ縮退）。
3. **【論点 3・重大】`--json-schema` × MCP ツール併用は実在バグで衝突し、`agy --settings` は MCP を注入できない**：Claude Code は `--json-schema` と MCP ツール併用で競合・空出力（`#36033`）を起こし、MCP `outputSchema` 検証バグ（`#76257`, `#86142`）やエラー時 `structuredContent` 破棄バグ（`#86032`）も抱える。`agy` の MCP 定義は `mcp_config.json` であり `settings.json` ではない。さらに紹介 OSS の `cligent` は 2026-03-03 に npm で **Unpublished（404）**。
4. **【論点 4・重大】`effect/workflow` と `effect/eventlog` の採用は blueprint 原則と正面衝突し二重状態管理を生む**：`@typeonce/effect-machine@0.48.0` と `effect@4.2.1` のバージョン互換自体は問題ない（v4 対応済み）。問題はその中身：`effect/workflow` の永続実行は `effect/cluster` 必須かつ**関数先頭リプレイ型**であり、blueprint が禁じたモデルと矛盾する。`effect/eventlog` も E2E 暗号化 CRDT 同期用で SSE 連番ストアではない。
5. **【論点 5・中〜重大】動的ノード展開（`map`）の見積もり（+300〜450 行）は 2〜3 倍甘い**：`branchIndex` 依存だと要素順変動でキャッシュが全滅し、並列 `seq` の可換性・`snapshot`/`forkSeq` 復元・`write_exclusive` 合流・2 段階 `doctor`・TS 型推論破綻の対策が抜け落ちている。
6. **【論点 6・重大】GCP 東京 VM（`ext4`）で `cp --reflink` は非対応、`portless` は固定ポートを隔離できない、使い捨て `$HOME` はキャッシュを殺す**：`ext4` では CoW が効かずフルコピーに落ち、`OverlayFS` は Bun ハードリンクを EXDEV で潰す。Mac の `portless` は動的 `PORT` 前提で `:3124` 固定ポート衝突を解決しない。

---

## 論点 1：実行トポロジ（「Control Plane ＋ 外向き Pull Worker」論理 2 層分離）

### 1. 親案の評価
- **賛成点**:
  - Control Plane（台帳・配信・Human Gate・GitHub App 秘密鍵による `ship`）と Pull Worker（外向き接続のみ・実行手足）の論理分離は正しい。夜間停止する GCP VM やスリープする Mac と常時閲覧可能な管制盤を切り離せる。
  - Effect `Layer` DI による「初期 1 プロセス同居（`fcktory up --local`）→ 将来 2 プロセス分離」も筋が良い。

### 2. 親案の見落とし・破綻リスク（Worker 分離時の 3 大ステート断絶）
Control Plane と Worker が別マシンに分かれた瞬間、親案では以下 3 つの状態の所在と移送プロトコルが完全に空白になっている：

1. **`git worktree` と未コミット中間ファイルの所在**：
   - `implement`（Worker A）の直後に `check` や `mutation`（Worker B）を走らせるとき、素の unified diff テキスト渡しでは **バイナリ変更・実行権限ビット・シンボリックリンク・サブモジュール・大規模生成物** が欠損し、`git apply` 失敗の温床になる。
2. **修正ループで `resume` したい各 CLI のローカルセッション履歴**：
   - Claude (`~/.claude/projects/...`)、Codex (`~/.codex/...`)、agy (`~/.gemini/...`)、Devin (`~/.local/share/devin/...`) の会話履歴は **Worker ローカルディスクに束縛**される。
   - 修正ループ（`implement → check → fail → implement(resume)`）の途中で別 Worker にディスパッチされると、セッション不在で **毎回フルコンテキスト再投入＋プロンプトキャッシュ全滅**（コスト・レイテンシが数倍悪化）が起きる。特に Claude の `--system-prompt-snapshot on`（デフォルト）は同一セッション再利用が前提。
3. **数 MB〜数十 MB の Artifact（HTML モック、Playwright トレース、スクリーンショット、巨大 diff）**：
   - 親案の「ストリーム返却」を Control Plane の制御 WebSocket/RPC や SQLite `blobs` テーブルへそのまま流すと、SQLite WAL 肥大・単一ライター詰まり・SSE 配信遅延を招く。

### 3. 再設計（修正結論）
Worker 跨ぎの状態引き継ぎを **「Lease-Affine（ソフト束縛）＋ Git Bundle/Ref 移送 ＋ 帯域外 CAS Blob」** の 3 原則で設計し、初期から 3 つの Effect Service 境界を切る：

| 対象状態 | 同一 Worker 内（通常パス） | Worker 跨ぎ / フェイルオーバー時 |
|---|---|---|
| **コード変更（worktree）** | 同一 Worker の既存 worktree を継続利用（Sticky Affinity） | 各書き込み Step 完了時に **一時 `GIT_INDEX_FILE` + `git write-tree`** で不可変 Tree SHA を生成し、増分 **`git bundle`**（または専用ミラー ref `refs/fcktory/runs/<runId>/<seq>`）を CAS 経由で次 Worker へ引き渡し復元 |
| **CLI セッション（`resume`）** | `session_key = [runId, role, provider, model, workerId]` に紐づけ、**`loop` 内の `implement ↔ check` は同一 Worker へ Sticky 割り当て** | **Worker を跨ぐセッション移送はしない（仕様として禁止）**。別 Worker へ移る境界（例：異種ベンダーレビュー、重いクラウド Sandbox、Sticky Worker 障害時）は常に Fresh セッション＋直前の構造化サマリ/チェック結果を入力する |
| **Artifact（数 MB〜数十 MB）** | ローカル CAS ディレクトリ（SHA-256 ファイル名）へ直接書き出し | Control Plane の **帯域外 HTTP PUT（または R2 Pre-signed URL）** へストリーミングアップロード。SQLite `events` と制御 RPC には `ArtifactRef`（数百バイトのメタ＋SHA-256＋URI）のみ流す |

- **初期 `Layer` 境界の修正**：親案の `WorkerTransport` だけでなく、**`WorkerTransport` / `WorkspaceHandoff` / `BlobStore`** の 3 サービスを M1 から Effect `Context.Service` として定義する（`--local` 時は全ローカル実装でネットワークコスト 0）。

---

## 論点 2：サブスク CLI ログイン維持 × サンドボックス隔離（★最重要批判＆再設計）

### 1. 親案の「銀の弾丸」が破綻する 4 つの実証的理由

#### 破綻①：`claude --restricted` による「編集のみ AI」は自律ループを殺し、実機フラグ認識も誤っている
手元の実バイナリ 4 種を `--help` で一次確認した結果、親案の前提と実態には決定的な乖離がある：

- **`claude 2.1.352` の `--restricted`（実測ヘルプ原文要約）**：
  - Bash / PowerShell 等のコード実行ツールと WebFetch を除去するだけでなく、**plugin language servers（LSP）も起動しない**。
  - さらに **`bypassPermissions` を拒否し、`settings`・`git`・ツール設定ファイルへの書き込みを「人間か設定済み permission handler の承認のみ」に制限**する。
  - 結果：ヘッドレス `-p --permission-prompts none` で動かすと、`package.json`・`tsconfig.json`・`.gitignore`・CI 設定・lint 設定などの変更が **全拒否** される。また、型エラー 1 行の確認すらできず毎回プロセス終了→外側 `tool` Step→再起動を強いられ、**自律フィードバックループ（書いて→型チェック/単体テスト→即修正）が死滅**し、実装品質と速度が崩壊する。
  - （補足：`claude --bare` は *「OAuth と keychain は一切読まない（`ANTHROPIC_API_KEY` 専用）」* と明記されており、サブスク運用では使用不可。）
- **`codex 0.171.0` の `-s workspace-write` ＆ `agy 1.6.0` の `--sandbox`**：
  - どちらも **サンドボックス内でシェルコマンドを実行できるモード** であり、「編集のみ（コード実行不可）」ではない。親案がこれらを `claude --restricted` と並列に並べているのは完全な誤認。
- **`devin 3000.17.20`**：
  - `devin --sandbox` は `[Research Preview]` であり、親案が使う **`devin acp` サブコマンドには `--sandbox` も `--permission-mode` も存在しない**。

#### 破綻②：macOS Seatbelt（`srt`）は macOS Keychain を隔離できない（ソースコード直接確認）
`@anthropic-ai/sandbox-runtime@0.0.83` の実コードを直接検査した結果、以下が判明した：

- `dist/sandbox/macos-sandbox-utils.js` L785, L907：
  ```scheme
  (allow mach-lookup (global-name "com.apple.securityd.xpc"))
  (allow mach-lookup (global-name "com.apple.SecurityServer"))
  ```
- macOS の Seatbelt プロファイルは TLS 検証やシステム暗号操作のため **`com.apple.SecurityServer` への Mach IPC を無条件許可**している。
- したがって、macOS Keychain に保存されたサブスク OAuth トークンや `gh` 認証情報は、ファイルシステム上の `denyRead` だけでは **別ベンダー CLI や悪意ある子プロセスからの読み取りを隔離できない**（`security find-generic-password` 等は `SecurityServer` 経由で通信するため）。
- さらに `dist/sandbox/sandbox-config.d.ts` L128-131 に明記されている通り、**`srt` のクレデンシャルマスキング（`mode: "mask"`）は macOS の SBPL 制約により非対応であり `mode: "deny"` に強制フォールバックする**。

#### 破綻③：Linux（Ubuntu 24.04 GCP VM）での AppArmor userns ブロック
- Ubuntu 24.04+ はデフォルトで `kernel.apparmor_restrict_unprivileged_userns = 1` が有効。
- そのまま `srt` / `bwrap --unshare-net` を実行すると `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted` で即失敗する。
- 稼働前提として `/etc/apparmor.d/bwrap`（`profile bwrap /usr/bin/bwrap flags=(unconfined) { userns, }`）のプロビジョニングと `bubblewrap`・`socat`・`ripgrep` の導入が必須。

#### 破綻④：そもそも「自律テスト実行」と「トークン非露出」は同一プロセス空間では両立しない
- AI プロセス自身が OAuth トークンを保持したまま子プロセスとして `bun test` / `bun install` を直叩きすれば、悪意あるテストコードは親と同じ認証空間・環境変数・Keychain・ファイルに触れられる。逆にテスト実行を奪えば実装能力が死ぬ。

### 2. ★ 真の銀の弾丸：**「Split-Exec（無認証テスト実行プロキシ MCP）」＋ Linux `srt@0.0.83` センチネル置換**

「実装 AI の高速な自律テストループ」と「未検証コードからの認証完全隔離」を **100% 両立する唯一の実在アーキテクチャ** は、**コマンド実行だけを AI プロセスの外（別プロセス・別権限・無認証・網遮断ボックス）へ RPC で逃がす Split-Exec パターン**である：

```mermaid
flowchart LR
  subgraph AI_Box["AI プロセス箱（サブスク認証のみ保持・生 Bash 禁止）"]
    CLI["claude / codex / agy / devin\n（Read / Edit / Write のみ許可）"]
  end

  subgraph Host["fcktory Worker ホスト（一時インプロセス Streamable HTTP MCP）"]
    MCP["MCP Endpoint\n1. run_sandbox_cmd / run_verify\n2. submit_step_result"]
  end

  subgraph Exec_Box["無認証・網遮断 Exec 箱（認証ゼロ・Keychain なし・GitHub 鍵ゼロ）"]
    Run["Linux: bwrap --unshare-net（+別UID）\nMac: apple/container microVM or 網遮断 sandbox-exec + 空HOME"]
  end

  CLI -->|"MCP ツール呼び出し（同一ターン内）"| MCP
  MCP -->|"worktree のみマウントして隔離実行"| Run
  Run -->|"exitCode / stdout / stderr（数秒で返却）"| MCP
  MCP -->|"ツール結果として返却 → AI が即修正"| CLI
```

1. **AI ステップでの権限設計（全 4 CLI 共通の現実解）**：
   - **実装（`forge`）ステップ**：AI から「ローカル生 Bash」を剥奪（例：Claude なら `--restricted` ではなく **`--tools "Read,Edit,Write,Glob,Grep"` + `--permission-mode acceptEdits` + `--disallowedTools "Bash,WebFetch,WebSearch"`**。これで設定ファイル書込拒否の罠を回避し、ファイル編集だけ自在に許す）し、代わりにホスト側の **一時 Streamable HTTP MCP ツール `run_verify`（定義済み型チェック/テスト/Lint）および `run_sandbox_cmd`（ワークツリー限定・網遮断・認証ゼロ箱で実行）** を提供する。
   - **レビュー・設計・裁定ステップ**：編集ツールも `run_sandbox_cmd` も渡さず **Read-only ツール＋`submit_step_result` のみ**に絞る。
2. **Linux 本番（GCP 東京 VM）での多層防御**：
   - Exec 箱：別 UID（または専用非特権ユーザー）＋ AppArmor プロファイル済み `bwrap --unshare-net` ＋ 使い捨て `$HOME` ＋ 共有キャッシュの RO/専用マウント。OAuth トークン・Keychain・GitHub 鍵・外向き通信が物理的にゼロ。
   - AI 箱：**`@anthropic-ai/sandbox-runtime@0.0.83` の `credentials` マスキング機能（`mode: "mask"` + `decode: "jwt"` + TLS 終端 MITM プロキシの `injectHosts` 置換）** を活用する。ファイル上の OAuth トークン・JWT をサンドボックス内では偽センチネルに置換し、該当 AI ベンダー公式ドメインへの egress 時のみホスト側プロキシが実トークンへ差し替える（`onExtractNoMatch: "error"` で fail-closed にすること）。
3. **macOS ローカル開発での現実解（正直な境界認識）**：
   - macOS の Seatbelt は Keychain（`com.apple.SecurityServer`）を隔離できず `srt` の `mode: "mask"` も動かないため、**「macOS Seatbelt で完全隔離できている」と錯覚してはならない**。
   - macOS ローカルで未検証コード（外部 PR 等）を安全に回す Exec 箱には、**`apple/container`（macOS ネイティブ軽量 Linux microVM：1 コンテナ＝1 microVM、Keychain・ホスト FS 完全隔離）** を第一候補とし、信頼済み自作リポの高速開発時のみ軽量 `sandbox-exec`（網遮断＋別 `$HOME`）を使う 2 モード制にする。高度なセキュリティ境界が必要な自律稼働は Linux VM Worker を正とする。

---

## 論点 3：4 種 CLI の統一駆動と構造化出力強制 ＋ 有望 OSS

### 1. 親案のフラグ・機構に潜む 5 つの罠（一次確認済み）

1. **`agy -p --settings` で一時 MCP を注入できる前提は裏付けがない**：
   - Antigravity 公式カスタマイズ仕様（`agy-customizations/docs/mcp_servers.md`）では MCP 定義は `mcp_config.json`（`~/.gemini/config/mcp_config.json` またはプラグイン内）であり、`settings.json` ではない。`agy --settings` は `settings.json` キーの上書き専用。
   - セッション限定で MCP を注入する正規経路は **`agy acp`**（ACP `session/new` の `mcpServers` 配列）または一時 `--app-data-dir` / プラグイン隔離である。
2. **`--json-schema` と `submit_step_result` MCP ツールの同時併用は地雷**：
   - Claude Code の `--json-schema` は内部的に `StructuredOutput` ツール強制呼び出しとして実装されているため、`submit_step_result` MCP と同時有効化するとモデルがどちらを呼ぶか競合し、空出力バグ（`anthropics/claude-code#36033`）やターン空転を起こす。
   - また Claude Code には実在する 3 つの MCP バグがある：
     - **`#76257`**: MCP ツールが `outputSchema` を宣言すると `structuredContent` だけでなく `CallToolResult` 全体に対し検証して失敗する。
     - **`#86142`**: JSON Schema draft-07 の `outputSchema` はクライアント側で即拒否される（`effect@4.2.1` の `Schema.toJsonSchemaDocument` は `draft-2020-12` なのでここ自体は整合するが、安全のため `outputSchema` 自体を宣言しないのが鉄則）。
     - **`#86032`**: MCP ツールが `isError: true` を返すと `structuredContent` が破棄され `content[0].text` だけが残る。
3. **OpenAI/Codex `--output-schema` の Strict Subset 地雷**：
   - OpenAI Structured Outputs（Strict Mode）は全オブジェクトに `additionalProperties: false`、全プロパティの `required` 列挙、`oneOf` / `patternProperties` / 再帰 / 一部 `format` 禁止を要求する。`Effect.Schema` から素で生成した JSON Schema を渡すと HTTP 400 で落ちる。
4. **stdio MCP サーバーのライフサイクル地雷**：
   - CLI の子プロセスとして stdio MCP を起動すると、異常終了時のゾンビ残存・stdin/stdout クローズ待ちハング・`codex` の未信頼ディレクトリ MCP 起動制限（`--trust` 要否）に引っかかる。
5. **親案の OSS 選定ミスと見落とし（2026-12 npm 実測）**：
   - **`cligent` は 2026-03-03 に npm で Unpublished（404）**。採用不可。
   - **親案が見落とした 2026-12 実在の超有力 OSS**：
     - **`@zed-industries/claude-agent-acp@0.23.1`**（Claude Code 用 ACP ブリッジ）
     - **`@zed-industries/codex-acp@0.16.0`**（Codex CLI 用 ACP ブリッジ）
     - **`@anthropic-ai/claude-agent-sdk@0.3.352`** / **`@openai/codex-sdk@0.179.0`**（公式 TS SDK）
     - **`sandbox-agent@0.5.9`**（Rivet 製：複数コーディング CLI をサンドボックス内で統一駆動するユニバーサル API）

### 2. 3 方式の比較と修正結論

| 方式 | 評価 | 致命的制約 / 強み |
|---|---|---|
| **A. 1 コマンド CLI（`fcktory-submit`）を Bash 実行** | **不採用** | 論点 2 の「AI から生 Bash を奪う（Split-Exec / Read-only レビュー）」と真っ向衝突する。シェルクォート崩れ・プロンプトインジェクションによる改ざんリスクも高い。 |
| **B. ネイティブ `--json-schema` のみ** | **補助用途のみ** | `devin` 非対応、OpenAI Strict Subset 制限、バリデーションエラー時の同一ターン自己修正ができない（失敗時にプロセス終了）。ツール不要の単発分類/要約ステップ専用。 |
| **C. インプロセス Streamable HTTP MCP（`submit_step_result`）** | **★主経路（採用）** | **全 4 CLI で Bash 不要・同一ターン自己修正・stdio ハングゼロ**。論点 2 の `run_sandbox_cmd` とも同じ単一ローカル HTTP MCP サーバーに統合できる！ |

**具体的な修正設計**：
1. **トランスポートは stdio ではなく「一時インプロセス Streamable HTTP MCP」**（`http://127.0.0.1:<random-port>/mcp` + ステップ限定ワンタイム `Authorization: Bearer <token>`）。Antigravity 公式仕様でもレガシー SSE は非対応・Streamable HTTP 推奨と明記されており、stdio のゾンビ/ハング問題も消滅する。
2. **Claude Code MCP バグ回避ルール**：`submit_step_result` ツール定義では **`outputSchema` を宣言しない**。検証エラー時は `isError: false`（または `content[0].text` に人間＆LLM 可読な JSON 形式の `SchemaIssue` リストを埋め込む）で返し、`#76257` / `#86032` を回避する。
3. **`--json-schema` との排他原則**：`submit_step_result` MCP を注入するステップでは **`--json-schema` / `--output-schema` を絶対に併用しない**。万一 AI がツールを呼ばずにターン終了した場合は、同一セッションを 1 回だけ `resume` して「`submit_step_result` を呼んで確定せよ」と催促し、それでも未提出なら最終テキストを `jsonrepair` → `Schema.decodeUnknown` で回収 → 不合格なら `FailureKind: "schema_unmet"` で落とす。
4. **4 CLI 統一駆動の最適構成（ACP ファースト検証）**：
   - `agy acp` / `devin acp` / `@zed-industries/claude-agent-acp` / `@zed-industries/codex-acp` の 4 つがすべて **`@agentclientprotocol/sdk@2.15.0`**（`NewSessionRequest.mcpServers` + `ToolKind` 標準イベント）で揃う。
   - M2〜M4 の入口で「4 CLI すべて ACP 経由で Streamable HTTP MCP 注入＋`resume` が通るか」をスモーク検証し、通る CLI は単一の `AcpHarnessAdapter` に統合、通らない CLI のみ個別アダプタ（`claude -p --mcp-config --strict-mcp-config` / `codex exec -c mcp_servers... --ignore-user-config`）へ落とす。これでアダプタ保守コストを最小化できる。

---

## 論点 4：Effect フル採用（`unstable` 解禁）＋ `@typeonce/effect-machine` 採用

### 1. 実パッケージ依存・互換性の一次検証結果（2026-12-18 npm 実測）

| パッケージ | 最新版 | `effect` 互換性 | 判定・注意点 |
|---|---|---|---|
| `effect` | `4.2.1` | 本体 | `./workflow`, `./eventlog`, `./cluster`, `./sql`, `./rpc`, `./http`, `./process`, `./schema` を本体内蔵（`./unstable/*` サブパスは存在しない） |
| `@effect/sql-sqlite-bun` | `4.2.1` | `^4.2.1` | ◎ 完全一致 |
| `@effect/platform-bun` | `4.2.1` | `^4.2.1` | ◎ 完全一致 |
| `@typeonce/effect-machine` | `0.48.0` | `^4.0.0` | ◎ **v4 完全対応（v3/v4 分裂なし）**。`./cluster` に `ClusterMachine` + `SqlMachineStorage`（SQLite/PG 対応）も内蔵 |
| `@typeonce/effect-machine-devtools` | `0.48.0` | `^4.0.0` | ◎ v4 完全対応（`typescript >=5.9.0 <7.0.0`） |
| `@effect/workflow` / `@effect/cluster` / `@effect/rpc` | `0.19.1` / `0.60.2` / `0.76.2` | **`^3.22.1`（v3 専用！）** | **× 絶対に混ぜるな**。v4 では `effect/workflow` 等を使う |

※ なお親案のコード・記述にある `Effect.Schema` は誤りであり、正しくは `import { Schema } from "effect"`（JSON Schema 生成は `Schema.toJsonSchemaDocument`）。

### 2. 親案の深刻な設計矛盾（二重状態管理の温床）

バージョン互換ではなく、**モジュール選定のアーキテクチャ整合性に重大な矛盾がある**：

1. **`effect/workflow`（`DurableDeferred`, `DurableClock`）は blueprint 原則と正面衝突する**：
   - `effect@4.2.1` の `dist/workflow/WorkflowEngine.d.ts` と `dist/cluster/ClusterWorkflowEngine.d.ts` を確認したところ、`effect/workflow` 単体に付属する実装は `WorkflowEngine.layerMemory`（非永続）のみ。SQLite に永続化するには **`effect/cluster`（`ClusterWorkflowEngine` + `Sharding` + `SqlMessageStorage`）の導入が必須**となる。
   - しかも `effect/workflow` は `Activity` の結果をキャッシュしつつ **ワークフロー関数を先頭からリプレイする実行モデル**（Temporal 型）であり、`architecture-blueprint.md` が明確に禁止した「関数先頭リプレイ不採用・`GraphIR` 解釈＋SQLite イベント正本」と真っ向から矛盾する。
   - Human Gate 待機と期限タイマーのためだけに `effect/workflow` + `effect/cluster` を入れると、**自前 SQLite `events`/`gates` と Cluster `MessageStorage` の二重状態管理**が確定する。
2. **`effect/eventlog`（`SqlEventJournal`）も用途ミスマッチ**：
   - `effect/eventlog` はオフラインファースト E2E 暗号化 CRDT 同期向け（`EventLogEncryption`・不透明 `Uint8Array` エントリ・リモートカーソル同期）であり、fcktory の「Run 単位の密連番 `seq`・単一トランザクション投影更新・SSE 配信・タイムトラベル」とは設計目的が異なる。
3. **4 つの `effect-machine` 並列乱立による二重状態管理**：
   - 親案は `Run Machine`・`Node Execution Machine`・`Actor / Game Unit Machine`・`Human Gate Machine` の 4 つを並べているが、Actor や Game Unit はイベントログから純粋投影されるビュー状態であり、ランタイム状態機械として別管理すると DB 正本と乖離する。

### 3. 再設計（二重状態管理ゼロの責務境界）

| 層 | 採用技術 | 責務（単一正本・重複ゼロ） |
|---|---|---|
| **静的グラフ・契約** | 自前 `GraphIR` + `effect` (`Schema`, `JsonSchema`) | パイプラインの静的トポロジ、入出力ポート型、MCP/CLI JSON Schema、`fcktory doctor` 静的検証 |
| **状態遷移の厳密検証（2 機のみ）** | **`@typeonce/effect-machine@0.48.0`** + `devtools` | ① **Run Lifecycle Machine**（`Provisioning → Active(Running \| WaitingGate \| PausedBudget) → Terminal`）<br>② **Step Execution Machine**（`Queued → Preflight → Running → Settling → Done(Port) \| Retrying \| Failed`）<br>※ 状態機械は「不正遷移のコンパイル時＋`effect-machine check --json` 静的禁止」と単一ライター内のコマンド受理検証に専念。 |
| **永続正本・Gate 待機・タイマー** | `effect/sql` + `@effect/sql-sqlite-bun`（WAL・単一ライター `Queue`） | `events`（`seq` 密連番）、`gates`（`expires_at` 付き）、`step_cache`、`artifacts`。Gate 期限切れは `gates` テーブルを 1 本のタイマー Fiber（`Effect.Schedule`）が監視して `GateExpired` コマンドを Run Machine へ送るだけ（**`effect/workflow`・`effect/eventlog`・`effect/cluster` は不採用**）。 |
| **通信・並行制御・プロセス管理** | `effect` (`Scope`, `FiberSet`, `PubSub`, `Stream`), `effect/rpc`, `effect/http`, `effect/process` | 並列サブプロセス確実回収、Control Plane ↔ Pull Worker の型安全 RPC、SSE/WS 配信 |
| **Actor / Chat / Canvas / Game 状態** | **純粋関数 `reduceRun(state, event)` のみ** | `events` ログからの決定的投影。別個の Actor Machine は作らない（サーバー・フロントエンド共通コードでタイムトラベル再生を 100% 一致させる）。 |

---

## 論点 5：動的ノード展開（`map` / `fanOut`・入れ子サブパイプライン）の実装コストと設計陥穽

### 1. 親案の見積もり批判（+300〜450 行は 2〜3 倍の過小評価）
親案は「`path` と `branchIndex` を封筒に足し、`graph.patched` イベント 1 種と `Effect.forEach` を書けば +10〜15%（300〜450 行）で最初から入る」と見積もっているが、**ハッピーパス実行しか数えていない**。実運用で耐える動的展開には以下の 5 つの陥穽があり、フル実装コストは **+1,000〜1,500 行（設計複雑度 +40%）** に膨らむ：

1. **`branchIndex` 依存による部分再開＆キャッシュ崩壊**：
   - 5 並列中 4 件成功・1 件失敗して再実行する際、配列添字 `branchIndex` を ID やキャッシュキーにすると、上流の分割結果が 1 件増減・順序変更しただけで **全ブランチのキャッシュキーがズレて再課金・誤参照**する。
   - **必須修正**: 各ブランチは必ず決定的キー **`branchKey: string`**（アイテム固有 ID または正規化 JSON の SHA-256 先頭 16 桁）で識別し、`nodeId` は `${mapNodeId}[${branchKey}]/${subNodeId}` とする。
2. **並列ブランチの `seq` 非決定性と `snapshot` / `forkSeq` 整合**：
   - 5 並列ブランチが非同期にイベントを吐くため、`seq` のインターリーブ順序は毎回変わる。`reduceRun` は **異なる `branchKey` 間のイベント順序に対し厳密に可換** でなければならず、さらに途中参加 `GET /runs/:id/snapshot` や `fork` 時には **`forkSeq` 時点までに適用された全 `graph.patched` を含む合成済み `GraphIR`** を復元できなければならない。
3. **`doctor` 静的検査の 2 段階化**：
   - `map` の展開数は実行時まで不明なため、① 事前静的検査（テンプレート内部の型・異種ベンダー・Gate 禁止・`maxItems` 上限有無）と、② 実行時パッチ適用前検査（予算残量・並列上限・`branchKey` 重複禁止）の 2 段階バリデーションが必要になる。
4. **`map` 配下の `write_exclusive` 合流問題**：
   - 複数ブランチが独立 worktree でコードを編集した場合、合流点で N 本の diff/Tree SHA を 1 本にまとめる **3-way merge とコンフリクト時の遷移ポート** が未設計。
5. **TypeScript 型推論の破綻**：
   - 入れ子 `map` × 名前付きポート `on(...)` × `loop` を 1 つのジェネリック型で厳密推論させると、TS2589（型インスタンス化深度超過）や IDE 補完の極端な遅延が頻発する。`map` の子サブグラフは **単一合流ポート（`completed` / `partialFailed` / `failed`）に型境界を切る** ことで型爆発を防ぐ必要がある。

### 2. 再設計（修正結論：データ構造は M1 予約、実行器は M4 導入）
- **M1 で必ず確定しておくこと（後付けすると破壊的変更になる部分のみ）**：
  - `EventEnvelope` に `path: ReadonlyArray<string>` と **`branchKey?: string`**（`branchIndex` は補助表示メタのみ）を最初から定義。
  - `graph.patched` イベントのスキーマと、`reduceRun` の純粋パッチ適用ロジック・`snapshot` へのパッチ済みグラフ同梱。
- **M1〜M3 のエンジン実装スコープ**：
  - 静的 6 プリミティブ（`step`, `seq`, `on`, `par`, `loop`, `shadow`）のみでまず端から端まで完成させる。
- **M4 で `map` 実行器を追加する際の安全制約**：
  - `map` 配下では **`gate` ノード禁止**（合流後に 1 回だけ聞く）、**`maxItems` 上限必須**、初期は **`workspace: "readonly" | "empty"`（または patch 出力のみ）に限定**し、並列コード編集の統合は明示的な `merge_patches` ステップに分離する。部分再開は `step_cache` を `(mapNodeId, branchKey, subNodeId, inputHash)` で引くことで、5 件中 1 件失敗時は失敗ブランチのみピンポイント再実行できる。

---

## 論点 6：並列実行と `worktree` 問題 ＋ 他プロダクトの解決策

### 1. 親案の OS・ファイルシステム・ネットワークの現実誤認（一次確認済み）

1. **GCP 東京 VM（Ubuntu 標準 `ext4`）では CoW `cp --reflink` は動かない**：
   - `ext4` は `FICLONE`（reflink）非対応。`cp --reflink=auto` はエラーも出さず **通常のフルコピーへサイレント退行**し、並列ワークツリーごとに数百 MB の `node_modules` を丸コピーしてディスク I/O を詰まらせる。
   - また `OverlayFS`（Ubuntu 24.04 kernel 6.8+ の unprivileged userns 内や `fuse-overlayfs`）は、レイヤーを跨ぐと **Bun のグローバルキャッシュからのハードリンクが `EXDEV` で失敗しフルコピーにフォールバック**する（Bun 公式仕様）。
   - **見逃されていた最速・最単純解**：Bun 1.4+（手元実測 `1.4.6`）は同一 `ext4` パーティション上であれば、`bunfig.toml` に **`linker = "isolated"` + `globalStore = true`** を設定した **`bun install --frozen-lockfile --offline`** でグローバルキャッシュからハードリンク展開するため、**CoW なしの素の `ext4` でも 0.3〜1.5 秒・物理容量ほぼゼロで完全独立な `node_modules` を構築できる**。
2. **「使い捨て `$HOME`」の大穴（キャッシュ全滅問題）**：
   - 親案は「使い捨て `$HOME` で設定競合を防ぐ」としているが、素朴に `HOME=/tmp/run-xxx` にすると `~/.bun/install/cache`、`~/.cache/turbo`、`~/.cache/ms-playwright`、Rust `~/.cargo` が毎回空になり、**オフライン `--unshare-net` 環境ではビルド・テスト自体が即失敗**し、オンラインでも毎回全ダウンロードで激遅になる。
3. **`bwrap --unshare-net` の 4 つの実戦トラップ**：
   - ① Ubuntu 24.04 AppArmor により `/etc/apparmor.d/bwrap` なしでは起動即死。
   - ② Playwright / Chromium 実行時は `/dev/shm` マウント不足で即クラッシュし、さらに Chromium の userns サンドボックスが `bwrap` と衝突する（`--no-sandbox`＋専用 `/dev/shm`＋`--tmpfs /tmp` 必須）。
   - ③ テストがホスト側 Docker コンテナ（Postgres / Redis / SpacetimeDB 等）へ接続する場合、`--unshare-net` 内からは到達不可（同一 `bwrap` 内でインメモリ/組み込み起動するか、`socat` で明示 Unix ソケット転送が必要）。
   - ④ `/tmp` をホストと共有すると、ファイルシステム上の Unix ドメインソケットは `--unshare-net` を貫通して他ランやホストデーモンへ繋がってしまう（必ず `--tmpfs /tmp` で隔離）。
4. **Mac ローカルの `portless` 誤認**：
   - `vercel-labs/portless@0.19.0` はアプリへ動的 `PORT` 環境変数を注入し `https://<name>.localhost` へリバースプロキシする仕組みであり、**`:3124`（SpacetimeDB）や `:3000` をハードコードしているサービス／テストのポート衝突は一切解決しない**。

### 2. 他プロダクトからさらに盗むべき工夫
- **Cursor（`.cursor/worktrees.json`） / Conductor / Superset**：リポジトリごとに宣言的な `worktreeSetup`（`.env` 生成・依存リンク・DB 初期化）と `worktreeTeardown` フックを持たせる仕組み。
- **Dagger / BuildKit（キャッシュボリューム分離）**：使い捨て `$HOME` とは明確に分離した **共有ツールチェーンキャッシュ領域**（`BUN_INSTALL_CACHE_DIR` / `PLAYWRIGHT_BROWSERS_PATH` / `TURBO_CACHE_DIR` / `CARGO_HOME`）を環境変数＋読み取り専用（依存解決フェーズのみロック付き RW）でマウントする。
- **Git 無汚染スナップショット（`GIT_INDEX_FILE` + `git write-tree`）**：Step 完了時に `git add && git commit` すると作業ツリーのステージングや履歴を汚す。一時 `GIT_INDEX_FILE` 上で `git add -A && git write-tree` を叩くだけで、worktree を 1 バイトも汚さず 10ms で完全な不可変 Tree SHA（未追跡ファイル込み）を取得できる。Jujutsu (`jj`) は AI CLI 群が内部で `git` を直接叩く現実との摩擦が大きいため、現時点では **bare mirror + `git worktree` + `git fetch --no-write-fetch-head` + 一時 `GIT_INDEX_FILE` スナップショット** が最も堅牢。

### 3. 再設計（修正結論：OS 別・ワークロード別の現実解）

| 項目 | Linux 本番（GCP 東京 VM） | macOS ローカル開発 |
|---|---|---|
| **依存 (`node_modules`) 分離** | 同一 `ext4` 上で `BUN_INSTALL_CACHE_DIR` 共有＋**`bun install --frozen-lockfile --offline`**（`linker = "isolated"`, `globalStore = true`）。大規模ビルド成果物（Rust `target/`・ミューテーション複製）用に CoW が要るなら **XFS（`reflink=1`）または Btrfs の専用データディスク**を 1 本マウントして worktree をそこへ集約（OverlayFS は Bun EXDEV 回避のため原則使わない）。 | APFS ネイティブ **`cp -c`** でベース `node_modules` / ミューテーション作業コピーを CoW 複製 ＋ `bun install --frozen-lockfile --offline`。 |
| **使い捨て `$HOME` × キャッシュ** | 使い捨て `$HOME` ＋ キャッシュ専用パス（`BUN_INSTALL_CACHE_DIR` / `PLAYWRIGHT_BROWSERS_PATH` 等）を明示環境変数で外部共有。依存取得（網許可・短時間）とテスト実行（`--unshare-net` 完全オフライン）を Step/フェーズ分離。 | 同左（使い捨て `$HOME` ＋ 共有キャッシュ環境変数明示）。 |
| **ポート衝突＆ネットワーク隔離** | AppArmor 設定済み **`bwrap --unshare-net --tmpfs /tmp`**（独立 `lo` で `:3124` 固定ポート並列も無改変ゼロ衝突）。Playwright 用に専用 `/dev/shm` と `--no-sandbox` を自動付与。 | 第一原則：テストの動的ポート化（`PORT=0`）＋ 人間プレビュー用 URL にのみ `portless` を使用。固定ポート（`:3124` 等）を無改変並列したい場合や未検証コード実行は **`apple/container`（ネイティブ microVM）** または Linux VM Worker へ逃がす。 |
| **Git 競合防止・スナップショット** | bare mirror + `git fetch --no-write-fetch-head origin <40桁SHA>` + 毎 Step 後の **一時 `GIT_INDEX_FILE` + `git write-tree`** + 定期 `git worktree prune`。 | 同左。 |

---

## 総合再設計チェックリスト（親案からの変更点まとめ）

1. **トポロジ（論点 1）**: `WorkerTransport` に加え `WorkspaceHandoff`（Sticky Affinity ＋ 境界 `git bundle`）と `BlobStore`（帯域外 HTTP/R2 CAS）を M1 から Service 分離。セッション `resume` は同一 Worker 内限定。
2. **隔離（論点 2）**: 「`--restricted` で編集のみ AI」案を撤回。**「生 Bash を剥奪した AI ＋ 一時 Streamable HTTP MCP 経由の無認証・網遮断 Split-Exec 箱」** を真の銀の弾丸として採用。Linux AI 箱には `srt@0.0.83` の `credentials` マスキング＋AppArmor `bwrap` プロファイル、macOS Exec 箱には `apple/container` microVM を配置。
3. **4 CLI 統合＆構造化出力（論点 3）**: `cligent` 削除。**インプロセス Streamable HTTP MCP（`submit_step_result` + `run_sandbox_cmd`、`outputSchema` 非宣言、`--json-schema` 非併用）** を主経路とし、ACP 統一（`agy acp` / `devin acp` / `@zed-industries/claude-agent-acp` / `@zed-industries/codex-acp` + `@agentclientprotocol/sdk@2.15.0`）を優先検証。
4. **Effect v4 構成（論点 4）**: `effect@4.2.1` + `@typeonce/effect-machine@0.48.0` + `@effect/sql-sqlite-bun@4.2.1` を採用。**`effect/workflow`・`effect/eventlog`・`effect/cluster` は不採用**とし、`effect-machine` は Run/Step の 2 機のみ、Actor/3 画面状態は純粋 `reduceRun` へ一本化。
5. **動的 `map`（論点 5）**: `branchIndex` ではなく決定的 **`branchKey`** と `graph.patched` を M1 データモデルに予約しつつ、ランタイム展開と部分再開は M4 導入（`map` 内 `gate` 禁止・`readonly`/patch 出力限定）。
6. **並列 worktree（論点 6）**: Linux `ext4` の CoW 前提を撤回し **`bun install --frozen-lockfile --offline`（`isolated` + `globalStore`）**（必要時 XFS/Btrfs データディスク）＋共有キャッシュ分離＋一時 `GIT_INDEX_FILE` `git write-tree`＋`bwrap` の `/tmp`・`/dev/shm` 対策＋Mac の `apple/container` / `PORT=0` 原則を採用。

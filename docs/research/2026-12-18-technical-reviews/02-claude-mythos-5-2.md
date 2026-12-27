# fcktory 技術設計（論点 1〜6 ＆ 銀の弾丸案）独立批判レビュー＆再設計

- 担当: Claude Mythos 5.2 ／ 実施日: 2026-12-18
- 審査対象: `fcktory/docs/technical-decisions.md`（親案）、前提: `architecture-blueprint.md`
- 検証環境: macOS 27.2.1 (APFS, arm64) / claude 2.1.352 / codex-cli 0.171.0 / agy 1.6.0 / devin 3000.17.20 / bun 1.4.6
- 既存リポジトリの編集・git 操作・VM への SSH・CLI ログイン変更は行っていない。推論課金を伴う CLI 実行もしていない（`--help`・ACP `initialize` ハンドシェイクのみ）。

凡例: **【実測】** = この Mac で今回実行して確認 ／ **【一次】** = npm レジストリ・GitHub 上の README・ソース・公式ドキュメントで確認 ／ **【未検証】** = 記憶・推論ベースで、採用前にスパイクが必要。

---

## 0. 総評（先に結論）

親案は「方向は合っているが、銀の弾丸 3 本のうち 2 本は成立条件が欠けており、残り 1 本は余計な二重化を抱えている」。

| 論点 | 親案 | 判定 | 一言 |
|---|---|---|---|
| 1 トポロジ | Control Plane ＋ Pull Worker（初期は同居） | **方向 △ / 急所は未回答** | worktree・CLI セッション・`StepDef.run` クロージャが Worker に局在する問題に答えていない。常時起動が必要なのは「管制」ではなく「閲覧と承認」だけ |
| 2 隔離 | 無権限 AI（編集のみ）＋無認証テスト箱＋`srt` | **そのままでは不成立** | 内側ループが死ぬ。macOS の Keychain は全ベンダー同居の 1 ファイルで、ベンダー別に隠せない。`--restricted` は Claude 専用 |
| 3 構造化出力 | 一時インプロセス MCP ＋ `--json-schema` 併用 ＋ `jsonrepair` | **MCP 提出は正解、併用と repair は誤り** | 「インプロセス」は外部 CLI では不可能。二重確定と黙示的な切り捨て受理を招く |
| 4 Effect | v4 ＋ `effect-machine` ＋ `effect/workflow` ＋ `effect/eventlog` | **互換性は問題なし / 部品選定が過剰** | `effect/workflow` と `effect/eventlog` は不変条件 1 と正本一本化に反する。機械は 4 つも要らない |
| 5 動的展開 | +300〜450 行で最初から | **データ構造は最初から、実装見積もりは 1/3** | 安定キー・部分再開・合流・レート制限が見積もり外。`graph.patched` は `doctor` を壊す |
| 6 並列 | worktree ＋ CoW ＋ `--unshare-net` / `portless` | **CoW は不要、`portless` は的外れ** | `bun install` はウォームキャッシュで 1.7 秒。Ubuntu 24.04 の `bwrap` は overlay 非対応で、既定では `--unshare-net` も動かない |

ブリーフが疑っていた「`effect` v4 と `@typeonce/effect-machine@0.48.0` の互換性の壁」は**存在しない**（peer は `effect ^4.0.0`）。ここは親案が正しい。逆に、ブリーフにも親案にも無い穴として **macOS Keychain がベンダー別に切り分けられないこと**、**`devin acp` が個人のグローバル MCP サーバーを全部読み込む**、**ハードリンク共有キャッシュの汚染**、**`StepDef.run` がクロージャであること** を見つけた。

---

## 1. 一次確認ログ

### 1-1. パッケージ（`npm view`）【一次】

| パッケージ | 版 | 依存関係の要点 |
|---|---|---|
| `effect` | 4.2.1 (latest, 2026-12-06) | `prev` タグが 3.22.6。エクスポートに `./workflow` `./eventlog` `./cluster` `./sql` `./process` `./ai` `./rpc` `./http-api` `./testing` がある。**`effect/unstable/*` というパスは無い** |
| `@typeonce/effect-machine` | 0.48.0 (2026-11-28) | peer `effect ^4.0.0`。**v4 専用で 4.2.1 と互換** |
| `@typeonce/effect-machine-devtools` | 0.48.0 | deps に `vite ^8`, `elkjs`, `@effect/platform-node ^4`（Node 実行前提・開発時のみ） |
| `@effect/sql-sqlite-bun` | 4.2.1 | peer `effect ^4.2.1`（`effect` と同じ版に固定する必要） |
| `@effect/workflow` | 0.19.1 (2026-09) | peer `effect ^3.22.1`。**v3 専用。入れてはいけない** |
| `@anthropic-ai/sandbox-runtime` | 0.0.83 | まだ 0.0.x。peer に `@microsoft/mxc-sdk` |
| `@agentclientprotocol/sdk` | 2.15.0 | peer `zod`, `@modelcontextprotocol/server ^2.4.0` |
| `@agentclientprotocol/claude-agent-acp` | 0.118.1 | 旧 `@zed-industries/claude-code-acp` は改名・非推奨 |
| `@agentclientprotocol/codex-acp` | 2.16.1 | 旧 `@zed-industries/codex-acp` は非推奨 |
| `@sublang/cligent` | 0.41.0 | `cligent`（無スコープ）は 2026-03 に unpublish 済み。peer は Claude Agent SDK / Codex SDK / OpenCode SDK |
| `jsonrepair` 3.15.0 / `@cacheplane/partial-json` 0.3.1 / `@boundaryml/baml` 0.226.3 / `portless` 0.19.0 | 実在 | — |

### 1-2. `effect@4.2.1` の中身（tarball の `.d.ts` を読んだ）【一次】

- `effect/workflow`: `Workflow` `Activity` `DurableDeferred` `DurableClock` `DurableQueue` `WorkflowEngine`。全モジュールに `@stability unstable`。
- `WorkflowEngine` の実装は **`layerMemory`（非耐久）** と **`ClusterWorkflowEngine.layer`（`Sharding | MessageStorage` を要求）** の 2 つだけ。
- `effect/cluster/SingleRunner`: 「Single-process cluster layer … It still requires a SQL client because mailbox messages and replies are stored in SQL」。SQLite 方言分岐は `SqlMessageStorage` に実装されている。
- `Activity` の doc: 「Side effects before the suspension can repeat; make those side effects idempotent」「rerun on replay」。**再生（replay）方式**である。
- `effect/eventlog/EventJournal`: 「Stores event-log entries and replication state … sync offline clients, import remote changes」。`layerMemory` と `layerIndexedDb`、別途 `SqlEventJournal`、暗号化・リモート同期系モジュール群。**ローカルファースト同期用のジャーナル**であり、Run 単位の密連番ログではない。
- `effect/ai` に `McpServer` `McpClient` `AgUi` `AgUiServer` `AnthropicStructuredOutput` `OpenAiStructuredOutput` `Tool` `Toolkit` がある。`effect/process` に `ChildProcess`。

### 1-3. `effect-machine`（README）【一次】

- リポジトリ作成 2026-07-28、★295、MIT。4 か月半で 0.48 まで進んでいる（破壊的変更を許す 0.x のマイナーが約 2.5 日に 1 回）。README 冒頭に「core effect module になるのが目標」。
- 永続化: `Machine.encodeSnapshot / decodeSnapshot`。「Logical snapshots use codec version 2 … Earlier encoded snapshots are rejected」「Resumption … creates a fresh runtime: active invokes restart, timers restart」。
- `ClusterMachine`: 「commits each step to `Storage`, which is the truth」「invoked effects run **at least once**」。`effect` 4.1.5 以降が必要。
- `effect-machine check [--json]` は実在し、`MachineTest.check` を各エクスポート機械に実行。ただし「The command cannot supply Effect services, so a machine whose planning callbacks require them reports a planning failure」。

### 1-4. CLI フラグ【実測（`--help`）】

| CLI | 親案の記述 | 実測 |
|---|---|---|
| `claude` | `--restricted` `--json-schema` `--mcp-config --strict-mcp-config` `--settings` | すべて実在。`--restricted` は「Bash 等のコード実行ツールと WebFetch を外し、user/project/local 設定を無視、ファイルツールを作業ディレクトリに閉じ込め、`bypassPermissions` を拒否」。`--json-schema` は `--print` 専用。ほかに `--session-id <uuid>` `--fork-session` `--permission-prompts host\|none` `--tools` `setup-token`（長寿命トークン、要サブスク）`-w/--worktree` |
| `codex exec` | `--output-schema <file>` `-c` `--json` | 実在。`--output-schema` は**ファイルパスのみ**。`-s read-only\|workspace-write\|danger-full-access`、`--ignore-user-config`（auth は `CODEX_HOME` を使い続ける）、`--ignore-rules`、`--ephemeral`、`--worktree`、`exec resume` / `exec fork`。設定スキーマに `features.shell_tool`（真偽値）、`mcp_servers.<n>.tool_timeout_sec` / `startup_timeout_sec`、権限プロファイル（`filesystem` の `deny`、`credentials.mask_files`）がある |
| `agy` | `-p --json-schema --settings` | 実在。`--json-schema` は「for stream-json, only applicable to the final result」。`--sandbox` は「terminal restrictions」（シェルの**除去ではない**）。`agy acp` あり |
| `devin` | `devin acp --process-model in-process` | 実在。`-p/--print`、`--config <path>`、`--sandbox`（**Research Preview**）、`--permission-mode` |

### 1-5. ACP ハンドシェイク【実測】

- `agy acp` に `initialize` を送信 → `mcpCapabilities: {http: true}`、`sessionCapabilities: {resume, close, load, list, additionalDirectories, fork}`。
- `devin acp --process-model in-process` は **`initialize` に応答する前に、グローバル設定済みの MCP サーバー（`Cape`、`convex`、`playwriter` …）へ次々接続しにいく**ログを出した。工場のセッションに個人のブラウザ操作 MCP などが丸ごと混入する。

### 1-6. サンドボックス【実測・一次】

- **【実測】** この Mac の資格情報の所在: `~/.claude/.credentials.json`（0600）と Keychain 項目 `Claude Code-credentials`・`Claude Code-credentials-8e0877bc`、`~/.codex/auth.json`（0600・平文ファイル）、Keychain `Antigravity Safe Storage`・`gemini`、Keychain `Devin Safe Storage`。
- **【実測】** Keychain 項目の存在照会（`/usr/bin/security find-generic-password -s <サービス名>`、値は表示させず終了コードのみ）を 3 条件で実行した:

| 条件 | `Claude Code-credentials` | `Devin Safe Storage` |
|---|---|---|
| サンドボックス無し | exit 0（見える） | — |
| Seatbelt `(allow default)` | exit 0（見える） | exit 0（見える） |
| Seatbelt ＋ `~/Library/Keychains` の読み取り拒否 | exit 44（見つからない扱い） | exit 44 |

  login keychain は `~/Library/Keychains/login.keychain-db` という **1 つのファイルに全ベンダーの項目が同居**している。読みを許せば全ベンダーの項目に届き、拒めば Keychain を使う CLI は自分のログインも見失う。**パスの `denyRead` でベンダー別に切り分けることができない**。値そのものの読み出しは試していない（項目ごとの ACL 次第で確認ダイアログが出る可能性はある。`Claude Code-credentials` は `security` コマンド経由で作られる項目なので、同コマンドからは無確認で読める可能性が高い **【未検証】**）。
- **【一次】** `sandbox-runtime` の `src/sandbox/macos-sandbox-utils.ts` は既定プロファイルで `(allow mach-lookup (global-name "com.apple.SecurityServer"))` を無条件に許可し、読み取りは既定で全域可。つまり srt を既定のまま使うと、包んだプロセスは Keychain に到達できる。
- **【実測】** `sandbox-exec` の入れ子はこの macOS 27.2.1 では成功した（exit 0）。「Seatbelt は入れ子不可」という通説はこの環境では当たらない。一方 srt README は「SRT 自身が SRT の中で動くとき、macOS が 2 枚目のプロファイルを拒否したら外側だけが効く」と書いており、入れ子時に内側が黙って無効になる経路がある。
- **【一次】** srt README「Ubuntu 24.04+ note」: `kernel.apparmor_restrict_unprivileged_userns` が既定で有効で、「`unshare(CLONE_NEWUSER)` は通るが名前空間から capability が剥がされる。bubblewrap も seccomp 層も capability 付き userns が必要」。対処は sysctl を 0 にするか、該当バイナリに `userns` を与える AppArmor プロファイルを足す。
- **【一次】** srt（Linux）は既定で、サンドボックス内からの user namespace 作成を禁止（Chromium / Electron の namespace sandbox、rootless podman、入れ子 bwrap が `EPERM`）。Unix ソケットも seccomp で既定ブロックされ、Linux ではパス単位の許可ができない（`allowAllUnixSockets` で全開にするしかない）。
- **【一次】** srt（Linux）のネットワークは「network namespace を丸ごと外し、ホスト側プロキシへ Unix ソケット経由でのみ通す」。macOS は「特定の localhost ポートのみ許可」。
- **【一次】** srt には `credentials`（`mode: "mask"`）がある。箱の中にはダミー値を置き、プロキシが許可ホスト向け送信時にだけ本物へ差し替える。`network.tlsTerminate`（experimental）が必須で、ファイルのマスクは Linux のみ。

### 1-7. ファイルシステムとパッケージ【実測・一次】

- **【一次】** bubblewrap の `--overlay` 系オプションは **0.11.0（2024-10）で追加**。Ubuntu 24.04 (noble) の bubblewrap は **0.9.0**（Launchpad API で確認）。25.04 (plucky) で 0.11.0。
- **【実測】** `sample-app-b` の `package.json` + `bun.lock` を一時ディレクトリに写し、ウォームキャッシュ・`--frozen-lockfile --offline --ignore-scripts` で計測（12,917 ファイル・574 MB、APFS）:

| 方法 | 所要 |
|---|---|
| `bun install --backend=clonefile`（macOS 既定） | **1.69 秒** |
| `bun install --backend=hardlink`（Linux 既定に相当） | 6.71 秒 |
| `bun install --backend=copyfile`（実コピー） | 6.58 秒 |
| `cp -cR node_modules`（APFS CoW 複製） | 2.63 秒 |

  ext4 上の実測ではない（VM に触れないため）。ext4 の hardlink は APFS より速いのが普通だが、これは **【未検証】**。
- **【一次】** `bun install` に `--offline`（「Never touch the network」）と `--ignore-scripts` が実在。
- **【一次】** `portless` README: 「local dev servers に `.localhost` の名前付き URL を与える。空きポートを割り当て、**ホスト名でルーティングするリバースプロキシ**を動かす」。既定は 443 で HTTPS、初回に CA をシステム信頼ストアへ追加（`sudo` を求めうる）。Node.js 24 以上。
- **【一次】** Cursor 公式ドキュメントの `.cursor/worktrees.json` 例は `"setup-worktree": ["npm ci", "cp $ROOT_WORKTREE_PATH/.env .env"]` で、「依存の symlink は推奨しない」と明記。Conductor のドキュメントも setup script で `npm install` と `.env` コピー、`.worktreeinclude` を案内。**どちらにも CoW 複製の記述は見つからなかった**（Superset は未確認）。

---

## 2. 横断的な矛盾（論点をまたいで親案が自分自身と衝突している箇所）

1. **論点 2 の網遮断 × 論点 3 の MCP**。AI を「ベンダー公式ドメインのみ」に絞ると、エンジンが立てる一時 MCP エンドポイント（ループバック）に届かない。srt/Linux は netns ごと外すので、ホストの `127.0.0.1` は存在すらしない。
2. **「使い捨て `$HOME`」× ログイン維持 × `resume`**。ログインは `$HOME` 配下（Linux の Claude、Codex の `auth.json`）にあり、`resume` の会話履歴も同じ場所にある。使い捨てにするなら資格情報を毎回コピーすることになり、並列時にリフレッシュトークンのローテーション競合でログアウトが連鎖しうる（**【未検証】** だが Codex / Claude 双方で既知の故障型）。
3. **`--restricted` の AI × 不変条件 5「先出し機械検査」**。AI が自分で一度も型チェックを通せないなら、先出し機械検査は「AI の一次デバッグ」を肩代わりすることになり、外側ループの周回数が増える。blueprint の `loop` は上限必須かつ「同一指紋 2 周で打ち切り」なので、**上限に先に当たって失敗する Run が増える**。
4. **`StepDef.run` がクロージャ × 論点 1 の Worker 分離**。blueprint 3-1 の `run: (input, ctx) => Effect` は同一プロセス前提の形。別マシンの Worker は同じコードバンドルを持っていなければ実行できず、版ずれを検出する仕組みも定義されていない。
5. **`effect/workflow` × 不変条件 1**。blueprint は「ワークフロー関数の先頭リプレイはしない」と決めているのに、採用しようとしている `effect/workflow` の `Activity` はまさに replay 方式である。
6. **`DurableDeferred` × `gates` テーブル**。Gate の状態が「自前の `events` / `gates`」と「クラスタのメッセージストレージ」の 2 か所に書かれ、片方だけ進む不整合が原理的に起こる。
7. **`graph.patched` × `doctor`**。実行時に任意のノードとエッジを生やせるなら、`doctor` が実行前に保証した性質（異種ベンダー審査の強制、`write_exclusive` の並列禁止、Gate の位置）は実行中に破れる。
8. **共有キャッシュ × 未検証コード**。CoW でも hardlink でも「温まった共有 `node_modules`」を未検証コードが書ける箱に渡す設計。hardlink なら同じ inode なので、1 本の Run が全 Run のキャッシュを書き換えられる。

---

## 3. 論点 1：実行トポロジ

### 3-1. 親案の評価

賛成できる点:
- 「VM が 01:00 JST に止まる／Mac がスリープすると閲覧も承認もできない」という問題設定は正しい。
- `Layer` で差し替え可能にしておく発想も正しい。

見落とし:
- **抽象化が簡単な 1 割だけを扱っている**。`WorkerTransport` を切るのは易しい。難しいのは「Worker に局在する状態」をどうするかで、親案はそこに一行も触れていない。
- **本当に常時起動が必要なものを取り違えている**。マシンが止まっている間は、どのみち何も実行できない。止まっている間に必要なのは「過去ランの閲覧・タイムトラベル再生」と「Gate への回答の受け付け」だけ。そのために *状態の正本と GitHub App 秘密鍵* を別マシンへ移すのは過剰。
- **秘密の置き場所が悪化する**。親案だと、iPhone から届く公開エンドポイントを持つ常時起動サーバーに GitHub App 秘密鍵と SQLite 正本が載る。
- **CI 型（Buildkite Agent）の類推が外れている**。あれが成立するのはジョブが無状態だから。エージェントの Step は「worktree ＋ CLI セッション」という重い局所状態を引きずる。

### 3-2. 急所への回答（Worker を跨ぐとき何がどこにあるか）

| 状態 | 実体の場所 | 跨ぎ方 |
|---|---|---|
| ① worktree・中間ファイル | Worker のローカルディスク | **Step 境界でだけ**、未追跡ファイル込みのスナップショットコミット（一時 index で `add -A` → `write-tree` → `commit-tree`）にして `refs/fcktory/<run>/<exec>` へ。受け渡しは git（fetch / bundle）。`node_modules` は運ばず、ロックファイルから再構築する |
| ② CLI セッション履歴 | その Worker の、そのベンダーのホーム（Claude は cwd のパスでキーが決まる） | **運ばない**。`sessionLineage`（Run × ロール × ループ）単位で Worker に固定する。Worker を失ったら「引き継ぎパケット」（指摘一覧＋diff＋前回要約）で新規セッションを冷間起動する。`resume` は最適化であって、正しさの前提にしない |
| ③ Artifact（数 MB〜数十 MB） | 内容アドレス（SHA-256）の BLOB ストア | イベントには `BlobRef` だけ。別ホストへは HTTP PUT で冪等アップロード。Gate に添付されたものだけ先行して送る |

セッションファイルを別マシンへコピーして `resume` する案は採らない。cwd パス・アカウント・CLI の版に依存し、4 ベンダーそれぞれ形式が違い、壊れても気づきにくい。引き継ぎパケットは、異種ベンダーへの差し戻しやコンテキスト溢れのためにどのみち必要なので、そちらを唯一の正規経路にする。

### 3-3. 修正案：「セル ＋ サテライト」

```
[セル（実行ホスト 1 台 = 東京 VM、将来は Mac 内 Linux VM も）]
  エンジン（GraphIR 実行・SQLite 正本・ship）＋ エージェント ＋ ツール箱 ＋ worktree ＋ CLI セッション
        │  ① events を seq 順に追記レプリケート（カーソル = 最後に ACK された seq、冪等）
        │  ② Gate 添付 Artifact を先行アップロード
        ▼
[サテライト（常時起動・秘密ゼロ）]
  events の鏡 ＋ BLOB の鏡 ＋ 3 画面の配信 ＋ 「回答の郵便受け」
        ▲  ③ セルが起動時・定期的に郵便受けを取りに行き、通常コマンドとして検証・適用
        │
   iPhone / ブラウザ / Threadbear
```

- blueprint は「3 画面はイベントログに対する純粋 `reduceRun` 投影」と決めている。**だからこそ鏡だけで閲覧とタイムトラベルが完結する**。エンジンを割る必要はない。
- サテライトは GitHub 鍵も CLI ログインも持たない。乗っ取られても漏れるのは閲覧内容で、偽の承認はセル側が署名を検証して弾く。
- セルが止まっている間に届いた承認は郵便受けに溜まり、起動時に消化される。
- 複数ホストは「セルを増やす」。各セルが自分の SQLite を持ち、サテライトが束ねる（全体連番 `gseq` は `(cellId, seq)` に置き換える）。セル間の移送はコミット境界での `fork`（blueprint に既にある `parentRunId`）だけ。
- 重い検査だけ外へ逃がしたい場合は、`tool` Step の実行器の一種として「git bundle を使い捨てサンドボックスへ送り、結果を受け取る」を足す。トポロジの話ではなく実行器の話になる。

親案（Control Plane ＋ Pull Worker）の方が優れるのは「交換可能な Worker が多数あり、チームで共有する」場合。個人工場はそこに当たらない。

### 3-4. どちらに転んでも今決めておく 4 つの規則

1. **Step はデータ ＋ 登録済み実行器**。`GraphIR` のノードは `impl: "ai.cli@3"` のような実行器キーと設定値だけを持ち、クロージャを持たない。実行器の版ハッシュをイベントに記録する。
2. **Step の結果は値**（コミット SHA・`BlobRef`・出力 JSON）。ファイルパスを結果にしない。
3. **作業ツリーの正規形はコミット SHA**。Step 間で受け渡すのは SHA のみ。
4. **セッションは系譜単位で固定し、失われたら冷間起動**。

この 4 つを守っていれば、後から Pull Worker 型へ移るのは機械的な作業になる。

---

## 4. 論点 2：サブスク CLI ログイン維持 × サンドボックス隔離

### 4-1. 親案の「銀の弾丸」が成立しない理由

**(a) 内側ループが死ぬ。** 実装エージェントの品質は「書く → その場で型チェックや単体テストを叩く → 直す」を 1 ターンの中で何十回も回せることに依存している。Bash を奪うと、
- 1 回の型エラー確認が「ターン終了 → `tool` Step → 結果を持って `resume`」になり、往復ごとにプロセス起動とコンテキスト再読込がかかる。
- コード生成（`convex codegen`、`prisma generate` 等）、フォーマッタ、単一テストの絞り込み実行、依存追加がすべてできなくなる。
- 横断矛盾 3 のとおり、ループ上限に当たって失敗する Run が増える。

**(b) `--restricted` は Claude にしか無い。** 親案は `claude --restricted`・`agy --sandbox`・`codex -s workspace-write` を同列に並べているが、意味が違う。

| フラグ | 実際の意味 |
|---|---|
| `claude --restricted` | 実行ツールを**外す** |
| `codex -s workspace-write` | シェルは**残し**、サンドボックス内で実行。**読み取りは既定で全域可**（`~/.codex/auth.json` も読める）、ネットワークは既定で遮断 |
| `agy --sandbox` | 「terminal restrictions」。除去ではない |
| `devin --sandbox` | Research Preview |

Codex には `features.shell_tool` フラグがあり `--disable shell_tool` で外せる可能性が高いが、**【未検証】**。agy と devin にはシェルを外す公開フラグが見当たらない。

**(c) macOS では「ベンダー別不可視化」と「Keychain が壊れない」が両立しない。** 親案は「その 1 ベンダーの認証パス以外を `denyRead` し、Codex / Gemini / Devin の認証を不可視化。Keychain は 100% 壊れずに動く」と書く。しかしこの Mac で Claude・agy・devin の資格情報は Keychain にあり、Keychain は全ベンダー同居の 1 ファイルである（1-6 の実測）。
- `~/Library/Keychains` を読めるままにする → Claude の箱から agy / devin の項目にも届く。不可視化は成立しない。
- `~/Library/Keychains` を拒否する → 実測どおり項目が「見つからない」扱いになり、Keychain 依存の CLI はログインを見失う。「壊れない」が成立しない。

同じ理由で、同じ macOS ユーザーで動く「無認証テスト箱」も、srt の既定（読み取り全域可）のままでは無認証ではない。ホーム全体を読み取り拒否にすれば塞がるが、それは親案に書かれていない追加条件である。

**(d) Ubuntu 24.04 では素の `bwrap` が動かない**（1-6）。VM に AppArmor プロファイルを 1 枚入れるか sysctl を変える準備作業が必要で、親案はこれに触れていない。

**(e) 案 A（UID 分離）を誤った理由で退けている。** 親案は「同一 Worker UID 内で悪意あるテストから AI のログインを守れない」として案 A を落としたが、これは UID を 2 つに限ったから起きる問題で、**ツール用の UID をもう 1 つ切れば消える**。

### 4-2. 真の銀の弾丸：「実行権は奪わず、実行場所を奪う」（Exec Broker）

矛盾の正体は「実行させるか否か」ではなく「**誰のプロセスの子として**実行されるか」。エージェントのプロセス（トークン保持）がプロジェクトのコードを spawn しなければよい。

```
エージェント CLI（ベンダー専用 UID・トークン保持）
  ├─ ネイティブのシェルツール: 無効（claude --restricted / codex --disable shell_tool）
  ├─ ファイル編集: 自前の Edit ツールで worktree に直接書く
  └─ MCP（エンジン提供・同一ターン内で何度でも呼べる）
        ├─ run(cmd, timeoutSec)       → ツール箱で実行し、出力を返す
        ├─ check(name)                → 型チェック／テスト等の定義済み検査。Tree SHA に束縛した証跡を返す
        ├─ add_dependency(name, ver)  → 準備箱で bun add --ignore-scripts
        └─ submit_<port>(payload)     → Step 結果の提出（論点 3）

ツール箱（資格情報ゼロの UID ＋ bwrap --unshare-net --unshare-pid、worktree は読み書き、キャッシュは読み取り専用）
準備箱（資格情報ゼロ、外向きは npm レジストリのみ、ライフサイクルスクリプト無効）
```

得られるもの:
- **内側ループが 1 ターンの中に残る**。bwrap の起動は 10 ms 級で、往復のたびにセッションを切らない。
- **トークンのある箱では未検証コードが 1 行も走らない**。親案が目指した分離はそのまま成立する。
- **4 CLI の実行イベントが最初から同じ形になる**。`execute` 系イベントは各 CLI の出力を解析して作るのではなく、エンジン自身が発行元になる。
- **外側ループがむしろ減る**。AI がターン内で通した `check` の結果は Tree SHA 付き証跡として残るので、直後の「先出し機械検査」はツリーが変わっていなければキャッシュヒットで済む。
- **依存追加ができる**。任意のネットワークを開けずに `add_dependency` だけ通せる。Codex Cloud の「セットアップ段階だけネットあり、エージェント段階はネットなし」と同じ二段構えを、Step 内ツールとして持つ。

リスクと対処:

| リスク | 対処 |
|---|---|
| ネイティブでないシェルだとモデルの腕が落ちる（特に Codex は自前シェルに合わせて調整されている）**【未検証】** | M2 のスパイクで「Exec Broker」対「ネイティブのコマンド単位サンドボックス」を同じ課題で比較する。Broker が劣るベンダーだけ下の代替構成にする |
| MCP ツール呼び出しのタイムアウト（Codex は `tool_timeout_sec` をサーバーごとに設定。既定値は公式ドキュメント上は短い **【未検証】**。Claude は `MCP_TOOL_TIMEOUT` 環境変数 **【未検証】**） | 起動時に明示設定する。長い検査は `run` がハンドルを返し、`wait(handle)` で待つ非同期形にする |
| 出力が大きすぎる | 先頭・末尾を返し、全文は `BlobRef` |
| agy / devin はシェルを外せない | ACP の `session/request_permission` でエンジンが実行系ツールを拒否し、MCP の `run` へ誘導する。ACP にはクライアント側ターミナル（`terminal/create`）もあるが、両 CLI がそれを使うかは **【未検証】** |

代替構成（Broker が合わないベンダー向け）: その CLI のネイティブなコマンド単位サンドボックスを使う。Claude は `--settings` でサンドボックスを有効化して自ホームを読み取り拒否、Codex は権限プロファイルで `~/.codex` を `deny`。ただし保証の強さがベンダーごとに違い、こちらで検証もしにくいので、既定にはしない。

### 4-3. 境界の作り方：Linux は UID、ネットワークだけ bwrap

| 主体 | UID | 持つもの | 持たないもの |
|---|---|---|---|
| エンジン | `fck-ctl` | SQLite 正本、GitHub App 秘密鍵、信頼できる bare リポジトリ | CLI ログイン |
| エージェント（ベンダーごと） | `fck-claude` / `fck-codex` / `fck-agy` / `fck-devin` | そのベンダーのログインだけが入ったホーム、そのベンダーの会話履歴 | 他ベンダーのログイン、GitHub 鍵、`~/.ssh` |
| ツール箱 | `fck-tool` | worktree（読み書き）、依存キャッシュ（読み取り） | あらゆる資格情報、ネットワーク |
| 準備箱 | `fck-prov` | 依存キャッシュ（書き込み）、レジストリへの外向き通信 | あらゆる資格情報 |

- ファイル権限はカーネルが強制するので、srt・AppArmor・userns の機嫌に左右されない。`/proc/<pid>/environ` の覗き見や ptrace も UID が違えば届かない。
- worktree は共有グループ ＋ 既定 ACL（`setfacl -d`）で共有する。
- bwrap はツール箱の「網遮断・独立ループバック・専用 `/tmp`・専用 PID 空間」のためだけに使う。Ubuntu 24.04 では `bwrap` 用 AppArmor プロファイルを VM 構築時に 1 枚入れる。
- **ホームをベンダーごとに 1 つだけ持つ**ので、資格情報の複製が発生せず、リフレッシュ競合が起きない。会話履歴も同じホームに残るので `resume` できる。「使い捨て `$HOME`」はツール箱だけに適用する。
- ベンダーごとのクリーンなホームは、`devin acp` が個人のグローバル MCP を読み込む問題（1-5）も同時に消す。
- Claude は `claude setup-token` の長寿命トークンを使えば、更新フローそのものが不要になる。

### 4-4. macOS の扱い

macOS のネイティブ実行は「**信頼済みリポジトリ専用の開発モード**」と位置づけ、未検証コードの実行ホストとしては数えない。理由は 3 つ: Keychain をベンダー別に切り分けられない（4-1 c）、network namespace が無く独立ループバックを作れない、複数 UID と Keychain の相性が悪い。Mac を実行ホストにしたいときは、Mac 上の Linux VM の中でセルを動かす（この Mac には `container`・OrbStack・Lima・Docker のいずれも入っていないことを確認済み）。こうすると隔離のコードパスが Linux の 1 本で済む。

### 4-5. 検討した他案

| 案 | 判定 | 理由 |
|---|---|---|
| 認証プロキシ（トークンを箱の外に置き、送信時に差し込む） | **第 2 段の強化策として保留** | srt の `credentials.mode: "mask"` で実在する。Claude の `setup-token`（環境変数 1 本、CLI は中身を解釈しない）には素直に合う。ただし `tlsTerminate` は experimental、ファイルのマスクは Linux のみ、Codex の `auth.json` は CLI が中の JWT をローカルで読むのでダミー値では動かない可能性が高い **【未検証】**。Exec Broker が入っていれば、トークンのある箱で未検証コードが走らないので必須ではない |
| Run ごとの microVM | **不採用（今は）** | ファイルとポートは完全に分かれるが、ログインを VM に入れた時点で同じ問題が VM の中で再発する。Broker と組み合わせて初めて意味があり、その場合 Linux の UID 分離で足りる |
| 読み取り専用テストデーモン（常駐して変更を監視） | **不採用** | Broker の `check` と同じ効果で、常駐プロセスの寿命管理が増えるだけ |

---

## 5. 論点 3：4 CLI の統一駆動と構造化出力

### 5-1. 親案フラグの罠

1. **「インプロセス MCP」は外部 CLI には不可能**。CLI から見た MCP は stdio の子プロセスか HTTP のどちらか。HTTP ループバックは横断矛盾 1 で網遮断と衝突する。→ **stdio の中継プロセス**（CLI が起動し、Unix ソケットでエンジンに繋ぐ薄いシム）に統一する。ACP では stdio の MCP が全エージェント必須の基本形で、`agy acp` の `http: true` は追加能力にすぎない。認証は Unix ソケットの接続元 UID ＋ 実行ごとの使い捨てトークン。
2. **`--json-schema` と提出ツールの併用は「二重確定」**。モデルから見ると終わらせ方が 2 つあり、(i) 両方に違う内容を出す、(ii) 片方だけ出して他方の再要求で 1 往復余計にかかる、が起こる。どちらが正かも未定義。→ **提出ツールを唯一の正とし、併用しない**。
3. **`jsonrepair` フォールバックは危険**。途中で切れた出力を「閉じて」構文上は正しい JSON にするので、`findings` 配列が途中までの審査結果がスキーマ検証を通って合格になりうる。blueprint 自身のアンチパターン 3（生テキスト頼みの分岐）を別の形で持ち込むことになる。→ **判定を運ぶ出力には使わない**。提出が無いままターンが終わったら、同じセッションに 1 回だけ「提出ツールを呼べ」と再要求し、それでも無ければ `schema_unmet`。
4. **「MCP なら JSON Schema 方言差が一撃で消える」は言い過ぎ**。MCP ツールの入力スキーマは各ベンダーの関数呼び出し形式に変換されるので、方言差は場所を変えて残る。特に `PortResult` のような最上位の判別共用体（`oneOf`）や `$ref` が鬼門。→ 次項の「ポートごとに 1 ツール」で共用体そのものを消す。
5. **ヘッドレスでは MCP ツールにも許可が要る**。Claude の `-p` で許可していないツール呼び出しは拒否され、提出が通らないまま `schema_unmet` になる。`--allowedTools` に提出・実行ツールを明示する（挙動の細部は **【未検証】**）。
6. **提出後もモデルは動ける**。`accepted` を返した後にファイルを書き換えられると、提出時点のツリーと終了時点のツリーがずれる。→ 提出ハンドラの中でスナップショットコミットを確定し、以後の書き込みは捨てる（差分が出たら警告イベント）。提出は実行 ID で冪等にし、最初に受理された 1 件だけを正とする。
7. **`devin acp` はグローバル MCP を全部読み込む**（1-5）。`agy acp` も `--include-default-customizations` が既定で有効。→ 4-3 のベンダー専用ホームで遮断する。Claude は `--strict-mcp-config`、Codex は `--ignore-user-config --ignore-rules`。
8. **`codex exec --ephemeral` は会話を残さない**ので、修正ループで `resume` したい Step には使えない。
9. **`codex --output-schema` はファイルパス**、**`agy --json-schema` は最終結果にのみ適用**。併用しないので影響は消えるが、親案の表が示す「3 種が同じように強制できる」ほど揃ってはいない。

### 5-2. 改良版：「ポート = ツール名」

出力ポートごとに 1 つずつ提出ツールを生やす。

```
submit_pass({ summary, ... })
submit_fail({ findings: [...], ... })
submit_inconclusive({ reason, ... })
```

- 各ツールの入力は**平坦なオブジェクト 1 個**になり、最上位の共用体が要らない。どのベンダーのスキーマ変換でも通りやすい。
- 「どのポートで出たか」がツール名そのものなので、ポート名の書き間違いが構造的に起こらない。
- エンジン側は `Schema.decodeUnknown` に加えて意味検査（参照しているファイルが実在するか、`fail` なのに指摘が空でないか、対象 Tree SHA が一致するか）を行い、不合格ならツールの戻り値で理由を返す。同一ターン内で直せるのは親案のとおりで、ここは親案の最も良い着眼。
- `doctor` に「最小公倍数スキーマ方言」の検査を足す（`$ref` はインライン化、最上位 `oneOf` 禁止、`additionalProperties: false` 等）。`effect/ai` に `AnthropicStructuredOutput` / `OpenAiStructuredOutput` があるので、方言変換は自作せず流用できる可能性が高い（API は **【未検証】**）。

### 5-3. 3 方式の比較

| 方式 | 堅牢性 | 単純さ | 評価 |
|---|---|---|---|
| **MCP 提出ツール（stdio 中継・ポート別）** | ツール呼び出しは各ベンダーの構造化経路に乗る。意味検査の結果を同一ターンで返せる。4 CLI 共通 | サーバー 1 個 ＋ 中継 1 個。Exec Broker と同じサーバーに載る | **採用** |
| `fcktory-submit <json>` を Bash で呼ばせる | 大きな JSON をシェルの引用符越しに渡すので壊れやすい。Bash が要るので `--restricted` と両立しない | 一見単純だが、箱の中からエンジンのソケットに届かせる穴が別途要る | 不採用（MCP 非対応のエージェントを足すときの予備） |
| ネイティブ `--json-schema` ＋ 整合パース | 構文は保証されても意味検査は外。devin に無い。方言が 3 通り | CLI ごとに別実装 | 不採用（MCP が使えない場合の縮退経路としてのみ） |

### 5-4. 親案が見落としている実在 OSS

| OSS | 使いどころ |
|---|---|
| **`effect/ai` の `McpServer` / `Tool` / `Toolkit`** | 提出・実行ツールの MCP サーバーを、Step の `Schema` をそのまま引数定義にして書ける。Zod を経由しない |
| **`effect/ai` の `AgUi` / `AgUiServer`** | blueprint の「① Chat ビューは AG-UI 変換」を自作せずに済む可能性 |
| **`effect/process` の `ChildProcess`** | CLI の起動と `Scope` による確実な回収 |
| **`@agentclientprotocol/claude-agent-acp` 0.118.1 / `@agentclientprotocol/codex-acp` 2.16.1** | 4 CLI すべてを ACP で駆動する道がある（agy と devin はネイティブ、Claude と Codex はアダプタ）。ACP の `session/new` はセッション限定の MCP サーバー一覧を受け取れるので、注入方法が 1 通りになる |

ACP に全面統一するかは慎重に。Claude / Codex のアダプタは各 SDK の上に載った層なので、`--restricted` のような新しいフラグへの追随が遅れる。推奨は「**agy と devin は ACP、Claude と Codex はネイティブの stream-json / JSONL**、内部イベントは ACP の語彙に正規化」。アダプタは 4 個ではなく 2 系統で済む。

親案の OSS 一覧への訂正:
- `sublang-ai/cligent` の組み込みアダプタは **Claude Code・Codex・OpenCode の 3 つ**（README）。Gemini / agy も devin も無い。各社 SDK に乗る方式で、★54。設計の参考にはなるが依存先にはしない。
- `BoundaryML/baml` は LLM 呼び出しそのものを握る前提の道具で、サブスク CLI を外から駆動する工場には噛み合わない。
- `jsonrepair` は 5-1 の理由で主経路から外す。

---

## 6. 論点 4：Effect v4 ＋ `effect-machine`

### 6-1. 互換性（ブリーフの疑いへの回答）

**壁は無い。** `@typeonce/effect-machine@0.48.0` の peer は `effect ^4.0.0`。`@effect/schema` との分裂も無い（v4 では `effect/Schema` に統合済みで、effect-machine も v4 のみを見ている）。

実際に踏む罠は別にある:
- **`@effect/workflow`・`@effect/cluster`・`@effect/experimental` を npm から入れてはいけない**。これらは v3 系（peer `effect ^3.22`）で、v4 では `effect/workflow` などのサブパスに吸収されている。エージェントが古い知識で `bun add @effect/workflow` すると、v3 と v4 の `effect` が 2 つ入る。`doctor` かロックファイル検査で禁止する。
- **`effect/unstable/*` というパスは存在しない**。「unstable」はモジュールの安定度タグのこと。
- **`@effect/*` は `effect` と同じ版に固定**（`@effect/sql-sqlite-bun@4.2.1` の peer は `effect ^4.2.1`）。
- **effect-machine は若くて速い**（4 か月半で 0.48、スナップショットの符号形式は既に 1 回互換を切っている）。版を完全固定し、自前の薄いインターフェース越しに使い、**そのスナップショットを永続化の正本にしない**。

### 6-2. 責務境界（二重状態管理を避ける切り方）

| 部品 | 担当 | 採否 |
|---|---|---|
| 自前 `events` テーブル（`effect/sql` ＋ `@effect/sql-sqlite-bun`） | **唯一の正本** | 採用 |
| 自前 `GraphIR` | **パイプラインごとに変わる**形（ユーザーが書く配線） | 採用 |
| `effect-machine` | **エンジンの版ごとに固定**の形（ノード実行と Gate の一生）。遷移の合法性を型と静的検査で守る | 採用（下記の使い方に限る） |
| `effect/workflow` | — | **不採用** |
| `effect/eventlog` | — | **不採用** |
| `ClusterMachine` | — | **不採用** |

不採用の理由:
- **`effect/workflow`**: 耐久性を得るにはクラスタ（`SingleRunner` ＋ `SqlMessageStorage`）を立てる必要があり、SQLite の中に 2 つ目の耐久ストアが生まれる（1-2）。`Activity` は replay 方式で不変条件 1 に反する。Gate の待機は `gates` テーブルの 1 行、期限は `due_at` 列と起動時スキャンで足りる。
- **`effect/eventlog`**: 端末間同期のためのジャーナルで、Run 単位の密連番・「保存してから流す」1 トランザクション・投影更新とは目的が違う。
- **`ClusterMachine`**: 自前のストレージを「正」と宣言しており、`events` と競合する。

`effect-machine` の使い方:
- 機械は **「次に何が合法か」を決める純粋な規則**として使う。CLI の起動などの副作用を機械の `invoke` に入れない（再開時に「active invokes restart」するので、CLI が二重起動する）。副作用はエンジンの実行器が、コミット済みイベントに反応して行う。
- メモリ上の機械インスタンスは**イベントから畳み込んで復元するキャッシュ**。再起動時は events を読み直して作り直す。
- ホスト無しで「スナップショット ＋ イベント → 次のスナップショット」を純粋関数として呼べるかは README からは断定できない（`MachineTest.run` が「pure planner traces」を見るとあるので内部には存在する）。**【未検証】** → M1 の最初に確かめる。呼べないなら `LocalMachine` を上記のキャッシュとして使う。

機械の数を減らす:
- **Node Execution Machine** と **Human Gate Machine** の 2 つだけを一次の機械にする。どちらも形が固定の一生を持つ。
- **Run Machine は機械にしない**。Run の状態（`WaitingGate`、`PausedBudget` …）は、動的に増減するノードと Gate の状態から**導出される投影**。これを独立した機械にすると、ノード側と Run 側が食い違う瞬間が必ずできる。
- **Actor / Game Unit Machine はエンジンから外す**。`Walking` や `Idle` は画面のアニメーション状態で、blueprint 自身が「座標レスイベント ＋ クライアント側マッピング」と決めている。

### 6-3. 「到達不能状態やデッドロックを 100% 検出」は言い過ぎ

- `effect-machine check` は機械 1 つずつの検査。**ノード × Gate × スケジューラの組み合わせで起こる行き詰まり**（全ノードが待ちで、開いている Gate も無い、等）は見ない。
- サービスに依存する計画コールバックを持つ機械は CLI では検査できない（1-3）。
- 補うもの: `decide`（状態 ＋ コマンド → イベント列）と `evolve`（状態 ＋ イベント → 状態）に対する性質ベーステスト。「乱択したコマンド列からどう進んでも、終端でない状態には必ず有効なコマンドか外部入力待ちがある」「並列ブランチ間のイベント順を入れ替えても最終状態が同じ」を機械的に確かめる。

---

## 7. 論点 5：動的ノード展開

### 7-1. 見積もりの評価

「封筒とイベント種別には最初から入れる」は賛成。後から ID 体系を変えるのは高くつく。一方で **+300〜450 行は順調な経路だけの数字**。

| 親案に無い項目 | 内容 |
|---|---|
| 子ノードの安定キー | 添字（`branchIndex`）で識別すると、再開時にリストの順序や長さが変わった瞬間にキャッシュが別の項目へ付く。`map(items, step, { key: item => string })` を必須にし、`doctor` で強制 |
| 展開リストの記録 | 展開時に `map.expanded { keys, items: BlobRef }` を記録し、再開時は**記録を使う**。再計算しない |
| 部分再開 | `Effect.forEach` は既定で 1 つ失敗すると兄弟を中断する。健全な 4 本の CLI セッションを巻き添えで殺し、サブスク枠を捨てることになる。既定を「全ブランチを最後まで走らせて個別に結果を記録」にし、再開は成功していない実行 ID だけ |
| 合流 | 子がそれぞれ別のポートで終わりうる。`map` ノード自身の出力ポートを決める**純粋な合流関数**（版つき、キャッシュキーの一部）が要る |
| 書き込みブランチのマージ | `write_exclusive` な Step を `map` すると N 本の worktree を 1 本に戻す必要が出る。衝突時の扱いまで含めると、これだけで見積もりを超える。**v1 では `map` の本体を `readonly` / `empty` に限定**し、書き込みの並列は「複数案を作って 1 つ選ぶ」形（マージ不要）だけ許す |
| ベンダー単位の流量制御 | 1 つのサブスクに N 本同時に投げるとレート制限に当たり、ブランチごとの再試行が嵐になる。再試行はブランチではなく**ベンダーアカウント単位のプール**で行う。`maxConcurrent` とステーション定員に加えて第 3 の上限が要る |
| キャッシュキー | 実行器の版・入力ハッシュ・上流出力・基点 Tree SHA・配役（モデルと effort）を含める。配役を変えた `fork` で古い結果が再利用されないように |
| 順序と決定性 | `seq` は単一ライターの到着順なので、同じ Run をやり直すと並列ブランチ間の順序は変わる。これは問題ない（エンジンは再生しない方式）。必要なのは「**投影が順序に依存しない**」こと。6-3 の入れ替えテストで担保する |

修正見積もり: データ構造は M1 から。実装は `par`（静的）を先に、`map`（読み取り専用の本体）を M4 で。テスト込みで **1,000〜1,500 行**。

### 7-2. 封筒の欠陥

blueprint の封筒は `path: string[]`・`iter: number[]`・`branchIndex?: number` を別々に持つ。ループの中の `map` の中のループ、のように入れ子が交互になると、**どの周回番号がどの階層のものか復元できない**。1 本の構造化パスにまとめる:

```ts
type PathSeg =
  | { node: string }
  | { node: string; iter: number }     // loop の周回
  | { node: string; key: string }      // map の項目キー
// 例: [{node:"verify_loop", iter:2}, {node:"review_map", key:"src/a.ts"}, {node:"review"}]
// execId = hash(path, attempt)
```

### 7-3. `graph.patched` を捨てる

`map` の本体を**静的なサブグラフのひな形**とし、実行時の展開は「ひな形をキーの数だけ実体化する」だけにする。必要なイベントは `map.expanded` の 1 種で、任意のグラフ差分は要らない。
- `doctor` の保証が実行中も保たれる（横断矛盾 7 の解消）。
- Canvas は「ひな形 × N」を描けばよく、任意差分の再レイアウトを考えなくてよい。
- 型の面でも、ひな形を記号的な 1 項目で 1 回だけ空回しすれば `GraphIR` が得られる。データ依存で形が変わる構造は追跡できないので、最初から書けなくしておく。

---

## 8. 論点 6：並列実行と worktree

### 8-1. 親案の事実誤認

| 親案の記述 | 実際 |
|---|---|
| Conductor / Superset / Cursor は worktree 作成直後に `node_modules` を CoW 複製する | Cursor 公式は `npm ci` を setup に書く例で、symlink 非推奨。Conductor も setup script で `npm install`。CoW の記述は見つからない（Superset は未確認）。**出典の無い一般化** |
| CoW 複製は約 0.5〜1 秒 | この Mac で 2.63 秒（12,917 ファイル）。`bun install`（clonefile）の 1.69 秒より遅い |
| Linux は `cp --reflink=auto` または OverlayFS | ext4 は reflink 非対応。`--reflink=auto` は失敗せず**黙って実コピー**になる（毎回 574 MB を実際に消費）。bwrap の `--overlay` は 0.11.0 からで、Ubuntu 24.04 は 0.9.0 |
| `bwrap --unshare-net` で固定ポート衝突が消える | 仕組みは正しい。ただし Ubuntu 24.04 既定では capability が剥がされ、bwrap が成立しない（1-6） |
| Mac は `portless` | `portless` はホスト名で振り分ける **HTTP リバースプロキシ**。`PORT` を読む dev サーバー向けで、`:3124` に直結する SpacetimeDB のような**固定ポートの非 HTTP サービスには効かない**。親案が動機に挙げた例そのものを解決しない |

### 8-2. 修正案

**(1) 依存の用意は「毎回 `bun install`」でよい。CoW 基盤は作らない。**
ウォームキャッシュからの `bun install --frozen-lockfile --offline` は 2〜7 秒。AI の 1 Step が分単位なので誤差。ext4 では hardlink バックエンド（Linux 既定）でディスク増分はほぼゼロ。Btrfs / XFS のパーティションを切る必要も、OverlayFS も要らない。

**(2) 共有キャッシュの汚染を権限で封じる。**
hardlink は全 worktree が同じ inode を指すので、未検証コードが 1 ファイル書き換えれば全 Run に波及する。インストールは準備箱（`fck-prov`）だけが行い、キャッシュと `node_modules` はツール箱（`fck-tool`）から**読み取り専用**にする（所有者が違うので Unix 権限だけで成立）。`node_modules/.cache` や `.vite` のように書き込みが要る場所は、環境変数で外へ逃がすか tmpfs を被せる。どうしても `node_modules` に書くリポジトリだけ `--backend=copyfile` に落とす（リポジトリ単位の設定）。Bun は依存のライフサイクルスクリプトを `trustedDependencies` 以外は実行しないので、親案が挙げる「悪意ある `postinstall`」は既定でかなり塞がっている。

**(3) worktree ではなく「信頼できる GIT_DIR ＋ 信頼しない作業ツリー」。**
`git worktree` は全 worktree が 1 つの `.git` を共有し、箱の中から書ける必要がある。そこに `hooks` や `config`（`core.fsmonitor`、`filter.*`）を仕込まれると、後でエンジンが箱の外で git を実行した瞬間にコードが走る（サンドボックス脱出の定番経路）。`FETCH_HEAD` を避けても、ref ロックや自動 gc の競合は残る。
- エンジンは Run ごとに **自分の所有する GIT_DIR**（エンジン UID のみ書き込み可）を持ち、`--work-tree` で作業ディレクトリを指してスナップショットを取る。設定とフックは信頼できる側のものだけが使われる。
- エージェントが `git diff` や `git log` を使えるよう、作業ディレクトリ側には使い捨ての `.git`（`git clone --shared` 相当、オブジェクトは読み取り専用で共有）を置く。こちらは一切信頼しない。
- 共有オブジェクトストアを書き換える操作（fetch・gc）は、リポジトリごとに 1 本の直列化されたファイバーに通す。`gc.auto=0`。
- 親案の `git fetch --no-write-fetch-head origin <SHA>` はそのまま採用。

**(4) ポート衝突は「排他資源の宣言」を基本に、netns を加速策にする。**
Step 定義に `exclusive: ["tcp:3124"]` のような資源宣言を持たせ、スケジューラがホスト単位のセマフォで直列化する。blueprint のステーション定員と同じ仕組みの一般化で、OS を問わず 100% 効く。Linux のツール箱は `--unshare-net` で独立ループバックを持つので、そこでは宣言を無視して並列に走らせてよい。Mac の開発モードでは直列になるだけで、壊れない。`portless` は工場の検査経路には入れない（人間が dev サーバーを見るときの道具）。

**(5) `--unshare-net` で実際にハマる点（ツール箱の仕様として先に決める）**

| 罠 | 対処 |
|---|---|
| Ubuntu 24.04 で bwrap が成立しない | VM 構築時に `bwrap` 用 AppArmor プロファイルを入れる |
| DNS が無いので、外へ問い合わせるツールがタイムアウトまで固まる | `CI=1`、`DO_NOT_TRACK=1`、各種テレメトリ無効化の環境変数を箱の既定にする |
| Playwright がブラウザを取りに行く／Chromium の namespace sandbox が動かない | ブラウザは準備箱で入れて読み取り専用で見せる。箱の中で userns を許すか、Chromium 側のサンドボックスを切る。`/dev/shm` を tmpfs で用意 |
| ローカル DB | 箱ごとに検査コマンドの中で起動・終了する。常駐デーモン共有はしない。Docker 前提（testcontainers 等）のテストは箱の中では動かないので、`doctor` が検出して `inconclusive` にする |
| Unix ソケット | パス型は共有マウント越しに他の箱と混ざる。`/tmp` と `XDG_RUNTIME_DIR` を箱専用にする。抽象ソケットは netns ごとなので自動で分かれる |
| `bun install`・`git fetch` ができない | 仕様。準備箱とエンジンの仕事 |

srt をツール箱に使う場合は、Linux で Unix ソケットが既定ブロック、userns 作成も既定禁止（1-6）なので、テストランナーやブラウザがさらに落ちやすい。ツール箱は bwrap を直接使い、マウントを「既定で何も見せない」側から組むのを推奨（srt は読み取りが既定で全域可）。

**(6) 他プロダクトからさらに盗むもの**

| 出典 | 盗むもの |
|---|---|
| Conductor / Claude Code `-w` | `.worktreeinclude`（git 管理外で写すべきファイルの宣言）を標準にする |
| Cursor | リポジトリごとの明示的な setup コマンド。「symlink しない」 |
| Codex Cloud | 「セットアップはネットあり、エージェントはネットなし」の二段構え（＝準備箱とツール箱） |
| Ona（旧 Gitpod）の prebuild | ロックファイルのハッシュをキーにした準備済み `node_modules` のひな形。ext4 では `cp -al`（ハードリンクの木構造コピー）で秒未満・ディスク増分ゼロ。ひな形が別 UID 所有・読み取り専用なら安全 |
| Stryker | ミューテーションテストは自前で作業コピーを作る。親案の「ミューテーション側にだけ使い捨てコピー」は多くの場合ツール任せでよい |

Jujutsu は保留。作業コピーの自動スナップショットは魅力だが、4 CLI とそのプロンプトはすべて git 前提で、追加ワークスペースでの git 互換の現状は確認できていない **【未検証】**。

---

## 9. 再設計の全体像

```
サテライト（常時起動・秘密ゼロ）: events と BLOB の鏡 / 3 画面配信 / 回答の郵便受け
        ▲ 追記レプリケート            ▼ 回答を取りに行く
┌──────────────────────── セル（Linux 1 台）────────────────────────┐
│ エンジン [fck-ctl]                                                │
│   GraphIR 実行（Step = データ ＋ 登録済み実行器）                 │
│   SQLite events（唯一の正本）/ gates / blobs                      │
│   信頼できる GIT_DIR（スナップショット・ship）/ GitHub App 鍵     │
│   MCP サーバー: run / check / add_dependency / submit_<port>      │
│        │ Unix ソケット                                            │
│ エージェント [fck-claude | fck-codex | fck-agy | fck-devin]       │
│   ベンダー専用ホーム（ログイン 1 つ・会話履歴）                   │
│   ネイティブのシェル無効、編集は自前ツール、実行は MCP 経由       │
│                                                                   │
│ ツール箱 [fck-tool] bwrap: 網遮断・独立 lo・専用 /tmp・専用 PID   │
│   worktree 読み書き / node_modules 読み取り専用 / 資格情報ゼロ    │
│ 準備箱 [fck-prov] レジストリのみ外向き可・スクリプト無効          │
└───────────────────────────────────────────────────────────────────┘
```

親案からの差分を 1 行ずつ:
1. Control Plane を別マシンに出さない。常時起動にするのは鏡と郵便受けだけ。
2. AI から実行を奪わない。実行の場所をツール箱に移す。
3. 境界は UID。bwrap はネットワークと名前空間のためだけ。macOS ネイティブは信頼済み専用。
4. 構造化出力は「ポート別の提出ツール」1 本。`--json-schema` 併用と `jsonrepair` は捨てる。
5. `effect/workflow`・`effect/eventlog`・`ClusterMachine` は使わない。機械はノード実行と Gate の 2 つ。
6. `graph.patched` を捨て、`map.expanded` ＋ 静的ひな形。封筒は構造化パス 1 本。
7. CoW 基盤を作らない。`bun install` ＋ 読み取り専用キャッシュ。`portless` ではなく排他資源宣言。

---

## 10. 採用前に確かめるべきこと（スパイク一覧）

| # | 確かめること | いつ | 外れた場合 |
|---|---|---|---|
| S1 | `effect-machine` の遷移をホスト無しの純粋関数として呼べるか | M1 冒頭 | `LocalMachine` をイベントから復元するキャッシュとして使う |
| S2 | `claude --restricted` ＋ MCP の `run` で、ネイティブ Bash と同等に実装が進むか（同一課題で比較） | M2 | Claude はネイティブのコマンド単位サンドボックスに切り替え |
| S3 | `codex exec --disable shell_tool` でパッチ適用が残り、MCP の `run` を使うか。`tool_timeout_sec` の既定値 | M4 | Codex は権限プロファイルで `~/.codex` を `deny` したネイティブ実行 |
| S4 | agy / devin の ACP で、実行系ツールを権限要求で拒否し MCP へ誘導できるか。クライアント側ターミナルを使うか | M4 | この 2 つは実装役から外し、読み取り専用の審査役に限定 |
| S5 | ヘッドレスの Claude で MCP ツールの許可指定が期待どおり効くか。提出後のターン終了のさせ方 | M2 | 提出後にエンジンがプロセスを終了させる |
| S6 | 東京 VM（ext4）での `bun install` 実測と、`bwrap` 用 AppArmor プロファイルの動作 | M2 前 | 実測が遅ければ `cp -al` のひな形方式を先に入れる |
| S7 | ベンダー専用 UID で 4 CLI がヘッドレスにログインを保てるか（特に agy と devin） | M4 前 | 当該ベンダーのみ bwrap のマウント分離に切り替え |
| S8 | `effect/ai` の `McpServer` と構造化出力変換の実 API | M2 | 公式 MCP SDK を使う |

今回試していないこと: 推論を伴う CLI 実行（`--json-schema` と MCP の同時指定時の実挙動など）、Linux 上での一切の実測、Keychain の値の読み出し、Superset と Jujutsu の現状確認。

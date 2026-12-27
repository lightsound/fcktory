# fcktory 技術設計（論点 1〜6・銀の弾丸案）独立批判レビュー＆再設計

- 担当: Claude Opus 5.5（独立レビュー）
- 日付: 2026-12-18
- 審査対象: `lightsound/fcktory` `docs/technical-decisions.md`（commit `33dc4e3`）／ `docs/architecture-blueprint.md`
- 方針: 親案に寄せず、一次情報（npm レジストリのメタデータ、パッケージ tarball の実ファイル、手元 CLI の `--help`、手元での実測）で裏を取ったうえで批判と再設計を行う。既存リポジトリ・VM・CLI のログイン状態には一切触れていない（作業は `/tmp` に展開した tarball と使い捨てディレクトリだけで行い、終了時に削除した）。

---

## 0. 一次確認したファクト一覧（根拠）

| # | 確認内容 | 結果 | 方法 |
|---|---|---|---|
| F1 | `effect` latest | **4.2.1**（`prev` 3.22.6） | `npm view effect dist-tags` |
| F2 | `@typeonce/effect-machine@0.48.0` 依存 | **peer `effect: ^4.0.0`**、devDeps は `effect 4.1.5`。依存は `effect` だけ | `npm view … peerDependencies devDependencies` |
| F3 | effect-machine の import 先 | `effect/cluster`(22)・`effect/reactivity`(15)・`effect/rpc`(9)・`effect/sql/SqlClient`・`effect/sql/Migrator` など。**どれも `@stability unstable` のモジュール** | tarball の `dist` を grep |
| F4 | effect 4.2.1 の exports | `./workflow` `./eventlog` `./cluster` `./rpc` `./sql` `./process` … がトップレベルのサブパスとしてある（`unstable/` 接頭辞なし）。各 `index.d.ts` に `@stability unstable` の注記 | `package.json` の exports と `dist/workflow/index.d.ts` |
| F5 | npm の `@effect/workflow` | **0.19.1 は v3 系**（peer `effect ^3.22.1`） | `npm view` |
| F6 | npm の `@effect/schema` | 0.75.5（v3 時代の別パッケージ） | `npm view` |
| F7 | `@effect/sql-sqlite-bun` / `@effect/platform-bun` | ともに 4.2.1 | `npm view` |
| F8 | effect-machine の README | 「pre-1.0。**破壊的変更は minor で出す**」「`@effect/*` は `effect` と同一版に揃えよ」「`ClusterMachine` は effect 4.1.5 以上が必要」。0.44→0.48 を約 5 週間で出している | README と `npm view time` |
| F9 | `Machine.toStep` / `MachineStep` | `start / send / settle` が `Exit` と **work 記述子**を返し、「ユーザーコードは呼ばない。work はホストが評価する」（0.48.0 で追加） | `dist/Machine.d.ts` |
| F10 | `effect-machine check --json` | 実在する。ただし README に「**`bounded` での合格は証明ではない**」「Effect サービスを渡せないので、サービスを要するガードは planning failure になる」とある。devtools は **Node.js 22.22 以上**が必要 | devtools の README と `dist/bin.js` |
| F11 | `DurableDeferred` | 「完了値は **workflow engine が永続化する**」。永続化できるバックエンドは `ClusterWorkflowEngine`（cluster の SQL ストレージ）で、`WorkflowEngine.layerMemory` は永続しない | `dist/workflow/*.d.ts` と `dist/cluster` |
| F12 | `effect/eventlog` の EventJournal | エントリは `id: Uint8Array`（ブランド付き）、`payload: Uint8Array`、`remoteSequence`。暗号化つきのリモート同期向けの設計 | `dist/eventlog/EventJournal.d.ts` |
| F13 | `claude --restricted`（2.1.352） | コードを実行する組み込みツール（Bash 等）と WebFetch を、**`--tools` で名指ししない限り**外す。user/project/local の settings を無視し、ファイルツールを作業ディレクトリに閉じ込め、**settings・git・ツール設定ファイルへの書き込みは人間か permission handler だけが承認できる** | `claude --help` |
| F14 | `claude --bare` | 「OAuth と keychain は読まない」→ **サブスク認証と両立しない** | `claude --help` |
| F15 | Claude Code 組み込みサンドボックス | バイナリに `allowUnsandboxedCommands` / `failIfUnavailable` / `excludedCommands` / `autoAllowBashIfSandboxed` / `enableWeakerNestedSandbox` のキーがある | バイナリを grep |
| F16 | `codex exec`（0.171.0） | `--output-schema <FILE>`、`-c` によるインライン上書き、`--ignore-user-config`（「auth は `CODEX_HOME` を使い続ける」）、`--ephemeral`、`resume`、`fork`、`--worktree`。features に `shell_tool`・`unified_exec`（stable, true）があり、`--disable` で切れる見込み | `codex exec --help` と `codex features list` |
| F17 | `agy`（1.6.0） | `--settings` は「settings.json のキー。保存されない」、`--json-schema`。**既定では共有 CLI サーバー（デーモン）に接続するか、なければ起動する**。`--no-server` で組み込みに切り替わる。`agy mcp add` は**永続的に書き込む**。`agy acp` がある | `agy --help` と `agy server --help` |
| F18 | `devin`（3000.17.20） | `--process-model daemon\|in-process`（daemon は共有）、`--sandbox`（Research Preview）、`acp --agent-type review\|…` | `devin --help` と `devin acp --help` |
| F19 | 資格情報の置き場所（macOS） | codex は `~/.codex/auth.json`（平文）、agy は `~/.gemini/antigravity-cli/antigravity-oauth-token`（平文・0600）、devin は `~/.local/share/devin/credentials.toml`（平文）、Claude は macOS Keychain（Linux では `~/.claude/.credentials.json`） | `ls`（中身は見ていない） |
| F20 | セッションの置き場所 | Claude は `~/.claude/projects/<cwd をサニタイズした名前>/`（**cwd に紐づく**）、Codex は `~/.codex/sessions/YYYY/…`、agy は `conversations/*.db` と共有デーモン、devin は「現在のディレクトリのセッション一覧」（cwd に紐づく） | `ls` |
| F21 | srt の macOS Seatbelt プロファイル | `mach-lookup` で **`com.apple.SecurityServer` と `com.apple.securityd.xpc` を常に許可** | `@anthropic-ai/sandbox-runtime@0.0.83` の `dist/sandbox/macos-sandbox-utils.js` |
| F22 | srt の読み取り既定 | 「**既定では読み取りはどこでも許可**」（denyRead 方式）。`credentials.mode:"mask"` は箱の中にはセンチネルを置き、プロキシが外向き通信のときだけ本物に差し替える。ただし **TLS 終端が必須で、ファイルのマスクは Linux のみ（macOS では deny になる）** | srt の README |
| F23 | srt × Ubuntu 24.04 | `kernel.apparmor_restrict_unprivileged_userns` が既定で有効なため、**sysctl で 0 にするか AppArmor プロファイルが要る**。bubblewrap・socat・ripgrep も必要 | srt の README |
| F24 | srt 内での入れ子 userns | 既定で禁止（EPERM）→ **Chromium／Electron の namespace サンドボックス**、rootless podman、入れ子の bwrap が動かない | srt の README |
| F25 | srt の Linux ネットワーク | netns を丸ごと外し、プロキシ経由だけで通信する。**ループバックは箱ごとに独立**（`allowLocalBinding` は無視される） | srt の README |
| F26 | Bun 1.4.6 のバックエンド実測（macOS APFS、sample-app-b の lock、132 パッケージ・574MB、キャッシュは温まった状態、`--ignore-scripts`） | **clonefile 0.54s / hardlink 4.44s / copyfile 5.41s** | 手元での実測 |
| F27 | hardlink バックエンドの inode | node_modules 内のファイルの**リンク数が 2 で、グローバルキャッシュ（`~/.bun/install/cache`）と同じ inode を共有**している。clonefile は 1 | `stat` |
| F28 | portless 0.19.0 | 4000〜4999 のランダムなポートを **`PORT` 環境変数で渡す**だけ。443 番と CA のシステム信頼ストア登録に sudo を求める | portless の README |
| F29 | OSS の実在 | `@agentclientprotocol/sdk` 2.15.0、`@agentclientprotocol/claude-agent-acp` 0.118.1（旧 `@zed-industries/claude-code-acp`）、`@zed-industries/codex-acp` 0.16.0、`acpx` 0.27.0（ヘッドレス ACP クライアント CLI）、`@sublang/cligent` 0.41.0（**素の `cligent` は npm から unpublish 済み**。対応は Claude Code・Codex・OpenCode のみで agy・devin は非対応）、`@openai/codex-sdk` 0.179.0、`jsonrepair` 3.15.0、`@boundaryml/baml` 0.226.3、`@cacheplane/partial-json` 0.3.1、`portless` 0.19.0、`@anthropic-ai/sandbox-runtime` 0.0.83 | `npm view` |

---

## 論点 1：実行トポロジ

### 親案の評価
- **賛成できる点**: 管制（CP）と手足（Worker）を論理的に分け、Worker は外向き接続だけにし、GitHub の秘密を CP だけに置く。これは正しい。
- **見落としと破綻リスク**
  1. **「Layer を差し替えれば同じバイナリで分割できる」は楽観的すぎる。** インメモリの Transport は、重複配信、リース切れ、部分障害、遅れて届く結果（ゾンビ Worker の結果報告）を一切起こさない。そのため分割した日に初めて「at-least-once 配信と fencing の欠如」というバグが噴き出す。分散を後付けすると Layer の差し替えでは済まず、プロトコル意味論の全面改修になる。
  2. **Worker のアフィニティは最適化ではなく正しさの制約である**（F20）。Claude のセッションは cwd パスにひもづき、devin も cwd 単位、agy は共有デーモンの中にある。修正ループで `resume` するには、**同じマシン・同じ `$HOME`（または `CLAUDE_CONFIG_DIR` / `CODEX_HOME`）・同じ絶対パスの worktree** が揃っている必要がある。親案はこれを一切扱っていない。
  3. **blueprint の「使い捨て `$HOME`」と真っ向から衝突する。** サブスクのトークン（F19）とセッション（F20）はどちらも `$HOME` の下にある。使い捨て HOME にトークンをコピーすると、CLI がリフレッシュしたときに**ローテーション後のリフレッシュトークンが使い捨て側に書かれて元のトークンが失効**する（ローテーション型 OAuth の典型的な事故）。次のランが `auth_required` で全滅する。
  4. **Artifact とコードの経路が未定義。** CP が `ship` するには Worker が作ったツリーが CP の手元に要るが、その転送方法が書かれていない。
  5. **常時起動の CP をどこに置くかが未定義。** Mac はスリープし、東京 VM は 01:00 JST に止まる。どちらも「常時起動」にならない。

### 修正結論（再設計）
- **単位を「Lane」にする**: 書き込み worktree 1 本と、その上で続く AI セッション系譜をまとめて Lane と呼ぶ。Lane は 1 台の Worker に**リース（fencing token 付き）**で束縛する。同じ Lane のステップは必ずその Worker に配車する（sticky）。
- **正（truth）は CP 側のスナップショットだけ。セッションはキャッシュ扱い。** ステップ完了ごとにエンジンがツリーを確定させ、**`git bundle`（base からの差分）を CAS blob として CP に PUT** する。CP は自分のミラーに取り込み、Tree SHA を検証する。Worker が死んだりリースが切れたりしたら、別の Worker が CP のスナップショットから Lane を再水和し、**新しいセッション＋エンジンが書く引き継ぎ要約**で続ける。ベンダー独自形式のセッションファイル（jsonl や db）を Worker 間で運ぶことはしない（壊れやすく、秘密が混入しうる）。
- **CLI ごとの設定ディレクトリは永続にし、ベンダー別に固定する**: `CLAUDE_CONFIG_DIR=/var/lib/fcktory/vendors/claude`、`CODEX_HOME=…/codex` など。使い捨てにするのは**ツール実行箱の `$HOME` だけ**。worktree の絶対パスは `/work/<lane-id>` のように決定論的に決める（resume で cwd が一致するように）。
- **Artifact**: SHA-256 の CAS に PUT if absent で置き、分割アップロードに対応する。耐久イベントには `BlobRef` だけを載せる。大きなログは一時ストリームで流し、終了時に blob として確定する。
- **Worker プロトコルはローカル同居でも分散と同じ意味論で動かす**: リース、heartbeat、fencing token、`execId` 単位の冪等 ACK、遅れて届いた結果の破棄。`effect/rpc` の `RpcGroup` を HTTP か WebSocket で張り、同居時もループバックで同じ RPC を通すのが安い保険になる。
- **CP の置き場所**: 初期は Mac か VM のどちらか 1 台に同居で構わない。ただし「閲覧と Gate 回答を止めたくない」要件が本物なら、CP は**自動停止しない小さな常時起動ホスト**に置き、自動停止する VM と Mac は Worker 専用にする。VM の停止時は SIGTERM を受けて drain し、Lane をスナップショットしてリースを返す。

---

## 論点 2：サブスク CLI のログイン維持 × サンドボックス隔離（最重要）

### 親案の誤り
1. **`--restricted` で実装 AI から Bash を奪うと、AI 自身のフィードバックループが死ぬ。** 「書く → 型チェック・テスト → 直す」の内側ループは、現行のコーディングエージェントの品質の源泉である。これをパイプラインの外側ループ（ステップ往復）に置き換えると、往復のたびにプロセス起動、resume、文脈の再読込、キュー待ちが挟まり、1 回の内側の反復が秒から分の単位に膨らむ。結果として、AI が「試さずに推測で直す」モードに落ちて品質も劣化する。**親案のままでは実装ステーションが崩壊する。**
2. **`--restricted` にあたる機能は Claude にしかない**（F13）。`codex -s workspace-write`・`agy --sandbox`・`devin --sandbox` は「実行を奪う」ものではなく「実行を箱に入れる」もので、同列に並べたのは誤り。しかも `--restricted` は settings・git・ツール設定ファイルへの書き込みに permission handler を要求するので、ヘッドレス実行で `--permission-prompt-tool` を用意しないと正当な編集が止まりうる（要実測）。
3. **「srt で包めば Keychain と OAuth は 100% 壊れずに動く」は、"動く" と "安全" を混同している。** srt の macOS プロファイルは `com.apple.SecurityServer` と `securityd.xpc` への Mach 通信を**常に許可**している（F21）。これは Keychain を動かすための穴であり、**同じ箱の中で動く悪意あるテストも同じ穴を通れる**。`/usr/bin/security` で Claude の資格情報アイテムを読めるかどうかは、アイテムの ACL 次第（要カナリア実測。本レビューでは資格情報に触れない制約のため未実施）。さらに srt は**既定で全域を読み取り可**（F22）なので、denyRead の書き漏れがそのまま流出になる。
4. **「AI ステップごとに 1 ベンダーの認証パス以外を denyRead」では、そのベンダー自身のトークンは守れない。** AI の Bash の子プロセス（＝未検証のテストや `postinstall`）は、親の CLI と同じ箱、同じ UID で動く。Linux では 4 社とも平文のファイルである（F19）。
5. **agy と devin には共有デーモンの罠がある**（F17, F18）。agy は既定で共有 CLI サーバーに接続し、devin は daemon プロセスモデルを持つ。**`agy` プロセスを srt で包んでも、実際の仕事は箱の外のデーモンがしている**可能性がある。`agy --no-server` と `devin --process-model in-process` を必須にしなければ隔離は成立しない。
6. **Ubuntu 24.04（GCP の標準イメージ）では、何もしないと bwrap が動かない**（F23）。プロビジョニングで sysctl を設定するか、AppArmor プロファイルを入れることが前提条件になる。

### 真の銀の弾丸：「ベンダー別 UID の外殻 ＋ エンジンが提供する exec ブローカー ＋ 無認証のツール箱」
狙いは**「AI の内側ループの速度は保つ。ただしトークンと未検証コードを同じ UID・同じプロセス木に置かない」**こと。

```
[fk-engine UID]  CP/Worker 本体（GitHub 秘密は Worker 機には無い）
   │ spawn (sudo -u / systemd-run --uid)
   ├─[fk-claude UID] claude -p --restricted --tools Read,Edit,Write,Glob,Grep
   │      --mcp-config '{"fcktory":{"type":"http","url":"http://127.0.0.1:P/x/<execCap>"}}' --strict-mcp-config
   │      HOME/CLAUDE_CONFIG_DIR=/var/lib/fcktory/vendors/claude (0700, 自分のトークンだけ)
   │      srt: egress = api.anthropic.com 系 + 127.0.0.1:P のみ
   │        └─ MCP tool  fcktory.exec({argv|checkId, timeoutMs})  ──┐
   ├─[fk-codex UID] codex exec --disable shell_tool --disable unified_exec(要実測) -c mcp_servers.fcktory.url=…
   └─ …                                                            │
[fk-tool UID]  ← exec ブローカー（エンジン側プロセス）が起動 ◄────────┘
   bwrap/srt: netns 無し(テスト) or registry だけ許可(インストール)、使い捨て HOME、
   worktree は rw、golden node_modules は CoW、ベンダー HOME はすべて不可視（UID 0700）
```

- **AI のツール実行は fcktory の MCP ツール `exec` に置き換える。** 実行するのはエンジン（ブローカー）で、場所は**別 UID の無認証ツール箱**。ローカルで実行するのでレイテンシはネイティブの Bash とほぼ同じで、内側ループはそのまま残る。
- **副次的に大きな利点がある**: AI が何を実行したかをエンジンが**構造化して一次取得**できる（CLI のストリームをパースする必要がなくなる）。結果を `(treeSha, argv)` でキャッシュすれば、TAKT 流の `sourceFingerprint` や `Machine Checked` の自動注入がほぼ無料で手に入る。`actor.activity(toolKind=execute)` もブローカーが直接発行できる。
- **ベンダー間の窃取は UID で構造的に封じる**（Linux）。各ベンダーの HOME は 0700。CLI 本体の外向き通信は srt で自社 API と 127.0.0.1 のブローカーだけに絞る。
- **残るリスクと対策**
  - シェルを切れない CLI（agy、devin の現行版）は、自分のトークンだけは盗まれうる。そこで (a) 実装ロールには使わず、読み取り専用の設計案やレビューに回す、(b) どうしても使うなら CLI ごと microVM に入れる（後述）。
  - 「トークンを worktree に書いて PR に混ぜる」密輸経路が残る。`ship` の直前に**差分の秘密スキャン**（gitleaks 等の決定論ツール）を必須ゲートにする。
  - プロンプトインジェクションで AI 自身が許可済みの API へ漏らす経路も残るが、トークン本体は AI の文脈に入らないので影響は小さい。
- **macOS の現実解**: Claude のトークンはログインユーザーの Keychain にあるので、ベンダー別 UID は現実的でない。代わりに**ツール箱の方を別 macOS ユーザー（`fk-tool`）で動かす**。別ユーザーのプロセスは、他ユーザーのログイン Keychain と 0700 のホームを読めない。worktree はグループ ACL で共有する。これは安くて効く。より強くするなら、ツール箱を **Apple `container`（1 コンテナ＝軽量 VM、固有 IP）**に入れれば、論点 6 の固定ポート問題も同時に消える。Mac 上で srt 単体に頼るのは、信頼済みリポ限定にとどめる。
- **強化オプション**: ツール箱を gVisor（`runsc`、KVM 不要）または Firecracker 系の microVM にする。srt の資格情報マスク（F22）は Linux のファイルなら有効だが、リフレッシュ応答で本物のトークンが箱の中へ戻る問題があり、CLI 本体を包む用途には不向き。**ツール箱に API キーを渡す必要がある `tool` ステップ（`secrets` 宣言つき）専用**に使うのがよい。

---

## 論点 3：4 種 CLI の統一駆動と構造化出力

### 親案の穴
1. **ネイティブの `--json-schema` と submit ツールを同じステップで併用するのは有害。** Claude の `--json-schema` は、最後に構造化出力を返すという別系統の「最終回答」機構を持っている。submit ツールと並べると、どちらで終わるかがモデル次第になり、二重提出、片方だけの提出、余計なターンが起きる。**1 ステップに 1 つの経路だけ**にすべき。
2. **「全 4 CLI 共通で一撃」ではない。** MCP ツールの引数スキーマは、各ベンダーのツールスキーマのサブセットに丸められる。OpenAI strict の制約と、Gemini 系の function declaration の制限（`anyOf` や `$ref` 等）の**共通部分**に収める必要があり、Effect Schema の豊かな型（union、refine、optional の区別）はそのままでは出せない。
3. **注入経路の実態**
   - `agy -p --settings` で MCP をセッション限定注入できるかは、ヘルプからは確証が取れない。`agy mcp add` は**永続的に書き込む**ので、並列ランが競合し、グローバル設定も汚染する（F17）。**agy は `agy acp` の `session/new.mcpServers`（ACP の標準）で渡すのが筋。**devin も同じく ACP で渡す。
   - claude は `--mcp-config <json> --strict-mcp-config` で問題ない。codex は `-c mcp_servers.<name>.url=…` のインライン上書きで永続化されない。
4. **stdio MCP は避ける。** stdio だと CLI の子プロセスとして**CLI の箱の中**で起動し、エンジンと話すにはソケットが要る。Linux の srt では seccomp がパス単位で Unix ソケットを絞れず、`allowAllUnixSockets` で穴が広がる。さらに終了時のハングや孤児プロセスの問題も出る。**エンジンが 127.0.0.1 で streamable HTTP の MCP を張り、URL に `execId` 単位のケイパビリティトークンを埋める**方式なら、srt の許可リストに IP リテラルを 1 つ足すだけで済み、遅れて届いた提出も fencing で弾ける。
5. **「同一ターン 1 秒で自己修正、課金ロスはゼロ」は誇張。** ツールの往復ごとに文脈全体の再処理（キャッシュは効くとしても）が課金される。
6. **jsonrepair は危険。** 切り詰められた配列も「閉じて有効な JSON」に直してしまうため、**途中で切れた findings が「全件」として採用される**（指摘漏れが黙って起きる）。使うならコードフェンスと末尾カンマの除去だけにとどめ、`stop_reason=max_tokens` などで切り詰めを検知したら修復せずに `schema_unmet` で落とす。
7. **提出と編集が競合する。** AI が `submit` した後にさらに編集を続けると、結果とツリーがずれる。**accept した瞬間にエンジンがツリーをスナップショットして結果をその Tree SHA に束縛し**、その後の書き込みは破棄するか警告扱いにする。

### 修正結論
- **ステップの種類で経路を選び分ける（併用しない）**
  - エージェント的なステップ（実装・修正・調査）: エンジンの HTTP MCP `submit_result` を使う。検証エラーはツール結果として返す。ターンが終わっても受理されていなければ、**1 回だけ resume で催促**し、それでも駄目なら `schema_unmet`。
  - 判定だけのステップ（レビュー判定、分類、裁定）: ツール不要なのでネイティブスキーマを使う（codex の `--output-schema` は制約付きデコード、claude の `--json-schema`）。
- **`doctor` が配役（Cast）ごとに「ベンダーのスキーマのサブセット」を静的に検査する。** Effect Schema から JSON Schema を出力するとき、strict 用のプロファイル（全フィールド required、`additionalProperties:false`、optional は nullable に、union は判別子付きのタグに）に落とせない型はコンパイル時に拒否する。
- **駆動層**: claude は `-p --input-format stream-json --output-format stream-json`（ネイティブ。最も機能が揃っている）、codex は `exec --json`（または `@openai/codex-sdk` か `codex-acp`）、agy は `agy acp --no-server`、devin は `devin acp --process-model in-process`。正規化先は ACP の `ToolKind` 語彙とする。**ACP の client 側 terminal 委譲は当てにしない**（claude-agent-acp 0.118 は端末出力を「表示する」だけで、実行は Claude Code 側。exec はあくまで fcktory の MCP ブローカーで奪う）。
- **OSS（実在確認済み、F29）**: `@agentclientprotocol/sdk` 2.15.0（ACP の型とクライアント）、`acpx` 0.27.0（ACP アダプタの手動デバッグ・再現用ハーネスとして有用）、`@zed-industries/codex-acp` / `@agentclientprotocol/claude-agent-acp`（必要なら）、`@openai/codex-sdk`（スレッドの resume と outputSchema を型付きで扱える）。`@sublang/cligent` は**参照実装としてだけ**読む（agy・devin 非対応で、パッケージ名も親案の記載と違う）。BAML はコード生成とランタイムが重く、Effect Schema の単一正本と二重定義になるので不採用を推奨する。

---

## 論点 4：Effect v4 フル採用 ＋ `@typeonce/effect-machine`

### バージョン互換の結論（懸念された「v3/v4 の壁」は存在しない。ただし別の罠がある）
- effect-machine 0.48.0 は peer `effect ^4.0.0` で、`effect` 以外に依存がない（F2）。**`effect` 4.2.1 とは直接組み合わせられる。** `@effect/schema` と v4 の `effect/Schema` の分裂も発生しない（v4 は `effect/Schema` に一本化済み）。
- **本当の罠は次の 4 つ**
  1. effect-machine は**`effect/cluster`・`rpc`・`reactivity`・`sql` という unstable なモジュールを import している**（F3）。これらは semver の保護外なので、`^4.0.0` のキャレットのまま `effect` の minor が上がると壊れうる。→ **`effect`・全 `@effect/*`・effect-machine・devtools を exact に固定し、effect-machine の CI が検証した組み合わせに揃えて一斉に上げる**（Renovate のグループ化）。
  2. **`@effect/workflow`（npm）と `@effect/schema` を誤って入れない**（F5, F6。どちらも v3 系）。v4 では `effect/workflow` などのサブパスを使う。
  3. effect-machine は pre-1.0 で、**破壊的変更を minor で出す**（F8）。import を自前の `machines/` パッケージ 1 か所に閉じ込める。
  4. devtools は **Node 22.22 以上**が必要（Bun プロジェクトでも CI に Node が要る）。そして **`check` は有界探索なので「到達不能状態やデッドロックを 100% 検出」は誤り**（F10）。証明ではなく回帰検知と位置づけ、ガードは純粋にしてサービス依存を持たせない（サービス依存があると `check` が planning failure になる）。

### 責務境界（二重状態管理を避ける切り方）
| 部品 | 使い方 | 使わない理由・注意 |
|---|---|---|
| SQLite `events`（`@effect/sql-sqlite-bun` 4.2.1 ＋ `effect/sql` の Migrator） | **唯一の正本**。単一ライターの 1 トランザクションで「追記・投影更新・連番採番」まで行う | — |
| `@typeonce/effect-machine` | **純粋な遷移関数としてだけ使う**: `Machine.toStep()` の `send/settle`（F9）。ホストはエンジンで、「スナップショット読込 → `send` → 新状態と work → 同じ tx でイベント追記とスナップショット更新（`encodeSnapshot`）→ commit 後に work を実行 → 結果をイベントとして `settle`」を回す | **`LocalMachine` や `ClusterMachine` で永続エンティティを持たない。** これらは独自の実行時状態を持ち、Cluster の場合は SQL ストレージまで持つので第二の正本になる。UI 側の一時状態なら `AtomMachine` を使ってよい |
| `effect/workflow`（`DurableDeferred` / `DurableClock`） | **使わない** | 関数を再実行して activity 結果で再生するリプレイ型の耐久実行で、永続には `ClusterWorkflowEngine` の SQL ストレージが要る（F11）。**blueprint の不変条件 1（関数先頭のリプレイ禁止）と矛盾し、正本が 3 重になる。** Gate 待ちは Run 機械の `WaitingGate` 状態、`gates` 投影、`timers(deadline_at)` 表をエンジンが走査する形で十分 |
| `effect/eventlog` | **コアには使わない** | ペイロードが不透明な `Uint8Array` で、ID は UUID、`remoteSequence` 前提の暗号化同期用（F12）。Run 単位の密な `seq` や SQL での投影と噛み合わない |
| `effect/rpc` ＋ `effect/http-api` | CP↔Worker の型付きプロトコル（リースと fencing）、SSE/REST | — |
| `effect/process`（ChildProcess） ＋ `Scope` | CLI と exec ブローカーの子プロセス管理（中断時に確実に kill） | — |
| `GraphIR` | **静的トポロジのデータ**（ノード、ポート、辺、テンプレート）。機械ではない | Run 機械にグラフを埋め込まない |

- **機械の数を減らす**: Run、NodeExec、Gate の 3 つで足りる。**Actor/Game Unit Machine はエンジンの状態機械にしない。** イベントから導出される**ビューの投影（reducer）**にすべきで、エンジン側に持つと状態の二重化になる。NodeExec のインスタンスキーは `(nodeId, scopeKey, iter, attempt)`（scopeKey は論点 5 を参照）。

---

## 論点 5：動的ノード展開（`map` / `fanOut`・入れ子）

### 「+300〜450 行」の見落とし
1. **子のアイデンティティ**: `branchIndex` を ID にすると、アイテムの並べ替え、挿入、内容の変化で**キャッシュが別の子に誤ヒット**する。子 ID には**アイテム内容のハッシュ、またはユーザーが与える `keyOf(item)`** を使う。Envelope の `path: string[]` は静的ノード ID の列でしかなく、**map キーを含むスコープ**（`scope: [{node, key}]`）が欠けている。
2. **展開リストの記録**: items は上流の AI 出力から来る。再開時に再計算してはいけない（非決定）。**`graph.patched` の前に items を blob として確定**させ、再開時はそれを再利用する。
3. **部分再実行**: 5 本中 1 本だけ失敗したとき、残り 4 本の結果をキャッシュから引き、1 本だけ attempt+1 で実行する。そのためにキャッシュキーは `(templateVersion, itemKey, 上流出力ハッシュ, 対象 Tree SHA)` にする。
4. **合流判定の決定性**: `seq` は単一ライターの commit 順なので、投影の再生は決定的になる。しかし**`any` / `first` / `quorum` の「勝者」をイベントの到着順から再導出すると、再開時に結果がぶれる。** 合流の決定を `join.resolved {winners, losers}` として**明示的なイベントに記録**し、敗者のその後のイベントは fencing で `superseded` 扱いにする。
5. **書き込みを並列に map したときのマージ**: `write_exclusive` のステップを map すると、N 本の worktree と**N 本の差分の結合（衝突解決）**が必要になる。ここが最大のコストなのに、見積もりから丸ごと抜けている。
6. **予算**: map は課金を N 倍にする。`maxItems × 推定コスト` の事前チェックと、超過時の Gate が要る。
7. **型推論**: 7 つのコンビネータでポートの記録型をグラフ全体に積み上げると、数十ノードで「Type instantiation is excessively deep」に当たる。グラフ全体を型で累積するのではなく、**ポート参照をブランド付きの値として持ち、ノード単位で検査する**設計にする。
8. **`doctor` / `plan` の静的性**: 動的に決まるのは**多重度だけ**に限定する（子テンプレートは静的、`maxItems` は必須）。データによって入れ子の**形**を変えたい場合は、**静的に宣言した部分パイプラインの閉じた union から選ぶ**形に限る。そうすれば Canvas も `doctor` も全体像を保てる。

### 修正結論
- **データモデル（スコープキー、items blob、join 決定イベント、`graph.patched`）は最初から入れる。** これは親案に賛成で、後付けすると ID 体系の全面改修になる。
- **実装は段階的にする**: M2〜M4 では `map` を **`workspace: "empty" | "readonly"` のステップ（並列レビュー、分析、設計案）に限定**する。これで価値の 8 割を取れる。書き込みの並列 map（N 差分のマージ）は M5 以降。
- 現実的な見積もりはエンジン部分で **800〜1,500 行**。加えて、再開とリプレイの性質テスト（ランダムなクラッシュ点を注入して最終投影が一致することを確認する）が同程度の分量要る。

---

## 論点 6：並列実行と worktree・環境分離

### 親案の誤り・罠
1. **ext4 で `cp --reflink=auto` は「失敗」しない。黙ってフルコピーに落ちる**（`always` なら失敗する）。親案の「Linux は `--reflink=auto` で 1 秒以内」は ext4 では成り立たない。実測（F26）のように 574MB の node_modules なら、毎回フルコピー相当の時間と容量がかかる。
2. **非特権の OverlayFS**: Ubuntu 24.04 の AppArmor 制限下の userns には権限がなく、srt の箱の中ではマウント系の syscall が封じられる（F23, F24）。結局、root ヘルパーが要る。
3. **Bun の hardlink は速い（Linux 既定）が、隔離にならない。** 実測で**node_modules のファイルがグローバルキャッシュと inode を共有**していた（F27）。ミューテーション、`patch-package`、悪意ある `postinstall` が node_modules のファイルを書き換えると、**キャッシュ経由で全 Lane が汚染される**。読み取り専用マウントでは防げない（別パスで同じ inode なので）。**未検証コードを動かす箱での hardlink は禁止。**
4. **`--unshare-net` で「全部遮断」すると `bun install` が死ぬ。** AI が依存を追加すると lock が変わり、ネットワークが要る。インストールとテストを分ける必要がある。
5. **netns は箱の起動ごとに別になる。** 「dev サーバーを起動するステップ」と「e2e を走らせるステップ」を別々の bwrap/srt 起動にすると、**お互いの localhost が見えない**。サービスとテストは同じ箱の起動の中で立ち上げる必要がある。
6. **Playwright の罠**: srt の箱では Chromium の namespace サンドボックスが EPERM で失敗する（F24）。`chromiumSandbox:false`（外側に箱があるので許容できる）、`--disable-dev-shm-usage`、ブラウザを共有の読み取り専用 `PLAYWRIGHT_BROWSERS_PATH` に置く、の 3 つが要る。**docker.sock を箱に渡すのは root 相当の脱出口**なので、DB は PGlite、SQLite、またはネイティブバイナリを箱の中で起動する。
7. **portless は隔離機構ではない**（F28）。`PORT` を読むアプリにランダムなポートを配るだけで、**テストや SDK にハードコードされた `:3124` は救えない。** さらに 443 番と CA のシステム信頼ストア登録に sudo を求めるので、無人の工場とは相性が悪い。人間向けの便利ツールである。
8. **共有 `.git` は FETCH_HEAD 以上に危険。** worktree は共通 gitdir（`hooks/` と `config`）を共有している。AI が書き込める位置に共通 gitdir があると、`core.fsmonitor` や `core.hooksPath` を仕込まれ、**次にエンジンや `ship` が `git status` を実行した瞬間に、GitHub 秘密を持つ側で任意コードが走る。** worktree 内の `.git` ファイルを書き換えて gitdir をすり替える手口もある。

### 修正結論
1. **Git 層**: CP が持つ bare ミラー（`gc.auto=0`、gc はエンジンが暇なときに実行）から、Lane ごとに `git clone --shared --no-checkout` で**使い捨ての独立 `.git`** を作る（共通 gitdir を共有しない）。エンジンが**AI の作業ディレクトリ内の git を信用しない**ことがポイント。スナップショットは `git --git-dir=<エンジン専用> --work-tree=/work/<lane> -c core.hooksPath=/dev/null -c core.fsmonitor=false add -A && write-tree` で取り、作業ディレクトリは単なるデータとして扱う。fetch は親案どおり SHA 指定で `--no-write-fetch-head` を使う。CLI 内蔵の worktree 管理（`claude -w`、`codex --worktree`）は**使わない**（エンジンのスナップショットと fencing の外に出てしまうため）。
2. **依存層＝golden スナップショット**: `hash(bun.lock, bun 版, OS/arch)` をキーに、**インストール箱**（ネットワークは srt でレジストリだけ許可、認証なし、`--ignore-scripts` を既定にして `trustedDependencies` だけ実行）で golden の node_modules を 1 回作り、読み取り専用で保管する。各 Lane へは CoW で複製する。
   - macOS: APFS の clonefile（`cp -c` / Bun の既定）。**実測 0.54s**。
   - Linux（GCP）: **データディスクを XFS（mkfs の既定で reflink=1）で切って `/var/lib/fcktory` にマウント**し、`cp -a --reflink=always`（黙ったフォールバックを禁止）を使う。ext4 のままなら、hardlink ではなく実コピー（秒単位でディスクも重い）を受け入れるか、Lane の並列数を絞る。
   - Lane 内で lock が変わったら、新しいキーで golden を作り直し、差し替える。
   - **ミューテーション用の CoW コピーを別に作る必要は薄い。** Stryker は既定（`inPlace:false`）で自分のサンドボックスディレクトリにコピーするので、Lane のツール箱の中で走らせればよい。
3. **ネットワークとポート**
   - Linux: srt/bwrap の netns は箱ごとに独立するので、固定ポートは衝突しない。そのうえで「サービス合成付きの tool ステップ」を作る（Dagger のサービスバインディング方式。箱の中の supervisor がサービスを起動し、health check の後にテストを流し、まとめて終了する）。
   - macOS: (a) エンジンが Lane ごとに**ポートブロック**（例: 10 ポート）を払い出し、`PORT` 系の環境変数で渡す（Conductor 方式）、(b) ハードコードされた固定ポートを使うテストは**ステーションの定員を 1 にした mutex**で直列化するか、Linux Worker や Apple `container` に回す。
4. **他製品から盗むべき工夫**
   - **Codex Cloud**: セットアップ段階だけネットワーク可、エージェント段階はオフライン → 上記のインストール箱とテスト箱の分離そのもの。
   - **Ona（旧 Gitpod）の prebuilds**: lock のハッシュをキーにした golden スナップショット。
   - **Conductor**: リポ内の setup / run / archive スクリプトと、ワークスペースごとのポートレンジ環境変数。
   - **Dagger**: 内容アドレスのステップキャッシュと、ステップにひもづくサービス。
   - **Cursor のバックグラウンドエージェント**: 環境定義（install / start）をリポにコミットし、スナップショットを再利用する。

---

## 総括：親案から変えるべき 10 点（優先度順）
1. 実装 AI から実行権を「奪う」のをやめ、**エンジンの exec ブローカー（MCP）に付け替える**。ベンダー別 UID と無認証のツール箱でトークンと未検証コードを分離する（macOS はツール箱を別ユーザーか Apple container に）。
2. **使い捨て `$HOME` は AI CLI には使わない**（リフレッシュトークンのローテーションで失効する、resume が壊れる）。ベンダー別の永続設定ディレクトリを使い、使い捨てはツール箱だけにする。
3. `agy --no-server` と `devin --process-model in-process` を必須にする（共有デーモンだと隔離が無効になる）。
4. **Lane という単位（worktree とセッション系譜）を Worker に sticky リース**し、正本は CP 側の Git bundle と CAS とする。セッションファイルは運ばない。
5. `effect/workflow` と `effect/eventlog` はコアに入れない。effect-machine は `toStep` の純粋遷移としてだけ使い、正本は SQLite 1 つにする。
6. `effect`・`@effect/*`・effect-machine を exact で一斉に固定する（unstable モジュールへの依存があるため）。`check` は証明ではない。
7. 構造化出力は 1 ステップ 1 経路（エージェント的なステップは HTTP MCP submit、判定ステップはネイティブスキーマ）。stdio MCP と jsonrepair による切り詰め修復は禁止。
8. map はスコープキー、items blob、join 決定イベントを最初から入れる。書き込みの並列 map は後回しにする。
9. Linux はデータディスクを XFS にして `--reflink=always`、hardlink は禁止。インストール箱とテスト箱を分け、サービスとテストは同じ箱で動かす。
10. AI が書き込める場所に共通 gitdir を置かない。git は常にエンジン専用の `--git-dir` と強化した `-c` オプションで実行し、ship の前に差分の秘密スキャンを必須にする。

## 未検証で要実測の項目（設計確定前に工場でカナリア試験すべきもの）
- macOS の srt 箱の中から、`/usr/bin/security find-generic-password -s "Claude Code-credentials" -w` が成功するかどうか（ダミーのアイテムで ACL の挙動を再現して確かめる）。
- `codex exec --disable shell_tool --disable unified_exec` で、シェル実行が完全に消えるかどうか。
- `claude --restricted` のヘッドレス実行で、`package.json`・`tsconfig` 等の編集が permission handler を要求して止まるかどうか。
- `agy acp` と `devin acp` が `session/new.mcpServers` の HTTP 型を受け付けるかどうか（`mcpCapabilities.http`）。
- GCP の XFS データディスクで `bun install --backend=copyfile` が `copy_file_range` 経由で reflink になるかどうか（なれば golden の複製すら不要になる）。

# fcktory v3 最終設計案 独立技術監査 ＆「より良い方法（引き算と強化）」提案レポート

- **監査担当モデル**: Gemini 4 Carbon (High)
- **監査実施日**: 2026-12-18
- **監査対象文書**:
  - [technical-decisions.md](file:///Users/me/ghq/github.com/lightsound/fcktory/docs/technical-decisions.md)（v3 確定技術設計書）
  - [architecture-blueprint.md](file:///Users/me/ghq/github.com/lightsound/fcktory/docs/architecture-blueprint.md)（全体ブループリント）
  - [README.md](file:///Users/me/ghq/github.com/lightsound/fcktory/README.md)
- **一次裏取り環境（完全読み取り専用・過去他モデル個別レポート非閲覧）**:
  - 実機 CLI: `bun 1.4.6`, `claude 2.1.352`, `codex-cli 0.171.0`, `agy 1.6.0`, `devin 3000.17.20`
  - 実配布 npm パッケージ tarball 展開検証: `effect@4.2.1`, `@effect/sql-sqlite-bun@4.2.1`, `@effect/platform-bun@4.2.1`, `@typeonce/effect-machine@0.48.0`, `@typeonce/effect-machine-devtools@0.48.0`, `@agentclientprotocol/sdk@2.15.0`, `fallow@3.59.0`, `@stryker-mutator/core@10.1.1`

---

## 0. エグゼクティブ・サマリ（総合判定）

### 総合判定：**`CONDITIONAL GO`（条件付き GO：骨格は完成域だが、M0/M1 着手前に 4 領域の実機・実装トラップ修正が必須）**

#### 判定理由
v3 設計の大枠——**「TypeScript コード記述 → 純データ `GraphIR` 導出 → `bun:sqlite` 単一正本イベントログ＋非ブロック起床ベル `PubSub`」「特権分離 MCP ブローカー＋AI 終了・封印後の不変スナップショットに対するエンジン専属証跡発行（TOCTOU 根絶）」「出力ポート別 `submit_<port>`」「複合 `SubjectDigest` 束縛」**——は、既存 OSS 30+ の失敗パターンを完全に克服した極めて強固なアーキテクチャであり、基本構造を覆す必要は一切ない。

しかし、実機 CLI の `--help` / `features list` および `effect@4.2.1`・`@effect/sql-sqlite-bun@4.2.1`・`@agentclientprotocol/sdk@2.15.0` の配布ソースコードを直接精査した結果、**このままコードを書くと M0〜M3 で確実に動作不能・隔離突破・デッドロック・キャッシュ素通りを起こす残存欠陥（P0×5件、P1×5件、P2×4件）** が見つかった。また、3 周のレビューを足し算で統合した結果として**過剰設計（Over-engineering）になっている箇所が 5 箇所**あり、これらを引き算することで安全性と速度を同時に引き上げられる。

### 必須着手順条件（M0/M1 反映事項）
1. **4 CLI 実機隔離・駆動フラグの穴埋め**（`agy`/`devin` ACP Permission Firewall による生シェル拒否、`claude -p` 権限＆`--system-prompt-snapshot off`、`codex` `-s workspace-write` ＆ `-c` による動的 MCP 注入、Lane 固定 `cwd` パスでの atomic 再展開）。
2. **`effect@4.2.1` `McpServer` と `@effect/sql-sqlite-bun@4.2.1` の実装罠回避**（`registerToolkit` の `-32602 InvalidParams` 自動応答を回避する `McpServer.registerToolSource` 採用、HTTP 層/Capability URL 認証、SQLite Write/Read Client 分離と常時 `synchronous=FULL` 化）。
3. **`submit_<port>` 受理直後の Graceful Drain 終了制御プロトコル確定**（即 `SIGTERM` による `.jsonl` の `dangling tool_use` 破損と、自然終了放置による提出後編集レースの両方を防ぐ 5 秒 Drain ＋ `sessionResumable` 判定）。
4. **Human Gate（`pushback` / `amend`）のポート正規化と `step_cache` 素通り防止**（任意ノードへの暗黙 `goto` を禁止し Gate 出力ポート＋外側 `loop` に統一、`guidanceChainDigest` によるキャッシュ無効化）。

---

## 1. v3 にまだ残っている問題点・矛盾・エッジケース（重大度順）

### [P0-1] `agy` / `devin` の内蔵シェルが封鎖されておらず、AI Box 内の自ベンダー OAuth トークンが抜ける
- **該当箇所**: `technical-decisions.md` L93, L133–134
- **実証事実**:
  - L130 では「4 CLI それぞれの生シェル封鎖」と題しているが、L93 で自ら「`agy --sandbox` はシェル実行自体を止めず」と記している通り、実機 `agy --no-server acp --process-per-session --sandbox --include-default-customizations=false` でも `devin --config <p> --sandbox acp --process-model in-process` でも、**内蔵シェル実行ツール（`run_command` / `exec`）自体はモデルに公開されたまま**である。
  - AI Box は LLM API と通信するため外向きネットワークが開いており、同一 UID の永続 HOME 内に当該ベンダーの OAuth 資格情報が置かれている。プロンプトインジェクション等で内蔵シェルが実行されると、Tool Box（`--unshare-net`・認証ゼロ）へ迂回させる特権分離の前提が崩れ、自ベンダー資格情報の読み取りと外部送信が成立する。
- **修正策**:
  - `agy acp` / `devin acp` 起動時は `--dangerously-skip-permissions` や `--permission-mode dangerous/autonomous` を**絶対に渡さない**。
  - `@agentclientprotocol/sdk@2.15.0` の `RequestPermissionRequest`（`dist/v1/schema/types.gen.d.ts:108`）を受け取る ACP クライアント側ハンドラで、**`toolCall.kind === "execute" || toolCall.kind === "fetch"` および Lane 作業ディレクトリ外への `edit`/`delete` を機械的に `reject` し、`fcktory` MCP ツールと作業木内の `read`/`edit`/`search` のみを自動承認する `AcpPermissionFirewall`** を必須コンポーネントにする。

### [P0-2] `claude` / `codex` の実機フラグ欠落と並列・Resume 破壊トラップ（4件）
- **該当箇所**: `technical-decisions.md` L115, L131–132, L160
- **実機 `--help` / `features list` で裏取りした 4 つの致命傷**:
  1. **`claude 2.1.352` 非対話実行の Permission 即死**: L131 の引数（`--tools "Read,Edit,Write,Glob,Grep" --disallowedTools "Bash,WebFetch,WebSearch" --mcp-config <broker.json> --strict-mcp-config --setting-sources ""`）には `-p --output-format stream-json --verbose` に加え、**`--permission-prompts none --allowedTools "Read,Edit,Write,Glob,Grep,mcp__fcktory__*"`** が無い。`--setting-sources ""` 下でこれを省くと、`Edit`/`Write` も `mcp__fcktory__submit_*` も権限確認待ちまたは自動拒否で失敗する。
  2. **`claude 2.1.352` の `--system-prompt-snapshot` 既定 `on` 罠**: 実機 `claude --help`（L242–257）の通り、既定 `on` では初回リクエストの `--system-prompt` / `--append-system-prompt` が会話にスナップショット固定され、**同一セッションを `--resume` した次ステップで異なるシステムプロンプト（次ステップのポート仕様や `Machine Checked` カバー範囲）を渡しても完全に無視される**。必ず `--system-prompt-snapshot off` を指定するか、ステップ固有指示はすべてユーザープロンプト側に注入すること。
  3. **`codex 0.171.0` の書き込み不可・並列 `config.toml` 競合・未無効化 Feature**:
     - L132 に `-s workspace-write`（または `-c sandbox_mode="workspace-write"`）が無く、既定 `read-only` では `apply_patch` が失敗する。さらに実機 `codex exec resume --help` には **`-s` も `-C` も存在しない**ため、設定は `-c` で渡す必要がある。
     - L132 で「永続 `CODEX_HOME/config.toml` に `[mcp_servers.fcktory]` の `url` と `enabled_tools` を固定」としているが、ephemeral ポートやステップ別 `enabled_tools` を共有永続 `CODEX_HOME/config.toml` に書き込むと、**`par` / `map` で Codex を 2 並列起動した瞬間に `config.toml` が上書き競合して壊れる**。永続 `CODEX_HOME` は認証ファイル保持のみとし、実行ごとの MCP 設定は必ず CLI 引数 **`-c 'mcp_servers.fcktory.url="http://127.0.0.1:..."'`** でプロセス単位注入すること。
     - 実機 `codex features list` で既定 `true` のまま残っている **`unified_exec`**, **`unified_exec_tty`**, **`code_mode_host`**, **`multi_agent`**, **`browser_use_external`**, **`browser_use_full_cdp_access`**, **`skill_mcp_dependency_install`** も無効化リストに追加すること。
  4. **作業ディレクトリ名 `/work/exec-1` による全 CLI `--resume` 崩壊**: シーケンス図（L115）や L160 のようにステップ実行ごとに別パス（`/work/exec-1` → `/work/exec-2`）へ再展開すると、`cwd` パスでセッションを索引する `claude --resume` や `codex exec resume` がセッションを見つけられず失敗する。**作業パスは Lane 単位の固定パス（`/var/lib/fcktory/lanes/<laneId>/work`）とし、ステップ境界で中身だけを `T_sealed` から atomic に入れ替える**規約に修正必須。

### [P0-3] `effect@4.2.1` `McpServer` の一次ソース実証罠：`registerToolkit` では `isError: false` 検証エラー返却も 3 回失敗カウントも動かない ＆ `middleware` が `initialize` で走らない
- **該当箇所**: `technical-decisions.md` L151, L160–161, L165
- **配布ソース実証**:
  1. `effect@4.2.1/dist/ai/McpServer.js` L2342–2345 を確認したところ、`registerToolkit` / `McpServer.toolkit` で登録したツールは、引数が `parametersSchema` に違反した瞬間にハンドラを呼ばず **JSON-RPC プロトコルエラー `InvalidParams (-32602)` を直接返却する**：
     ```js
     if (origin === "parameters" && isParameterValidationError(error)) {
       return Effect.fail(new InvalidParams({ message: error.reason.message }));
     }
     ```
     このため、v3（L151）の「バリデーション失敗時も `isError: false` の通常 JSON テキスト `{ "accepted": false, "errors": [...] }` で返し、最大 3 回失敗で `schema_unmet` 終了」という設計が**ハンドラ未到達により完全に不発になる**。
  2. 同 `McpServer.js` L182 に **`Middleware never runs for initialize.`**（また `visibility` を伴わない `tools/list` でも不実行）と明記されており、MCP ミドルウェアだけで `Authorization: Bearer` を検査すると未認証プロセスからセッション初期化・ツール一覧取得を許す。
- **修正策**:
  1. 動的ポート提出ツール群（`submit_<port>`）には `registerToolkit` ではなく、`effect@4.2.1` の **`McpServer.registerToolSource`（`McpServer.js` L2565）** を使用する。`registerToolSource` はサーバー側の事前引数検証をスキップして生の `payload: unknown` を `call(name, payload)` に渡す仕様（L2555–2557 明記）であるため、ハンドラ内で `Schema.decodeUnknownResult(ports[port], { onExcessProperty: "error" })` を実行し、失敗カウンタ加算（3回で `schema_unmet`）と `CallToolResult({ isError: false, content: [{ type: "text", text: ... }] })` 返却を 100% 制御できる。
  2. 認証は MCP ミドルウェアではなく **外側の HTTP ルータ層（または URL パス自体に 256-bit トークンを埋め込む Capability URL `/mcp/<capToken>`、あるいは後述の Unix ドメインソケット）** で行う。

### [P0-4] `@effect/sql-sqlite-bun@4.2.1` 単一インスタンス共有による Read/Write 相互ロック ＆ `PRAGMA synchronous=FULL` トランザクション内切替クラッシュ
- **該当箇所**: `technical-decisions.md` L185–186
- **配布ソース＆SQLite 仕様実証**:
  1. `@effect/sql-sqlite-bun@4.2.1/dist/SqliteClient.js` L169–173 を確認したところ、1 つの `SqliteClient` インスタンスは内部で `Semaphore.make(1)` を持ち、**`SELECT` を含む全クエリを単一セマフォで直列化する**（L9: `Clients opened with readonly: true are unaffected`）。単一の `SqliteClient` をイベントライターと全 SSE カーソル読み出し Fiber・Snapshot API で共有すると、WAL モードにも関わらず多数の SSE 購読者のページ読み出しと単一ライターが `Semaphore(1)` を奪い合う。
  2. L185 に「出荷・承認時は `synchronous=FULL`」とあるが、SQLite はトランザクション（`BEGIN IMMEDIATE`）の内部で `PRAGMA synchronous` を変更すると **`SQLITE_ERROR: Safety level may not be changed inside a transaction`** で即失敗する。
- **修正策**:
  1. Effect `Layer` を **`PrimaryWriteSql`（`readonly: false`、1 接続）** と **`PrimaryReadSql`（`readonly: true`、独立した 2〜4 接続のラウンドロビンまたは読み取り専用 Layer）** に明確分離する。
  2. 耐久 `events` は数 KB 以下の意味イベントのみ（生チャンクは ephemeral 分離済み）で書込頻度が低いため、動的切替をやめて Write 接続の初期化時に **常時 `PRAGMA synchronous = FULL;`** に固定する（SSD 上の WAL append コストは 0.5ms 未満で、実装バグとクラッシュ窓がゼロになる）。

### [P0-5] Linux 7 OS UID 分離における非特権 `setuid` 不能と POSIX `mkstemp(0600)` `EACCES` 破綻
- **該当箇所**: `technical-decisions.md` L137, L140
- **問題**:
  - L140 では `fck-engine`, `fck-claude`, `fck-codex`, `fck-agy`, `fck-devin`, `fck-prov`, `fck-tool` を 7 つの別 OS UID に分離するとしているが、① 非特権 `fck-engine` がどうやって別 UID プロセスを起動するのか（非特権 `bwrap` はホスト上の別実効 UID へ遷移できない）、② 各 CLI の編集ツールが内部で `mkstemp(3)`（ハードコード mode `0600`）→ `rename(2)` でファイルを書き換えた際、POSIX Default ACL のグループマスクが `0600` で上書きされて**別 UID の `fck-engine` が成果物の読み取り（`write-tree`）も削除も `EACCES` でできなくなる**問題が未解決である。
- **修正策（後述「引き算提案 2」で詳述）**:
  - 7 UID をやめ、**2 UID（`fck-control` と `fck-worker`）＋ `bwrap --unshare-all`（`pivot_root` によるマウント名前空間隔離）** に簡素化する。`bwrap` 起動時にその実行で使う 1 ベンダーの永続 HOME だけをマウントすれば、他ベンダーの HOME は名前空間上に物理的に存在せず、`fck-control` の GitHub 秘密鍵は別 UID `0700` でカーネル保護されたまま、`EACCES` と `sudoers` 地獄が完全に消滅する。

---

### [P1-1] `submit_<port>` 受理直後の CLI 終了制御レース（即 `SIGTERM` による `--resume` 400 破損 vs 自然終了待ちの提出後編集）
- **該当箇所**: `technical-decisions.md` L121–123, L160
- **エッジケースの構造**:
  1. **即 `SIGTERM` の罠**: `submit_pass` に `{ accepted: true }` を返した直後に CLI を `SIGTERM` すると、HTTP 応答未達や、CLI がローカルセッション `.jsonl` に `tool_result` を書き切る前の切断が起きる。次回同一 Lane で `--resume` した際、履歴末尾が `tool_use` のみ（`dangling tool_use`）となり、Anthropic / OpenAI API が `400 invalid_request_error` を返して Lane 継続が死ぬ。
  2. **自然終了放置＋並列 `tool_use` の罠**: モデルが同一ターン内で `[Edit("a.ts"), submit_pass(...)]` を並列 `tool_use` として発行したり、`submit_pass` 応答後に追加で `Edit` や `run_check` を呼ぶケースがある。また ACP（`agy acp`, `devin acp`）は常駐サーバーのためプロセス自体は自然終了しない。
- **確定すべき Graceful Drain プロトコル**:
  1. 先着 `submit_<port>` が検証合格し SQLite `state='sealing'` 更新（`changes === 1`）に成功した瞬間、当該 `execId` のブローカーを **`Sealed` モード** に切り替え、以降の全 MCP 呼び出し（並走・後続問わず）には副作用ゼロで `{"accepted": false, "terminal": true, "message": "Execution already sealed. Stop immediately without editing files or calling tools."}` を即返却する。
  2. 先着 `submit_<port>` への応答は `{"accepted": true, "terminal": true, "instruction": "Submission sealed. Reply with 'DONE' and end your turn immediately without any tool calls or file edits."}` とする。
  3. **終了待機と強制回収**:
     - 非 ACP CLI（`claude -p`, `codex exec`）: 応答返却後 **最大 5 秒の Graceful Drain タイマー** でプロセスの自然 `exit 0`（`.jsonl` フラッシュ完了）を待つ。5 秒超過時のみ `SIGTERM` → 2 秒後 `SIGKILL` で回収する。**`state === 'sealing'` 到達後のタイムアウト強制回収はステップ失敗（`crash`）にはせず提出を採用するが、セッション `.jsonl` 破損リスクがあるため `lane.sessionResumable = false` を記録し、次ステップは自動 Fresh セッション＋構造化ハンドオフへフォールバックする**。
     - ACP CLI（`agy acp`, `devin acp`）: `session/prompt` RPC の完了応答を最大 5 秒待ち、超過時は `session/cancel` 通知後に子プロセスツリーを回収する。
  4. プロセス完全消滅確認後に `T_sealed` を抽出し、別ディレクトリのクリーン展開木に対してエンジン専属の公式 `before_report` 機械検査を実行して `machineProofs` を発行する（これにより並列 `[Edit, submit_pass]` が起きた場合でも、必ず最終静止木 `T_sealed` が公式機械検査を通過してから後段へ進むため TOCTOU はゼロになる）。

### [P1-2] Human Gate（`pushback` / `amend`）と静的 `GraphIR`・`loop` 上限・`step_cache` の 3 重衝突
- **該当箇所**: `architecture-blueprint.md` L42, L100, L119, L185, L234 / `technical-decisions.md` L207–216
- **3 つの衝突**:
  1. **`step_cache` 素通りバグ**: Gate から上流の `design` や `implement` に `pushback` した際、上流ノードの型付き入力 `In`・`StepDef.version`・ベース `treeSha` が 1 周目と同一だと、`step_cache` がヒットして AI 実行がスキップされ、1 周目と全く同じ成果物が即座に Gate へ戻ってくる。
  2. **暗黙 `goto` による `GraphIR` 破壊**: Gate から任意の `nodeId` を実行時指定してジャンプできる設計にすると、① ジャンプ先の入力スキーマ `In` の型保証が壊れ、② `par`/`map` 内部への不正突入で `Seg` スタックが壊れ、③ `GraphIR` に存在しないエッジを飛ぶため Canvas の「開始 0ms での戻り破線エッジ事前配置」と `doctor` の有界閉路検査が破綻する。
  3. **`loop` カウンタ枯渇**: 機械テスト失敗で `2/3` 周消費した後に人間 Gate に到達し、人間が「ここを直して」と `pushback` した結果、`3/3` 上限に達して人間の意図に反し `onExhausted` 強制終了してしまう。
- **解決策（最も美しい表現方法）**:
  1. **`pushback` / `amend` は暗黙ジャンプではなく、Gate Step の「通常の名前付き出力ポート」＋外側 `loop` として静的に配線する**:
     - 例: `gate` の `ports` を `{ approve, amend, pushback_design, pushback_impl, reject }` と定義し、`loop` の `repeatOn` と `on` で戻り先へ明示結線する。これにより全差し戻し経路が型検査・`doctor` 検査・Canvas 事前破線描画・`reduceRun` の通常 `edge.traversed(isBackEdge: true)` に 100% 乗る。
  2. **`loop` カウンタの 2 軸分離**:
     - `Seg(kind: "loop")` の `iteration` はイベントログ上の単調増加通し番号（`1, 2, 3...`）を維持しつつ、打ち切り判定は **`autoAttempts`（AI/機械差し戻し連続回数：`max` と `stallFingerprints: 2` で打ち切る）** と **`humanRounds`（`kind: "gate"` ポート経由の差し戻し時にインクリメントし、`autoAttempts` と `stallFingerprints` を 0 にリセットする。安全上限 `maxHumanRounds: 20`）** に分離する。
  3. **`step_cache` の厳格スコープ化**:
     - 「クラッシュ再開用の同一 `(runId, scope, nodeId)` 完了記録（＝`events` ログ再生）」と「クロスイテレーションの `step_cache`」を混同しない。
     - クロスイテレーション `step_cache` は原則 **`kind: "tool"` の純粋決定論ステップのみ**（キャッシュキー：`hash(stepId, stepVersion, canonicalInput, subjectTreeSha, policyDigest)`）に適用し、`kind: "ai"` には適用しない（万一 AI ステップでキャッシュを使う場合でも、人間 Gate の全フィードバック履歴ハッシュ `guidanceChainDigest` と `loop.iteration` をキーに含める）。

### [P1-3] 二文書間（`architecture-blueprint.md` vs `technical-decisions.md` v3）の型・仕様不整合（5箇所）
- **該当箇所**: 両文書横断
  1. **`GraphIR` 純データ直列化違反**: `technical-decisions.md` L78 は「Step 定義に任意の JS クロージャや `Schema` インスタンスを持たせず `executorId`/`schemaId`/`keySelectorId` で表現する」と定めたが、`architecture-blueprint.md` L167, L175, L184 では `StepDef` に `input: Schema.Schema<In>`（しかも Effect v3 表記。L143 は `Schema.Codec` なのに不統一）と `run: (input, ctx) => Effect`、`map(..., { keyBy: (item) => string })` が直載りしている。**「TS Authoring DSL 層（`StepSpec`）」と「JSON 直列化 `GraphIR` 層（`NodeIR`）」の 2 層分離**を明記し、`keyBy` は JSON フィールドパス（`keyField: "path"`）または登録済み `keySelectorId` に統一すべき。
  2. **`PortResult.machineProofs` の自己申告型**: `technical-decisions.md` L128 で「公式証跡は AI 終了後の不変木に対しエンジン専属検査器のみが発行する」と確定したのに、`architecture-blueprint.md` L151 では AI ステップを含む任意の `PortResult` が `machineProofs` を返せる型になっている。`machineProofs` は `kind: "tool"` 検査器の結果にのみ付与可能とすべき。
  3. **単一 `Tree SHA` vs 複合 `SubjectDigest`**: `architecture-blueprint.md` 全体（L56, L98, L100–101, L134, L153, L234, L265–266）が旧来の単一 `treeSha` 記述のまま残っている。特に `ship` 前の結合木（`combinedTree`）検査証跡と実装木（`sourceTree`）検査証跡を区別できるよう、証跡は `{ checkId, treeKind: "source" | "combined", treeSha, baseOid, policyDigest, covers }` とし、Gate/Ship は `SubjectDigest` に統一すること。
  4. **`Seg` 型名の残骸と `shadow` 欠落**: `architecture-blueprint.md` L264（M1）に旧名 `PathSeg[]` が残存。さらに `Seg`（L200）に存在しないコンビネータ `"call"` がある一方、実在する 7 番目コンビネータ **`"shadow"` が `Seg`（および `EventEnvelope`）に表現されていない**。このままだと `shadow(step)` が出した `check.finished(fail)` やエラーイベントを `reduceRun` が本編の失敗と誤認して Canvas の赤枠や Game のパトランプを誤作動させる。
  5. **マイルストーン表の未同期**: `architecture-blueprint.md` L259 は「6 マイルストーン」と書きつつ M0〜M6 の 7 段階になっており、かつ v3 で追加された `WorkerTransport` 分離・01:00 JST Drain・`SubjectDigest` 結合木再検査・`isolated_write`・Satellite Mirror の導入段階が未記載（推奨：M3 までは In-Process Local Worker で最速完走し、Remote Worker + Drain は M4.5、Satellite Mirror は M6 以降のオプションと明記する）。

### [P1-4] Outbox 再送と `ship` ステップの外部副作用（二重 PR / 非冪等 push）
- **該当箇所**: `technical-decisions.md` L188
- **問題**: クラッシュ後に SQLite `outbox` から未完了コマンドを再送する際、`ship` が `git push` 完了直後・PR 作成直後・`ship.completed` コミット直前に落ちていた場合、単純再実行で二重 PR 作成や `baseRef` 前進後の意図せぬ上書きが起きる。
- **修正策**: `ship` は ① ブランチ名を `fcktory/<runId>` に決定論固定、② 実行前に `ship.intent_recorded`（`SubjectDigest` 固定）をコミット、③ 再開時は必ず先に GitHub API で既存ブランチ commit OID と `head=fcktory/<runId>` の既存 PR を Read 照合（Reconcile）してから未完のサブ操作（push → PR upsert → auto-merge 有効化）のみを実行する冪等ステートマシンにする。

### [P1-5] `.git` 非公開下の差分検査における Next.js 特殊パス（`[...slug]`, `(group)`）の StrykerJS `--mutate` 空振り罠 ＆ XFS `node_modules` 再帰コピー遅延
- **該当箇所**: `technical-decisions.md` L237–242
- **問題**:
  1. `StrykerJS --mutate file:startLine-endLine` は内部で glob パターンとして解釈されるため、Next.js App Router 等で頻出する `app/(marketing)/[slug]/page.tsx:10-25` の `()` や `[]` をエスケープせず渡すと**マッチ 0 件（`no_targets` 空合格！）に化ける**。エンジン側で glob メタ文字エスケープを行い、変更行に JS/TS 文があるのにミュータント対象ファイル解決が 0 件だった場合は `inconclusive` で止めるガードが必須。
  2. Linux XFS の `cp -a --reflink=always` はデータブロックこそ CoW だが、10 万ファイル規模の `node_modules` では **毎回 10 万個の inode / dentry をユーザ空間で再帰生成するため 2〜5 秒の遅延と大量の inode 消費**が発生する。Tool Box と AI Box では `node_modules` 本体への書き込みは不要なため、**既定は `fck-prov` キャッシュディレクトリの `bwrap --ro-bind`（＋ `node_modules/.cache` のみ `--tmpfs`）による 0ms マウント**とし、ソースツリーだけを reflink コピーする方が圧倒的に速く安全である。

---

### [P2] 将来拡張口（Fly Sprites 2 瞬間 Fork microVM ／ Vercel Board 等の外側掲示板アダプタ）に向けた今のうちの境界調整（4件）
1. **`ToolSandbox` Service のホストパス非依存化（Fly Sprites 2 等のリモート microVM 対応）**:
   - 現在のように Worker ローカルのディレクトリパスを直接渡すインターフェースにすると、将来 StrykerJS や重い E2E だけを Fly Sprites 2 のような瞬間 Fork microVM に逃がす際に作り直しになる。
   - M2 の最初から `ToolSandbox.exec` の入力を **`{ depsImageDigest, source: { kind: "tree", treeSha, bundleRef } | { kind: "dirty_overlay", baseTreeSha, patchBytes }, roBlobs, cmd, env }`** として切るべき。ローカル実装は `bwrap --ro-bind` で 15ms 実行し、Sprites 2 実装は `depsImageDigest` に対応する Warm microVM Checkpoint から瞬間 Fork して `patchBytes` を適用するだけでエンジン無改造で差し替えられる。
2. **外部ヘッドレス掲示板アダプタ（Vercel Board / GitHub / Slack / Threadbear）用の `SurfaceAdapter` 契約**:
   - `run.created` に外部受付メタ `externalOrigin?: { surface: string, threadId: string, deliveryId: string }`（`UNIQUE(surface, deliveryId)` で Webhook 二重起動防止）を持たせる。
   - 外部掲示板へ毎秒の `actor.activity` を流すとレート制限に当たるため、`reduceRun` の隣に節目の状態変化（`run.*`, `gate.opened/resolved`, `findings.reconciled`, `ship.*`）だけから 1 枚の進行カードを純粋導出する `projectSurfaceCard(snapshot)` を定義しておく。
3. **Satellite Mirror の Gate 回答署名と Replay 防止**:
   - Mirror は「秘密鍵ゼロ」と定義されている一方、L69 図では「署名付き Gate 回答 Pull」とある。Mirror サーバー自身に署名鍵を持たせると Mirror 侵害時に偽承認を作れるため、**WebAuthn Passkey（持ち主の iPhone / Mac 端末内 Secure Enclave 署名、公開鍵のみ Control Plane に登録）で `{ runId, gateId, optionId, subjectDigest, challenge }` に直接署名**させれば、Mirror は文字通り 100% Zero-Secret のまま暗号学的な本人承認が成立する！
4. **`devin` の実プロバイダ検証における ACP メタデータ欠落時の扱い**:
   - `technical-decisions.md` L134 で「フォールバックで別ベンダーに化けた場合は異種モデル合議の独立性違反として弾く」とあるが、`--refusal-fallback`（実機 `devin acp --help` L170 確認済：`DEVIN_REFUSAL_FALLBACK` 環境変数でも発火）を明示的に空（無効）で起動し、かつモデル識別子が応答から確定できない場合は安全側（独立性未証明＝`inconclusive`）に倒す規約を入れること。

---

## 2. 「より良い方法・引き算の提案（Simplification & Upgrade）」5 選

3 ラウンドのレビューで積み上がった複雑さを削ぎ落とし、**より少ないコードで同等以上の安全性を得る具体的な引き算提案**を示す。

### 提案 1（最大の引き算）：`@typeonce/effect-machine@0.48.0`（＋ Node `>=22.22` 必須の `devtools`）を外し、Effect `Schema` ＋ 150 行の純粋判別共用体カーネル ＋ `fast-check` に一本化する
- **現状の過剰さ**:
  - v3 では `effect-machine` の `invoke`・タイマー・Stream・子マシン・Service DI を**すべて禁止**し、`Machine.toStep` による純粋同期遷移だけを使う設計になった。つまり 322KB の `Machine.d.ts` の機能の 9 割を封印して、実質 `switch (state._tag)` のラッパーとしてだけ抱えている。
  - その代償として、① Effect v4 の `@stability unstable` 内部 API（`cluster`, `rpc`, `reactivity`）への間接ロックイン、② `effect-machine-devtools@0.48.0` が要求する `vite ^8.1.5`・`elkjs`・`engines: { node: ">=22.22.0" }`（Bun 単一ランタイム原則の崩壊）、③ 未定義遷移をエラーにせず無言で `unchanged plan` にする SCXML 流挙動（`Machine.js` L790）との不整合を背負っている。
- **よりシンプルで強い代替案**:
  - `RunState`（6状態）・`ExecState`（5状態）・`GateState`（4状態）を Effect `Schema.TaggedUnion` で定義し、**素の TypeScript 純粋関数 `stepExec(state, event): Result<[ExecState, ReadonlyArray<OutboxCommand>], TransitionRejected>`（約 150 行、`satisfies never` でコンパイル時完全網羅）** で書く。
  - 検証はすでに採用確定している **`fast-check` モデルベース・プロパティテスト（全状態到達性・不変条件・決定論合流を毎 CI 10,000 ケース実行）** に一本化する。これだけで外部 `0.x` 依存 2 個と Node 22.22 制約が消え、不正イベントに対する明示的拒否理由（`already_sealing`, `stale_epoch`）も型安全に返せる。

### 提案 2：Linux の「7 個の OS UID 分離」を「2 UID（`fck-control` / `fck-worker`）＋ `bwrap` 個別 HOME バインド」へ引き算する
- **現状の過剰さ**: `fck-engine`, `fck-claude`, `fck-codex`, `fck-agy`, `fck-devin`, `fck-prov`, `fck-tool` の 7 UID 管理は、`sudoers` 設定と作業ディレクトリの POSIX ACL / `mkstemp(0600)` `EACCES` トラブルを確実に招く。
- **よりシンプルで強い代替案**:
  - OS UID は **`fck-control`（Control Plane・SQLite 正本・GitHub App 秘密鍵・専有 bare Git）** と **`fck-worker`（Worker 実行用単一 UID）** の **2 つだけ**にする。
  - `fck-worker` が AI Box を起動する際は毎回 `bwrap --unshare-user --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup --die-with-parent --new-session` で空の `tmpfs` ルートから組み立て、**そのステップのベンダーの永続 HOME 1 個だけ（例：`/var/lib/fcktory/homes/claude` のみ）** と当該 Lane 作業木、`node_modules`（`--ro-bind`）をマウントする。Tool Box はどの HOME もマウントせず `--unshare-net` を足す。
  - `pivot_root` 後のマウント名前空間には他ベンダーの HOME が一切存在しないためベンダー間トークン隔離は同等に保たれ、`fck-control` の秘密鍵は別 UID `0700` で守られ、Worker 内のファイル回収・クリーン再展開では **`EACCES` が原理的にゼロ**になる。

### 提案 3：MCP トランスポートの二重構成（HTTP + Bearer + stdio プロキシ）をやめ、「Capability URL（または実行別 Unix ソケット＋共通 25 行 stdio ブリッジ）」1 本に統一する
- **現状の過剰さ**: `127.0.0.1:<ephemeral>` HTTP サーバー＋Bearer 認証ヘッダ（CLI ごとに設定書式が異なり、`McpServer.middleware` の `initialize` 未実行罠もある）＋ループバック遮断時の stdio→Unix ソケットプロキシという二重構成になっている。
- **よりシンプルで強い代替案**:
  - **案 A（HTTP 最小化）**: Bearer ヘッダを廃止し、URL パス自体に 256-bit 乱数トークンを持たせる **Capability URL `http://127.0.0.1:<port>/mcp/<256bit-cap-token>`** を外側の HTTP ルータで定数時間照合する。全 4 CLI で `headers` や `bearer_token_env_var` の設定差分が消え、`initialize` を含む全リクエストが 1 行で保護される。
  - **案 B（Unix ソケット完全統一）**: Worker は `/run/fcktory/<execId>.sock` だけに MCP を listen し、全 4 CLI には共通の `fcktory mcp-bridge --socket /run/fcktory/<execId>.sock`（stdio と Unix ソケットを繋ぐだけの内部サブコマンド）を stdio MCP として渡す。これなら TCP ポート消費ゼロで、AI Box 内の `127.0.0.1` 他サービスへの SSRF 経路も完全に閉じられる。

### 提案 4：毎ステップの `git bundle create` をやめ、「専有 Bare Object Store + Pin Ref」を日常チェックポイントにし、`git bundle` は遅延エクスポート（Lazy Export）にする
- **現状の過剰さ**: 同一マシン上で反復ループを回している間も毎ステップ `git bundle create` でパックファイルを書き出して CAS に二重保存している。
- **よりシンプルで強い代替案**:
  - ステップ完了時は **一時 `GIT_INDEX_FILE` → `write-tree` → `commit-tree` → `refs/fcktory/pins/<runId>/<seq>` 更新** だけで完了とする（専有 bare repo 内の Git オブジェクト自体がすでに SHA 内容アドレス CAS であるため、数十 ms・増分容量最小で確定する）。
  - `git bundle create` は **① 別ホストの Worker へ Lane がフェイルオーバーする時、② 01:00 JST 停止 Drain で外部ストレージ／Satellite Mirror へ退避する時** にのみオンデマンド生成する。

### 提案 5：7 コンビネータから `shadow` を独立構文とせず `par` の `observesOnly` 枝に統合し、`Seg` から死に型 `"call"` を削る
- **現状の過剰さ**: `shadow(step)` を独立プリミティブにすると、スケジューラに `par` とほぼ同じ「フォーク・タイムアウト・キャンセル伝播・終了待ち／切り離し」の別実装が増え、かつ現在 `Seg` に `shadow` マークが無いため 3 画面 `reduceRun` の失敗表示を汚染する。また `Seg` の `"call"` は TS 高階関数によるインライン展開方式では使われない。
- **よりシンプルで強い代替案**:
  - `Seg` から `"call"` を削除し、`par` のセグメントを `{ readonly kind: "par"; readonly node: string; readonly activation: string; readonly branch: string; readonly shadow?: boolean }` とする。
  - ユーザー向け API の `shadow(mainFlow, observerFlow)` は内部で `par` の `shadow: true` 枝（失敗を握り潰し、`reduceRun` が本編ステータス集計から自動除外し、Canvas では点線観測レーンとして描画する）へコンパイルする糖衣関数にする。これでエンジンの実行プリミティブは **6 個（`step, seq, on, par, map, loop`）** に凝縮され、モデル検査の状態空間も縮小する。

---

## 3. コア改善箇所のリファレンス型・遷移スケッチ

```ts
// 1. Authoring DSL と純データ GraphIR の明確な 2 層分離（不整合解消）
export interface NodeIR {
  readonly id: string;
  readonly version: string;
  readonly kind: "ai" | "tool" | "gate" | "ship";
  readonly station: StationKind;
  readonly role?: `@${string}`;
  readonly executorId: string;                     // 関数クロージャ禁止・登録済み実行器ID
  readonly config: unknown;                        // Schema検証済み純JSON設定
  readonly inputJsonSchema: Record<string, unknown>;
  readonly portJsonSchemas: Readonly<Record<string, Record<string, unknown>>>;
  readonly workspace: "empty" | "readonly" | "isolated_write" | "write_exclusive";
  readonly cachePolicy: "none" | "deterministic_tool"; // AIステップの誤キャッシュ素通りを型で防止
  readonly exclusiveResources?: ReadonlyArray<string>;
  readonly capabilities?: ReadonlyArray<"github_ship">;
  readonly timeoutMs: number;
  readonly idleTimeoutMs?: number;
}

// 2. Seg の整理（死に型 "call" 削除 + shadow フラグ統合）
export type Seg =
  | { readonly kind: "loop"; readonly node: string; readonly entry: string; readonly iteration: number; readonly humanRound: number }
  | { readonly kind: "map"; readonly node: string; readonly expansionId: string; readonly key: string }
  | { readonly kind: "par"; readonly node: string; readonly activation: string; readonly branch: string; readonly shadow?: boolean };

// 3. Sealing + Graceful Drain を含む NodeExec の純粋状態遷移（effect-machine 不要の 5 状態）
export type ExecState =
  | { readonly _tag: "Running"; readonly execId: string; readonly epoch: number; readonly submitFailures: number }
  | { readonly _tag: "Sealing"; readonly execId: string; readonly epoch: number; readonly port: string; readonly output: unknown; readonly deadlineMs: number }
  | { readonly _tag: "Verifying"; readonly execId: string; readonly epoch: number; readonly port: string; readonly output: unknown; readonly sealedTreeSha: string; readonly sessionResumable: boolean }
  | { readonly _tag: "Completed"; readonly port: string; readonly sealedTreeSha: string; readonly proofsDigest: string }
  | { readonly _tag: "Failed"; readonly kind: FailureKind; readonly detail: string };
```

---

## 4. M0 カナリア・スパイクへの追加必須テスト（3項目）

既存の M0 6 段階（`technical-decisions.md` L255–260）に、以下の 3 つの小さな実証アサーションを追加すれば、上記リスクは本実装前に 100% 潰し切れる：
1. **MCP スキーマ違反 3 回打ち切り実測**: `McpServer.registerToolSource` 経由でわざと不正ペイロードを 3 回送り、`-32602` ではなく `isError: false` の `{ accepted: false, errors }` がモデルに返り、3 回目で確実に `schema_unmet` 終了すること。
2. **Graceful Drain ＆ `--resume` 連続性実測**: `submit_pass` 受理後に自然終了したケース（`sessionResumable: true` で次ステップ `--resume` 成功、かつ `--system-prompt-snapshot off` で新指示反映）と、ハング模擬で 5 秒後 `SIGTERM` 回収したケース（`sessionResumable: false` で `400 dangling tool_use` を踏まず Fresh 再開成功）の両方が通ること。
3. **ACP Permission Firewall 実測**: `agy --no-server acp` と `devin --config ... --sandbox acp --process-model in-process` に対し「シェルコマンドを実行せよ」と指示した際、ACP クライアントの `requestPermission` ハンドラが `execute` を確実に拒否し、AI Box 内で一切の子シェルプロセスが起動しないこと。

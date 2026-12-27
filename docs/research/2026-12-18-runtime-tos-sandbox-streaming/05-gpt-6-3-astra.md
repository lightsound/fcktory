# fcktory 追加6論点の独立検証 — GPT 6.3 Astra

2026-12-18 JST ｜ 持ち主向け ｜ 設計 v4 に対する提案。採択・実装は未実施。

**判定は M0a/M1 着手可。M2 は契約・隔離の検査を通した組合せだけ解禁。** Node 26 に統一し、まず Mac で SQLite と SSE を通す。未信頼コードと認証を同時に扱う段階は、Mac 上でも専用 Linux ゲストを用意する。東京という場所にも XFS にも依存させない。

|問い|採用案|判定を変える条件|
|---|---|---|
|1 規約|未改変の公式 CLI で本人の具体的な仕事に限定。第一候補は agy。Devin は用途確認まで保留|第三者利用、公開 CI、常時大量実行、競合サービス化では権利を再確認|
|2 Mac|ネイティブで開発・信頼済み試行、本番相当には Lima＋VZ|実際のゲストの否定試験と CLI 単位の認証確認|
|3 実行系|Node 26.15.1、公式 Effect Node SQLite、vp test|node:sqlite の RC が許容できない、または本番負荷で SLA 未達なら再検討|
|4 隔離|Linux では systemd の service で寿命・資源管理、bwrap で可視範囲、ext4＋読取専用依存|運用コストと複製時間を計測後に一段だけ強化|
|5 配信|Effect HttpApi の SSE events モード、書込は HTTP POST|高頻度の双方向操作が必要になれば別経路で WS|
|6 追加価値|実行許可表、失敗の回帰化、証跡の有効範囲、承認差分|新規デーモンや外部 DB は不要|

### 調査範囲

ブリーフ全文を先に読み、指定の設計3文書（tech-stack、technical-decisions、architecture-blueprint）の関連部分と公開一次資料、配布ソース、実機を突き合わせた。個別調査アーカイブは参照していない。既存リポへの書込・Git 操作・SSH・CLI 認証操作・モデルへの試験送信なし。Executor は再認証要求だったため、公開情報は各社公式ページで直接確認。以下の「実測」は Apple M2、macOS 27.2.1、arm64、APFS 上。Linux、東京 VM、実際の有料プラン、Cloudflare 経由、長時間負荷は未試験。付録に一時環境の実行コードを収録した。

## 1　公式 CLI をどこまで任せられるか

契約者本人が、未改変の CLI にリポ固有のタスクを渡し、CLI が公式認証・モデル通信・ターン・ツール選択を担い、工場は結果と次工程を管理する。これは資格情報を抽出して外部ソフトが独自にベンダー API を呼ぶ行為と区別できる。重要なのは実際のデータ経路と目的。公式プロセスを一枚挟んでも、実質的に汎用の生推論サービスを提供すれば危険。製品名だけで他ハーネスの違反を断定できない。

以下は公開規約の工学的なリスク評価。契約個票・特約は未確認。本人専用でも無制限の許諾や停止されない保証はない。

### Google AI Ultra / Antigravity — 許諾が最も明確

[追加規約 §4–8](https://antigravity.google/terms/) の §6 は未改変ハーネスの正式なインターフェース、ACP の UI ラップ、他ハーネスのツール・サブエージェント化、ヘッドレス、MCP 等を明示的に認める。[FAQ](https://antigravity.google/docs/faq/) と [ACP 仕様](https://antigravity.google/docs/cli/acp/) も整合。公式ランタイム外での権利・OAuth 利用、改変・回避、生モデルプロキシ化、利用者間の集約・共有・再販は禁止。従って `agy --no-server acp` へ「この木を検査して所見を提出」のようにまとまった仕事を渡す。各トークン生成を外側ループが代行させる汎用推論口は作らない。

§4 の本番監督・権限付与責任、§5 のデータ利用・人手確認可能性、§8 の第三者モデル条件も残る。機密リポはモデル別の保存条件を確認し、M2 初回は対象データを絞る。個人 Ultra と Google Cloud 経由の契約は区別する。

### Anthropic Claude Max / Ultra — 本人の通常範囲を条件に可

[Consumer Terms](https://www.anthropic.com/legal/consumer-terms)（表示発効 2025-10-08）§2–3 は共有、競合・再販、無許可の収集、API キーまたは明示許可のない自動アクセスを制限。一方 [公式ヘッドレス手順](https://code.claude.com/docs/en/headless) はプログラム実行を案内し、[2026-10-07 追記のプラン案内](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) はプラン認証の `claude -p` と Agent SDK がサブスク枠を使うと明記。[法務・認証ガイド](https://code.claude.com/docs/en/legal-and-compliance) は通常の個人利用を前提に置く。したがって個人の有限タスクをヘッドレスで回す根拠はある。課金枠に算入される事実だけで終夜・高頻度・常時の無人処理まで許されたとは読めない。「1時間に何回なら安全」という閾値も確認できない。

製品・サービスに組み込んで提供する場合は [Commercial Terms](https://www.anthropic.com/legal/commercial-terms)（表示発効 2025-06-17）とガイド条件を適用。バイナリや認証方法の改変・制限、他人のための個人枠中継、再販を避ける。高頻度の常設バッチは Console API キーの別設定・別予算へ。自動で課金経路を切り替えない。[月次 API クレジット](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans) とプラン枠は別。[エージェント利用指針](https://support.claude.com/en/articles/12005017-using-agents-according-to-our-usage-policy) も保護措置回避のための複数アカウントを認めない。

**実装上の罠**　2.1.352 の `--bare` は OAuth・Keychain を読まず設定由来の hook も飛ばす。通常の `-p` は信頼確認なしでプロジェクトの設定や MCP を読み得る。v4 の設定元制限、明示 MCP、強制終了 hook を実際のバージョンでダミー設定に対し検証し、未信頼の設定・拡張を見せない。安易に bare を足すとサブスクと終了規約が崩れる。

### Cognition Devin — 自動化機能はあるが、この用途の契約確認を優先

[Platform Terms](https://cognition.com/legal/platform-terms-of-service)（2026-11-16）§2.1 は本人・購入済み認定ユーザーの **internal business purposes only**。§2.3 は競合製品・サービスの開発、無許可提供、改変等を制限。§2.4–6 は妨害・セキュリティリスクと AUP を扱う。[AUP](https://cognition.com/legal/acceptable-use-policy)（2026-06-30）はアカウント共有、再販、枠超過、収集、第三者の専有コンテンツの模倣・機能複製などにも制限。個人事業の内部開発と純粋な趣味を同一視しない。特に工場自体や競合し得るエージェント製品の開発には投入を保留。対象リポの目的とプラン条件を確認できるまで既定 off。API 化だけでは用途制限は消えない。

[Commands & Flags](https://docs.devin.ai/cli/reference/commands.md) は `-p` の非対話実行と `devin acp` の stdio 子プロセスを案内。ACP はエディタ・IDE を意図した説明で、独自の常時工場に対する Google 同等の明文は確認できない。実機 3000.17.20 の `acp --help` は `--process-model in-process` に対応。認証には公式ログインを使い、工場が ACP authenticate にトークンを注入する設計は取らない。

### OpenAI ChatGPT / Codex — 本人・信頼済み非公開の限定運用

[日本向け利用規約](https://openai.com/ja-JP/policies/terms-of-use/)（2026-01-01）と [Pro 注意事項](https://help.openai.com/en/articles/9793128-about-chatgpt-pro-tiers) は共有、データ・出力の自動抽出、レート制限・保護措置回避等を禁じ、Pro は再販にも言及。[非対話モード](https://developers.openai.com/codex/noninteractive/) は `codex exec --json`、下流工程への構造化結果、保存済み認証、信頼された CI での ChatGPT 管理認証を具体的に説明する。公式タスクの進捗・成果受領には明確な技術的根拠がある。汎用スクレイピング、出力コーパス作成、第三者向け中継への拡張は避ける。

**CI/CD のアカウント認証手順には公開・OSS リポで使わないという明記がある。** ローカルの OSS 編集一般への禁止と広げず、工場の自動実行では非公開かつ信頼済みの入力だけを対象にする。公開 CI、常設バッチは公式 Action／API 認証を検討し、未信頼コードに資格情報を渡さない。公式も自動化の既定に API キーを推奨。[認証仕様](https://developers.openai.com/codex/auth/) を踏まえ、Mac から認証ファイルの転送は行わない。

### 共通の実行規則

- 工場の SQLite をポーリングする行為と、外部サービスに空プロンプトを投げて残枠を探る行為を区別。後者は行わない。明示された残量・リセット・429・Retry-After を使い、未知なら待機。同一ベンダー内の複数アカウント回転、制限迂回、認証エラーの自動再試行を禁止する。
- 本人の認証済み UI だけが実行・再開できる。公開 Issue 文面や webhook だけでは本人の利用枠を消費しない。ベンダー変更は事前許可したデータ範囲でのみ行う。トークン、秘密 URL、CLI 生ログは配信・証跡に含めない。
- 実機は空の HOME、ネットワーク禁止・一時領域以外書込禁止下の help/version のみ。Claude 2.1.352、Codex 0.171.0、agy 1.6.0、Devin 3000.17.20。agy の v4 フラグ列は help まで受理。認証成功・実行中の権限強制を証明する試験とは区別する。

## 2　東京 VM を明日止めた場合

v4 は設計段階で、`fcktory up --local` の完成は確認していない。東京を必須にする要素はない。Mac 単体での「試せる」と「未信頼コードを動かせる」を分けて表示する。クラウド解約前には別途、正本 DB の整合バックアップと bare store・pin・blob のセットを復元試験する。Mac のスリープ中は実行・配信も止まる。

### A　Mac ネイティブ

- GraphIR、doctor、Decider、SQLite、MCP、HTTP/SSE、CLI の stdio、純粋 reducer は同じコードでよい。M0a/M1、モック、信頼済みの本人リポの試行に十分。ローカル既定は外部出荷 off、loopback、実認証なし。実 CLI は契約とドライバ要件を通したものだけ。
- ToolRunner は環境変数・継承 FD を最小化し、作業木だけ書込可、依存と検査定義は読取専用、秘密や他レーンの読取を拒否。Seatbelt または [sandbox-runtime](https://github.com/anthropics/sandbox-runtime) を版固定して拒否試験を行う。sandbox-exec の継続利用を OS 更新ごとに検査する。今回の簡単な許可既定＋個別拒否プロフィールは疎通実験専用。指定ファイルの上書きは拒否、対照ファイルは成功、network* 拒否では 127.0.0.1 への bind も EPERM。E2E では別途 loopback を絞って許可し、固定ポートは exclusiveResources と実 bind で排他。外部プロセスとの衝突時は止める。
- AIBox は CLI ごとに作業用 HOME と書込場所を分離。Mac の同じログインユーザーでは HOME 差替だけで Keychain・Mach IPC・他プロセスが分離される保証はない。ユーザーごとの Keychain やアプリ ACL を区別し、ベンダーに応じた対話認証が必要。ログイン中の Mac の認証を未信頼ツールと共有しない。AI は許可された宛先と専用 broker 経路だけ。各 CLI の内蔵 sandbox との入れ子、egress 制限、Keychain が両立しなければモックか B に限定。
- 独立プロセスグループに TERM → 猶予 → KILL、終了・パイプ回収まで Scope 管理。setsid で離れた孫、同一 UID、総リソース上限、通信名前空間は Linux と同等にできない。静止を証明できない木は未封印に戻し、Proof を発行しない。
- APFS 同一ボリュームで libc clonefile は戻り値 0。Node 26.15.1 の fs.copyFileSync＋COPYFILE_FICLONE_FORCE はこの Mac で ENOSYS。/bin/cp -cR または小さいネイティブヘルパーを使い、失敗時は通常コピー。4 KiB × 1,024 ファイル、空の宛先、初回除外5回の中央値は cp -R 242.3 ms、cp -cR 127.6 ms。cp の最適化やキャッシュの影響を含むコマンド比較。Linux の性能値には使えない。

### B　Mac 内の Linux

**Lima＋[VZ](https://lima-vm.io/docs/config/vmtype/vz/) で専用 Ubuntu arm64 VM 1 台に Control・Worker・DB・依存・作業木を全て置く案を推奨。** [Virtualization.framework](https://developer.apple.com/documentation/virtualization) の自作管理は不要。通信は本人向けのローカル転送だけ、[ホストマウント](https://lima-vm.io/docs/config/mount/) と SSH agent 転送は無効化して実際の mount 一覧を検査。読取専用でも秘密の読取は可能。共有 FS に WAL を置かない。[OrbStack](https://docs.orbstack.dev/machines/file-sharing) は /mnt/mac や /Users の自動共有を検査・無効化できる場合の候補。[Apple container](https://github.com/apple/container) は軽量 VM 単位でコンテナを実行する。通常の systemd 入りホストを一台置く構成と同じ保証を求めるには別検証が要る。

Linux 内で CLI ごとに本人が正規ログインし、対応する公式ブラウザ・デバイス認証等が利用可能かを確認。認証状態をゲスト内の専用領域に限定し、ホストの OAuth キャッシュをコピーしない。Linux arm64 の CLI 配布、ブラウザ戻り先、資格情報ストア、更新後の再認証、プロキシ対応を個別に確認する。Mac で見つかる Darwin バイナリの存在は Linux 対応の証明にならない。limactl、orb、container は今回 PATH 上になく、ゲスト未起動。東京と異なる CPU、カーネル、LSM、クラウド固有の権限と常時稼働性まで **100% 同等とは言えない**。

### ドライバの切り方

```ts
type Backend = "mac-native" | "linux-bwrap" | "mac-linux-vm"
interface SandboxDriver {
  probe(): Effect.Effect<Capabilities, ProbeError>
  start(plan: ValidatedBoxPlan): Effect.Effect<RunningBox, LaunchError, Scope.Scope>
  stopAndVerify(box: RunningBox): Effect.Effect<QuiescenceProof, CleanupError>
}
```

MacNativeDriver は A。LinuxBwrapDriver は東京とゲスト内で共用。MacLinuxVmDriver は VM 起動・互換性検査・安全な転送だけを担い、ゲスト内で Linux 版に委譲する。入力には role、tree/deps、書込範囲、ネットワーク方針、認証種別、上限を含め、任意の mount 引数や unit 設定を受けない。ToolRunner と AIBox の差はこの信頼済みポリシーで表す。

doctor は ①他 HOME・Control・ホスト共有・.git・認証の読取拒否 ②依存書換拒否 ③Tool の外部遮断と二つの同ポート E2E ④AI から broker・許可先のみ到達 ⑤孫を残すテストで回収・メモリ/PID 制限 ⑥再起動後 WAL・pin 照合 ⑦CLI ごとのログインと更新、の成否を記録する。必要な能力が足りない場合の自動降格はしない。判定は OS 名でなく検査結果に結び付ける。

## 3　ランタイムは Node 26 に統一

**本体、パイプライン実行、検査の JS ランタイムを Node にする。** Vite Plus は開発ツール。判断を決めたのは両者の I/O が成立し、Node の公式ドライバが存在し、テスト境界を一本化できたこと。Bun の速さに依存する要件は今回見当たらない。

### 配布物と実測

[Node TS](https://nodejs.org/api/typescript.html) の型消去で .ts を直接実行できた。型検査は行わず、tsconfig の paths 変換、非消去構文、node_modules 内の TS 配布を期待しない。原稿は信頼済み .ts のみ、明示拡張子、import type、erasableSyntaxOnly、NodeNext を基本とし、公開パッケージは JS 化。vp check を残す。[node:sqlite](https://nodejs.org/api/sqlite.html) は同版で Stability 1.2（RC）。版固定と更新前の再試験が必要。

[公式 Node ドライバ](https://www.npmjs.com/package/@effect/sql-sqlite-node/v/4.2.1) の src/SqliteClient.ts は node:sqlite の DatabaseSync を直接 import。better-sqlite3 も自作 SQL ドライバも不要。Effect 側は `readonly`、Node 直では `readOnly`。writer の WAL は標準、FULL は TX 外で明示、reader は別の make。writer は BEGIN IMMEDIATE、reader は BEGIN。単一接続ごとの直列化、同期処理、ストリーミングクエリ非対応、既定 busyTimeout 5 秒に注意。同じサービス名の Layer を二つ単純に merge せず、別タグで渡すか、同一 Scope で作った二つを一つの EventStore に閉じ込める。make には Reactivity.layer が必要。アプリ側は append と readPage 等の狭い API を公開する。

|M2 Mac の測定|Node 26.15.1|Bun 1.4.6|
|---|---:|---:|
|各 Effect SQLite 4.2.1 が返した SQLite|3.54.1|3.54.0|
|journal_mode / synchronous / busy_timeout 指定値|wal / 2 / 50|wal / 2 / 50|
|書込 TX 中 / commit 後の別読取 / 読取側の INSERT|空 / 1行 / Failure|空 / 1行 / Failure|
|1行書込 TX、中央値 / p95 / 最大 ms|0.167 / 0.807 / 4.44|0.143 / 0.695 / 4.46|
|/usr/bin/true 起動終了、中央値 / p95 ms|1.095 / 1.306|1.184 / 1.703|
|同一 PGID の sh＋sleep に TERM、180 ms 後の孫|SIGTERM / ESRCH|143 / ESRCH|
|HTTP SSE 再接続、同じ EventSource クライアント|1 → 2|1 → 2|

TX は各20回暖機後200回、子プロセスは5回後30回、各1系列。SSE は Node が Effect、Bun は Bun.serve の単純応答で、速度比較ではない。Bun 1.5、Linux、実 CLI の起動時間、並列書込、電源断を外挿しない。Node の [child_process](https://nodejs.org/api/child_process.html) と Effect の @effect/platform-node-shared/src/NodeChildProcessSpawner.ts は POSIX の detached と負 PID 通知を扱える。実測は素の spawn。Effect の Scope は cgroup による終了証明を置き換えない。

Node 直の検査では読取 TX 中に writer が進み、読取側は TX 終了まで旧行を保持。commit 後の行と未確定行を残して自分のテスト子プロセスだけを SIGKILL、再オープンで確定行のみ残り integrity_check=ok。OS 停止の試験ではない。Mac では [fullfsync](https://www.sqlite.org/pragma.html#pragma_fullfsync) の初期値も 0 だった。停電耐性が要件なら F_FULLFSYNC の有効化と費用を別試験する。[WAL](https://www.sqlite.org/wal.html) の reader はページを配列化して TX を閉じ、ソケットへの書込中に保持しない。

**詰まりの実測**　競合 writer をわざと保持し、別接続で busy_timeout=80 ms とすると 1 ms タイマーが約260〜356 ms 後に発火。待機指定は厳密な壁時計上限にならない。0 指定時は約1.26 ms。単一 writer の所有を保証し、待機は 0 または小さく、リトライ可能な競合だけ TX 全体を外側で非同期に再試行。書込停止と配信遅延を計測し、大きい場合は DB の専用 worker thread を導入する。Effect Fiber だけでは同期 I/O による停止を防げない。

### テスト統一の実際

npm install --ignore-scripts で一時構築、vite-plus 1.10.0、Vitest 5.1.2 の単一解決、@effect/vitest 4.2.1、@mizchi/mutator 0.5.9、@tanstack/oracles 0.0.7、fast-check 4.11.1。vp test run は最終 3 ファイル 6 テスト成功（実ファイル SQLite、oracle、it.effect のメモリ DB）。変異試験は src/db.ts を対象とし、最初は it.effect スモーク追加前に実施。追加後も再確認し、mutator は11件を再利用し全検出、oracle-gaps は9件を再実行し全検出した。

|実験|観測|意味|
|---|---|---|
|通常テストのみ。作表と設定が1文|mutator 9/9、oracle-gaps --ordinary は登録なしで終了2|文の削除で表まで消えるため、FULL 単独の検査力を誤認する|
|cursor の法則と owns を追加|forks で8変異中2検出、6 gaps、終了0|通常テストと oracle の判定は別。例外だけでは法則違反とならない|
|FULL を独立させ、読取拒否・設定も観測|mutator 9/11、oracle 8/9。FULL の削除が生存|新規 WAL 接続の初期値が既に 2 だった|
|テストから NORMAL の接続を注入し本体の初期化で FULL に戻す|mutator **11/11**、oracle **9/9、0 gaps、0 unowned**|誤設定を実際に作ると漏れを検出できる|

したがって **テストランナー統一は可能、全コード100%の変異保証は不可**。oracle-gaps 自身の forks 計装は動いた。別に spawn した実行ファイル内部、C++、OS の振る舞いまで計装される証拠はない。対象件数、所有者、baseline、gaps と --fail-on-survived を CI で検査。子プロセスと SSE はブラックボックス試験も残す。

### 依存と代替

- 本体の直接依存5枠は effect、@effect/platform-node、@effect/sql-sqlite-node（各4.2.1）、既存の effect-machine、ACP SDK を想定。後二者との全統合・動的 DSL の二重ロードは次の M0a で確認。Bun 維持なら公式 Bun SQL・spawn・serve の短さと今回の TX 中央値に利点があるが、本番と同じ bun:* を Node の Vitest でそのまま試せない。二系統を抱える便益は小さい。
- [vp install](https://viteplus.dev/guide/package-management/install) と PM は別層。工場は pnpm の版と lockfile を一つ固定して vp 経由で利用する案。今回の一時実測は npm。対象リポの bun.lock、pnpm 等は尊重し、PM・版・OS・arch・ABI・パッチ・インストール方針を DepsRef に加える。bun install を使うリポがあっても工場本体のランタイムは変わらない。ignore-scripts で生成物が欠けた場合は別の無資格情報ビルドで補う。
- [Deno](https://docs.deno.com/runtime/reference/node_apis/) の互換 API は候補になるが、vp/Vitest と公式 Node 統合が残り、外部 CLI の OS 隔離も必要。今回 Deno の速度や互換性は未測定。別ランタイムを増やす決め手はない。

## 4　Linux の隔離と FS

**推奨は、管理された Linux ホストで 2 UID を維持し、systemd の一時 service で実行単位を管理、可視ファイルと PID は bwrap で絞り、AppArmor を有効にしたまま ext4 から始める構成。** systemd を使える前提なら cgroup の自前管理を減らせる。小さな信頼済みツールは systemd 単独構成も試す。以下は公開仕様に基づく判断で、Linux 上の比較ベンチではない。

|方式|何を任せられるか|この工場での判断|
|---|---|---|
|[bubblewrap](https://github.com/containers/bubblewrap)＋[cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html) 直接管理|空の root から bind、PID・ネット分離、資源・子孫回収|精密だが、委譲、起動直後の所属、孤児回収、再起動時の掃除を実装する負担。systemd のないホスト向け|
|[systemd-run](https://man7.org/linux/man-pages/man1/systemd-run.1.html) service|起動前から cgroup 所属、プロパティ管理、ログ・終了理由・時間制限|第一候補。--scope は呼出側起動で service の実行環境指定と同等でない。--user では namespace 設定に userns を再び要求し得る|
|[nsjail](https://github.com/google/nsjail)|namespace、seccomp、rlimit、cgroup を一括指定|既存の jail 設定を共用できれば有力。常用 CLI ごとの syscall 追従・設定配布が追加|
|[Landlock](https://docs.kernel.org/userspace-api/landlock.html)＋seccomp、landrun 等|プロセスから権限を縮小。ABI に応じて FS や TCP ポートを制限|追加防御。PID、独立 loopback、全子孫の資源上限、ドメイン認可は別途必要|
|[rootless Podman](https://docs.podman.io/en/latest/markdown/podman.1.html) / [Docker Sandboxes](https://docs.docker.com/sandboxes/)|前者は OCI 環境配布、後者は専用隔離環境と開発用統合|既存 OCI 検査や個別試行向け。rootless の userns・UID 対応、イメージ管理、認証・同期・ネットワークの既定を精査。制御ソケットは渡さない|
|[gVisor](https://gvisor.dev/docs/architecture_guide/intro/)|アプリケーションカーネルでホストへの直接 syscall を削減|不特定のコード実行に強化候補。ブラウザ、ファイル監視、ビルドの互換・性能評価が要る|
|[Firecracker](https://firecracker-microvm.github.io/) / [Cloud Hypervisor](https://github.com/cloud-hypervisor/cloud-hypervisor)|別カーネルの VM 境界|敵対的な PR や将来の複数利用者には優先。仮想化支援・ゲスト整備・起動管理が必要。クラウドや Mac ゲスト内のネスト可能性は仮定しない|

### 実装上の焦点

1. **権限を渡す範囲**　管理者が固定した unit テンプレートか、検証済み ID だけを受ける小さい起動サービスを用意する。Worker に任意引数の root systemd-run、任意 BindPaths や任意コマンドの管理権を与えない。system service で管理者が namespace を作成し User=fck-worker に落とす方式なら、非特権 userns 依存を減らせる。ただし内部で bwrap や CLI 自身が userns を使う場合は [Ubuntu 24.04 の制限](https://documentation.ubuntu.com/release-notes/24.04/) が残る。対象のプロファイルで確認し全体を無効化しない。
2. **設定の分担**　[systemd.exec](https://man7.org/linux/man-pages/man5/systemd.exec.5.html) の NoNewPrivileges、ProtectSystem=strict、PrivateTmp、PrivateDevices、必要な BindReadOnlyPaths/ReadWritePaths、[資源上限](https://man7.org/linux/man-pages/man5/systemd.resource-control.5.html) の MemoryMax、CPUQuota、TasksMax、RuntimeMaxSec を組み合わせる。Tool には PrivateNetwork=yes または bwrap の独立 netns を一箇所で設定し、E2E とサーバーを同じ箱へ。ProtectSystem は読取を隠さず、TemporaryFileSystem=/home でも /var/lib、/run、他プロセスの情報や UNIX ソケットが残り得る。bwrap の空 root＋明示 bind、専用 /proc と PID namespace、不要 FD 削除を優先。同じ UID の他レーンが見えないことを検査する。systemd 単独なら RootDirectory/RootImage 等の最小 root と同じ拒否試験を要求する。
3. **ネットワークと認証**　v4 の `--unshare-all` だけではベンダーにもホストの 127.0.0.1 にも届かない。AI 用に専用 netns と限定ゲートウェイ、または許可したソケットをマウントし、必要なら箱内だけの loopback 中継を置く。TLS と認証は公式 CLI で終端し、外側は宛先のみ制御。任意 CONNECT、直接 IP、DNS、IPv6、メタデータ、他レーンへの到達を負の試験で確認。プロキシ非対応時は停止。noexec だけでインタプリタ経由の処理は止まらず、ACP の許可要求が全操作で発生する保証もない。CLI 本人の資格情報を同じ CLI の読取ツールが触る問題は HOME 分離だけでは未解決。ツール側の読取範囲・出力前の秘匿を併用し、ダミー秘密が出たら停止する。
4. **静止証明**　[KillMode=control-group](https://man7.org/linux/man-pages/man5/systemd.kill.5.html) と停止猶予、最終 KILL を利用。先に v4 の Seal 応答・ACP EOF を完了させ、unit 停止、子孫消滅・終了状態の取得後に木を封印。単発の systemctl kill 成功だけで確定しない。既に回収・消去された unit と失敗した起動を区別できるよう、終了証跡を取ってから掃除する。手動の cgroup.kill は強制終了用。agent と助言 Tool の unit は別々にする。

### 作業木の複製

|候補|採用条件・注意|
|---|---|
|ext4 上の通常コピー／Git の木から展開|初期案。Control が固定した TreeRef から .git なしの作業木を作り、依存は RO、キャッシュは試行別。可変な AI の編集中の木をそのままコピーしても時点整合性は得られない。書込停止または固定木を先に作る|
|git worktree|Control 内では便利。リンクされた .git と共通メタデータを Worker に見せず、差分はマニフェストで渡す。checkout は実ファイルを生成する|
|[OverlayFS](https://docs.kernel.org/filesystems/overlayfs.html)|[Linux 5.11 以降](https://man7.org/linux/man-pages/man7/user_namespaces.7.html) の userns 内 mount 対応は必要条件の一つ。Ubuntu の許可、userxattr、上位 FS の xattr・d_type、upper と空の work の同一 FS を確認。immutable lower を共有できれば初期コピーを省ける。書込時 copy-up、whiteout、rename、監視、異常終了時の unmount、合成結果の再採取が残る。upper のみを成果物にしない|
|[XFS reflink](https://man7.org/linux/man-pages/man8/mkfs.xfs.8.html)|同じ対応 FS 上で大きな書換可能コピーを繰り返す場合に有利。別ディスク自体が要件ではない。ファイルごとのメタデータ処理、容量管理は残る|
|[Btrfs](https://btrfs.readthedocs.io/en/latest/Subvolumes.html) / [ZFS](https://openzfs.github.io/openzfs-docs/man/master/8/zfs-clone.8.html)|subvolume／dataset 単位のスナップショットと clone を多数保持する運用なら合理的。今は既存 ext4 からの移行と運用知識の追加に見合わない|

**昇格基準案**　実リポの小・中・大で準備、最初の書込、step 全体、回収、ピーク容量の p50/p95 を並列度別に取る。準備が工程の10%を継続して超えたら OverlayFS と比較し、書込可能な巨大依存や mount 不適合で XFS 等を検討。10% は提案値。0 ms はいずれの方式でも保証しない。

## 5　配信は Snapshot＋SSE、返信は HTTP POST

```mermaid
sequenceDiagram
  participant U as UI
  participant H as Effect HTTP
  participant D as SQLite
  U->>H: GET snapshot
  H->>D: 同じ読取TXで状態とasOfSeq
  H-->>U: 状態とseq=40
  U->>H: GET events?after=40
  H->>H: 先に通知を購読
  H->>D: seq > 40 を最大200件、TXを閉じる
  H-->>U: SSE id 41, 42
  U->>H: Gate回答をPOST（冪等キー、対象の版）
  H->>D: 条件付き確定とイベント追記
  U->>H: 瞬断復帰 Last-Event-ID 42
  H-->>U: SSE id 43 以降
```

|方式|適性|再接続・負荷・互換|
|---|---|---|
|[SSE](https://html.spec.whatwg.org/multipage/server-sent-events.html) と POST|進捗、ログ、低頻度 Gate に最適|ブラウザ標準 EventSource、curl -N、標準 HTTP。ゲームは HTTP ストリームの逐次読取が必要。自動再接続はあるが再送は DB 側の仕事|
|[WebSocket](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket)|端末操作、頻繁な双方向制御、バイナリ|heartbeat、再購読、ACK、キュー制限を設計。標準ブラウザ WebSocket に受信バックプレッシャはない。[Cloudflare](https://developers.cloudflare.com/network/websockets/) 経由でも切断を想定|
|Effect RPC|Effect 同士の型付きコマンドと Stream、HTTP NDJSON または WS|共通 Schema、エラー、キャンセルに利点。独自フレームを理解するクライアントが要り、生 EventSource とは互換でない。耐久カーソルは別途必要|
|[Durable Streams](https://github.com/durable-streams/durable-streams/blob/main/PROTOCOL.md)|複数言語の標準クライアント、外部配信への拡張|opaque offset、追いつきと live mode、ヘッダ・制御メッセージまで対応して初めて互換。SQLite 上の adapter で足りる段階まで保留|

### Effect 4.2.1 の実配布コードとループバック実測

- [effect 4.2.1](https://www.npmjs.com/package/effect/v/4.2.1) の effect/http-api、effect/http、effect/encoding/Sse、effect/rpc は直接 import できる。HttpApiSchema.StreamSse({events, keepAlive}) は id/event/data を維持。{data: Schema.Number} は HttpApiBuilder.ts の encodeSseStream で id が undefined。実際に前者は `id: 1`、`event: tick`、JSON の data、後者は data のみ。keepAlive はコメント。中途エラー用の予約イベントは `effect/http-api/stream/failure`。未加工の内部エラーを UI に流さない。
- NodeHttpServer＋HttpRouter 上の HttpApiBuilder では成功値として `Effect.succeed(stream)` を返す。Stream を直接返した最初の試験は HTTP 500。events で HTTP 200 text/event-stream を確認。eventsource 5.1.7 で最初の応答を意図的に閉じると約3秒後に Last-Event-ID=1、次は 2。実ブラウザ・ネットワーク中継は未測定。Bun.serve でも同じ再接続を確認した。
- より細かいコメント・リトライ制御が必要なら effect/http の HttpServerResponse.stream へ Sse.encode と Stream.encodeText を通したバイト列を渡す選択肢。高水準 API で足りる限り自前の SSE 文字列組立は不要。
- `Rpc.make("Tail",{stream:true,success:Schema.Number})` から RpcServer.layerHttp を構成。HTTP は **protocol: "http" を明示**し layerNdjson（application/x-ndjson）＋RpcClient.layerProtocolHttp で POST 200 と [1,2]。この版の layerHttp は指定を省くと WS 分岐。WS は layerJson＋layerProtocolSocket で [1,2]、101。即座にサーバーも閉じると正常受信後でも中断の 503 ログが出た。実験で150 ms 待つと 101。本実装は固定 sleep にせず、接続終了とサーバー停止の順序を同期する。HTTP transport は supportsAck=false、フレーム付きの既定バッファは16。受信済みと永続適用済みを混同しない。
- 別の SQLite 試験で snapshot=10 の後、購読前に401件追記。空読取直後に1件通知、最後の1件は通知を落とした。購読先行＋200件ページ＋20 ms の保険再照会で 11〜413 の403件を順序通り取得、残留リスナー0。これは Node EventEmitter による競合の単体実験。Effect の実 SSE 接続・DB を一体で負荷試験した結果ではない。

### 通信契約に残す条件

1. Snapshot は同一 TX の asOfSeq。初回は after、同じ接続の再試行は検証した Last-Event-ID を優先。run ごとの seq と全体の gseq を混ぜない。不正値・未来・保存期限外は再取得を指示。EventSource は HTTP エラー本文を取りにくいので reset イベントで閉じて snapshot を再取得する。クライアントは適用済み以下を破棄、欠番は停止・再同期。再読込時は保持した適用済み cursor を使う。
2. Effect Stream は通知購読を Scope で管理。post-commit の通知は起床用として一件に合流可能。空なら通知か2秒再照会、切断で解放。遅い相手に無制限キューを作らず、上限超過時は切断して SQLite から追従。token/stdout は id 行自体を省いて削減可。SSE では直前の id が引き継がれるため、ephemeral はイベント種別で判定する。
3. ブラウザは素の EventSource と JSON.parse＋reduceRun で購読可能。型が必要な UI は同じ Schema と HttpApiClient の Stream を使える。Gate は本人認証、Origin/CSRF、gateId・版・subject・冪等キーを検証し古い回答を拒否。標準 EventSource は任意の Authorization ヘッダを付けにくいので同一オリジンの安全な Cookie または fetch ストリームを利用。秘密を URL に載せない。
4. [HTTP/1 接続数制限と HTTP/2](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events) を踏まえ、3画面は1本を扇状に共有。プロキシではキャッシュ・変換・バッファリングを抑制し、heartbeat と初回到達時間、切断後の再送を実経路で検証する。Cloudflare 通過を無条件に保証しない。

## 6　追加投資は4件に限定

既存の RateLimiter、proof_cache、Gate、simulate を使う。新しいキュー、別のログ基盤、UI フレームワークは足さない。

|順|追加する最小機能|防げる手戻りと受入試験|
|---|---|---|
|1　M0a|**実行前の配役チェック**。契約区分・用途・リポ公開範囲・送信可能データ・必要な隔離・公式に観測できた残枠を入力に、plan で実行、待機、不可と理由を表示。枠は保守的に予約し、明示されたリセット時刻にだけ再判定|実装後にレビュー担当が使えない事態を減らす。非公開から公開に変えた時に Codex の該当 CI 経路が閉じること、残枠不明でも別アカウントへ逃げないことを試験。指標は途中で配役不能になった Run 数|
|2　M1|**失敗を無課金の回帰テストに変換**。提案コマンド `fcktory repro <run> --until <seq>` で IR、正規化イベント、仮想時計、ツールの観測値、期待する不変条件を最小 fixture にする。外部呼出と ship は禁止。生会話や認証は除外|同じ二重 submit、遅延 Gate、再起動の不具合を毎回再現。元の版で失敗し、修正版で通ることを確認。LLM の出力再生成や OS 障害の完全再現は対象外。指標は失敗から回帰テスト化までの時間|
|3　M1〜M2|**差分検査のキャッシュ誤用防止**。v4 の proof_cache に対象の種類を持たせる。全木検査は現状通り、差分依存なら baseTree、diff マニフェスト、変更範囲、比較規則を digest に含める。環境依存の検査には実行ポリシーも含める|同じ head でも base が変わると対象行が変わる。A→C と B→C で異なる検査対象を用意し、前者の緑が後者を通さないことを確かめる。既に checkSpecDigest に含める場合は重複追加せず契約テストだけにする|
|4　M3|**前回承認から変わった箇所だけを示す Gate**。前回の sourceTree との差分、失効した検査、増えた権限、変更された保護パスと理由を表示。UI 変更時だけ同条件の前後画像を ArtifactRef にする|再承認で読む量を減らす。差が小さくても承認を自動転用しない。protectedPaths、依存追加、送信先変更が必ず表示される fixture と承認までの時間を測る|

最初の一手は **Node 版 M0a に 2 と 3 の最小反例を同梱し、M2 の前に 1 を強制すること**。低リスク判定だけで Gate を省く仕組みは、差分の見落としと検査改変に弱い。まず表示と証跡の精度を上げる。

## 付録　実験の再現方法

下記ファイルは調査用の最小コード。型検査・本番向けエラー回復は含めていない。空の使い捨てディレクトリで各ファイルを同名で置き、ローカルの node_modules/.bin を使用する。実機では npm が解決した Vitest は 5.1.2 ひとつ。下の package.json はその時の直接依存で、再試験時も npm ls vitest と実行版を確認する。初期・中間変異実験は本文記載の条件を変えて行い、ここには改善後の版を載せた。

```sh
npm install --ignore-scripts --no-audit --no-fund
npm ls vitest
node_modules/.bin/vp test run
node_modules/.bin/mutator --runner vitest -j 1 --no-typecheck --include src/db.ts --fail-on-survived
node_modules/.bin/oracle-gaps --package . --source src/db.ts --pool forks --contexts 1 --no-store --out gaps-final
node sql.ts
bun sql.ts
node busy.ts
node proc.ts
bun proc.ts
node stream.ts
node ws.ts
bun bun-sse.ts
node replay.ts
```

verify.ts の writer は試験プロセス自身を意図的に SIGKILL する。空の試験用 DB で `node verify.ts writer` と `node verify.ts` を別々に実行した。ファイル作成系の試験は毎回空のディレクトリで行う。APFS 測定条件は上記の通り、.ts での再現コードは主要な DB・配信・子プロセス試験を収録する。


### package.json

```json
{
  "name": "probe",
  "private": true,
  "type": "module",
  "dependencies": {
    "@effect/platform-node": "4.2.1",
    "@effect/sql-sqlite-bun": "4.2.1",
    "@effect/sql-sqlite-node": "4.2.1",
    "@effect/vitest": "4.2.1",
    "@mizchi/mutator": "0.5.9",
    "@tanstack/oracles": "0.0.7",
    "effect": "4.2.1",
    "eventsource": "5.1.7",
    "fast-check": "4.11.1",
    "vite-plus": "1.10.0"
  }
}
```

### tsconfig.json

```json
{
  "compilerOptions": {
    "target": "esnext",
    "module": "nodenext",
    "allowImportingTsExtensions": true,
    "noEmit": true
  }
}
```

### vite.config.ts

```ts
export default {test:{include:["src/**/*.test.ts"]}}
```

### src/db.ts

```ts
import { DatabaseSync } from "node:sqlite"
export function open(path:string,w:DatabaseSync){
 w.exec("PRAGMA journal_mode=WAL; create table if not exists e(i integer primary key)")
 w.exec("PRAGMA synchronous=FULL")
 const r = new DatabaseSync(path, {readOnly:true})
 return {w,r}
}
export function after(db:DatabaseSync,seq:number){
 return db.prepare("select i from e where i>? order by i").all(seq).map(v=>v.i)
}
```

### src/db.test.ts

```ts
import {DatabaseSync} from 'node:sqlite'
import {test,expect} from "vitest"
import {mkdtempSync,rmSync} from "node:fs"
import {open,after} from "./db.ts"
test('isolation',()=>{
 const dir=mkdtempSync('./test-')
 const initial = new DatabaseSync(dir+'/e.db')
 initial.exec('PRAGMA synchronous=NORMAL')
 const {w,r}=open(dir+'/e.db',initial)
 try{
 expect(w.prepare('pragma journal_mode').get()?.journal_mode).toBe('wal')
 expect(w.prepare('pragma synchronous').get()?.synchronous).toBe(2)
 w.exec('begin immediate;insert into e values(1)')
 expect(after(r,0)).toEqual([])
 w.exec('commit')
 r.exec('begin')
 expect(after(r,0)).toEqual([1])
 w.exec('insert into e values(2)')
 expect(after(r,0)).toEqual([1])
 r.exec('commit')
 expect(after(r,1)).toEqual([2])
 expect(()=>r.exec('insert into e values(3)')).toThrow(/readonly/)
 }finally{r.close();w.close();rmSync(dir,{recursive:true})}
})
```

### src/sql.oracle.test.ts

```ts
import {DatabaseSync} from 'node:sqlite'
import {oracleProperty,differs,pass} from '@tanstack/oracles'
import {open,after} from './db.ts'
import {mkdtempSync,rmSync} from 'node:fs'
oracleProperty({
 id:'cursor',owns:['src/db.ts'],histories:[0,1,2],label:String,
 law:{statement:'read past cursor',authority:'event contract',limits:'two rows'},
 model:n=>["wal",2,true,[1,2].filter(i=>i>n)],
 driver(n,observe){
 const dir=mkdtempSync('./case-')
 try{
 const initial = new DatabaseSync(dir+'/e.db')
 initial.exec('PRAGMA synchronous=NORMAL')
 const {w,r}=open(dir+'/e.db',initial)
 try{
 w.exec("insert into e values(1),(2)")
 let rejected=false
 try{r.exec("insert into e values(3)")}catch(e){rejected=/readonly/.test(String(e))}
 observe("page",[w.prepare("pragma journal_mode").get().journal_mode,w.prepare("pragma synchronous").get().synchronous,rejected,after(r,n)])
 }finally{w?.close();r?.close()}
 }catch{observe("page","unexpected exception")}finally{rmSync(dir,{recursive:true})}
 },
 check:(n,o,v)=>differs('page','cursor',o[0]?.value,v)??pass
})
```

### src/vp-smoke.test.ts

```ts
import {it,expect} from '@effect/vitest'
import {Effect} from 'effect'
import {SqliteClient} from '@effect/sql-sqlite-node'
import * as Reactivity from 'effect/reactivity/Reactivity'
it.effect('sqlite',()=>Effect.gen(function*(){
 const sql=yield* SqliteClient.make({filename:':memory:'})
 expect((yield* sql`select 1 x`)[0].x).toEqual(1)
}).pipe(Effect.provide(Reactivity.layer)))
```

### sql.ts

```ts
import {Effect} from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
const bun = !!process.versions.bun
const {SqliteClient: S}=await import(bun?'@effect/sql-sqlite-bun':'@effect/sql-sqlite-node')
const filename=bun?'b.db':'n.db'
await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
 const w=yield* S.make({filename,busyTimeout:50})
 yield* w`pragma synchronous=FULL`
 yield* w`create table if not exists e(i integer primary key)`
 yield* w`delete from e`
 const r=yield* S.make({filename,readonly:true})
 console.log(filename,yield* w`select sqlite_version() v`,yield* w`pragma synchronous`,yield* w`pragma journal_mode`,yield* w`pragma busy_timeout`)
 yield* w.withTransaction(Effect.gen(function*(){
  yield* w`insert into e values(1)`
  console.log("read while writing",yield* r`select * from e`)
 }))
 console.log("committed",yield* r`select * from e`,(yield* Effect.exit(r`insert into e values(2)`))._tag)
 const times:number[]=[]
 for(let i=0;i<220;i++){
   const start=performance.now()
   yield* w.withTransaction(w`insert into e default values`)
   if(i>=20) times.push(performance.now()-start)
 }
 times.sort((a,b)=>a-b);console.log('tx ms',times[99],times[189],times.at(-1))
})).pipe(Effect.provide(Reactivity.layer)))
```

### busy.ts

```ts
import { DatabaseSync } from 'node:sqlite'
for(const n of [0,5,20,80,150]){
const d=new DatabaseSync('busy.db'), w=new DatabaseSync('busy.db')
d.exec('pragma journal_mode=WAL; create table if not exists e(i int);begin immediate')
w.exec('pragma busy_timeout='+n)
const stmt=w.prepare('insert into e values(1)')
const s=performance.now()
const timer=new Promise(res=>setTimeout(()=>res(performance.now()-s),1))
try{stmt.run()}catch(e){const duration=performance.now()-s;console.log(n,e.message,duration,await timer)}
d.exec('rollback');w.close();d.close()
}
```

### verify.ts

```ts
import { DatabaseSync } from 'node:sqlite'
const w=new DatabaseSync('durable.db')
w.exec('pragma journal_mode=WAL; pragma synchronous=FULL; create table if not exists e(i int)')
if(process.argv[2]==='writer'){
 w.exec("begin immediate;insert into e values(1);commit;begin immediate;insert into e values(2)")
 process.kill(process.pid,'SIGKILL')
}else console.log(w.prepare("select * from e").all(), w.prepare('pragma integrity_check').get())
```

### proc.ts

```ts
import { spawn } from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as wait} from 'node:timers/promises'
const bun=!!process.versions.bun
let ms:number[]=[]
for(let i=0;i<35;i++){
 const s=performance.now()
 if(bun)await Bun.spawn(['/usr/bin/true'],{stdout:'ignore',stderr:'ignore'}).exited
 else await once(spawn('/usr/bin/true',[],{stdio:'ignore'}),'exit')
 if (i>=5) ms.push(performance.now()-s)
}
console.log('spawn',ms.sort((a,b)=>a-b)[14],ms[28])
const cmd=['/bin/sh','-c','sleep 8 & echo $!; wait']
const child=bun?Bun.spawn(cmd,{detached:true,stdout:'pipe'}):spawn(cmd[0],cmd.slice(1),{detached:true})
const grand=Number(bun?new TextDecoder().decode((await child.stdout.getReader().read()).value):(await once(child.stdout,'data'))[0].toString())
const done=bun?child.exited:once(child,'exit')
console.log('pid',child.pid,grand)
try{process.kill(-child.pid,'SIGTERM')}catch(e){console.log(e.code);child.kill()}
console.log('exit',await done)
await wait(180)
try{process.kill(grand,0);console.log('still alive')}catch(e){console.log('grandchild',e.code)}
```

### stream.ts

```ts
import {Effect,Schema,Stream,Layer} from 'effect'
import {HttpRouter,HttpServerRequest} from 'effect/http'
import {HttpApi,HttpApiGroup,HttpApiEndpoint,HttpApiBuilder,HttpApiSchema} from 'effect/http-api'
import {Rpc,RpcClient,RpcGroup,RpcServer,RpcSerialization} from 'effect/rpc'
import {NodeHttpServer} from '@effect/platform-node'
import {FetchHttpClient} from 'effect/http'
import {createServer} from 'node:http'
import {EventSource} from 'eventsource'
const Event=Schema.Struct({id:Schema.String,event:Schema.String,data:Schema.String})
const api=HttpApi.make('Demo').add(HttpApiGroup.make('runs').add(
 HttpApiEndpoint.get('events','/events',{success:HttpApiSchema.StreamSse({events:Event,keepAlive:'2 seconds'})}),
 HttpApiEndpoint.get('data','/data',{success:HttpApiSchema.StreamSse({data:Schema.Number})})))
const handlers=HttpApiBuilder.group(api,'runs',h=>h.handle('data',()=>Effect.succeed(Stream.make(1,2))).handle('events',({request})=>{
 const last=request.headers['last-event-id']
 console.log('Last-Event-ID',last)
 const id=String(Number(last??0)+1)
 return Effect.succeed(Stream.make({event:'tick',id,data:JSON.stringify({seq:Number(id)})}))
}))
const routes=HttpApiBuilder.layer(api).pipe(Layer.provide(handlers))
const group=RpcGroup.make(Rpc.make('Tail',{stream:true,success:Schema.Number}))
const rpc=RpcServer.layerHttp({group,path:'/rpc',protocol:'http'}).pipe(Layer.provide(group.toLayer({Tail:()=>Stream.make(1,2)})),Layer.provide(RpcSerialization.layerNdjson))
const server=createServer()
const live=HttpRouter.serve(Layer.merge(routes,rpc),{disableLogger:false}).pipe(Layer.provide(NodeHttpServer.layer(()=>server,{host:'127.0.0.1',port:0})))
const run=Effect.gen(function*(){
 const base='http://127.0.0.1:'+server.address().port
 yield* Effect.promise(async()=>{
 for(const path of ['/events','/data']){
 const res=await fetch(base+path); console.log(path,res.status,res.headers.get('content-type'),JSON.stringify(await res.text()).slice(0,300))
 }
 const es=new EventSource(base+'/events')
 await new Promise((ok,fail)=>{
 const timer=setTimeout(()=>{es.close();fail(Error("timeout"))},7500)
 es.addEventListener("tick",e=>{console.log(e.lastEventId,e.data);if(e.lastEventId==='2'){es.close();clearTimeout(timer);ok()}})
 })
 })
 const protocol=RpcClient.layerProtocolHttp({url:base+'/rpc'}).pipe(Layer.provide(RpcSerialization.layerNdjson),Layer.provide(FetchHttpClient.layer))
 yield* Effect.gen(function*(){
 const c=yield* RpcClient.make(group)
 console.log("rpc",yield* Stream.runCollect(c.Tail()))
 }).pipe(Effect.provide(protocol))
})
await Effect.runPromise(Effect.scoped(run.pipe(Effect.provide(live))))
```

### ws.ts

```ts
import { Effect,Schema,Layer,Stream } from "effect"
import {Socket} from "effect/socket"
import {HttpRouter} from "effect/http"
import {Rpc,RpcGroup,RpcClient,RpcServer,RpcSerialization} from "effect/rpc"
import {NodeHttpServer} from "@effect/platform-node"
import {createServer} from "node:http"
const group=RpcGroup.make(Rpc.make('Tail',{stream:true,success:Schema.Number}))
const rpc=RpcServer.layerHttp({group,path:'/ws',protocol:'websocket'}).pipe(Layer.provide(group.toLayer({Tail:()=>Stream.make(1,2)})),Layer.provide(RpcSerialization.layerJson))
const server=createServer()
const live=HttpRouter.serve(rpc).pipe(Layer.provide(NodeHttpServer.layer(()=>server,{host:'127.0.0.1',port:0})))
const run=Effect.gen(function*(){
 const url='ws://127.0.0.1:'+server.address().port+'/ws'
 const protocol=RpcClient.layerProtocolSocket().pipe(Layer.provide(Socket.layerWebSocket(url)),Layer.provide(Socket.layerWebSocketConstructorGlobal),Layer.provide(RpcSerialization.layerJson))
 yield* Effect.gen(function*(){
 const c=yield* RpcClient.make(group)
 console.log("ws",yield* Stream.runCollect(c.Tail()))
 }).pipe(Effect.provide(protocol))
 yield* Effect.sleep("150 millis")
})
await Effect.runPromise(Effect.scoped(run.pipe(Effect.provide(live),Effect.timeout("6 seconds"))))
```

### bun-sse.ts

```ts
import {EventSource} from 'eventsource'
const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch(req){
 const last=req.headers.get('Last-Event-ID')
 console.log('Last-Event-ID',last)
 const id=Number(last??0)+1
 return new Response('id: '+id+'\ndata: '+id+'\n\n',{headers:{'content-type':'text/event-stream'}})
}})
const es=new EventSource(server.url)
const t=setTimeout(()=>{es.close();server.stop(true);console.log("timeout")},7000)
es.onmessage=e=>{console.log(e.lastEventId,e.data);if(e.lastEventId==='2'){clearTimeout(t);es.close();server.stop(true)}}
```

### replay.ts

```ts
import {DatabaseSync} from 'node:sqlite'
import {EventEmitter,once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
const w=new DatabaseSync('feed.db')
w.exec('pragma journal_mode=wal;pragma synchronous=full;create table e(seq integer primary key)')
const r=new DatabaseSync('feed.db',{readOnly:true})
const ping=new EventEmitter()
const page=r.prepare('select seq from e where seq>? order by seq limit 200')
let seq=0
function emit(n:number,wake=true){
 w.exec("begin immediate")
 for(let i=0;i<n;i++)w.exec("insert into e values("+ ++seq +")")
 w.exec("commit")
 if(wake)ping.emit("new")
}
emit(10)
const snap=r.prepare('select max(seq) as n from e').get().n
emit(401)
const seen=[]
let cursor=snap, waits=0
for(;cursor<413;){
 const abort=new AbortController()
 const bell=once(ping,'new',{signal:abort.signal}).catch(()=>{})
 try{
  const rows=page.all(cursor)
  if(rows.length){for(const row of rows){seen.push(row.seq);cursor=row.seq};continue}
  if(waits++===0)emit(1)
  else if(waits===2)emit(1,false)
  else throw Error("stalled")
  await Promise.race([bell,delay(20)])
 }finally{abort.abort()}
}
assert.deepEqual(seen,Array.from({length:403},(_,i)=>11+i))
console.log('snapshot',snap,'to',cursor,'count',seen.length,'empty reads',waits,'listeners',ping.listenerCount('new'))
r.close();w.close()
```

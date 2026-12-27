# fcktory 追加 6 論点 独立検証ブリーフ：利用規約・Mac単独稼働・Bun vs Node.js再評価・隔離技術ベスト比較・UIストリーミング技術・追加価値提案（2026-12-18）

## 1. 背景とあなたの役割
持ち主の次世代カスタムパイプライン×ヘッドレス配信ソフトウェアファクトリ **`fcktory`**（`/Users/me/ghq/github.com/lightsound/fcktory`）は、アーキテクチャ設計（`docs/architecture-blueprint.md` / `docs/technical-decisions.md` v4）とツールチェーン検証（`docs/tech-stack.md`：Vite Plus `vp check` 統一、テスト二刀流、`oxc-parser` コメント衛生、Effect v4 フル採用）まで固まりました。

ここで 持ち主から、**過去の決定（サンクコスト）に一切縛られずフラットに検証してほしい 6 つの本質的な質問** が寄せられました。5 モデル（Opus 5.5 / Mythos 5.2 / Neon / Carbon / GPT 6.3 Astra）それぞれが独立に一次情報・手元実機・配布コードを調査し、忖度ゼロの結論を出してください。

## 2. 参照ファイルと安全境界（厳守）
- 参照（読み取り専用）：
  - `/Users/me/ghq/github.com/lightsound/fcktory/docs/tech-stack.md`
  - `/Users/me/ghq/github.com/lightsound/fcktory/docs/technical-decisions.md`
  - `/Users/me/ghq/github.com/lightsound/fcktory/docs/architecture-blueprint.md`
- **他モデルの過去個別レポート（`docs/research/` 配下）は閲覧禁止**（独立思考のため）。
- **既存リポジトリ完全読み取り専用**：`fcktory` や `other-project` 等のファイル変更・git 操作・VM への SSH・各 CLI のログイン状態変更は一切禁止。
- `/tmp/fck-q6-<自分のモデル名>` 等で無害なローカル実測（Node `v26.15.1` の `node:sqlite` や `@effect/sql-*`、`effect/rpc`、Mac `sandbox-exec` 等の動作確認）を行うことは推奨します（終了時に必ず削除すること）。サブエージェントの大量起動は避け、あなた自身が直接検証してください。

---

## 3. 徹底検証・回答してほしい 6 つの質問

### 質問 1：規約（ToS）周りの安全性
> 「今回の方式だと `claude` や `agy`, `devin`（および `codex`）の規約周りは大丈夫になっているんだっけ？」

- **検証ポイント（希望的観測は禁止！2026年12月時点の一次規約・公式ドキュメントに照らして厳密に整理せよ）**：
  - 以前問題になったサードパーティ製ハーネス（OpenCode / Pi / Mastra 等が OAuth トークンを抜き出して独自クライアントから API を偽装呼び出しする方式＝BAN/規約違反リスク大）と、今回の `fcktory` の方式（**トークン抜き出し・プロキシ偽装を一切せず、各ベンダーの公式ファーストパーティ CLI バイナリ `claude -p`, `codex exec`, `agy --no-server acp`, `devin acp` を、契約者本人 持ち主自身の個人開発タスクのために正規サブプロセスとして起動する方式**）の違いを整理せよ。
  - その上で、**公式 CLI を使っていても踏んではいけない規約上のレッドライン** が各社（Anthropic Claude Max/Ultra & Consumer/Commercial Terms、Google AI Ultra / Antigravity `agy` Terms、Cognition Devin Terms、OpenAI ChatGPT/Codex Terms）にないかを一次情報で確認せよ：
    - 例：① 他人へのサービス提供・マルチテナント共有・再販の禁止（個人専用なら OK か？）、② 無人ポーリング／レート制限回避目的の複数アカウントローテーション禁止、③ `agy` / `claude -p` / `devin acp` の非対話ヘッドレス自動実行が公式機能として明示提供されている範囲と注意点、④ もしグレーまたは注意すべき条項があれば、運用上どう守るべきか（または API キー併用が必要な境界はあるか）を正直に明記せよ。

### 質問 2：東京 VM 無しでの「ローカル Mac 単独稼働」
> 「仮に東京VMが無くなっても、ローカルの mac だけでも試せるようになっている？」

- 現在の `technical-decisions.md` v4 は Linux（`2 UID` + `bwrap` + `cgroup v2` + `AppArmor` + `XFS`）を主戦場に書いているため、**「もし明日 GCP 東京 VM を解約して、手元の Apple Silicon Mac 1 台だけで `fcktory` を動かすとしたら、何がそのまま動き、どこに Mac 用ドライバ／構成が必要か」** を明確にせよ：
  1. **モード A（VM ゼロ・Mac ネイティブ直接実行 `fcktory up --local`）**：`bwrap` や `cgroup v2` が無い macOS 上で、`ToolRunner` と `AIBox` がどう動くか（macOS Seatbelt `sandbox-exec` / `@anthropic-ai/sandbox-runtime`、APFS `clonefile`、`exclusiveResources` ポート排他、プロセスグループ回収。どんな制限＝単一 Keychain 制約等があり、個人開発の試行には十分か）。
  2. **モード B（Mac 内の軽量ローカル Linux VM：OrbStack / Lima / Apple 公式 `container`・`Virtualization.framework`）**：東京クラウド VM 無しでも、Mac の中で軽量 Linux VM を 1 個立てれば Linux 版の完全隔離（`bwrap` + `cgroup v2`）が Mac 1 台だけで 100% 再現できるか？（その場合の CLI OAuth ログインの扱いも含めて評価せよ）。
  - 設計上、`SandboxDriver`（`LinuxBwrapDriver` / `MacNativeDriver` / `MacLinuxVmDriver`）をどう切っておけば「東京 VM が無くなっても Mac だけで即座に 100% 試せる・運用できる」と言い切れるか示せ。

### 質問 3：Bun vs Node.js（および他ランタイム）のフラットな再評価（サンクコスト無しの真剣勝負！）
> 「結構 Bun ではなく Vite に寄りましたが、Bun である理由はあるんだっけ？ Node.js や他の方が良い？ それとも Bun の方が良い？」

- **ここは過去の経緯に一切忖度せず、ゼロベースで実機検証して判定せよ！**
- 現状の整理：前回の検証で、静的検査は **Vite Plus (`vp check`)**、テストの 8 割（純粋コア＋`@mizchi/mutator` 安定版＋`@tanstack/oracles` `oracle-gaps`）と `@typeonce/effect-machine-devtools` は **Node.js（この Mac では `vp` 管理下の `Node v26.15.1`！）** に寄った。その結果、現在は「純粋コア＝Node (`vp test`)」「I/O 層 2 割＝Bun (`bun test`)」の **2 ランタイム同居（二刀流）** になっている。
- **実機で確かめるべき核心**：
  1. 手元の **Node.js `v26.15.1`** には、すでに ① ネイティブ TypeScript 実行、② 標準内蔵の **`node:sqlite`（`DatabaseSync`、SQLite `3.54.1` 同梱、ネイティブ C++ アドオン `better-sqlite3` 不要！）**、③ `@effect/platform-node@4.2.1` が揃っている！
  2. もし `fcktory` のランタイム自体を **Bun から Node.js 26（`vp` 管理下の Node）に完全統一** したらどうなるか？
     - メリット仮説：ランタイムが Node 1 本になり、**テストランナーの二刀流（`vp test` と `bun test` の分割）が完全に消滅** して、SQLite I/O 層を含む **全コード 100% に `vp test` (Vitest) ＋ `@mizchi/mutator`（安定版 Vitest ランナー）＋ `@tanstack/oracles`（`oracle-gaps` 子プロセス計装含む！）** がそのまま掛かるのではないか？！
     - 検証すべき懸念点（実機 `/tmp` で試せ！）：① `node:sqlite` の `DatabaseSync` で `WAL` + `synchronous=FULL` + `readOnly: true` 別接続分離は完璧に動くか？ Effect SQL（`@effect/sql` 系に `node:sqlite` 公式ドライバがあるか、無ければ `SqliteClient` 相当の薄い Service ラッパーは何十行で書けるか？）、② サブプロセス起動・プロセスグループ強制回収・HTTP/SSE 配信において `Bun.spawn` / `Bun.serve` に比べて Node `child_process` / `@effect/platform-node` で劣る点・困る点はあるか？ ③ パッケージマネージャとしての `bun install`（または `pnpm` / `vp install`）との関係。
  3. 逆に **やっぱりランタイムは Bun の方が良い** とすれば、その決定的な理由は何か？（あるいは Deno / 他はどうか？）
  - **「Node.js 26 完全統一」vs「Bun ランタイム維持（テスト二刀流）」を実測根拠で比較し、本当に一番シンプルで強い方を選べ！**

### 質問 4：`bwrap + cgroup v2 + AppArmor + XFS (reflink=1)` 以上に良い隔離・FS 選択肢はないか？
> 「`bubblewrap (bwrap) ＋ cgroup v2 ＋ AppArmor ＋ XFS (reflink=1)` とのことですが、これらはそれ以上に良い選択肢はない？ これがベスト？」

- 2026年12月時点の Linux（および Mac）隔離技術をフラットに比較せよ：
  1. **プロセス・名前空間・リソース隔離**：
     - 手組みの `bwrap` + `cgroup v2` 直接操作 vs **`systemd-run`（Ubuntu 標準搭載！`PrivateNetwork=yes`, `TemporaryFileSystem=/home`, `BindPaths=`, `BindReadOnlyPaths=`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `MemoryMax=`, `CPUQuota=`、しかも最初から `cgroup v2` スコープ/サービスで孫プロセス一括 `systemctl kill` 完備・AppArmor userns 問題も回避可能では？！）** vs **`nsjail`** vs **`Landlock` + `seccomp` (`landrun` 等)** vs **Rootless Podman / Docker Sandboxes** vs **gVisor (`runsc`)** vs **Firecracker / Cloud Hypervisor microVM**。
  2. **ファイルシステム（CoW / 作業木高速複製）**：
     - **XFS (`reflink=1`) 別ボリューム構築** vs **Linux カーネル標準の rootless `OverlayFS`（Linux 5.11+/6.8+ Ubuntu 24.04 では非特権 userns 内でもネイティブ `mount -t overlay` が動く！これなら GCP 標準 `ext4` のまま追加 XFS ディスク不要で 0ms CoW になるのでは？）** vs **`node_modules` は `--ro-bind` なのでソース数 MB だけなら標準 `ext4` の通常コピー／`git worktree` でも十分高速なのでは？** vs **Btrfs / ZFS**。
  - 運用保守の手間（VM 初期構築の面倒さ）とセキュリティ強度・速度のバランスで、**何が真のベスト構成か** を判定せよ。

### 質問 5：UI 側へのストリーミング配信技術と Effect の関わり
> 「UI側の話ですが、UI側にストリーミングで届けるという話ですが、これはSSE？WebSocket？どういう技術想定かだけ知っておきたい。Effectを使うんだよね？」

- UI フレームワーク自体は後日決める前提で、**「ヘッドレスサーバーから UI クライアントへどうやってリアルタイム配信し、Effect がどう関わるのか」** を明確に整理せよ（`effect@4.2.1` の実配布コード `effect/http-api`, `effect/rpc`, `HttpServerResponse` 等を確認すること！）：
  1. **SSE（Server-Sent Events `text/event-stream` ＋ 通常 HTTP POST で Gate 回答）** vs **WebSocket** vs **Effect ネイティブの `effect/rpc`（`Rpc.make(..., { stream: true })` による NDJSON HTTP Stream / WebSocket RPC）** vs **Durable Streams 互換 HTTP** の比較。
  2. それぞれの長所・短所（`Last-Event-ID` 自動再接続、HTTP/2 多重化、Cloudflare/リバースプロキシ通過性、ブラウザ外クライアントやゲームエンジン・`curl` からの繋ぎやすさ、双方向通信の要否、バックプレッシャ制御）。
  3. Effect を使うことで何が嬉しいのか（サーバー側の `Stream.Stream<EventEnvelope>`、クライアント側でも同じ `effect` の `Schema` / `Stream` や `RpcClient` を使えるのか、あるいは UI 側は Effect 無しの素の `EventSource` でも繋がるのか）を分かりやすく整理せよ。

### 質問 6：ほかに `fcktory` に追加すべき価値のある機能・仕組みの提案
> 「ほかにも `fcktory` に追加すべき価値のあるものとかがないか調べてみてください。」

- 肥大化（Bloat）ではなく、**持ち主の目的（「複数サブスクを活かし、新しい手法やツールを自在に組み込めるカスタムパイプラインで、手戻りなく高品質に自律開発を進め、好きな画面で楽しく観測できる自分用工場」）に対して投資対効果（ROI）が極めて高い追加アイデア** を 3〜5 個厳選して提案せよ。
  - 例（あくまでヒント。独自の鋭い発掘を歓迎！）：サブスク 5 時間枠／週枠のクォータ・ウィンドウ賢い配役スケジューラ、失敗 Run を 1 コマンドで固定回帰テストケース化する仕組み、セマンティック／AST リスク分類による自動 Gate スキップ（低リスク変更の完全無音マージと高リスク変更だけの人間呼び出し）、`effect/observability` OpenTelemetry トレースによるボトルネック可視化、PR プレビュー URL や視覚差分（Playwright スクリーンショット比較）の自動 `ArtifactRef` 化、Git Notes / Commit Trailer への検証 Attestation 刻印など。

---

## 4. 出力手順
1. 詳細レポート全文（実測コード結果・規約 URL 根拠つき）を自身の会話の scratch フォルダ（または `/Users/me/.gemini/antigravity-cli/brain/76706151-849c-4d86-b714-56976e8f8215/scratch/round5_<model>.md` ／ `/tmp/round5_<model>.md`）に保存し、**保存先フルパスを最終返答の 1 行目に明記**する（`/tmp/fck-q6-*` 一時フォルダは必ず削除すること）。
2. 最終返答には **2,000 文字以内の濃い日本語要約（質問 1〜6 すべてへの明確な結論）** を書く。
3. サブエージェントを残さず、必ず `end_turn(needs: "nothing", archive: true)` で終了する。

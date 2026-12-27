# fcktory 追加 6 論点 独立検証レポート（Claude Opus 5.5 / 2026-12-18）

- 方針：過去決定（v4）に縛られず、一次資料と手元 Mac（macOS 27.2.1 / Apple Silicon）での実測で判定。`docs/research/` は未閲覧。リポジトリ・VM・CLI 認証は一切変更していない。
- 実測環境：Node `v26.13.1`（`vp` 管理、`process.release.lts = "Lithium"`）／Homebrew Node `v26.15.0`／Bun `1.4.6`（canary ビルド）／`effect@4.2.1`、`@effect/platform-node|bun@4.2.1`、`@effect/sql-sqlite-node|bun@4.2.1`、`vite-plus@1.11.0`、`vitest@5.1.2`、`@mizchi/mutator@0.5.9`、`@anthropic-ai/sandbox-runtime@0.0.83`。
  - 注：ブリーフ記載の Node `v26.15.1` はこの Mac の PATH 上に無く、`vp` 管理版は `26.13.1`。結論には影響しない。
- 作業ディレクトリ `/tmp/fck-q6-opus` は終了時に削除済み。

---

## 質問 1：規約（ToS）の安全性

### 結論
**「公式 CLI バイナリを、本人のサブスクで、本人の個人開発のためにサブプロセスとして起動する」方式は、4 社とも一次資料上は許容側に入る。** 旧来の OpenCode 型（OAuth トークンを抜き出して自作クライアントから API を直接呼ぶ）とは本質的に別物。ただし **Anthropic だけは「自動化」の条文がグレーのまま残る**ので、運用上の守りを明文化しておくべき。

### 根拠（一次資料・2026-12-18 取得）

| 社 | 許容の根拠 | レッドライン |
|---|---|---|
| **Google Antigravity**（`antigravity.google/terms`） | 「**未改変の Antigravity ハーネスをサポートされたインターフェース経由で動かすこと（ACP で第三者 UI に包む、別ハーネスからツール／サブエージェントとして呼ぶ、CLI の headless mode を使う、custom agents / MCP / skills / hooks 等で設定する）は許可される**」と明文化。4 社で最も明確。 | (a) Antigravity の OAuth トークン等を公式ランタイム外の第三者ソフトで直接使う、(b) ランタイムを改変・迂回する／**ハーネスを外部エージェントループ用の生モデルプロキシとして転用する**、(c) 個人の利用枠を複数ユーザーで共有・プール・再販する。違反は利用停止。 |
| **Anthropic**（Consumer Terms・Claude Code Legal and compliance・headless・authentication） | Claude Code の OAuth は「サブスク購入者が Claude Code とネイティブアプリを**通常利用**するためのもの」。`claude -p` は公式ドキュメント「Run Claude Code programmatically」で提供され、`claude setup-token` による長期トークン（`CLAUDE_CODE_OAUTH_TOKEN`）は「**ブラウザログインできない CI パイプラインやスクリプト向け**」と公式に案内されている。広告されている使用量上限は「Claude Code と Agent SDK の**通常の個人利用**」を前提とする。 | Consumer Terms：「API キー経由または**当社が明示的に許可した場合を除き**、ボット・スクリプト等の自動化手段でサービスにアクセスしてはならない」。Legal：第三者開発者が claude.ai ログインを自製品に組み込むこと、**他人のために** Free/Pro/Max/Ultra の資格情報経由でリクエストを中継すること、claude.ai の資格情報やセッショントークンを収集・保存・仲介することは禁止。Agent SDK を使う「製品・サービスを作る開発者」は API キーを使うべき。アカウント共有禁止・再販禁止。 |
| **OpenAI Codex**（Terms of Use・Codex auth・non-interactive） | `codex exec` は「スクリプトや CI から Codex を動かす」ための公式の非対話モード。ChatGPT ログインのトークンは使用中に自動更新される。 | Terms：**レート制限や制約の回避**、出力の自動的・プログラム的な抽出、アカウント共有は禁止。Codex auth：「**CI/CD などのプログラム的な Codex CLI ワークフローには API キー認証を使う**」「信頼できない環境・公開環境で Codex 実行を晒さない」と推奨。 |
| **Cognition Devin**（Terms of Service 2.3・ACP docs） | 規約に CLI の自動実行自体を禁じる条項は無い。`devin acp` は JetBrains / Zed / Xcode 連携のための公式 ACP サーバーとして提供されている。 | 2.3：Authorized Users（費用を払った本人・従業員等）以外に**サービスを提供してはならない**、リバースエンジニアリングの禁止、競合製品の開発禁止。2.4：サービスの可用性を脅かす利用は停止されうる。 |

### fcktory 方式との差分
- 旧来のサードパーティハーネスは「トークンを抜く・自作クライアントで API を叩く」ため、Anthropic の「資格情報の収集・仲介禁止」と Google の (a)(b) に**正面から抵触**する。
- fcktory は**公式バイナリ自身がトークンを読み、公式バイナリ自身が通信する**。Google は明示的に許可、Anthropic は `-p`／`setup-token` を自動化用途として公式に案内、OpenAI は `codex exec` を公式提供、Devin は ACP を公式提供。

### それでも守るべき運用ルール（fcktory に組み込む）
1. **他人に使わせない**：Web UI・Gate・RPC をインターネットに公開しない（Tailscale 等の本人限定ネットワークのみ）。マルチテナント化しない。工場の出力を他人向けサービスとして売らない（成果物のコードを製品にすることは問題ない）。
2. **アカウントは 1 社 1 つ**：上限を回避するために複数アカウントを順番に使わない（OpenAI の「レート制限回避」、Google の (c) に直結）。上限に当たったら**待つか別ベンダーへ振る**（＝質問 6 のクォータスケジューラ）。
3. **トークンを触らない**：fcktory は `~/.claude` / Keychain / `~/.codex/auth.json` / agy の資格情報を**読まない・コピーしない・転送しない**。サンドボックスは「その CLI の HOME をマウントするだけ」に留める。
4. **ハーネスを生モデルプロキシにしない**：`agy` を「プロンプト→生テキスト」の LLM エンドポイントとして fcktory 自前のエージェントループの裏で使わない。必ず agy 自身のエージェントループ（ツール実行込み）にタスクを渡す。Claude / Codex も同様に「タスク単位」で渡す。
5. **Anthropic のグレー部分**：Consumer Terms の「明示的に許可した場合を除き自動化禁止」と、公式の `-p` / `setup-token`（「CI やスクリプト向け」）は、**本人の開発作業の自動化**を明示的な許可の範囲と読むのが自然。ただし「通常の個人利用」を超える 24 時間フル稼働の大量並列は上限調整・警告の対象になりうる。**並列数の上限と稼働時間帯を設定可能にし、既定は控えめにする**。将来、誰かに使わせる・常時大量並列にするなら、その部分は **API キー（Console）へ切り替える境界**とする。
6. **Codex**：公式推奨に従い、無人 CI 的な実行は API キーが筋。個人の Mac/VM 上で本人タスクを `codex exec` で流す分には ChatGPT ログインで問題ないと読めるが、「信頼できない環境で Codex 実行を晒さない」の観点から、**AI Box の外向き通信制限と作業木の `noexec` は必須**。

> 正直な留保：どの社も「個人がサブスクで自分用の自動化パイプラインを回すこと」をピンポイントで明文許可しているわけではない（Google のみほぼ明文）。上の 6 ルールを守れば、現時点の一次資料で読める範囲では違反に当たる条項は見当たらない、というのが結論。

---

## 質問 2：東京 VM 無しでの Mac 単独稼働

### 結論
**Mac 1 台で「試せる」は今すぐ言える。「運用できる」も、`SandboxDriver` を 3 実装で切っておけば言える。** ただし Linux 版と完全に同じ隔離強度が欲しいなら モード B（Mac 内 Linux VM）が必要。

### モード A：Mac ネイティブ直接実行（実測）
- **Seatbelt（`sandbox-exec`）**：自作プロファイルで以下を確認。
  - 作業木への書込：可。作業木外への書込：拒否。
  - 秘密ディレクトリ／`~/.ssh`／`~/.codex` の読取：拒否。
  - 外向き通信：拒否（localhost のみ許可）。
  - **作業木内バイナリの exec：拒否**（Linux の `noexec` 相当）。
  - `sandbox-exec` は man page 上 deprecated のままだが、macOS 27.2 でも動作する（Chrome・Codex・Claude Code 等が内部で使い続けている）。
- **`@anthropic-ai/sandbox-runtime`（`srt`、Apache-2.0、0.0.83）**：macOS は Seatbelt、Linux は bubblewrap ＋プロキシ方式のドメイン単位の通信制限。設定 JSON で `api.anthropic.com` だけ許可し、`example.com` 遮断・秘密の読取遮断・作業木外の書込遮断・作業木内の書込許可をすべて確認した。**ドメイン許可リストを自前で書かずに済むのが最大の利点**。`MacNativeDriver` の中身はこれを使えば数十行で済む。
- **APFS clonefile**：`node_modules`（13,365 ファイル・332MB）を通常 `cp -R` で 6.5〜6.9 秒、`cp -c -R` で 2.2〜2.5 秒、**ディレクトリへの `clonefile(2)` 1 回で 185ms**。作業木の CoW 複製は Mac でも十分速い。（参考：この Mac の空きは 28GB／使用率 94%。容量に注意。）
- **プロセス回収**：Effect の `ChildProcess` を `Scope` で閉じると、**SIGTERM を無視する孫プロセス 2 つを含めて 3 プロセスすべて回収（残り 0）**。Node・Bun 両方で同じ結果（`@effect/platform-bun` の `BunChildProcessSpawner` は実は `platform-node-shared` の再エクスポートで、中身は同じ実装）。生 API で直接の子だけ kill すると孫 2 つが残る。`detached` ＋ `kill(-pgid)` なら 0。ただし `setsid` で抜けたプロセスは Mac では回収できない（cgroup が無いため）。
- **制約**：
  - cgroup が無いのでメモリ・CPU の上限を強制できない（`ulimit` の一部と `taskpolicy` の優先度調整程度）。
  - ネットワーク名前空間が無いので、固定ポート（`:3124`）は `exclusiveResources` セマフォで直列化するしかない（v4 の設計どおり）。
  - **Keychain**：Claude Code は macOS では Keychain に資格情報を保存する。サンドボックスから Keychain（`securityd` への mach-lookup）を許すと隔離が弱くなる。対策は、**Claude Box には `claude setup-token` で発行した `CLAUDE_CODE_OAUTH_TOKEN` をその Box の環境変数にだけ渡す**こと（公式が「スクリプト向け」と案内する方法）。Codex は `cli_auth_credentials_store` でファイル保存（`~/.codex/auth.json`）を選べるので、その HOME だけ Box に見せる。
  - 判定：**個人開発の試行には十分**。悪意あるコードを本気で隔離する強度は Linux 版より一段弱い。

### モード B：Mac 内の軽量 Linux VM
- この Mac には OrbStack / Lima / Apple `container` / Docker が**未インストール**のため、実測はしていない（以下は一般知識と仕様に基づく）。
- OrbStack・Lima（`vz` ドライバ）・Apple `container` はいずれも Virtualization.framework 上で本物の Linux カーネルを動かすので、**cgroup v2・user namespace・bwrap・OverlayFS・systemd はそのまま動く**。`LinuxDriver` は**無改造で動く**と見てよい（東京 VM の Ubuntu と同じディストリ・カーネル系列を選べば 100% に近い再現）。
- 注意：Apple `container` は「コンテナ 1 つにつき軽量 VM 1 つ」の設計で、常駐する汎用 VM としては OrbStack / Lima の方が扱いやすい。
- **OAuth**：VM の中で各 CLI に**改めてログイン**する（`claude login` / `codex login` / `agy` のログイン）。Mac の Keychain からトークンを抜いて VM に入れるのは、本人の端末間とはいえ「トークンを触らない」ルールに反するのでやらない。Claude はヘッドレスなら `claude setup-token` で発行したトークンを VM の環境変数として渡すのが公式ルート。
- 判定：**東京 VM と同じ隔離を Mac 1 台で再現する現実的な唯一の方法**。メモリを 4〜8GB 程度 VM に割く必要がある。

### SandboxDriver の切り方
```
SandboxDriver（Effect Service）
  spawnBox({ vendorHome, worktree, egress: DomainAllowlist, limits, ports }) => Effect<BoxHandle, _, Scope>
  cloneTree(src, dst) => Effect<void>
  capabilities: { memLimit: boolean, netns: boolean, cgroupKill: boolean }

├─ LinuxDriver        … systemd-run（または bwrap）＋ cgroup v2 ＋ OverlayFS（質問 4）
├─ MacNativeDriver    … srt（Seatbelt ＋ プロキシ）＋ APFS clonefile ＋ Effect ChildProcess のプロセスグループ回収
└─ MacLinuxVmDriver   … LinuxDriver を OrbStack/Lima VM 内で動かす（fcktory 本体ごと VM 内に置くのが最も単純）
```
- 重要なのは **`capabilities` を正直に返し、Run 計画側が「memLimit が無いドライバでは並列数を下げる」「netns が無ければポートをセマフォで直列化」と自動で切り替える**こと。
- `fcktory doctor` が起動時にドライバを判定し、機能の差を表示する。
- 最も単純な「Mac だけで 100%」：**fcktory 本体ごと OrbStack/Lima VM 内で動かす**（＝東京 VM がローカルに来ただけ）。モード A は「VM すら立てたくない時のお試し用」と位置付ける。

---

## 質問 3：Bun vs Node.js 26（ゼロベース再評価）

### 結論
**Node.js 26 に統一する方が良い。** 決め手は「テスト二刀流が消えること」で、Bun の優位（起動速度・メモリ）は常駐サーバーである fcktory にとって決定打にならない。

### 実測

| 項目 | Node 26.13.1 | Bun 1.4.6 | 判定 |
|---|---|---|---|
| Effect SQL ドライバ | **`@effect/sql-sqlite-node@4.2.1` が公式に存在**、中身は `node:sqlite`（ネイティブアドオン不要） | `@effect/sql-sqlite-bun` | 同等 |
| `node:sqlite` の安定度 | 実験的警告なし。Node 26 は LTS（Lithium） | — | Node 可 |
| WAL ＋ `synchronous=FULL` ＋ readonly 別接続 | 動作。readonly 接続への書込は拒否 | 動作 | 同等 |
| 書込中トランザクションの未コミット行 | readonly 接続から見えない・ブロックしない（0.16ms） | 同（0.12ms） | 同等 |
| 耐久コミット 500 件 | 5,497 tx/s | 6,110 tx/s | 誤差 |
| macOS で `fullfsync=1`（本当の電断耐性） | 288〜390 tx/s | 730〜1,461 tx/s | Bun が 2〜4 倍速い（Mac のみ。Linux 本番では無関係） |
| SSE カーソル追いつき 501 行 | 0.4ms | 0.2ms | 誤差 |
| **SQLite I/O 層への `vp test`** | **そのまま通る**（`@effect/vitest`） | `bun test` が必要 | **Node** |
| **SQLite I/O 層への `@mizchi/mutator --runner vitest`** | **13 ミュータント 2.2 秒、`PRAGMA synchronous = FULL` 削除ミュータントを検出**。生き残り 3 件は「`readonly: true → false`」と Service キー名のみ ＝ 本物のテストの穴を正しく指摘 | `--runner bun` が必要 | **Node** |
| プロセスグループ回収（Effect `ChildProcess`） | 3/3 回収 | 3/3 回収（実装は同一） | 同等 |
| HTTP / SSE / RPC（Effect） | 全部動作 | 全部動作 | 同等 |
| 起動時間（effect 一式 import） | 中央値 217ms、`NODE_COMPILE_CACHE` で 132ms | 109ms | Bun（常駐なので影響小） |
| RSS | 113MB | 43MB | Bun（1 プロセスなので影響小） |
| TypeScript 直接実行 | 型の除去のみ（`enum` は不可） | フル | `erasableSyntaxOnly` で問題なし |

### 判断
- Node に統一すると：
  1. **テストランナーが `vp test` 1 本になる**。`packages/core` と `packages/bun-io` の分割、`bun:*` import 禁止の Lint、`--runner bun` / `--runner vitest` の使い分けがすべて不要になる。
  2. **全コード 100% に Vitest ＋ mutator ＋（Vitest 前提の）oracles が掛かる**。I/O 層でも実測で動いた。
  3. `vp` が Node のバージョンも管理しているので、**ツールチェーンとランタイムが一致**する（今は Bun だけ別管理）。
  4. Node 26 は LTS。手元の Bun は canary ビルドで、長期の安定性・回帰の少なさは Node が上。
- Bun が勝つのは「起動の速さ」「メモリ」「macOS での fsync」「`bun install` の速さ」「AoT コンパイル」。fcktory 本体は常駐 1 プロセスで、v4 でも AoT は使わない判断なので、**どれも決定打にならない**。
- Effect が `platform-node` / `platform-bun` を抽象化しているため、**アプリコードはどちらでもほぼ同一**（今回の server.ts / procgroup.ts / sqlite-bench.ts は同じファイルが両方で動いた）。つまり「Node に寄せて、将来必要なら Bun に戻す」の可逆コストも小さい。
- **パッケージマネージャは別問題**：ランタイムを Node にしても `bun install` を使い続けることはできる。ただし一本化するなら `vp install`（または pnpm）に寄せて、依存キャッシュのキー（v4 の `bunVersion`）を `nodeVersion + lockfile` に置き換える。
- **Deno**：Node 互換性は高いが、Vitest / mutator / vp エコシステムが Node 前提なので選ぶ理由がない。
- 移行時の注意：
  - macOS で本当の電断耐性が要るなら `PRAGMA fullfsync=1` を明示（Node では書込が 300 tx/s 程度に落ちるが、fcktory のイベント量なら十分）。Linux 本番では不要。
  - `node:sqlite` の書込接続は同期 API。重い書込バッチは Worker Thread に逃がす余地を残す（fcktory の規模では不要）。

---

## 質問 4：`bwrap + cgroup v2 + AppArmor + XFS` はベストか

### 結論
**ベストではない。「`systemd-run` の一時サービス ＋ 標準 ext4 上の rootless OverlayFS（または単純コピー）」の方が保守が軽く、強度はほぼ同じ。** XFS 別ボリュームは要らない。gVisor / microVM は「将来、信頼できないコードを本気で動かす時」の選択肢で、今は過剰。

### プロセス・リソース隔離

| 方式 | 強み | 弱み | 判定 |
|---|---|---|---|
| bwrap ＋ cgroup v2 を手組み | 細かく制御できる | cgroup の委譲・掃除を自前で書く。Ubuntu 24.04 以降は `apparmor_restrict_unprivileged_userns=1` のため、非特権 bwrap に AppArmor プロファイルの手当てが要る | 保守が重い |
| **`systemd-run`（一時サービス）** | Ubuntu 標準。`ProtectSystem=strict`・`ProtectHome`/`TemporaryFileSystem`・`BindPaths`/`BindReadOnlyPaths`・`PrivateNetwork`・`PrivateTmp`・`NoNewPrivileges`・`NoExecPaths`・`IPAddressAllow/Deny`・`MemoryMax`・`CPUQuota`・`TasksMax`・`RuntimeMaxSec` が**宣言的に一発**。cgroup が自動で作られ、`systemctl kill` で孫まで確実に回収、`setsid` で抜けても cgroup からは逃げられない。root 権限のシステムマネージャから起動するので **userns の AppArmor 制限を受けない** | 注意：サンドボックス系のオプションは **`--scope` では使えず、一時「サービス」（`--unit` / `-p`）でのみ有効**。ドメイン単位の通信制限はできない（IP 単位のみ） | **推奨** |
| nsjail | seccomp・rlimit まで一体 | 配布パッケージが古め、設定が独自 | 代替候補 |
| Landlock ＋ seccomp（landrun 等） | 非特権で使え、FS アクセス制限が軽い | 名前空間・リソース制限は無い。単体では不足 | 補助用途 |
| Rootless Podman / Docker | エコシステム | イメージ保守が重い・起動が遅い | 不採用（v4 と同じ） |
| gVisor（`runsc`） | カーネル攻撃面を大幅に縮小 | I/O が遅く、Node のビルド・テストが数割遅くなる | 将来の選択肢 |
| Firecracker / Cloud Hypervisor | 最強の隔離 | 構築・運用が重い。GCP では入れ子仮想化が必要 | 将来（Fly Sprites 等の外部委託で十分） |

- 通信制限：`systemd-run` の `IPAddressAllow` は IP 単位なので、**ドメイン単位の許可リストは `srt` と同じプロキシ方式**（Box 内からはローカルプロキシ 1 つにしか出られないようにし、プロキシで SNI／Host を見て許可）にする。これは Mac の `MacNativeDriver` と**同じ設定ファイルを共有できる**ので一石二鳥。
- 現実的な最小構成：`systemd-run` で外枠（cgroup・リソース・FS の読み取り専用化・回収）を作り、その中で必要なら `srt`（内部は bwrap）でドメイン制限を掛ける。AppArmor の独自プロファイルは不要になる。

### ファイルシステム（作業木の CoW）

| 方式 | 判定 |
|---|---|
| XFS `reflink=1` 別ボリューム | 速いが、追加ディスクの作成・フォーマット・マウント設定が必要。**不要** |
| **rootless OverlayFS**（カーネル 5.11 以降、非特権 user namespace 内で `mount -t overlay` が可能） | 標準 ext4 のまま 0 コピーの CoW。lower にベースの作業木と `node_modules`、upper に Run ごとの差分。差分抽出も upper を見るだけで済む。**推奨** |
| 通常コピー／`git worktree` | ソースが数 MB で `node_modules` を読み取り専用バインドするなら、これでも数十 ms〜数百 ms。**最初はこれで十分** |
| Btrfs / ZFS | スナップショットは強力だが、GCP の標準イメージから外れ、保守が増える |

- 推奨順：**最初は `git worktree` ＋ `node_modules` の読み取り専用バインド** → 遅さが実測で問題になったら OverlayFS。XFS は最後まで要らない見込み。
- 注意：`systemd-run` の一時サービスは root のマネージャから起動すれば `TemporaryFileSystem` や `BindPaths` で overlay 相当の構成も宣言的に組める。

---

## 質問 5：UI へのストリーミング配信と Effect

### 結論
**主経路は SSE（`text/event-stream`）＋ 通常の HTTP POST（Gate 回答）。Effect 4.2.1 は `HttpApiSchema.StreamSse` で SSE を型付きエンドポイントとして正式サポートしている。** UI 側は Effect 無しの素の `EventSource` で繋がる。Effect の型付きクライアントが欲しい UI だけ `HttpApiClient` を使う。WebSocket／`effect/rpc` は「双方向が本当に必要になった時」の追加経路。

### 実測（`effect@4.2.1`、Node・Bun 両方で同じコードが動作）
- **SSE**：`HttpApiEndpoint.get("events", "/runs/:id/events", { success: HttpApiSchema.StreamSse({ events, keepAlive: "15 seconds" }) })` に `Stream` を返すだけで `text/event-stream` が出る。
  - `curl -N` で `id:` / `event:` / `data:` が正しく流れる。
  - `Last-Event-ID: 5` ヘッダを付けて接続すると `id: 6` から再開（ヘッダを `Schema` で宣言して受け取れる）。
- **Gate 回答**：同じ `HttpApi` に `POST /runs/:id/gate` を定義。`curl` で `{"ok":true}`、その回答イベントが SSE に即流れる。
- **型付きクライアント**：`HttpApiClient.make(Api)` で SSE エンドポイントを呼ぶと **`Stream` が返り**、スキーマで検証済みのイベントが取れる（Node・Bun で確認）。
- **`effect/rpc` の `stream: true`**：
  - HTTP（NDJSON）：`curl` から `{"_tag":"Request",...}` を POST すると `{"_tag":"Chunk","values":[...]}` が行ごとに流れる。
  - WebSocket：`RpcClient` ＋ `Socket.layerWebSocket` で型付き `Stream` が取れる（Node・Bun で確認）。
- **素の `EventSource` の自動再接続**：サーバーが接続を切ると、ブラウザ仕様どおり `Last-Event-ID` を付けて再接続し、イベント 1〜6 を欠落なく受け取った（Node の `--experimental-eventsource` で確認。Node・Bun ともグローバル `EventSource` は既定では無い ＝ ブラウザ外クライアントは `HttpApiClient` か `curl` を使う）。

### 比較

| 方式 | 再接続 | プロキシ / Cloudflare 通過 | ブラウザ外（curl・ゲームエンジン） | 双方向 | バックプレッシャ |
|---|---|---|---|---|---|
| **SSE ＋ POST** | **ブラウザ標準で自動**（`Last-Event-ID`） | 普通の HTTP なので最も通りやすい（バッファリング無効化だけ注意） | **`curl -N` で読める**。どの言語でも行を読むだけ | POST で十分 | TCP 任せ。サーバー側は `seq` カーソルで追いつき |
| WebSocket | 自前実装 | 概ね通るがアイドル切断に注意 | ライブラリが必要 | ネイティブ | 自前 |
| `effect/rpc`（stream） | 自前（`seq` から再要求） | HTTP NDJSON なら SSE 並み | Effect 外からはプロトコル（`_tag` 付き JSON）を知る必要あり | WebSocket 版なら可 | **ack 付きで制御可能** |
| Durable Streams 互換 HTTP | オフセットで再開 | 良い | 仕様準拠クライアントが必要 | なし | オフセット |

### Effect が嬉しい点
1. **サーバー**：イベント正本（SQLite）からの「購読先行 → SELECT → 起床ベル待ち」を `Stream` 1 本で書け、接続が切れたら `Scope` で購読も自動解放される。
2. **スキーマ共有**：`EventEnvelope` の `Schema` を 1 回定義すれば、サーバーの検証・`HttpApiClient` の型・OpenAPI 生成に共有される。
3. **UI は自由**：Effect を使わない UI でも、`EventSource` ＋ `JSON.parse` ＋ 依存ゼロの `reduceRun` だけで繋がる。Effect を使う UI は `HttpApiClient` で型付き `Stream` を得られる。
4. **将来の双方向**：同じ `Stream` を `effect/rpc` の WebSocket 版でも公開できる（ハンドラは同じ関数）。

---

## 質問 6：追加すべき高価値の仕組み（5 個に厳選）

1. **クォータ・ウィンドウ配役スケジューラ（最優先）**
   - 各 CLI の上限情報（Claude の `-p` JSON 出力にある `rate_limit` / `resets_at`、Codex・agy の上限エラー）をイベントとして記録し、「どのベンダーの枠がいつ回復するか」を状態として持つ。
   - ノードごとに「優先ベンダー → 代替ベンダー → 待機」を宣言し、枠切れのときは**待つか別ベンダーへ振る**。複数アカウントのローテーションはしない（質問 1 のルール 2 をコードで強制できる）。
   - 並列数・稼働時間帯の上限もここで持つ（質問 1 のルール 5）。
2. **失敗 Run → 回帰ケース化（`fcktory pin <runId>`）**
   - 失敗した Run の入力（`TreeRef`・プロンプト・ノード設定・CLI バージョン）と期待する判定を 1 コマンドで固定ケースとして保存し、パイプライン定義を変えたときに再生して「前に直した失敗が再発していないか」を検査する。
   - パイプラインを自在に組み替える工場ほど効く（手戻り防止の本丸）。
3. **リスク分類による Gate の自動振り分け**
   - `ast-grep` / 差分の触ったパス / 依存の変更 / 設定ファイルの変更から、変更を「低・中・高」リスクに機械分類する。低リスク（テストのみ、ドキュメント、内部関数の小修正で mutator スコア維持）は無音で自動マージ、高リスク（認証・DB スキーマ・依存追加・CI 設定）だけ人間を呼ぶ。
   - 分類器自体は決定的なルールで書き、LLM には任せない。
4. **検証 Attestation をコミットに刻む**
   - マージするコミットに `Git trailer`（`Fcktory-Run:`, `Verified-By: vp-check,vp-test,mutator=92%`）か Git Notes で「どの Run が何を検証したか」を残す。後から `git log` だけで「この変更は何で保証されているか」が辿れる。安価で、手戻り調査の時間を大きく減らす。
5. **OpenTelemetry トレース（Effect 標準の `Tracer`）**
   - Effect は全 `Effect.fn` / `withSpan` を OTLP で出せる。Run ＝ 1 トレース、ノード ＝ スパン、CLI 呼び出し・テスト・mutator ＝ 子スパンにすれば、**「どの工程で時間と枠を食っているか」がそのまま可視化**される。ローカルの Jaeger 等で見るだけなら追加コストはほぼゼロ。好きな画面で観測したいという目的にも直結する。

（見送り：Playwright の視覚差分の自動化は対象リポに UI があるときだけ価値があるので、`ToolRunner` のオプションレシピに留める。）

---

## 付録：実測コマンドの要点
- SQLite：`sqlite-bench.ts`（Node / Bun 同一ファイル、`@effect/sql-sqlite-node` と `-bun` を切替）。
- テスト：`src/store.ts`（`WriteSql` / `ReadSql` を `Context.Service` で分離）＋ `src/store.test.ts`（`@effect/vitest`）を `vp test run` で 2/2 合格。`mutator --runner vitest --include src/store.ts` で 13 ミュータント、Killed 9 / RuntimeError 1 / Survived 3、2.2 秒。
- プロセス回収：`procgroup.ts`（SIGTERM を無視する孫 2 つ）。
- 配信：`server.ts`（`HttpApi` ＋ `StreamSse`、`RpcServer` の HTTP NDJSON と WebSocket）＋ `client.ts`（`HttpApiClient`、`RpcClient`）＋ `es-reconnect.mjs`。
- Mac 隔離：自作 Seatbelt プロファイル（`box.sb`）と `srt --settings`。
- 規約：Anthropic Consumer Terms／Claude Code の legal-and-compliance・headless・authentication、Antigravity Terms、Cognition ToS、OpenAI Terms of Use／Codex auth・non-interactive を 2026-12-18 に取得して条文を確認。

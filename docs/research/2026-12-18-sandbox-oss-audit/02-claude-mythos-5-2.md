# Round 6（質問 4）サンドボックス OSS 検証レポート — Claude Mythos 5.2

- 実施日：2026-12-18
- 検証環境：手元 Mac（macOS 27.2.1 / Apple Silicon / Node v26.13.1）。東京 VM には触れていない。
- 検証方法：`npm pack @anthropic-ai/sandbox-runtime@0.0.83` の展開ソース読解、同パッケージの Mac 実測、手書き Seatbelt プロファイルの Mac 実測、GitHub API（README・ソース・リリース）、Launchpad API（Ubuntu 公式アーカイブ収録状況）。
- **未検証の範囲**：手元に `bwrap` / `socat` が無く Linux 実機も使っていないため、Linux 側の挙動はすべてソースと README の読解による。Linux 上での実測は 1 件も行っていない。GCP E2 のネスト仮想化非対応はブリーフの前提をそのまま使い、自分では確認していない。

## 結論

**そのまま採用すべき OSS は無い。`systemd + bwrap`（空ルートのホワイトリスト型）＋箱ごとの Unix ソケット許可プロキシを Effect で薄く自前実装する現行方針が最適。** npm 依存の追加はゼロでよい。`@anthropic-ai/sandbox-runtime` は本番依存に入れず、個別の防御ロジックだけ借用する。

| OSS | 判定 | 主な根拠 |
|---|---|---|
| `@anthropic-ai/sandbox-runtime` 0.0.83 | ○ 設計借用のみ | Linux はホスト `/` を丸ごと見せるブラックリスト型。プロセス全体で設定 1 つ・プロキシ 1 つ。cgroup 上限なし。週次リリースの 0.0.x |
| `openai/codex` のサンドボックス | ○ 設計借用のみ | Linux は bwrap + seccomp。seccomp の拒否リストと「透過 TCP」の発想が有用。汎用 API としては提供されていない |
| `landrun` | ○ 任意の追加部品 | Ubuntu 25.10 以降の公式アーカイブに収録、MIT。bwrap に無い exec 制限・TCP ポート制限を足せる |
| `hakoniwa` | × | 機能は最も近いが、スター 100・CLI は GPL-3.0-only・Ubuntu アーカイブ未収録 |
| `nsjail` | × | Ubuntu アーカイブ未収録で自前ビルドが必要。機能は systemd + bwrap と重複 |
| `crun` 直叩き | × | apt 収録だが `config.json` 生成と rootfs bundle が増えるだけで利点が無い |
| `gVisor` / `Syd` | × | どちらも Ubuntu アーカイブ未収録。脅威モデルに対して過剰 |
| microsandbox / BoxLite / coop / OpenSandbox / Daytona | × | KVM 必須または Docker/K8s 前提、OCI イメージ管理が必要。通信許可の問題は解決しない |

---

## 1. `@anthropic-ai/sandbox-runtime`（`srt`）実ソース診断

パッケージ事実（`package.json` と tarball）：

- バージョン 0.0.83（2026-11-13 公開）。公開バージョン数 81、直近は 1〜3 週間隔。Apache-2.0。リポジトリは `anthropics/sandbox-runtime`（スター 7,574、open issue 392）。
- 実行時依存 4 つ：`@pondwader/socks5-server`、`commander`、`node-forge`、`zod@^3.25`。`npm install` 後の `node_modules` は 19MB。tarball 11MB のうち約 7.9MB は Windows 用 exe 2 本。
- Linux 用 `apply-seccomp` は x64 / arm64 の静的バイナリ（約 760KB / 600KB）を同梱。**C ソースは npm パッケージに含まれない**（`vendor/seccomp` には `build.ts` とバイナリのみ）。パッケージ単体ではバイナリの中身を監査できない。
- Linux では外部バイナリ `bwrap`・`socat`・`rg` が必要。

### ① Linux の bwrap マウント構成：ブラックリスト型

`dist/sandbox/linux-sandbox-utils.js` の `generateFilesystemArgs`：

- 書き込み制限あり：`args.push('--ro-bind', '/', '/')`（1966 行）の上に `allowWrite` を `--bind` で重ねる。
- 書き込み制限なし：`args.push('--bind', '/', '/')`（2464 行）。
- 読み取りは「全許可 → `denyRead` を tmpfs や `/dev/null` で覆う → `allowRead` を bind で戻す」方式。

README が自ら明記している制約：

- 「`denyRead` for a path that does not exist when the command is wrapped hides nothing」— ラップ時点で存在しないパスは隠れない。
- glob は「ラップ時に存在するエントリ」に展開されるため、後から現れたファイルは対象外。
- 読めないパターンは無言でスキップされ「A skipped pattern hides nothing」。

`denyRead: ["/home"], allowRead: ["."]` で擬似ホワイトリストは作れるが、`/etc`・`/var`・`/opt`・`/run`・`/srv` などは既定で全部見える。fcktory の「対象 1 ベンダーの HOME だけ見え、`fck-control` の鍵や SQLite は見えない」要件は、**列挙漏れがそのまま漏洩になる**この方式とは相性が悪い。空 tmpfs ルートから必要なものだけ bind する方が fail-closed。2 UID とは共存できる（`--unshare-user` を常に付ける）が、2 UID が守ってくれる分を `srt` が補強するわけではない。

その他の bwrap 引数（2891 行以降）：`--new-session --die-with-parent`、`--unshare-net`、`--unshare-pid`、`--unshare-user`、`--cap-drop ALL`、`--dev /dev`、`--proc /proc`、seccomp ヘルパーが無い場合は `--disable-userns`。この組み合わせ自体は妥当で、自前実装でもそのまま使うべき。

### ② 通信制限

構成：ホスト側で HTTP プロキシと SOCKS5 プロキシを起動 → `socat` でホスト側 Unix ソケットに橋渡し → 箱は `--unshare-net` → 箱内でも `socat` が `127.0.0.1:3128` / `:1080` を待ち受けて Unix ソケットへ中継 → `HTTP_PROXY` 等を環境変数で注入。

- 生 TCP/UDP の持ち出しは **ネットワーク名前空間の分離**で止めている。seccomp が止めるのは `socket(AF_UNIX)` の新規作成と `io_uring_*` だけ（README「Unix Socket Restrictions」）。「seccomp で非 HTTP ソケットを遮断」という理解は不正確。
- 継承済み fd や `SCM_RIGHTS` 経由の Unix ソケットは止めないと README が明記。
- 良い実装（借用価値あり）：
  - `resolved-address-guard.js`：許可ドメインが loopback・link-local・自ホストのアドレス・クラウドメタデータに解決された場合に拒否し、検査したアドレスにそのまま接続する（再解決なし）。
  - `filterNetworkRequest`：制御文字入りホストの拒否、`2852039166` や `127.1` のような `inet_aton` 短縮形の正規化。
  - 箱内リレーが listen するまで `/proc/net/sockstat` を見て待つ処理（初回接続の取りこぼし対策）。
- **fcktory に合わない点**：`sandbox-manager.js` はモジュール直下の `let config` / `httpProxyServer` / `socksProxyServer` で状態を持つ**プロセス単位のシングルトン**。許可判定は `config.network.allowedDomains`（546 行）というグローバル値。コマンド単位の許可リストはあるが、照合キーはプロキシのユーザー名で、ソースのコメント自身が「The username is presented by the sandboxed client」と書いている。4 ベンダーの箱を 1 プロセスで並走させ、箱ごとに許可ドメインを変える用途では、箱の識別がクライアント申告に依存する。**箱ごとに専用 Unix ソケットを 1 本渡し、ソケットそのものをポリシーの識別子にする**自前方式の方が強い。
- README の既知の制限：プロキシ環境変数を無視するプログラムは単に通信できなくなる（漏れはしない）。

### ③ macOS Seatbelt（Mac 実測あり）

設定：`allowedDomains: ["example.com"]`、`denyRead: ["/tmp/…/secret", "~/.ssh"]`、`allowWrite: ["/tmp/…/work"]`。

| 試したこと | 結果 |
|---|---|
| `/tmp/…/secret/token` を読む | 拒否（Operation not permitted） |
| 同じファイルを `/private/tmp/…` 経由で読む | 拒否 — symlink 正規化は効いている |
| `~/.ssh` を一覧 | 拒否 |
| `work/` に書く／その外に書く | 成功／拒否 |
| 未許可ドメイン `www.google.com` へ curl | `CONNECT tunnel failed, response 403` |
| プロキシを無視して `1.1.1.1:443` へ直接 TCP | 接続失敗（curl・nc とも） |
| `dig @8.8.8.8`（UDP） | `bind: Operation not permitted` |
| 許可ドメイン `example.com` へ標準 curl | **証明書検証に失敗**。トンネルは通っている（403 ではない）。既定で `com.apple.trustd.agent` が遮断されているためと推定（切り分けはしていない） |
| `security list-keychains` / `find-generic-password` | **動作する**。キーチェーン一覧が返り、検索も「該当なし」まで到達 |
| `~/Library/Keychains`、`~/.claude`、`~/.codex`、`~/.gemini` | **既定で見える**（個別に `denyRead` が必要） |
| `nohup sleep` と `setsid` した `sleep` を残して終了 | **`srt` 終了後も 2 つとも ppid=1 で生存**（手動で kill した） |

評価：

- プロファイルは `(deny default)` 起点で、`mach-lookup` は個別サービスの列挙、`sysctl-read` も名前の列挙。ネットワークは `(remote ip "localhost:PORT")` のみ許可。品質は高い。
- ただし読み取りは Mac でも `(allow file-read*)` から始まるブラックリスト型（619〜658 行）。
- `com.apple.securityd.xpc` を許可しているため Keychain への問い合わせは通る。他ベンダーの認証情報が Keychain にある場合、`srt` の既定では隠せない。
- **メモリ上限と孫プロセス回収は無い**。fcktory の要件 ④ は `srt` では満たせない。

### ④⑤ 依存の重さと本番採用の是非

本番 `dependencies` には入れない。理由：

1. 読み取りがブラックリスト型で、AI Box の要件 ① と逆向き。
2. プロセス単位シングルトンで、箱ごとの許可ドメイン分離が弱い。
3. cgroup 上限・孫回収（Mac）が無く、結局 systemd 連携は自前で書く。
4. 0.0.x で 81 回公開、README 自身が型の破壊的変更（`FilesystemPathEntry`）を記載。fcktory の「5 依存・完全一致固定」方針と合わない。`zod@3` は Effect Schema と役割が重複する。
5. 使わない Windows 実装・TLS 終端・認証情報マスク・JVM エージェントまで抱え込む（`sandbox-manager.js` 145KB、`linux-sandbox-utils.js` 166KB）。

借用すべきロジック：解決後アドレスの検査、ホスト名の正規化、`.git/hooks`・`.git/config`・シェル rc などの書き込み強制拒否、`--disable-userns`、Seatbelt の `(remote ip …)` の書き方（`(local ip …)` だと全外向きが通るという落とし穴の指摘を含む）、`mach-lookup` の許可リスト。

## 2. `openai/codex` のサンドボックス

- `codex-rs/linux-sandbox` の README：「The helper uses bubblewrap for filesystem and namespace isolation, and seccomp for syscall filtering」。Landlock は同 README で「legacy」扱い。**Codex も現在は bwrap が主軸**で、`bwrap` が無ければ同梱版にフォールバックする。
- `seccomp.rs`：`ptrace`、`process_vm_readv/writev`、`io_uring_*` を常に拒否。ネットワーク無効時は `connect`・`bind`・`listen`・`sendto` などを拒否し、`socket` は `AF_UNIX` のみ許可。
- 「Transparent TCP」：箱内に TUN とユーザー空間 TCP スタック、専用 DNS スタブを置き、プロキシ環境変数を読まないプログラムの TCP も名前付きでプロキシに流す。UDP・QUIC は対象外と明記。
- `codex-rs/sandboxing` に Seatbelt の `.sbpl` 基本ポリシーが 4 本ある。
- 手元の `codex-cli 0.171.0` に `codex sandbox` サブコマンドは存在するが、Codex の設定と権限プロファイルに結び付いており、汎用の安定 API ではない。

判定：○ 設計借用。seccomp の拒否リスト（`ptrace`・`process_vm_*`・`io_uring`）は bwrap の `--seccomp` で足す価値がある。透過 TCP は、4 CLI のどれかがプロキシ環境変数を無視すると判明した場合の代替案として覚えておく（その場合は apt 収録の `pasta` の方が現実的）。

## 3. Linux ネイティブ隔離・コンテナランタイム系

Ubuntu 公式アーカイブ収録状況（Launchpad API、source package 名の完全一致）：

| パッケージ | 収録 |
|---|---|
| `bubblewrap` | あり（0.11〜0.13 系が新しいシリーズに） |
| `crun` | あり（noble 1.14.1 〜） |
| `passt`（pasta） | あり |
| `socat` | あり |
| `landrun` | questing（25.10）以降にあり |
| `nsjail` / `hakoniwa` / `gvisor` / `syd` | **結果なし** |

- **hakoniwa**：機能面では要件に最も近い（namespaces + `pivot_root` + Landlock + seccomp + cgroups/systemd + pasta）。しかしスター 100、CLI は GPL-3.0-only（ライブラリは LGPL-3.0 + リンク例外）、Ubuntu 未収録。別プロセスとして呼ぶ分にはライセンス上の問題は小さいが、個人工場の基盤を単独メンテナの未収録バイナリに預ける理由が無い。×。
- **nsjail**：Apache-2.0、スター 4,240 で成熟。だが Ubuntu 未収録で自前ビルドと更新追従が必要。cgroup は結局 systemd の委譲が要る。systemd + bwrap と機能が重なるだけ。×。
- **landrun**：MIT、Landlock ABI v11 まで対応。bwrap に無い「特定パスの exec 禁止」「TCP ポート単位の bind/connect 制限（カーネル 6.7 以降）」を足せる。bwrap の内側で 1 段重ねる使い方に限り有用。東京 VM が 24.04 の場合はアーカイブに無いので、その時点では見送り。○（任意）。
- **Syd**：GPL-3.0、Ubuntu 未収録。I/O 税は今回未実測だが、供給と複雑さだけで不採用にできる。×。
- **crun 直叩き**：cgroup・namespaces・seccomp を 1 バイナリで扱えるのは利点だが、OCI `config.json` の動的生成と rootfs bundle の用意が増え、rootless の cgroup は結局 systemd 委譲に依存する。`systemd-run` + `bwrap` の引数列より記述量が多く、デバッグもしにくい。×。
- **gVisor**：Ubuntu 未収録。ファイル I/O が多い作業への税は今回未実測。守りたいのは「半信頼の公式 CLI による認証情報の持ち出し」であってカーネル脆弱性ではないので過剰。×。

## 4. AI エージェント特化・microVM 系

| OSS | 一次情報で確認したこと |
|---|---|
| microsandbox（`superradcompany/microsandbox`、Apache-2.0） | README：Linux は「KVM enabled」、macOS は Apple Silicon。OCI イメージを pull して使う |
| BoxLite（Apache-2.0） | README：「a hardware-virtualized VM per box (KVM / Hypervisor.framework)」。OCI イメージ前提 |
| coop（`trailofbits/coop`、Apache-2.0） | README：使い捨て VM で Claude Code / Codex を動かす CLI。`coop setup` で VM テンプレートイメージをビルド |
| OpenSandbox（`opensandbox-group/OpenSandbox`、Apache-2.0） | README：ローカルは Docker 必須、本番は Kubernetes。高速ランタイムは Firecracker |
| Daytona | **リポジトリはアーカイブ済み**（最終 push 2026-07-24） |

判定はすべて ×。

- 東京 VM（E2）では KVM 必須のものは動かない（ブリーフの前提）。
- N2 等へ移す価値も無い。microVM が強くするのはカーネル境界であり、fcktory の難所である「1 ベンダーのドメインだけ許可」「他ベンダー HOME を見せない」「孫プロセス回収」は microVM を入れても自前で作る必要がある。加えて 4 CLI 入りイメージの保守と、共有ファイルシステム越しの大量ファイル I/O が増える。
- Mac の Mode B 代替としては microsandbox / BoxLite も候補になり得るが、Lima なら Linux 本番と同じ `LinuxBwrapDriver` がそのまま動き、追加コードがゼロ。Lima を維持する。

## 5. 確定構成の提案

### Linux（東京 VM／Mac 上の Lima `vz`）

バイナリは apt の `bubblewrap` と `systemd` のみ。npm 依存の追加なし。

1. **cgroup と回収**：`Delegate=yes` のサービス配下で `systemd-run` の transient unit。`MemoryMax`、`MemorySwapMax=0`、`CPUQuota`、`TasksMax`、`RuntimeMaxSec`、`KillMode=control-group`。
2. **ファイルシステム（空ルートのホワイトリスト）**：`bwrap --unshare-all --die-with-parent --new-session --cap-drop ALL --disable-userns`、`--tmpfs /`、`--ro-bind /usr` と必要な `/etc` の個別ファイル、`--proc /proc`、`--dev /dev`、`--tmpfs /tmp`、作業木を `--bind`、`node_modules` を `--ro-bind`。AI Box には対象ベンダーの HOME 1 つだけを `--bind`。
3. **通信**：
   - Tool Box：`--unshare-net` のみ。箱ごとに独立した loopback になり、固定ポート E2E が並列で衝突しない。
   - AI Box：`--unshare-net` ＋ホスト側 Effect プロキシの **箱専用 Unix ソケット 1 本**を bind。箱内では小さな Node スクリプト（`net.createServer` → Unix ソケット）が `127.0.0.1:3128` を中継し、`HTTPS_PROXY` を注入。`socat` 依存も不要。
   - 抽象 Unix ソケットはネットワーク名前空間ごとに分離され、パス名ソケットは bind したものしか見えないので、`srt` の `apply-seccomp` 相当は不要。
4. **プロキシに入れる検査**（`srt` から借用）：ホスト名の正規化と制御文字拒否、解決後アドレスの検査（loopback・link-local・メタデータ・自ホスト）、検査済みアドレスへの直接接続、CONNECT のポート制限。
5. **後から足せる層**：bwrap `--seccomp` で `ptrace`・`process_vm_*`・`io_uring_*` を拒否（Codex のリスト）。作業木の exec 禁止が必要になったら `landrun` を内側に重ねる。

運用上の確認事項（Linux 実機で要検証）：

- Ubuntu 24.04 以降は `kernel.apparmor_restrict_unprivileged_userns` が既定で有効。`bwrap` に `userns` を許す AppArmor プロファイルが必要（sysctl で全体を緩めるより望ましい）。
- `--disable-userns` は bwrap 0.8.0 以降かつ非 setuid が条件。VM の bwrap バージョンを確認する。
- 4 CLI がそれぞれ `HTTPS_PROXY` を尊重するかは適合テストで確認する。無視する CLI があれば `pasta` か透過 TCP 方式を検討する。

### Mac 単独

- **Mode A（`MacSeatbeltDriver`）**：`/usr/bin/sandbox-exec` に手書きのホワイトリスト型プロファイルを渡す。今回の実測（macOS 27.2.1）で、`(deny default)` ＋必要な `subpath` のみ `file-read*` 許可の最小プロファイルが動き、`~/.claude`・`~/.codex` の読み取りと外向き TCP が拒否されることを確認した。ルールのパスは `realpath` 後の値（`/private/tmp/…`）で書く。ネットワークは `(remote ip "localhost:<プロキシのポート>")` のみ許可。
- Mode A の限界は文書に明記する：メモリ上限なし、`setsid` した孫は回収できない（`srt` でも実測で残った）、Keychain は `securityd` を許可する限り問い合わせ可能。**Mode A は信頼できる自分のリポ向けの開発用**と位置付け、本番同等の隔離は Mode B（Lima）に任せる。

### Effect での包み方

- `SandboxDriver` を Effect Service とし、`LinuxBwrapDriver` と `MacSeatbeltDriver` を Layer で差し替える。
- 引数生成は純粋関数 `buildBwrapArgs(spec): ReadonlyArray<string>` と `buildSeatbeltProfile(spec): string` にして、スナップショットテストで固定する。
- 箱の寿命は `Effect.acquireRelease`：取得で「プロキシ用 Unix ソケット作成 → transient unit 起動」、解放で「unit 停止（cgroup ごと kill）→ ソケット削除」。
- 適合テスト（範囲外読み取り拒否、未許可ドメイン拒否、生 TCP/UDP 拒否、孫プロセス回収、メモリ上限）を両ドライバーに同じスイートで当てる。

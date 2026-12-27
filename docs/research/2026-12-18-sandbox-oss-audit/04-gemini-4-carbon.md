# fcktory 最終深掘り調査レポート（Round 6 / Gemini 4 Carbon）：サンドボックス・プロセス隔離 OSS の実コード検証と最終確定設計（2026-12-18）

## エグゼクティブ・サマリー（結論先出し）

`@anthropic-ai/sandbox-runtime@0.0.83`（`npm pack` 実配布物＋GitHub C ソース 1,245 行）、`openai/codex@0.171.0`（Rust 実装 `linux-sandbox` / `sandboxing`）、Linux ネイティブ隔離ツール 6 種、AI 特化・microVM 系 OSS 6 種（独自発掘の 2026 年新興 Rust 製 `multikernel/sandlock` 含む）を一次コードおよび手元 Apple Silicon Mac 実機実験でゼロベース検証した結論は以下の通りである。

1. **`fcktory` の本番 `package.json` `dependencies` にはサンドボックス系 npm パッケージを「1 つも入れない（既存の厳格 5 パッケージを維持）」のが圧倒的最良解である。**
   - とくに暫定候補に挙がっていた **`@anthropic-ai/sandbox-runtime` (`0.0.83`) は npm 依存・CLI ともに「× 不採用（○ 3 つの設計パターンのみ Effect ネイティブ実装へ借用）」** と明確に判定する。実ソースコード検査と手元 Mac 実測により、① Linux でホスト `/` を丸ごと `--ro-bind / /` するブラックリスト設計かつ未作成 deny パス保護のために**実ホスト作業木へ 0 バイトのゴースト dotfile を物理生成**し（並列 Run 中の `git write-tree` `T_snap` を汚染する致命傷）、② モジュールグローバルのシングルトン状態＋`process.cwd()` 固定（同一 Node プロセス内で複数ベンダー・複数作業木の並列 Box 起動が不可能）、③ 同梱 `apply-seccomp` がネスト userns を作るため **Ubuntu 24.04 既定の AppArmor で拒否される**（一方 `/usr/bin/bwrap --seccomp <fd>` 単体なら Ubuntu 公式プロファイルで通過）、④ **macOS Seatbelt で未作成の `/tmp/...` サブパスに対する `denyWithinAllow` が正規化漏れで素通りする fail-open 脆弱性**（手元 Mac 実機で `echo PWNED` 書込成功を実証）、⑤ `zod`・`node-forge`（MITM TLS 用）・Windows `.exe` 7.5MB 等の不要肥大を抱えることを確認した。
2. **GCP 東京 VM を `e2-standard-4` から `/dev/kvm` 対応の `n2-standard-4` へ変えて microVM 系 OSS（`BoxLite` / `microsandbox` / `coop` / `OpenSandbox`）を導入する価値は「明確に無い（× 不採用）」。**
   - 月額コスト +30% と GCP L2 ネスト仮想化の `virtiofs` I/O 税（数万ファイルの `node_modules` 走査が 15〜40% 劣化）を払う上に、毎週更新される公式 4 CLI（`claude` / `codex` / `agy` / `devin`）＋検証ツール群の OCI ゲストイメージ保守とホスト別デバイス認証規約（`codex` の `auth.json` コピー禁止）が激突するため、個人単一オーナー工場 `fcktory` には百害あって一利なしである。
3. **`fcktory` が採るべき最終確定構成（追加 npm 依存ゼロ・OS 標準バイナリのみ・Effect `@effect/platform-node` ~280 行）**：
   - **Linux（東京 GCP `e2-standard-4` ／ Mac 上の `Lima (vz)` Ubuntu ARM64 VM 共通）**：
     **`2 UID`（`fck-control` / `fck-worker`）＋ `systemd-run --user`（cgroup v2 `MemoryMax` / `MemorySwapMax=0` / `CPUQuota` / `TasksMax` / `KillMode=control-group`）＋ `bwrap --unshare-all --disable-userns --die-with-parent --new-session --seccomp 3`（空 `tmpfs` ルートからの完全ホワイトリスト）＋ 単一 Box 専用 Unix ソケット `/run/fck/broker.sock`（AI Box のみ `socat` 1 本で `127.0.0.1:3128` へ中継し、HTTPS port 443 ドメイン許可 `CONNECT` プロキシとローカル MCP Broker を同居）＋ 標準 `ext4`**。
   - **Mac 単独稼働**：
     - **Mode A（VM ゼロ軽量 `MacSeatbeltDriver`）**：`/usr/bin/sandbox-exec -f <profile> -D ...` において、`srt` の `(allow file-read*)` ブラックリスト方式を捨て、**OpenAI Codex (`0.171.0`) の `seatbelt_read_only_platform_defaults.sbpl` を借用した `(deny default)` 完全ホワイトリスト読取プロファイル** ＋ **`canonicalizeWithMissingTail()`（未作成パスも最深既存親まで `realpathSync.native` 解決）** ＋ Keychain XPC 遮断 ＋ Effect 製ローカル `CONNECT` プロキシを採用する（手元 Mac で Node 26 と Git 2.54 が動き `/Users/me` と Keychain が完全遮断されることを実機実証済）。
     - **Mode B（本番同等隔離）**：OSS 無料の **`Lima`（Apple `Virtualization.framework` `vz` バックエンド）** 上に通常の `systemd` 付き Ubuntu 24.04 ARM64 VM を 1 台立て、Linux 版 `fcktory` を追加コード 0 行でそのまま稼働させる。

---

## 1. 横断評価マトリクス（検証した全 15 OSS・ランタイムの採否一覧）

| カテゴリ | OSS / 技術（検証バージョン） | ライセンス | 判定 | `fcktory` における採否理由の核心 |
|---|---|---|---|---|
| **OS 標準基盤** | **`systemd` (`systemd-run`) + `bubblewrap` (`bwrap`) + `socat`** | LGPL-2.1 / LGPL-2.0+ / GPL-2.0 | **◎ 採用（Linux 主軸）** | Ubuntu 標準 `apt` 収録・AppArmor 公式プロファイル完備・空 `tmpfs` ホワイトリスト・0ms `--ro-bind`・`--seccomp <fd>` と `--disable-userns` 内蔵・cgroup v2 孫プロセス完全回収 |
| **OS 標準基盤** | **macOS `sandbox-exec` (Seatbelt) + `Lima (vz)`** | Apple 標準 / Apache-2.0 | **◎ 採用（Mac 主軸）** | VM ゼロ開発モード（ホワイトリスト SBPL + `-D` パラメータ注入）と、東京 VM 100% 互換の軽量 Linux VM モードの二段構えを追加依存ゼロで実現 |
| **AI CLI 公式** | **`@anthropic-ai/sandbox-runtime` (`0.0.83` / `srt`)** | Apache-2.0 | **× パッケージ不採用 / ○ 設計 3 点借用** | `--ro-bind / /` ブラックリスト、ホストへの 0 バイトファイル生成（Git 木汚染）、シングルトン＋`process.cwd()` 縛り、Ubuntu 24.04 AppArmor 衝突、Mac `/tmp` 未作成パス fail-open バグ、`node-forge`/`zod`/`.exe` 8.8MB 同梱のため依存追加は不可。**`ResolvedAddressGuard`（DNS リバインディング＆クラウドメタデータ IP 遮断）と `CONNECT` プロキシ衛生設計のみ Effect へ借用** |
| **AI CLI 公式** | **`openai/codex` (`codex-rs/sandboxing` & `linux-sandbox` `0.171.0`)** | Apache-2.0 | **× 単体 CLI 不採用 / ○ 設計 2 点借用** | `codex sandbox` CLI 自体は内部 JSON 仕様結合かつ cgroup 非対応だが、**① macOS の `(deny default)` 完全ホワイトリスト `seatbelt_read_only_platform_defaults.sbpl` + `-D` パラメータ束縛** と **② `seccomp.rs` の `AF_VSOCK` / `io_uring` / `request_key` / `ptrace` / x32 bit 遮断設計** が極めて優秀でそのまま借用価値大 |
| **Linux 隔離** | **`souk4711/hakoniwa` (`1.8.1`)** | CLI: GPL-3.0 / Lib: LGPL-3.0 | **× 不採用** | 空ルート＋cgroup v2＋Landlock＋seccomp 統合の設計思想は美しいが、個人開発（★100）・Ubuntu `apt` 非収録（自前 Rust ビルド＋AppArmor 手動設定が必要）・`--unshare-net` 時に `lo` が DOWN のまま（`bwrap` は自動で `lo` UP）であり、`systemd + bwrap` に対する優位性がない |
| **Linux 隔離** | **`google/nsjail`** | Apache-2.0 | **× 不採用** | C++ / Protobuf / Kafel の自前ビルドが必要（Ubuntu 公式 `apt` 非収録）。cgroupfs を直接触る設計が `systemd` の single-writer 原則と競合しやすい |
| **Linux 隔離** | **`Zouuup/landrun`** | MIT | **× 単独不採用（△ 任意補助）** | Landlock 単体では別 HOME マウント置換・PID 隔離・独立 `127.0.0.1`（`:3124` 並列 E2E）・cgroup メモリ制限・孫プロセス回収が一切できない |
| **Linux 隔離** | **eBPF LSM 系（`agent-lock` / `yeet` 等）** | 各 OSS | **× 不採用** | `BPF_PROG_TYPE_LSM` アタッチにホスト `root`（`CAP_BPF` + `CAP_MAC_ADMIN`）とカーネル起動引数 `lsm=...,bpf` が必須で、非特権 `fck-worker` 原則に反する |
| **Linux 隔離** | **`Syd` / `sydbox` (`3.x`)** | GPL-3.0 | **× 不採用** | パス検査に `seccomp-unotify` ユーザ空間トラップを多用するため、`git` / `tsgo` / `oxlint` の数万ファイル `stat`/`openat` でコンテキストスイッチ税が重く、GPL-3.0 かつ `apt` 非収録 |
| **Linux 隔離** | **`multikernel/sandlock`（2026 新興独自発掘）** | Apache-2.0 | **× 不採用** | Namespace/cgroup 不使用を謳うが、メモリ上限や `/proc` 仮想化・COW を `mmap`/`mprotect`/`openat`/`getdents64` の `seccomp-unotify` 監視で実装しており、V8（数 GB の仮想アドレス予約と JIT `mprotect` 多発）と構造的に衝突し Linux 6.12+ 必須 |
| **低レベル OCI** | **`containers/crun` / `youki-dev/youki` 直接駆動** | GPL-2.0 / Apache-2.0 | **× 不採用** | イメージ無しでも `bundle/rootfs` ディレクトリと `/bin` 等の symlink 事前生成・数百行の `config.json` 動的出力・`/run/user/<uid>/crun/<id>` 状態掃除が必要。ステートレス 1 コマンドの `systemd-run + bwrap --die-with-parent` より煩雑で保守コストが高い |
| **App Kernel** | **`gVisor` (`runsc --platform=systrap` rootless)** | Apache-2.0 | **× 不採用** | Go 製 Sentry カーネル経由の syscall/VFS 変換税により、`git`/`tsc`/`vitest` の大量小ファイルメタデータ I/O がネイティブ `ext4` 比 2〜5 倍遅くなる |
| **AI Sandbox / VM** | **`OpenSandbox` (`opensandbox-group/OpenSandbox`)** | Apache-2.0 | **× 不採用** | Python FastAPI サーバー＋Go `execd`＋Docker/K8s/Kata 前提の重厚なマルチテナント基盤であり、Node 26 単一プロセス個人工場には過剰 |
| **AI Sandbox / VM** | **`Trail of Bits coop` (`trailofbits/coop`)** | Apache-2.0 | **× 不採用** | Linux で Firecracker/KVM 必須（`e2` 非対応）、かつ人間対話用の VM テンプレート管理 CLI であり、ヘッドレス DAG エンジンの Box ドライバではない |
| **AI Sandbox / VM** | **`BoxLite` (`@boxlite-ai/boxlite@0.17.1`) / `microsandbox` (`0.8.5`)** | Apache-2.0 | **× 不採用** | `libkrun`/KVM 必須、OCI ゲストイメージ保守と `virtiofs` I/O 税・固定ゲスト RAM 分割・ネイティブ Rust N-API アドオン依存が発生し、`fcktory` の要件と逆行 |
| **AI Sandbox / VM** | **`daytonaio/daytona`** | — | **× 不採用** | GitHub リポジトリが 2026 年 7 月に `archived: true` となっており、かつ Docker/Sysbox/Kata 前提の重量級構成 |

---

## 2. `@anthropic-ai/sandbox-runtime@0.0.83`（`srt`）実配布コード＆Cソース完全解剖

`/tmp/fck-r6-carbon` にて `npm pack @anthropic-ai/sandbox-runtime`（最新版 `0.0.83`）を展開し、`dist/sandbox/*.js` 全ファイルおよび GitHub `vendor/seccomp-src/{seccomp-unix-block.c, apply-seccomp.c}` を直接精読・実機実行して判明した事実を記録する。

### 2.1 Linux `bwrap` マウント構成の診断：ブラックリスト型＋実ホスト作業木へのゴーストファイル生成

`dist/sandbox/linux-sandbox-utils.js`（3,147 行）の `generateFilesystemArgs()`（1678 行目〜）を確認した結果、`srt` の Linux 実装は空ルートからのホワイトリストではなく、**1966 行目で `args.push('--ro-bind', '/', '/')` を実行してホスト全ファイルシステムを読取専用マウントした上で、`--tmpfs` と `--ro-bind /dev/null` で危険パスを後から隠すブラックリスト（減算）型** である。

この設計は `fcktory` にとって **3 つの致命的欠陥** を持つ：

1. **実ホスト作業木への 0 バイト・プレースホルダ生成と Git スナップショット汚染（505〜510 行・897〜959 行・2314〜2332 行）**：
   - `srt` は毎コマンド起動前に `ripgrep`（`rg --files --hidden --no-ignore --max-depth 4`）を作業ディレクトリで走らせると同時に、**まだ存在しない危険ファイル（`.bashrc`, `.zshrc`, `.gitconfig`, `.mcp.json`, `.vscode` 等）の作成を阻止するために、`bwrap` にホスト側作業木上へ空ファイル／空ディレクトリをマウントポイントとして物理作成させる**。
   - しかも複数サンドボックスが並列稼働している間（`activeSandboxCount > 0`）、他の `bwrap` のマウント剥がれを防ぐため **ホスト上の空ファイル削除を全サンドボックス終了まで遅延する（924 行目 `if (activeSandboxCount > 0) return;`）**。
   - `fcktory` では並列 Box 稼働中に一時 `GIT_INDEX_FILE` → `git write-tree` で 10ms スナップショット（`T_snap` / `T_sealed`）を取得するため、**`srt` がホスト作業木に作った 0 バイトの `.bashrc` や `.mcp.json` が Git ツリーに混入し、`T_snap !== T_sealed` キャッシュ不一致やゴーストファイルの誤コミットを引き起こす**。
2. **モジュールグローバル・シングルトンと `process.cwd()` 固定（`sandbox-manager.js` 37〜84 行、`linux-sandbox-utils.js` 320・2074 行）**：
   - `SandboxManager` はモジュールスコープ変数（`let config`, `let httpProxyServer`, `const bwrapMountPoints = new Set()`）で状態を保持する完全なシングルトンであり、さらに `linuxGetCwdMandatoryDenyPaths()` が `process.cwd()` を直接参照し、ラップ中に `cwd` が変わると `throw new WorkingDirectoryChanged()`（2074 行）を投げる。
   - したがって、**1 つの `fck-worker` Node プロセスから「Claude 用ドメイン許可の AI Box（作業木 A）」「Codex 用ドメイン許可の AI Box（作業木 B）」「通信遮断の Tool Box（作業木 C）」を同時並列に起動することが構造上不可能** である。
3. **2 UID・個別ベンダー HOME 隔離との不整合と cgroup 非対応**：
   - `--ro-bind / /` ベースでは、ホストに追加された任意のパスが `denyRead` 漏れで露出するリスクが常につきまとう上、`fcktory` が求める「`/var/lib/fcktory/homes/<vendor>` だけを Box 内の `$HOME` として見せる」クリーンな名前空間構築ができない。またメモリ・CPU・PID 上限（cgroup v2）機能は一切持たない。

### 2.2 通信制限と `seccomp` BPF（`apply-seccomp.c` / `seccomp-unix-block.c`）の真実

世間の二次解説では「`srt` の seccomp が非 HTTP ソケットを遮断する」と誤解されがちだが、実際の C ソース（`seccomp-unix-block.c` 88〜250 行）と `linux-sandbox-utils.js`（2810〜2846 行）の挙動は全く異なる：

- **非 HTTP の外部 TCP/UDP を止めているのは `seccomp` ではなく `bwrap --unshare-net`（空ネットワーク名前空間）** である。`srt` の BPF は `AF_INET` / `AF_INET6` の TCP/UDP ソケットを一切遮断していない。
- `seccomp-unix-block.c` が実際に遮断しているのは以下の 2 フィルタである：
  1. `unix` フィルタ：`socket(AF_UNIX, ...)` → `EPERM`、`socket(AF_VSOCK, ...)` → `EPERM`、`io_uring_setup` / `io_uring_enter` / `io_uring_register` → `EPERM`。
  2. `namespaces` フィルタ：`unshare(CLONE_NEWUSER|CLONE_NEWNS)` → `EPERM`、`clone(CLONE_NEWUSER|CLONE_NEWNS)` → `EPERM`、`clone3` → `ENOSYS`（glibc 等を `clone(2)` にフォールバックさせて引数検査を強制）、および `setns` / `mount` / `umount2` / `pivot_root` / `open_tree` / `move_mount` / `fsopen` 等 → `EPERM`。
- **なぜ `srt` は 742KB の専用 C バイナリ `apply-seccomp` を同梱してまで `socket(AF_UNIX)` を禁止したのか？**
  - `--ro-bind / /` でホストの `/var/run/docker.sock` や D-Bus ソケットが Box 内に丸見えになるため、「先に Box 内で `socat` 2 本（`:3128` HTTP, `:1080` SOCKS5 → ホスト Unix ソケット）を起動し、その後 `apply-seccomp` でネスト user+PID+mount 名前空間を作ってからユーザーコマンドの `AF_UNIX` 作成を禁止する」という苦肉の二段構成を採っている。
- **`fcktory` にそのまま持ち込むと起きる 3 つの副作用**：
  1. **Ubuntu 24.04 AppArmor との衝突**：Ubuntu 24.04 LTS は既定で非特権 userns を AppArmor で制限（`kernel.apparmor_restrict_unprivileged_userns=1`）しており、Ubuntu 公式 `apt` の `/usr/bin/bwrap` には `/etc/apparmor.d/bwrap` 許可プロファイルが標準添付されているが、**npm tarball 内の野良バイナリ `vendor/seccomp/*/apply-seccomp` が内部で呼ぶ `unshare(CLONE_NEWUSER)` は AppArmor に拒否される**（ホスト全体の AppArmor sysctl を緩める羽目になる）。
  2. **Box 内の正当な `AF_UNIX` 破壊**：空 `tmpfs` ルートのホワイトリスト `bwrap` ならホストの危険な Unix ソケットは最初から 1 つも存在しないため `AF_UNIX` を禁止する必要がなく、むしろ `AF_UNIX` を禁止すると `ToolRunner` 内の Vitest / Playwright / ローカル DB ソケットテストが `EPERM` で壊れる。
  3. **SOCKS5 と任意ポート `CONNECT` の抜け穴**：`srt` は `GIT_SSH_COMMAND` 等のために SOCKS5 プロキシ（`:1080`）と任意ポート `CONNECT` を開けるが、`fcktory` の AI Box（Git push は `fck-control` の `Shipper` 専権）では **SOCKS5 は不要であり、HTTPS `CONNECT` もポート `443` 限定に絞るべき** である。
- **一方で `srt` から絶対に盗むべき「珠玉の設計」が 2 つある**：
  1. **`resolved-address-guard.js`（全 221 行）の DNS リバインディング＆クラウドメタデータ IP 遮断**：`node:net` 標準の `BlockList` を使い、許可ドメインの DNS 解決結果を **1 回だけ解決してそのまま `net.connect({ lookup })` にピン留め**（TOCTOU リバインディング完全防止）しつつ、ループバック・未指定（`0.0.0.0/8`, `::`）・リンクローカル（`169.254.0.0/16`, `fe80::/10`）・GCP IPv6 メタデータ（`fd20:ce::254`）等のクラウド IMDS アドレス・ホスト自身の NIC 割当 IP・NAT64/6to4 埋め込み IPv4 をすべて拒否する実装。
  2. **`AF_VSOCK`（VM ハイパーバイザソケット）と `io_uring_*` の `seccomp` 遮断 ＋ ネスト userns 禁止**：これらは `apply-seccomp` バイナリを使わずとも、**`bwrap` 標準内蔵の `--disable-userns` と `--seccomp <fd>`**（TypeScript の `Uint8Array` で ~20 命令・約 160 バイトの古典 BPF `struct sock_filter` をパイプ渡しするだけ）で **Ubuntu 24.04 AppArmor と完全互換・外部 C バイナリゼロ** で実現できる（`containers/bubblewrap` の `bubblewrap.c` 247〜286 行で 8 バイト単位 `sock_filter` 読込を直接確認済）。

### 2.3 macOS Seatbelt プロファイル生成品質と手元 Mac で実証した Fail-Open 脆弱性

`dist/sandbox/macos-sandbox-utils.js`（1,277 行）と `sandbox-utils.js`（1,637 行）を精読し、手元 Mac（macOS / Apple Silicon）で実際に生成プロファイルを `/usr/bin/sandbox-exec` に掛けて検証した結果：

- **優れている点（借用すべき知見）**：
  - Seatbelt の重大な罠である **`network-outbound` に `(local ip "localhost:*")` を書くと未バインドソケット `0.0.0.0` にマッチして全外部通信が素通りするバグ（#225）** を回避し、必ず `(remote ip "localhost:<port>")` を使う点（943〜955 行）。
  - 拒否領域配下の `realpath()` が親ディレクトリを `lstat` できるよう `(allow file-read-metadata (vnode-type DIRECTORY))` を入れる点（660〜668 行）、および `mv` による拒否回避を防ぐ `file-write-unlink` ルール順序の制御。
- **手元 Mac 実機で再現・実証した 2 つの重大欠陥**：
  1. **【実証済セキュリティバグ】`/tmp`・`/var` 配下の「未作成パス」に対する `denyWithinAllow` が Seatbelt で素通りする（Fail-Open）**：
     - `sandbox-utils.js` 483 行目の `normalizePathForSandbox()` は対象パス全体に対して `realPathOf()` を呼び、ファイルが未作成で `ENOENT` が投げられると **既存の親ディレクトリ（`/tmp` → `/private/tmp`）のシンボリックリンク解決を行わず生の `/tmp/...` 文字列のまま返す**（さらに 240 行目の `startsWith('/tmp/')` 判定バグにより `allowOnly: ["/tmp"]` 単体も `/private/tmp` に解決されず書込不能になる）。
     - 手元 Mac で `allowOnly: ["/tmp/fck-r6-carbon"]`, `denyWithinAllow: ["/tmp/fck-r6-carbon/secret_not_yet_created"]` を `wrapCommandWithSandboxMacOS()` に渡して実行したところ、`allowOnly` 側だけが `/private/tmp/...` に解決され、`denyWithinAllow` 側は未解決の `(subpath "/tmp/...")` として出力されたため、**サンドボックス内から禁止パスへの `echo PWNED` 書込が 100% 成功する（Fail-Open バイパス）ことを実機確認した**。
  2. **`(allow file-read*)` ブラックリスト読取モデルと Keychain XPC 常時開放**：
     - `generateReadRules()`（640 行）が `(allow file-read*)` から始まり、かつ `com.apple.securityd.xpc`（785 行）と `com.apple.SecurityServer`（907 行）を常時許可している。同一 UID で動く Mac ネイティブモードではブラックリスト漏れが即他ベンダー認証情報露出につながる。

### 2.4 パッケージ重量・依存関係（`package.json` 実測）
- バージョンは `0.0.83`（破壊的変更が続く `0.0.x`）。
- 直接依存に **`node-forge@^1.4.0`**（MITM TLS 終端・動的 CA 証明書発行用だが `fcktory` には不要なレガシー暗号実装）、**`zod@^3.25.0`**（`effect/schema` と二重スキーマ化）、`@pondwader/socks5-server`、`commander` を持ち、さらに tarball 内に **Windows 用 `srt-win.exe` 7.5MB + Linux `apply-seccomp` 1.3MB + Java エージェント `.jar`** の計 **8.8MB のコンパイル済みバイナリ** を同梱している。`fcktory` の厳選 5 依存ポリシーを破ってまで `dependencies` に入れる理由は皆無である。

---

## 3. OpenAI `openai/codex`（`0.171.0`）サンドボックス実装の一次コード検証と実機テスト

手元 Mac に導入済みの `codex-cli 0.171.0` および GitHub `openai/codex` 本家の `codex-rs/linux-sandbox/src/{bwrap.rs, mounts.rs, seccomp.rs}`・`codex-rs/sandboxing/src/{seatbelt.rs, seatbelt_base_policy.sbpl, seatbelt_read_only_platform_defaults.sbpl, seatbelt_network_policy.sbpl}`（Apache-2.0）を直接検証し、重要な事実を確認した。

1. **業界収束の証拠：OpenAI Codex も Linux で Landlock 単体から `bubblewrap` (`bwrap.rs`) + `seccomp.rs` へ移行済**：
   - Landlock だけではディレクトリ隠蔽・別 HOME マウント・PID/net 名前空間分離ができないため、Codex も `bwrap` を中核に据えており、しかも `:minimal` ポリシー用にシステム最小読取ルート（`/bin`, `/sbin`, `/usr`, `/etc`, `/lib`, `/lib64` 等）だけをマウントするホワイトリスト構成を備えている。
2. **`codex-rs/linux-sandbox/src/seccomp.rs` から盗むべき鋭いカーネル防御（114〜158 行）**：
   - `AF_VSOCK` と `io_uring_setup/enter/register` の遮断に加え、**① `SYS_request_key` の遮断**（カーネル鍵リングヘルパー経由で netns 外のホスト通信が発火する抜け穴の封鎖）、**② `ptrace` / `process_vm_readv` / `process_vm_writev` の遮断**、**③ `x86_64` における `X32_SYSCALL_BIT (0x4000_0000)` マスク対策** を実装している。これらはすべて `fcktory` の `bwrap --seccomp <fd>` 用 BPF フィルタ（約 20 命令）にそのまま統合できる。
3. **`seatbelt_read_only_platform_defaults.sbpl`（188 行）による macOS「完全ホワイトリスト Seatbelt」の実機実証**：
   - `srt` と対照的に、Codex は **`(deny default)` のまま `/System/Library`・`/usr/lib`・`/usr/bin`・`/bin`・`/private/etc`・`/Library/Apple` 等の OS 最小ランタイムだけを読取許可し、`/Users/<user>` 配下をデフォルト全面拒否するホワイトリスト SBPL テンプレート** と **`sandbox-exec -D PARAM=/canonical/path` パラメータバインディング**（文字列エスケープ注入や 1,025 バイト文字列長制限を回避）を確立している。
   - **手元 Mac 実機検証結果**：このホワイトリスト SBPL に `/Library/Developer/CommandLineTools`・Node 26 ランタイム・対象作業木・Box 専用 `HOME`/`TMPDIR` だけを `-D` パラメータで与えて `/usr/bin/sandbox-exec` を実行したところ、**Node `v26.13.1` と Git `2.54.0` が正常動作しつつ、`ls /Users/me` および `ls /Users/me/Library/Keychains`、さらに `security list-keychains`（Keychain XPC 遮断時）が 100% `Operation not permitted` で fail-closed 遮断されることを実証した**。

---

## 4. Linux ネイティブ隔離・低レベル OCI・microVM 系 OSS の個別技術評価

### 4.1 Linux ネイティブ隔離・低レベル OCI ランタイム群
- **`hakoniwa` (`souk4711/hakoniwa@1.8.1`) [× 不採用]**：
  - Rust で namespaces + `pivot_root` + Landlock + seccomp + cgroups v2 + `pasta` を 1 バイナリにまとめた設計は洗練されているが、① CLI が `GPL-3.0-only`、② 個人開発（★100）で Ubuntu `apt` 非収録（自前ビルド配布＋Ubuntu 24.04 AppArmor 個別プロファイル維持が必要）、③ 一次ドキュメント（`docs/usage/network.md`）の通り `--network none` 時にループバック `lo` が `state DOWN` のまま放置される（`bwrap --unshare-net` は `network.c` の `rtnetlink` で `127.0.0.1` `lo` を自動 UP するため `ToolRunner` の `:3124` E2E が即動く）という明確な劣後点がある。
- **`google/nsjail` [× 不採用]**：
  - 実績は豊富だが Ubuntu 公式 `apt` 非収録（`libprotobuf` / `kafel` ビルド保守が必要）であり、cgroupfs 直接操作が `systemd` の cgroup v2 委譲ツリーと競合しやすい。
- **`Zouuup/landrun` / eBPF LSM (`agent-lock`) [× 単独不採用]**：
  - `landrun`（Landlock ラッパー）はマウント空間もネットワーク空間も cgroup も作れないため、他ベンダー HOME 置換・独立 `:3124` ループバック・メモリ制限・孫プロセス回収がすべて不可能（必要なら将来 `bwrap` 内部で作業木 `noexec` を掛ける補助バイナリとしてのみ検討余地あり）。eBPF LSM 系はホスト `root` 権限必須のため失格。
- **`Syd` (`sydbox`) / `multikernel/sandlock` / `gVisor` (`runsc --platform=systrap`) [× 不採用]**：
  - いずれもユーザ空間でのシステムコール仲介（`seccomp-unotify` または Sentry アプリケーションカーネル）を行う。とくに独自発掘した 2026 年の Rust 製 AI サンドボックス **`multikernel/sandlock`** は `docs/architecture.md` を精読したところ、cgroup/namespace を使わない代わりに `mmap`/`mprotect`/`brk`/`openat`/`getdents64` をすべて tokio `seccomp-unotify` スーパバイザでトラップしてメモリ制限と COW を実装しており、起動直後に数 GB の仮想アドレス空間（Pointer Compression Cage）を予約し JIT で `mprotect` を連発する Node.js 26 / V8 系ツールと致命的に相性が悪い。数万ファイルを舐める `git` / `tsgo` / `oxlint` / `vitest` を 0ms オーバーヘッドで回すには、カーネル VFS とページキャッシュが素通しになる `bwrap` bind マウントが圧倒的に優れる。
- **低レベル OCI ランタイム直接駆動（`containers/crun` / `youki`）[× 不採用]**：
  - Docker デーモンや巨大イメージ無しでホストディレクトリを bind するアイデア自体も詳細検討したが、`crun run --bundle` を直接叩く場合、① 毎回ディスク上に `bundle/rootfs/{usr,bin,lib,etc,proc,dev,...}` のマウントポイント群と Ubuntu usr-merge 用 symlink・250 行超の `config.json`（`/dev` デバイスノード定義・非 root 同一 UID マッピング・600 行の OCI seccomp JSON）を生成・削除する必要があり、② `/run/user/<uid>/crun/<id>` にコンテナ状態が残るため異常終了時の `crun delete -f` 回収コードが要り、③ `bwrap --die-with-parent`（親プロセス死亡時のカーネル即 `SIGKILL`）ほど単純ではない。`systemd-run` + `bwrap` ならディスク上の一時 bundle ゼロ・ステートレス 1 プロセス起動で同等の隔離が 1/5 のコード量で完結する。

### 4.2 AI エージェント特化・microVM 系 OSS 群と GCP `e2` → `n2` 変更要否のフラット評価
- **`BoxLite` (`@boxlite-ai/boxlite@0.17.1`) / `microsandbox` (`0.8.5`) / `Trail of Bits coop` / `OpenSandbox` / `Daytona` [すべて × 不採用]**：
  - `Daytona` は既に GitHub リポジトリがアーカイブ済（`archived: true`）。`OpenSandbox` は Python FastAPI + Go `execd` + Docker/K8s 前提のクラウド基盤。
  - 最も軽量な組み込み型 microVM である `BoxLite` や `microsandbox`（`libkrun` ベース）のために **GCP 東京 VM を現行 `e2-standard-4` から `/dev/kvm` 対応の `n2-standard-4`（`--enable-nested-virtualization`）へ変更する価値があるか** をフラットに試算した結果、**「変えるべきではない」** と結論づける：
    1. **L2 ネスト KVM と `virtiofs` の I/O 性能劣化**：月額が約 30% 上がるだけでなく、GCP N2 上の KVM は L2 ネスト仮想化となり、`virtiofs` 越しの `node_modules`（数万小ファイル）メタデータ走査で VMEXIT と FUSE 往復税が重なり、`ext4` 同一カーネル `--ro-bind`（0ms・ホストページキャッシュ 100% 共有）より明確に遅くなる。
    2. **4 社公式サブスク CLI の OCI イメージ保守と規約衝突**：microVM はゲスト専用 rootfs（OCI イメージ）を起動するため、頻繁に更新される `claude` / `codex` / `agy` / `devin` ＋ `vp` ツールチェーンのイメージ再ビルド運用が発生し、さらに使い捨て VM への `auth.json` コピーは OpenAI 利用規約違反リスクを招く。
    3. **脅威モデルとの適合性**：`fcktory` は外部第三者の PR で発火しない単一オーナー（OWNER 専用）工場であり、守るべき脅威は「プロンプトインジェクションによる秘密鍵・他社トークンの読取と外部送信」「暴走プロセス・OOM・フォークボム」である。これに対しては `2 UID + systemd cgroup v2 + 空 tmpfs ルート bwrap + seccomp + ドメイン許可プロキシ` でカーネルレベルで完全に封じ込められる（万一将来ハードウェア隔離が必要な特殊ジョブが出た場合のみ、`tech-stack.md` §⑥ の通り `Fly Sprites 2` へリモート委譲する `Layer` を挿せばよい）。

---

## 5. `fcktory` 最終確定サンドボックスアーキテクチャ（最もシンプルで堅牢な実装仕様）

### 5.1 依存パッケージと必須 OS バイナリ
- **`packages/core/package.json` の追加 `dependencies`**：**0 個**（確定済みの 5 パッケージ `effect`, `@effect/platform-node`, `@effect/sql-sqlite-node`, `@typeonce/effect-machine`, `@agentclientprotocol/sdk` のみ）。
- **Linux 必須 OS パッケージ（Ubuntu 24.04 LTS 標準 `apt` のみ・野良ビルドゼロ）**：
  - `systemd`（OS 標準。`fck-worker` に `sudo loginctl enable-linger fck-worker` を 1 回設定し、`systemd-run --user` で非特権 cgroup v2 制御を有効化）
  - `bubblewrap`（`apt install bubblewrap`、0.8.0+、Ubuntu 公式 AppArmor `/etc/apparmor.d/bwrap` 付き）
  - `socat`（`apt install socat`、AI Box 内での `127.0.0.1:3128` → `/run/fck/broker.sock` 中継にのみ使用、RSS ~1.5MB）
- **macOS 必須バイナリ**：
  - Mode A（VM ゼロ）：macOS 標準 `/usr/bin/sandbox-exec` のみ（追加インストールゼロ）。
  - Mode B（本番同等）：`brew install lima`（`vmType: vz`, Ubuntu 24.04 ARM64 VM 1 台、その中で上記 Linux 構成をそのまま稼働）。

### 5.2 Effect v4（`@effect/platform-node`）での `SandboxDriver` 実装設計（全体 ~280 行）

```mermaid
flowchart LR
  subgraph Host["fck-worker (Node.js 26 + @effect/platform-node)"]
    Broker["Effect BoxBrokerServer (node:http on per-box Unix Socket 0600)\n1) CONNECT host:443 -> DomainAllowlist + ResolvedAddressGuard\n2) POST /mcp/<capToken> -> McpServer.registerToolSource\n3) Plain HTTP GET/POST -> 403 Deny"]
    Bpf["Pure-TS Seccomp BPF Generator (~160B Uint8Array)\nDeny: AF_VSOCK, io_uring_*, request_key, keyctl, ptrace, process_vm_*, x32"]
  end

  subgraph SystemdScope["systemd-run --user --wait --collect --pipe\nMemoryMax / MemorySwapMax=0 / CPUQuota / TasksMax / KillMode=control-group"]
    subgraph BwrapAIBox["AI Box: bwrap --unshare-all --disable-userns --die-with-parent --seccomp 3"]
      Relay["socat 127.0.0.1:3128 -> /run/fck/broker.sock"]
      CLI["claude / codex / agy / devin\nHOME=/home/fck-worker (対象1ベンダー永続HOMEのみ bind)\nHTTPS_PROXY=http://127.0.0.1:3128 NO_PROXY=127.0.0.1"]
      CLI --> Relay
    end
  end

  Relay <-->|"単一 Unix Socket bind"| Broker
  Bpf -->|"FD 3"| BwrapAIBox
```

#### ① Linux `LinuxBwrapDriver` の具体的マウント＆起動引数（完全ホワイトリスト）
1. **`systemd-run` 外殻（リソース制限＆`setsid` 脱走プロセスの 100% 回収）**：
   ```text
   systemd-run --user --quiet --wait --collect --pipe \
     --unit="fck-box-${boxId}" \
     -p MemoryMax=${memBytes} -p MemorySwapMax=0 \
     -p CPUQuota=${cpuPct}% -p TasksMax=${maxPids} \
     -p RuntimeMaxSec=${timeoutSec} -p OOMPolicy=kill -p KillMode=control-group \
     -- bwrap ...
   ```
   Effect の `Scope` 終了（中断・タイムアウト）時は `systemctl --user kill --signal=SIGKILL fck-box-${boxId}.service`（および `--die-with-parent`）で cgroup 内全孫プロセスを確実に刈り取る。
2. **`bwrap` 内殻（空 `tmpfs` ルートからの純粋ホワイトリスト・ホスト一時ファイル生成ゼロ）**：
   - `--unshare-all --disable-userns --new-session --die-with-parent --cap-drop ALL --seccomp 3 --clearenv`
   - 空ルート上に最小 OS ランタイムのみ RO マウント：`--ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/sbin /sbin --symlink usr/lib /lib --ro-bind-try /lib64 /lib64 --ro-bind /etc/resolv.conf /etc/resolv.conf --ro-bind /etc/ssl /etc/ssl --ro-bind-try /etc/ca-certificates /etc/ca-certificates --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group --ro-bind /etc/hosts /etc/hosts --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run --tmpfs /home/fck-worker`
   - ツールチェイン RO マウント：`--ro-bind <vp-and-cli-bin-dir> ...`
   - 作業木＆0ms `node_modules` 共有：`--bind <worktree> /work`、`--ro-bind <depsStore>/node_modules /work/node_modules`、`--tmpfs /work/node_modules/.cache`（`.git` はそもそも bare ストア分離で作業木に置かないか、置く場合も既存 `.git/hooks` に `--ro-bind` を被せるだけでホスト側に新規ゴーストファイルを一切作らない）。
   - **AI Box と Tool Box の差分**：
     - **AI Box**：`--bind /var/lib/fcktory/homes/${vendor} /home/fck-worker`（他 3 ベンダーの HOME と `fck-control` の秘密鍵・SQLite は物理的に未マウントで不可視）＋ `--ro-bind ${boxBrokerSock} /run/fck/broker.sock` ＋ Box 内で `socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr,backlog=1024 UNIX-CONNECT:/run/fck/broker.sock` を起動して CLI を `exec`。
     - **Tool Box（`ToolRunner`）**：HOME は空 `--tmpfs /home/fck-worker` のまま、Unix ソケット bind ゼロ、`socat` ゼロ。`bwrap` が自動構成した独立 `127.0.0.1` ループバック上で複数 Run が同時に `:3124` E2E サーバーを衝突ゼロ・外部漏洩ゼロで高速実行する。
3. **純 TypeScript 製 160 バイト `seccomp` BPF（`srt` と `codex` の良いとこ取り）**：
   - `DataView` で `struct sock_filter` 配列を生成し `stdio[3]`（FD 3）で `bwrap --seccomp 3` に渡す。遮断対象：**非ネイティブ `AUDIT_ARCH` / `x32` bit (`>= 0x40000000`)、`socket(AF_VSOCK)`、`io_uring_setup` / `io_uring_enter` / `io_uring_register`、`request_key` / `add_key` / `keyctl`、`ptrace` / `process_vm_readv` / `process_vm_writev`**。（`AF_UNIX` は遮断しないため Box 内のテスト用 Unix ソケットは 100% 正常動作する）。

#### ② Effect ネイティブ `BoxBrokerServer`（`CONNECT` ドメイン許可プロキシ ＋ MCP 同居）
- **Box ごとに専用の Unix ソケット（Mac Mode A では `127.0.0.1` エフェメラルポート＋ランダム `Proxy-Authorization` トークン）を `Effect.acquireRelease` で開閉**する。これにより `srt` のようなグローバルシングルトン競合が原理的に発生せず、複数ベンダー Box の並列起動が完全に型安全・Scope 安全になる。
- `CONNECT host:port` 受信時：
  1. **`port === 443` 以外は即 `403` 拒否**（非 HTTPS 任意 TCP トンネル持ち出しを封鎖）。
  2. 当該 Box に割り当てられた 1 ベンダーの API ドメイン群（例：`api.anthropic.com`, `claude.ai` 等）に完全一致／サブドメイン一致しないホストは即 `403` 拒否。
  3. **`ResolvedAddressGuard`（`srt` から設計借用、`node:net.BlockList` 使用）**：`dns.lookup(host, { all: true })` を 1 回実行し、ループバック・`0.0.0.0/8`・リンクローカル `169.254.0.0/16`・RFC1918 プライベート網・クラウド IMDS（`fd20:ce::254` 等）・ホスト NIC IP・埋め込み IPv4 をすべて除外した検証済み IP をそのまま `net.connect` に渡す。

#### ③ macOS `MacSeatbeltDriver`（Mode A：VM ゼロ開発モード）の確定仕様
- **`canonicalizeWithMissingTail(targetPath)`（20 行）を全パスに強制適用**：パスが存在しない場合でも、存在する最深の親ディレクトリまで遡って `fs.realpathSync.native()` を実行してから残りの未作成セグメントを結合する。これにより今回 `srt@0.0.83` で実証した `/tmp` → `/private/tmp` 未作成パス fail-open バイパスを 100% 根絶する。
- **Codex 由来 `(deny default)` 完全ホワイトリスト SBPL ＋ `sandbox-exec -D` パラメータ注入**：
  - OS システム領域・`/Library/Developer/CommandLineTools`・`/opt/homebrew`（または `vp` ツールチェイン）・対象作業木・Box 専用 `HOME`/`TMPDIR` のみを `-D` パラメータで許可し、`/Users/<user>` の他領域および `~/Library/Keychains` はデフォルト全面不可視とする。
  - **Keychain XPC 制御**：`ToolRunner` および Keychain 不要の CLI Box では `com.apple.securityd.xpc` と `com.apple.SecurityServer` を許可しない（`claude` も `claude setup-token` による Box 専用環境変数／分離 `CLAUDE_CONFIG_DIR` 運用を標準とすることで、Mac ネイティブモードでも Keychain 非依存に統一できる）。
  - ネットワークは `ToolRunner` が `(allow network* (local ip "localhost:*"))` 相当のローカルバインド限定または完全遮断、AI Box が `(allow network-outbound (remote ip "localhost:<proxyPort>"))`（必ず `remote ip` を使い `local ip` ワイルドカード抜け穴を踏まない）のみを許可する。

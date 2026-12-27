# fcktory 最終深掘り調査レポート（Round 6 / Gemini 4 Neon）：サンドボックス・プロセス隔離における最適 OSS の徹底探索と実コード検証

- **調査日**：2026-12-18
- **検証担当**：Gemini 4 Neon（完全独立検証・過去リサーチ非閲覧）
- **検証方法**：`npm pack @anthropic-ai/sandbox-runtime@0.0.83` の実ソースコード精読、`npm view nono-ts` / `@openai/codex` 実測、手元 macOS 27.2.1 での `/usr/bin/sandbox-exec` 実機検証、各種 Linux 隔離・OCI・microVM 系 OSS の一次情報調査

---

## 0. エグゼクティブ・サマリー（結論）

1. **本番 `dependencies` としてそのまま採用すべきサンドボックス OSS は存在しない（ゼロ追加・既存の最小 5 依存を維持すべき）**。
2. とくに暫定メモで候補に挙がっていた **`@anthropic-ai/sandbox-runtime@0.0.83`** は、配布実コード（9,200 行超・展開 12 MB）を直接精読した結果、**「グローバルシングルトン設計（`process.cwd()` 直結・`SIGINT/SIGTERM` 横取り）」「`--ro-bind / /` 始点のブラックリスト上書き型（約 1,500 行の複雑なマウント体操・ホスト側ゴーストファイル生成・毎コマンド `rg` 走査）」「cgroup v2 / 2 UID 不在」「Windows バイナリ 7.5 MB ＋ `zod`/`node-forge`/`commander` 等の過剰依存」** が判明し、**`fcktory` 本番依存への導入は明確に「× 不採用」** と判定する。
3. 一方で、Anthropic（`sandbox-runtime`）と OpenAI（`openai/codex`）の 2 社が独立に **「Linux ＝ `bwrap` + `seccomp` + ドメイン許可プロキシ、macOS ＝ `Seatbelt (sandbox-exec)` + ドメイン許可プロキシ」** へ完全収束している事実、および `sandbox-runtime` 実コードから発掘した **4 つの高品質なセキュリティ設計パターン（1 回解決 DNS Rebinding / GCP メタデータ防御、ホスト名正規化 CONNECT プロキシ、`AF_VSOCK`/`io_uring`/ネスト userns 遮断、Seatbelt 両綴り・親ディレクトリ移動禁止）** は **「○ 設計借用」** として極めて価値が高い。
4. **`fcktory` の最終確定構成**：
   - **Linux（東京 GCP `e2-standard-4` 維持 ／ Mac 上 Lima `vz`・OrbStack Ubuntu ARM64 VM 共通）**：`2 UID` ＋ **`systemd`（cgroup v2 リソース上限・`KillMode=control-group`）** ＋ **空 `tmpfs` ルート `bwrap --unshare-all --disable-userns`（Ubuntu 24.04 標準 `0.9.0+`）** ＋ **Pure TS 約 80 行・約 240B の静的 cBPF を渡す `bwrap --seccomp <fd>`（`AF_VSOCK`・`io_uring_*`・`ptrace` 等遮断）** ＋ **Effect ネイティブ Unix ソケット直接 `listen` 型 HTTP CONNECT プロキシ（Box 内 `socat` 1 本のみ）** ＋ 標準 `ext4`（必要時のみ `bwrap --overlay-src --tmp-overlay`）。
   - **Mac 単独（VM ゼロ軽量モード）**：`/usr/bin/sandbox-exec`（macOS 27.2.1 実機動作確認済）＋ `srt` の罠対策を取り込んだ Effect ネイティブ SBPL 生成 ＋ セッション 128bit 認証付き `127.0.0.1` HTTP CONNECT プロキシ。
   - **GCP `e2-standard-4` → `n2-standard-4`（`/dev/kvm`）移行は不要**：コスト差（+$20〜$55/月）以上に、4 公式 CLI 入りゲスト rootfs イメージ保守と `virtiofs` I/O 税のデメリットが大きい。

---

## 1. 最重要検証：`@anthropic-ai/sandbox-runtime@0.0.83`（`srt`）実ソースコード徹底診断

`/tmp/fck-r6-neon/srt` にて `npm pack @anthropic-ai/sandbox-runtime` を取得・展開し、実コード全文（`package.json`, `dist/index.d.ts`, `dist/sandbox/sandbox-config.d.ts`, `dist/sandbox/sandbox-manager.js`, `dist/sandbox/linux-sandbox-utils.js`, `dist/sandbox/macos-sandbox-utils.js`, `dist/sandbox/http-proxy.js`, `dist/sandbox/socks-proxy.js`, `dist/sandbox/mux-proxy.js`, `dist/sandbox/resolved-address-guard.js`, `dist/sandbox/generate-seccomp-filter.js`, `dist/sandbox/sandbox-utils.js`, `dist/utils/real-path.js`, `vendor/seccomp/build.ts`, `README.md`）を直接精読した。

### 1-1. パッケージ実測メタデータと依存の重さ
- **バージョン / 更新日 / ライセンス**：`0.0.83`（2026-11-13 更新、0.0.x 実験版）／ `Apache-2.0`
- **展開サイズ**：**12 MB**
  - `vendor/srt-win/{x64,arm64}/srt-win.exe`：**7.5 MB**（Windows ACL/WFP バイナリ。`fcktory` に完全不要）
  - `vendor/seccomp/{x64,arm64}/apply-seccomp`：**1.3 MB**（静的リンク C バイナリ）
  - `vendor/java-proxy-agent/srt-proxy-agent.jar`：16 KB（JVM 用 `-javaagent`）
  - `dist/sandbox/`：JS 合計 9,200 行超（`linux-sandbox-utils.js` 3,146 行、`sandbox-manager.js` 3,014 行、`macos-sandbox-utils.js` 1,276 行、`http-proxy.js` 936 行 等）
- **本番 `dependencies`**：
  - `zod: ^3.25.0`（`fcktory` の `effect/schema` 統一に逆行）
  - `commander: ^12.1.0`（`fcktory` の `effect/cli` と重複）
  - `node-forge: ^1.4.0`（純 JS の X.509/TLS MITM CA 生成用。`fcktory` は公式 CLI への TLS MITM 禁止のため完全不要）
  - `@pondwader/socks5-server: ^1.0.10`（SSH/SOCKS5 用。`fcktory` の AI Box は HTTPS API のみで不要）

### 1-2. 検証観点ごとの実コード診断結果

#### ① Linux `bwrap` マウント構成：ブラックリスト上書き型であり、2 UID・並列サーバーと非整合
- **`--ro-bind / /` 始点のブラックリスト型**（`linux-sandbox-utils.js:1964-1966`）：
  ```js
  if (writeConfig) {
      args.push('--ro-bind', '/', '/');
  ```
  最初にホストのルート `/` 全体を RO マウントし、その上に `allowWrite` の `--bind` を載せ、さらに `denyRead`（ディレクトリは `--tmpfs`、ファイルは `--ro-bind /dev/null`）を被せ、`pushReadDenyDirMounts`（1600-1673 行）で `tmpfs` が消した `allowWrite`/`allowRead` を再バインドし、さらに `denyWriteArgs`（2687-2746 行）を後出し適用し、`denyWrite` が再露出させた `denyRead` を再び `--tmpfs` / `--ro-bind /dev/null` で潰す（2757-2784 行）という、**約 1,500 行にわたる極めて複雑な順序依存マウント体操**を行っている。
- `denyRead: ['/']` を指定した場合も、空 `tmpfs` ルートではなく `fs.readdirSync('/')` で直下エントリを列挙して個別に `--tmpfs` を貼る後付け処理（1889-1919 行）である。
- **ホスト側ファイルシステム汚染（ゴーストマウントポイント）**：存在しない `denyWrite` パスを塞ぐため、`bwrap` がホスト側に空ファイル／空ディレクトリを実体作成し、終了後に `cleanupBwrapMountPoints()`（919-986 行）で消す設計。`README.md:1182` 自身が「`SIGKILL` や OOM で異常終了するとホストにゴミが残り、ロックファイル等の誤動作を招く」と明記している。
- **毎コマンド `ripgrep` 走査と `process.cwd()` 直結**：`linuxGetMandatoryDenyPaths()`（401-504 行）が `process.cwd()` に対して毎ラップ `rg` を起動する。複数ワークツリーを並列稼働する `fcktory` では `process.cwd()` 共有自体が破綻要因。
- **プロセスグローバルシングルトン**：`sandbox-manager.js:37-71` が全状態（`config`, `httpProxyServer`, `managerContext`, `activeSandboxCount`, `bwrapMountPoints`）をモジュール変数で保持し、さらに `process.once('SIGINT'/'SIGTERM', cleanupHandler)` を勝手に登録する（294-295 行）。並列コマンド別許可リスト `registerCommandNetworkLists(commandId, ...)` も、`sandbox-manager.d.ts:207-208` に ***"this is attribution, not a boundary between concurrent commands of one session"*** とセキュリティ境界でない旨が明記されている。
- **cgroup v2・リソース制限・2 UID 非対応**：`bwrap --new-session --die-with-parent --unshare-pid --unshare-user` のみ。`MemoryMax` / `CPUQuota` / `TasksMax` や UID 切替は一切ない。

#### ② 通信制限（HTTP CONNECT + SOCKS5 + `socat` + `seccomp` BPF）の品質と抜け穴
- **構造の過剰さ**：ホスト側 `socat`（`UNIX-LISTEN` → `TCP:localhost:<port>`、`1204-1248 行`）＋ Box 内 `socat` 2 本（`TCP6-LISTEN:3128/1080` → `UNIX-CONNECT`、`1457-1463 行`）＋ `RELAYS_LISTEN`（`/proc/net/sockstat` をシェルで busy-poll、`1421-1437 行`）＋ `apply-seccomp`（ネスト `user+PID+mount` 名前空間を作って `PR_SET_DUMPABLE=0` の PID 1 になり `socket(AF_UNIX)`・`socket(AF_VSOCK)`・`io_uring_*`・ネスト `unshare` を遮断、`README.md:1258-1268`）。
  - `fcktory` にとっての無駄：① ホスト側 Effect HTTP サーバーは最初から Unix ソケットに直接 `listen` できるためホスト側 `socat` は不要、② SOCKS5 も不要、③ 空 `tmpfs` ルートではホストの `/var/run/docker.sock` 等の Unix ソケットがそもそも見えないため、ネスト userns を作る `apply-seccomp` バイナリも不要（`bwrap --disable-userns` ＋ `bwrap --seccomp <fd>` で完全に代替でき、Ubuntu 24.04 AppArmor との摩擦も減る）。
- **一方で、プロキシの防御実装は極めて高品質（必ず設計借用すべき）**：
  1. **`resolved-address-guard.js`（220 行）**：`dns.lookup(..., { all: true })` で 1 回だけ解決し、loopback・`0.0.0.0/8`・link-local（`169.254.0.0/16`, `fe80::/10`）・multicast・broadcast・**クラウドメタデータ IP（GCP IPv6 `fd20:ce::254` を含む 9 種）**・自ホスト全 NIC IP（`os.networkInterfaces()`）・IPv4-embedded IPv6（NAT64/6to4/mapped）を除外し、**検証済み IP へそのまま接続して DNS Rebinding TOCTOU を完全排除**。
  2. **`http-proxy.js`**：`canonicalizeHost()`（末尾ドット除去・IP 正規化）後の綴りで許可判定＆上流転送を一貫させ、URL パーサ差異によるバイパスを防止。`socket.allowHalfOpen = true`（517 行）でハーフクローズ通信を壊さない設計、セッション単位 `Proxy-Authorization` トークン（`407`）による他ローカルプロセスからの不正利用防止。
  3. **見逃しやすい 3 大カーネル抜け穴の明示**：
     - **`AF_VSOCK`**：VM（GCP / Lima / OrbStack）上では `--unshare-net` でも `AF_VSOCK` がホストへ抜ける可能性がある（`linux-sandbox-utils.js:2824`）。
     - **`io_uring_*`**：Linux 5.19+ の `IORING_OP_SOCKET` が `socket()` seccomp ルールを迂回する（`README.md:1268`）。
     - **ネスト `userns`**：`bwrap` 内で子が新たな user namespace を作ると、`--ro-bind` のマウントツリーを丸ごとデタッチできてしまう（`linux-sandbox-utils.js:1323-1331`）。→ `bwrap --disable-userns`（0.8.0+）で遮断。

#### ③ macOS Seatbelt プロファイル生成（`macos-sandbox-utils.js` + `real-path.js`）の品質
- 非常に成熟しており、**実機テストで確認した macOS 固有トラップを網羅**している：
  - **シンボリックリンク実測確認**：手元 macOS 27.2.1（Build 26B131）で `/usr/bin/sandbox-exec` が警告なしで動作することを確認。同時に `(deny file-read* (subpath "/tmp/fck-r6-neon"))` は **`ls /tmp/fck-r6-neon` が素通り（exit 0）** し、`realpath` 後の `/private/tmp/fck-r6-neon` で初めて `Operation not permitted`（exit 1）になることを再現確認した。
  - `real-path.js`（`realPathOf`）による `fs.realpathSync.native` ＋ バックスラッシュ／U+FFFD 対策、および `inBothSpellings()`（`macos-sandbox-utils.js:199-222`）による raw/canonical 両綴りルール出力。
  - `generateMoveBlockingRules()`（585-609 行）＋ `generateReadDenyUnlinkRules()`（365-415 行）：保護対象だけでなく **親ディレクトリすべての `file-write-unlink` / `file-write-create` を禁止** し、`mv protected tmp && cat tmp` 迂回を防止。
  - `(allow file-read-metadata (vnode-type DIRECTORY))`（666-668 行）：`/Users/me` 等の親を read 禁止しても `realpath()` がトラバースできるようメタデータのみ許可。
  - `mach-lookup` はワイルドカードを使わず必要最小限（`com.apple.SecurityServer`, `com.apple.securityd.xpc` 等）のみ許可。Go 製 CLI の TLS 検証が必要な時だけ `com.apple.trustd.agent` を検討（`enableWeakerNetworkIsolation` の注意書きあり）。
  - Dual-stack IPv6 問題：`::ffff:127.0.0.1` が Seatbelt の `(remote ip "localhost:PORT")` に一致しない罠（`933-950 行`）。
  - SBPL 文字列リテラル 1025 バイト上限（`451-455 行`）。

#### ④ `@anthropic-ai/sandbox-runtime` 総合判定
- **npm 本番依存としての採用：× 不採用**
- **設計・実装パターンの借用：◎（最重要リファレンス）**

---

## 2. その他すべての OSS 候補の横断比較・一次検証

### 2-1. `openai/codex` サンドボックス機構（`codex-rs` / Apache-2.0）
- **実態**：`codex-rs/linux-sandbox`・`seatbelt`・`network-proxy` に分離。注目すべき 2025〜2026 年の変遷として、**初期に採用した Linux Landlock 単独方式は Unix ソケット隔離等の限界から事実上レガシー化され、本番デフォルトは `bubblewrap`（`--unshare-user --unshare-pid --unshare-net`）＋ `seccomp`（`PR_SET_NO_NEW_PRIVS`）＋ `network-proxy`（HTTP CONNECT/SOCKS5）へ移行**した。macOS は Seatbelt（`seatbelt_base_policy.sbpl`）。
- **評価（○ 設計参照のみ / × 単体採用不可）**：`codex-linux-sandbox` は Codex 内部ポリシー型・`arg0` ディスパッチに密結合しており cgroup v2 管理も持たないため単体流用は不可。ただし、**Anthropic と OpenAI の両トップ AI 企業が独立に「Linux ＝ `bwrap` + `seccomp` + ドメインプロキシ、macOS ＝ `Seatbelt` + プロキシ」に完全収束した**ことは極めて強い裏付けである。

### 2-2. Linux ネイティブ隔離・コンテナランタイム系 OSS

| OSS | 技術構成・ライセンス | 強み | `fcktory` 視点の致命的弱点・不採用根拠 | 判定 |
|---|---|---|---|---|
| **`hakoniwa`** (`souk4711/hakoniwa`) | Rust 製 CLI/lib。namespaces + `pivot_root` + Landlock + seccomp + cgroups v2/systemd + `pasta`。<br>CLI: **GPL-3.0** / lib: LGPL-3.0-linking-exception | 1 バイナリで全隔離プリミティブを統合。設計思想は非常に綺麗 | ① Ubuntu 公式 `apt` 未収録（バイナリ/Cargo 手動管理）、② 個人メンテナ依存でカーネル追従・CVE 保証が `bwrap`+`systemd` に劣る、③ ネットワークは L3/L4 の `pasta` でありドメイン許可 HTTP プロキシは別途必須 | **× 不採用** |
| **`google/nsjail`** | C++ 製。namespaces + cgroup v2 + Kafel `seccomp-bpf` + rlimits。Apache-2.0 | Kafel による宣言的 seccomp、CTF/競技ジャッジでの豊富な実績 | ① Ubuntu 公式 `apt` 非収録（`libprotobuf`/`bison`/`flex`/`libnl` からのソースビルド必須）、② cgroup v2 運用に root/手動委譲が煩雑、③ `--tmp-overlay` 等のモダン rootless 開発ワークフロー補助に欠ける | **× 不採用** |
| **`zouuup/landrun`** | Go 製 Landlock LSM ラッパー。MIT | ゼロオーバーヘッド、単一バイナリ、シンプル | Landlock 単体ではマウント名前空間・PID 隔離（孫回収）・独立 `127.0.0.1` ネットワーク名前空間・cgroup メモリ上限を提供しないため **主軸不可**。ただし `bwrap --bind` に `noexec` が無い点の多層防御補助（作業木実行禁止）としては利用可能 | **○ 補助部品のみ可（主軸は ×）** |
| **`nolabs-ai/nono`**（旧 `always-further/nono` / **`nono-ts`**） | Rust 製 Landlock + Seatbelt + `nono-proxy` + opt-in 名前空間。Apache-2.0 | 2025〜2026 年最注目の AI エージェント特化軽量サンドボックス（`nono-proxy` にメタデータ防御あり） | 実測確認：`npm view nono-ts` で最新 `0.3.0` の **`dependencies` にドキュメント生成ツール `mintlify: ^4.2.345` が混入**しており本番品質未達。また Landlock 主体のため Tool Box の独立 `127.0.0.1` 並列 E2E・cgroup v2 制限が主設計ではなく、ループバック穴開け粒度にも既知制約あり | **× 不採用** |
| **`agent-safehouse`** (`eugene1g/agent-safehouse`) | macOS `sandbox-exec` ラッパー（Bash スクリプト） | `(deny default)` 思想の分かりやすい Seatbelt 参照実装 | macOS 専用・Bash 製・ドメイン許可プロキシ無し | **○ 設計参照のみ** |
| **`Syd` / `sydbox`** | Rust 製 `seccomp-unotify` + Landlock アプリケーションカーネル。**GPL-3.0** | パス単位の厳格な TOCTOU 防御・仮想化 | `seccomp-unotify` は毎 syscall でユーザ空間へコンテキストスイッチするため、`git`/`tsc`/`oxlint` の数万ファイル I/O で顕著な性能劣化。GPL-3.0 かつ運用複雑 | **× 不採用** |
| **eBPF LSM（`agent-lock` 等）** | カーネル `lsm/file_open` eBPF フック | コンテナレスで透過的にファイル開閉を遮断 | `CAP_BPF` + `CAP_SYS_ADMIN`（root 特権）およびカーネル `lsm=...,bpf` 設定が必須で非特権 2 UID 原則に反する。独立 `127.0.0.1` や cgroup 回収も別途必要 | **× 不採用** |
| **デーモンレス `crun` / `youki`**（OCI `config.json` 直叩き） | C / Rust 製低レベル OCI ランタイム。Ubuntu `apt` 収録（`crun 1.14.1` on 24.04 / `1.21` on 26.04） | 1 バイナリで namespaces + `noexec` bind + `linux.resources` (`--systemd-cgroup`) + 宣言的 JSON `linux.seccomp` + rlimits を全統合、起動も高速（~15-30ms） | **ホスト直接 bind（イメージ無し）での 4 つの実務的罠**：① `bundle/rootfs/` に全マウント先の空ディレクトリ作成＋`--root` 状態 dir 管理＆クラッシュ時ゴミ回収が必須、② **新 netns で `lo`（`127.0.0.1`）が自動で UP にならない**（`bwrap --unshare-net` は自動 UP）、③ **rootless でコンテナ内が `uid=0` マッピングになり、Claude Code 等の root 拒否ガードと衝突**（非 0 マッピングは `/etc/subuid` 含め煩雑）、④ `bwrap` の `--tmp-overlay` ほど手軽でない | **× 不採用（次点）** |
| **`gVisor` (`runsc --platform=systrap` rootless)** | Go 製ユーザ空間カーネル（Sentry + Gofer/Directfs）。Apache-2.0 | カーネル攻撃面を劇的に削減（KVM 不要） | `Directfs` + Rootfs Overlay 最適化後でも大量小ファイル I/O・コンパイルで **10〜30%+ のオーバーヘッド**。OCI バンドル構築コストも高く、自前リポ高速反復の `fcktory` には過剰 | **× 不採用** |

### 2-3. AI エージェント特化サンドボックス / microVM 系 OSS ＆ GCP E2 vs N2 評価

| OSS | 隔離方式 | KVM 必須性 | `fcktory` 不採用根拠 | 判定 |
|---|---|---|---|---|
| **`Trail of Bits coop`** | Linux: Firecracker microVM / macOS: Lima (`vz`) | **Linux で `/dev/kvm` 必須** | GCP E2 不可。4 公式 CLI 入りゲストイメージ管理＋共有 FS の I/O 税が発生 | **× 不採用** |
| **`microsandbox`** | `libkrun` 埋込 microVM（TS/Rust SDK） | **Linux で `/dev/kvm` 必須** | 同上。OCI イメージ前提でホスト直結の RO `node_modules` 0ms 共有が崩れる | **× 不採用** |
| **`BoxLite`** | 埋込 Rust/Python microVM（"SQLite for VMs"） | **Linux で `/dev/kvm` 必須** | 同上。OCI イメージ管理必須＋Node/Effect ネイティブではない | **× 不採用** |
| **`OpenSandbox`** (`open-sandbox.ai`) | Docker / Kubernetes ベースの統合 Sandbox 基盤 | ランタイム依存（Docker/K8s 前提） | マルチテナント基盤向け。単一 VM 個人工場にはデーモン・イメージ保守が過剰 | **× 不採用** |
| **`Daytona`** | Docker/OCI ウォームプール + オプション KVM/Kata（AGPL 等） | 構成依存（Docker/K8s 前提） | セルフホスト基盤が重厚（Go + Next.js + コンテナプール管理）。個人工場に過剰 | **× 不採用** |

#### GCP `e2-standard-4` vs `n2-standard-4`（`/dev/kvm` ネスト仮想化）のフラット比較
- **東京リージョン（`asia-northeast1`）料金差**：`e2-standard-4`（4 vCPU / 16 GB、ネスト仮想化 **非対応**）は約 **$126/月**、`n2-standard-4`（`--enable-nested-virtualization` **対応**）は約 **$145〜$180/月**（+$20〜$55/月）。
- **結論：`n2` へ変更して microVM 化する価値はない**。月額差自体は小さく見えるが、真のコストは料金ではなく **① 毎週更新される 4 公式 CLI + Node 26 + `vp` + 各種検証ツールを microVM ゲスト rootfs イメージへ焼き直し続ける運用負担** と **② ゲスト越しの `virtiofs` / ブロック共有による `git`/`tsc`/`oxlint` 数万ファイル I/O 劣化** である。`fcktory` は「第三者の敵対的コードを実行するマルチテナント SaaS」ではなく「本人リポで公式 CLI と決定論ツールを回す個人工場」であり、現行 `e2-standard-4` のまま `systemd + bwrap` で進める方が圧倒的に速く・軽く・壊れにくい（将来どうしても microVM 隔離が欲しいタスクだけ `ToolRunner` Layer で Fly Sprites 2 へ外注する方が合理的）。

---

## 3. `fcktory` 最終確定アーキテクチャ（Linux ＆ Mac）

### 3-1. 依存パッケージと外部バイナリ方針
- **新規 npm 依存：0 個**（`effect@4.2.1` + `@effect/platform-node@4.2.1` + Node 26 標準 `node:http`/`node:net`/`node:dns` のみ。既存の最小 5 依存を死守）。
- **Linux 外部バイナリ（すべて Ubuntu 24.04/26.04 公式 `apt` 標準）**：
  - `systemd`（OS 標準）
  - `bubblewrap`（`bwrap >= 0.9.0`：`--unshare-all`, `--disable-userns`, `--seccomp`, `--overlay-src`/`--tmp-overlay` 全対応）
  - `socat`（`1.8.0+`：AI Box 内でのみ TCP `127.0.0.1:3128` → プロキシ Unix ソケット転送に 1 本起動。ホスト側 `socat` は不要）
  - （任意・多層防御）`landrun`（MIT・Go 単一バイナリ。AI Box 作業木の `noexec` をカーネル強制したくなった時だけ追加）
- **macOS 外部バイナリ**：
  - Mode A（VM ゼロ）：`/usr/bin/sandbox-exec`（OS 標準）
  - Mode B（本番同等）：`Lima (vz)` または既存 `OrbStack` 上の通常 Ubuntu ARM64 VM（`fcktory` 追加コード 0 行）

### 3-2. Linux 確定構成（`LinuxBwrapDriver`）— 今回発見した 2 つの実装トラップの完全解決を含む

```text
fck-control (UID A: SQLite正本 / bare Git / GitHub App秘密鍵)
  │
  ├─ Effect HTTP CONNECT Egress Proxy (Unix Socket 直接 listen, Run/Box ごとに独立インスタンス)
  │   ├─ ホスト名正規化 (lowercase / 末尾ドット除去 / IP正規化) → 当該1ベンダー許可ドメイン照合
  │   ├─ ResolvedAddressGuard (dns.lookup 1回のみ解決 → loopback/0.0.0.0/8/link-local/
  │   │                        GCP 169.254.169.254 & fd20:ce::254 / 自ホスト全NIC / IPv4-embedded IPv6 全拒否)
  │   └─ 検証済み IP へ直接 net.connect + socket.allowHalfOpen = true (TLS MITM 一切なし)
  │
  └─ fck-worker (UID B) 配下で systemd transient scope/service 起動
      ├─ systemd 責務：MemoryMax / CPUQuota / TasksMax / RuntimeMaxSec / KillMode=control-group
      │   ※【重要トラップ回避】Ubuntu 24.04+ の AppArmor bwrap プロファイル遷移を壊さないため、
      │     systemd-run 側には NoNewPrivileges=yes を付けず、bwrap 自身に seccomp 適用を委ねる！
      │     (また systemd 側で RestrictAddressFamilies を使う場合は bwrap の lo 初期化用に AF_NETLINK が必須)
      │
      └─ bwrap (空 tmpfs ルート・fail-closed ホワイトリスト)
          ├─ 共通フラグ：--unshare-all --disable-userns --die-with-parent --new-session --clearenv --cap-drop ALL
          ├─ 静的 cBPF (--seccomp 3)：Pure TS ~80行 (~240B) で生成し fd 渡し。
          │   bwrap 初期化後に適用されるため AF_NETLINK/mount と衝突せず、以下を EPERM 遮断：
          │   ・socket(AF_VSOCK, ...)（VM脱出チャネル）
          │   ・io_uring_setup / io_uring_enter / io_uring_register（socket() seccomp 迂回防止）
          │   ・ptrace / bpf / kexec_load / userfaultfd
          ├─ 最小 FS：--tmpfs / --ro-bind /usr /usr (+ bin/lib symlink) --ro-bind /etc/ssl /etc/ssl
          │           --dev /dev --proc /proc --tmpfs /tmp --ro-bind <deps>/node_modules <work>/node_modules
          │           --tmpfs <work>/node_modules/.cache
          ├─ AI Box：対象 1 ベンダー永続 HOME のみ --bind、作業木 --bind（.git 無し）、
          │          Run専用 Egress Unix Socket 1 本を --bind → Box内 socat 1本で 127.0.0.1:3128 公開
          │          (HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / GRPC_PROXY / NODE_USE_ENV_PROXY=1)
          └─ Tool Box：認証 HOME ゼロ、ソケットゼロ（--unshare-net で外部完全遮断＆独立 127.0.0.1 自動UP
                       → :3124 等固定ポート並列 E2E が 0 衝突）。必要時のみ --overlay-src --tmp-overlay
```

### 3-3. Mac 単独軽量モード確定構成（`MacSeatbeltDriver`）
- **SBPL プロファイル生成（Effect 純粋関数・テスト容易）**：
  - `(deny default)` ベース。
  - `fs.realpathSync.native` で全パスを解決し、raw と canonical の **両綴り** を出力（`/tmp`→`/private/tmp`, `/var`→`/private/var` 素通り防止）。
  - 作業木・対象ベンダー HOME 以外の読み書きを拒否し、保護対象とその全親ディレクトリに `(deny file-write-unlink file-write-create ...)` を付与して `mv` 迂回を阻止。
  - `(allow file-read-metadata (vnode-type DIRECTORY))` と最小 `mach-lookup`（`com.apple.SecurityServer`, `com.apple.securityd.xpc` 等）のみ許可。
  - ネットワークは Tool Box で全面遮断（ローカルテスト時のみ `allowLocalBinding` で `localhost:*`）、AI Box で Effect HTTP CONNECT プロキシの単一 `127.0.0.1:<ephemeralPort>`（ランダム 128bit `Proxy-Authorization` トークン必須）のみ許可。
  - 子プロセス回収は `detached: true` ＋ `Effect.acquireRelease` の最終化処理でプロセスグループ `-pgid` へ `SIGTERM` → 待機 → `SIGKILL`。

### 3-4. Effect v4 での包み方（`SandboxDriver` Service 設計）
- **`SandboxDriver`（`Context.Service`）**：`runInBox(spec: BoxSpec) => Effect.Effect<BoxHandle, SandboxError, Scope.Scope>`
  - `Layer` で `LinuxBwrapDriverLive` と `MacSeatbeltDriverLive` を切替（`capabilities` スキーマで `cgroupMemoryLimit`, `independentLoopback`, `multiUid` の有無を型安全に公開）。
- **`EgressProxy`（`Effect.acquireRelease`）**：Box の `Scope` に紐づけて Run 専用 Unix ソケット（Mac は `127.0.0.1:<port>` + 128bit トークン）を起動・破棄。プロセスグローバル状態ゼロ。
- **`factory doctor` 適合カナリア**：① `bwrap --unshare-all --disable-userns --seccomp` の実疎通（Ubuntu 24.04 AppArmor 確認）、② `AF_VSOCK`・`io_uring` の `EPERM` 検証、③ `169.254.169.254` / `fd20:ce::254` / `127.0.0.1` への DNS Rebinding 遮断テスト、④ Mac の `/tmp` シンボリックリンク遮断テストを自動検査する。

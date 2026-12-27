# Round 6（質問 4）：サンドボックス OSS 徹底検証 — Claude Opus 5.5

調査日：2026-12-18 ／ 方法：`npm pack @anthropic-ai/sandbox-runtime@0.0.83` を展開して `dist/` の実装を読解、GitHub 一次ソース（`gh api`）確認、手元 Apple Silicon Mac で `srt` を実行して実測。`docs/research/` は未閲覧。Linux 実機（GCP VM / Lima）での実測はしていない（SSH 禁止のため）。Linux の記述はコード読解に基づく。

---

## 0. 結論（先に）

- **そのまま採用（◎）できる「丸ごと工場向け隔離 OSS」は存在しない。** どれも「AI Box＝1 ベンダー HOME だけ可視、空ルート型、cgroup で上限・回収」という fcktory の要件の半分しか満たさないか、KVM・OCI イメージ運用を強いる。
- **確定構成：`systemd-run`（cgroup v2・回収）＋ `bwrap`（空 tmpfs ルートのホワイトリスト型）＋ Effect 製の Unix ソケット HTTP CONNECT 許可プロキシ ＋（任意）小さな seccomp ヘルパー**。Mac は `sandbox-exec` を **deny-default の自前プロファイル**で叩く。**npm 依存の追加はゼロ**（`@anthropic-ai/sandbox-runtime` を `dependencies` に入れない）。
- `srt` は **設計の教科書として○（部品・設計借用）**。実装は良質だが、ファイルシステム方針が **ブラックリスト型（`--ro-bind / /` ＋ denyRead）** で fcktory と逆向き、状態がモジュール単位のシングルトン、`0.0.x` の「Beta Research Preview」、Windows/Java/MITM 等で 12MB・19MB(node_modules) と重い。

---

## 1. `@anthropic-ai/sandbox-runtime` 0.0.83 実ソース診断（最重要）

### 1.1 パッケージ構成
- Apache-2.0、`engines.node >=22.12`、runtime deps：`zod@^3`・`commander@^12`・`node-forge@^1.4`（MITM CA 用）・`@pondwader/socks5-server`。任意 peer `@microsoft/mxc-sdk`。
- tarball 展開 12MB、インストール後 `node_modules` 19MB。中身：`vendor/srt-win/*.exe`（各 4MB）、`vendor/seccomp/{x64,arm64}/apply-seccomp`（静的バイナリ 0.6〜0.76MB）、`vendor/java-proxy-agent/*.jar`。
- README 冒頭に **"Beta Research Preview … APIs and configuration formats may evolve"**。npm 上 `0.` 系リリース 79 件超（高頻度改版）。Exact Pin しても追従コストは高い。

### 1.2 Linux：bwrap マウント構成（`dist/sandbox/linux-sandbox-utils.js`）
- 書込制限ありの場合 **`args.push('--ro-bind', '/', '/')`（L1966）→ `allowWrite` を `--bind` で上書き**、制限なしなら `--bind / /`（L2464）。
- 読取拒否は **denyRead パスの上に `--tmpfs` を被せる／`/dev/null` を ro-bind する** 方式（L2621–2803）。
- ⇒ **ホスト `/` 全体が既定で読める「ブラックリスト型」**。fcktory の「他ベンダー HOME・`fck-control` 鍵・SQLite を見せない」は、隠したいものを列挙し漏れなく deny する必要があり fail-open。新しい秘密ファイル（例：将来 CLI が `~/.config/xxx` に置くトークン）が自動で隠れない。fcktory 設計の「空 tmpfs ルートから必要物だけ bind」と思想が逆。
- 2 UID との相性：srt は常に `--unshare-user` を付け（L3052）、UID マッピングで git の dubious ownership を `GIT_CONFIG_*` env で回避する作り。`fck-worker` UID で起動する前提とは衝突しないが、2 UID による「そもそも読めない」防御は srt の外側（systemd `User=`）で別途担う必要がある。
- その他の良い点：`--new-session --die-with-parent --unshare-pid --proc /proc`（L2891, 3039, 3059）、`--cap-drop ALL`、symlink 経由で allowWrite 外を指すパスはスキップ（L1990 付近）、bwrap ≥0.8 なら `--disable-userns` で入れ子 userns による deny 剥がしを防止（L3083）。**ここは盗むべきチェックリスト**。
- **cgroup（メモリ・PID 上限）と孫プロセス回収は一切やらない**。`--die-with-parent` と PID ns のみ。

### 1.3 通信制限
- `--unshare-net` で NIC を消し、ホストの HTTP/SOCKS プロキシへの Unix ソケットだけを bind、**中で `socat` を 2 本立てて `127.0.0.1:3128/1080` に戻す**（L2964–3016, `buildSandboxCommand`）。⇒ **ホストに `socat` が必須**。
- seccomp（`apply-seccomp`）の役割は **`socket(AF_UNIX, …)` の新規作成ブロックのみ**（`generate-seccomp-filter.js` のコメント：「The current seccomp filter only blocks socket(AF_UNIX, ...)」、ia32 は非対応）。**生 TCP/UDP 遮断の主役は seccomp ではなく `--unshare-net`**。ブリーフの「seccomp による非 HTTP ソケット遮断」は不正確。AF_UNIX ブロックの目的は、ホスト側デーモン（docker.sock 等）への横移動防止。
- プロキシ品質は高い：`resolved-address-guard.js` で **DNS 解決後のアドレスを検査し、許可ドメインがループバック・リンクローカル・クラウドメタデータ（AWS/GCP/Azure/Alibaba/OCI）に向く DNS リバインディングを拒否**、解決した同じアドレスに接続（TOCTOU なし）。コマンド単位の許可リスト（`registerCommandNetworkLists`）とプロキシユーザ名による帰属あり。
- 抜け穴として残る点：許可ドメイン自体（例：`*.anthropic.com` 系のファイルアップロード API）経由の持ち出しは原理的に防げない（どの方式でも同じ）。TLS 終端（MITM, experimental）は fcktory の規約方針（公式 CLI 無改変）とも相性が悪く使うべきでない。

### 1.4 macOS Seatbelt（`macos-sandbox-utils.js`）＋手元実測
- プロファイルは `(deny default)`（L756）だが、**ファイル読取は `(allow file-read*)` を既定にして deny を重ねる構造**（L619–658 のコメント「default: allow everything」）。ネットワークは `(remote ip "localhost:<proxyPort>")` のみ許可（L954–992）。`mach-lookup` は `com.apple.SecurityServer`・`securityd.xpc` を許可（Keychain は CLI 動作のため開いている）。
- 実測（`/tmp/fck-r6-opus` で無害な検証）：

| # | 試験 | 結果 |
|---|---|---|
| 1 | denyRead したディレクトリを `/tmp/...` で読む | `Operation not permitted`（拒否） |
| 2 | 同じものを `/private/tmp/...` で読む | 拒否（symlink 正規化は正しく実装） |
| 3/4 | allowWrite 外／内への書込 | 外は拒否・内は成功 |
| 5 | `~/.ssh`・`~/.claude` の列挙（denyRead 未指定） | **READABLE**（既定で読める＝ブラックリスト型の実証） |
| 6/7 | 許可ドメイン／非許可ドメイン | 404（到達）／`000 rc=56`（プロキシ拒否） |
| 8 | `--noproxy` で直接 TCP | `rc=7`（接続不可） |
| 9 | Python 生 UDP 送信 | `PermissionError`（拒否） |
| 11 | `nohup … &` で孫を残す | **SURVIVED**（srt 終了後も孫プロセス生存、回収なし） |

- ⇒ ネットワーク封鎖と symlink 正規化は堅い。だが **読取は既定許可**、**孫プロセス回収なし**。

### 1.5 API 形状
- `SandboxManager` は **モジュールレベルの `let` 状態（config、proxy server、MITM CA、Linux monitor 等）を持つシングルトン**（`sandbox-manager.js` L37–75）。`wrapWithSandbox()` は **シェル文字列を返す**（`bash -c` でラップ）。fcktory の Effect `Scope` で Box ごとにライフサイクルを管理する設計とは噛み合いが悪い（同一プロセスで AI Box 4 種＋Tool Box を並行するとき、プロキシ・設定のグローバル共有になる）。

### 1.6 判定：**○（設計・部品借用）、本番 `dependencies` には入れない**
借りるもの：(a) bwrap フラグのチェックリスト（`--new-session --die-with-parent --unshare-pid --proc --cap-drop ALL --disable-userns`、symlink 先チェック）、(b) resolved-address-guard のロジック（DNS 解決後 IP 検査＋メタデータ IP 表）、(c) Seatbelt の realpath 正規化・祖先ディレクトリ stat 許可・`(remote ip "localhost:N")` の書き方、(d) 必要なら `apply-seccomp` の AF_UNIX ブロック（ソースは repo の `vendor/seccomp-src`、Apache-2.0 で取り込み可）。

---

## 2. OpenAI Codex（`openai/codex` `codex-rs/linux-sandbox`）
- 2026-12 時点で **Linux は bubblewrap ＋ seccomp に移行済み**（README：「The helper uses bubblewrap for filesystem and namespace isolation, and seccomp for syscall filtering」、Landlock は「legacy」扱い）。PATH の distro `bwrap` を優先し、無ければ同梱 bwrap。透過 TCP モード（`/dev/net/tun`＋ユーザ空間 TCP スタック＋プライベート DNS スタブ 198.18.0.0/15）も実装。
- **Anthropic・OpenAI の両社が独立に「bwrap ＋ ネット名前空間 ＋ 許可プロキシ」に収束** ⇒ fcktory の主軸選定は業界の答えと一致。
- 単体利用：`codex-linux-sandbox` バイナリは Codex 内部 CLI で安定 API なし。判定 **○（設計借用）**：PID ns の PID1 が死ぬと全子孫が kernel に kill される性質（README に明記）を回収保証に使う、inherit-PID モードの「孫が残る」限界の記述は fcktory の回収設計の反面教師。

## 3. Linux ネイティブ隔離系
| OSS | 確認事項 | 判定 |
|---|---|---|
| **bubblewrap** | containers/bubblewrap、Ubuntu apt 標準、両大手 CLI の採用実績 | **◎（主軸）** |
| **systemd-run** | cgroup v2 `MemoryMax/TasksMax/CPUQuota`、`KillMode=control-group` で setsid 脱走も回収 | **◎（主軸）** |
| **hakoniwa** v1.8.1（2026-11） | namespaces＋pivot_root＋Landlock＋seccomp＋cgroups/systemd＋pasta を 1 つに統合。**CLI は GPL-3.0-only**、★100 規模の個人メンテ | ×（機能は理想的だがバス因子・GPL・apt 非収録） |
| **nsjail** 3.6（2026-03） | Apache-2.0、Google、cgroup v2・Kafel seccomp・rlimit 統合。apt 収録あり | ○（bwrap の代替候補。cgroup を自前でやるため systemd と二重になる。設定は protobuf text。bwrap+systemd で足りるので主軸にしない） |
| **landrun** v0.2.0（MIT） | Landlock 単体ラッパー | ○（作業木 `noexec` の補助層としてのみ。`systemd NoExecPaths=` で代替可能なら不要） |
| **Syd/sydbox** | seccomp-unotify ベース、GPL-3.0 | ×（ユーザ空間で syscall 仲介＝I/O 税、ライセンス） |
| **crun / youki 直叩き** | crun は GPL-2.0（外部バイナリ実行なら問題なし）、youki Apache-2.0 | ×（`config.json` 生成で得るものは bwrap+systemd と同じ。OCI spec の冗長さと rootless cgroup 委譲の設定が増えるだけ） |
| **gVisor runsc systrap** | ★20k、Apache-2.0 | ×（Gofer 経由 FS で `git`/`tsc` 数万ファイルが遅い、node/CLI 互換性リスク） |

## 4. AI エージェント特化／microVM 系
| OSS | 確認事項 | 判定 |
|---|---|---|
| **trailofbits/coop** | 「Claude Code, Codex, Grok Build を使い捨て VM で動かす Rust CLI」。VM テンプレートイメージ前提、認証情報をホストからフォワード | ×（思想は最も近いが VM/KVM 前提、`agy`/`devin` 非対象、1 ベンダー HOME 永続化モデルが違う） |
| **microsandbox** | ★9.5k、libkrun、Linux は「KVM enabled」必須、macOS Apple Silicon 可 | ×（E2 では動かない、OCI イメージ保守） |
| **BoxLite** | OCI イメージを hardware-isolated micro-VM で実行、永続 Box | ×（同上） |
| **OpenSandbox** | Docker/Kubernetes 前提、Fast Sandbox は Firecracker on K8s、Kata | ×（個人工場には過大） |
| **Daytona** | ホスト型 SaaS/自前サーバー型ワークスペース | ×（同上） |

**N2 等へ変えて KVM を得る価値**：ない。脅威モデルは「未改変の公式 CLI が暴走・プロンプトインジェクションで秘密を持ち出す」であり、カーネル 0-day による脱出ではない。それに対しては bwrap 空ルート＋ネット ns＋プロキシで十分。microVM は I/O（virtiofs）・イメージ保守・起動コストを増やし、4 CLI の認証永続化も難しくする。将来「他人のリポを受ける」等で脅威モデルが変わったら外部（Fly Sprites 等）に出すほうが合理的。

---

## 5. fcktory 確定構成

### Linux（東京 VM ／ Mac 上の Lima `vz`）
```
systemd-run --uid=fck-worker --scope|--service -p MemoryMax=.. -p TasksMax=.. -p CPUQuota=.. \
  -p KillMode=control-group -p RuntimeMaxSec=.. -- \
bwrap --unshare-all --die-with-parent --new-session --cap-drop ALL --disable-userns \
  --tmpfs / --ro-bind /usr /usr --symlink usr/bin /bin ... --proc /proc --dev /dev \
  --ro-bind <node, CLI 本体> ... \
  --bind <worktree> <worktree> --ro-bind <node_modules> <worktree>/node_modules \
  --bind <vendorHOME(AI Box のみ)> $HOME \
  --bind <proxy.sock> /run/fck/proxy.sock   # AI Box のみ
  -- <cli> ...
```
- **ホワイトリスト型**（`--tmpfs /` から）。srt の `--ro-bind / /` 型は採らない。
- Tool Box：`--unshare-net` で独立 `127.0.0.1`（lo は bwrap が up にする）、プロキシ bind なし＝外部完全遮断、固定ポート `:3124` が Box ごとに衝突しない。
- AI Box：中で `HTTPS_PROXY` を TCP で受ける必要がある CLI（Node 製 CLI は Unix ソケット proxy を直接扱えない）には、srt と同じく **Box 内に小さなリレー（`socat` か fcktory 同梱の数十行 Node スクリプト）で `127.0.0.1:3128` → Unix ソケット** を置く。プロキシ本体は Effect（`@effect/platform-node` の HTTP サーバー＋`node:net`）で CONNECT 先ホストの許可判定＋**解決後 IP のプライベート／メタデータ拒否**（srt の resolved-address-guard を移植）。
- seccomp の AF_UNIX ブロックは、**ホワイトリスト型マウントなら外部 Unix ソケットがそもそも見えない**ので必須ではない（抽象名前空間ソケットは `--unshare-net` で分離される）。追加防御が欲しい場合のみ srt の `apply-seccomp` を参考に自前ビルド。
- 回収：systemd の control-group kill が主、bwrap の PID ns（PID1 終了で全子孫 kill）が二重化。Effect 側は `Scope` の finalizer で `systemctl stop <unit>` を必ず呼ぶ。

### Mac 単独（VM ゼロ）
- `/usr/bin/sandbox-exec -p <profile>` を直接叩く。**プロファイルは自前生成で `(deny default)`＋`file-read*` も許可リスト型**（システム領域 `/usr /System /Library /private/var/db/dyld` 等と作業木・対象ベンダー HOME のみ）。srt の「読取既定許可」は採らない（実測で `~/.ssh`・`~/.claude` が読めた）。
- 全パス `fs.realpathSync` 正規化、ネットは `(remote ip "localhost:<proxyPort>")` のみ（srt の書き方を借用）。
- 孫回収は Seatbelt にないので、`detached: true` のプロセスグループ kill ＋ Box ごとの専用 tmp 監視で best-effort、`doctor` で `processTreeReap: "best-effort"` と正直に表示（実測で srt でも孫が生存）。Keychain に依存する CLI（`claude` の macOS 認証など）のため `mach-lookup com.apple.SecurityServer` は許可が必要＝ **Mac モードでは同一ユーザの Keychain 項目へのアクセスを原理的に完全遮断できない** ことを capabilities に明記。本番同等隔離が必要なら Lima モード。

### npm 依存
- **追加ゼロ**。外部バイナリ：`bubblewrap`（apt, ≥0.8 で `--disable-userns`）、`systemd`、任意で `socat`。Mac は OS 標準の `sandbox-exec` のみ。
- `SandboxDriver` Effect Service：`LinuxBwrapDriver` / `MacSeatbeltDriver` の 2 実装、引数配列は純関数で生成してスナップショットテスト、適合テストスイート（範囲外読取・UDP 送信・直 TCP・孫生存・`/private/tmp` 経由読取）を両実装で回す。上の実測 11 項目をそのまま適合テストにできる。

---

## 6. 前提文書への指摘
- `tech-stack.md` / `technical-decisions.md` の「`@anthropic-ai/sandbox-runtime`（Exact Pin）の機構を活用」は、**依存として入れる意味なら撤回推奨**、「設計を参照」に書き換えるべき。
- 「非 HTTP ソケット遮断 `seccomp` BPF」は誤り。srt の seccomp は **AF_UNIX ソケット作成のみ**をブロックし、TCP/UDP 遮断は `--unshare-net` が担う。
- 「Ubuntu 24.04 の AppArmor による非特権 userns 制限」：srt README が sysctl 調整を案内している。fcktory でも bwrap を非 setuid で使う場合、`kernel.apparmor_restrict_unprivileged_userns` か bwrap 用 AppArmor プロファイルの確認を M0b の doctor に入れること。

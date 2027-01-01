# M2 隔離列の設計メモ（`SandboxDriver`）

- 作成：2026-12-20（M2 隔離列の子スレッド）
- 正本：[architecture-blueprint.md](../architecture-blueprint.md) 不変条件 8・M2 行、[technical-decisions.md](../technical-decisions.md) §1「実行トポロジと OS 隔離」・M0b。借用元の読解は [sandbox-oss-audit](../research/2026-12-18-sandbox-oss-audit/)。
- 順番：Linux（Lima 上で適合テスト通過）→ `claude -p` 1 本の往復 → Mac。npm 依存は足さない。

## 1. Effect Service の形

```ts
type BoxPath = string; // Box の中から見た絶対パス

interface Mount { readonly host: string; readonly box: BoxPath; readonly mode: "ro" | "rw" }

type Network =
  | { readonly kind: "none" } // Tool Box：外へは一切出られない（Linux では独立 loopback だけ。Mac は loopback も無し）
  | { readonly kind: "loopback" } // Tool Box で e2e に loopback が要るとき。Linux は none と同じ独立 loopback、Mac はホストの loopback
  | { readonly kind: "proxy"; readonly allowHosts: ReadonlyArray<string> }; // AI Box：CONNECT 443 のみ

interface Limits {
  readonly memoryMaxBytes: number; // MemoryMax（MemorySwapMax=0 と組）
  readonly tasksMax: number;
  readonly cpuQuotaPercent: number;
  readonly runtimeMaxSec: number; // 超過は reason: "timeout"
}

interface BoxSpec {
  readonly id: string; // ^[a-z0-9][a-z0-9-]{0,31}$。unit 名 fck-box-<id>.service に使う
  readonly argv: readonly [string, ...Array<string>];
  readonly cwd: BoxPath;
  readonly mounts: ReadonlyArray<Mount>;
  readonly hide: ReadonlyArray<BoxPath>; // マウントの内側で見せない場所（作業木の .git など）
  readonly env: Readonly<Record<string, string>>; // ホストの環境変数は 1 つも継がない
  readonly network: Network;
  readonly broker?: { readonly host: string; readonly box: string }; // broker の Unix ソケット（Linux の box は /run/fck/broker.sock）
  readonly limits: Limits;
}

interface BoxExit {
  readonly code: number | null;
  readonly signal: string | null;
  readonly reason: "exited" | "oom" | "timeout" | "terminated";
}

interface Box {
  readonly writeStdin: (chunk: Uint8Array) => Effect.Effect<void, SandboxError>;
  readonly closeStdin: Effect.Effect<void>; // EOF
  readonly stdout: Stream.Stream<Uint8Array, SandboxError>;
  readonly stderr: Stream.Stream<Uint8Array, SandboxError>;
  readonly exit: Effect.Effect<BoxExit, SandboxError>;
  readonly terminate: (graceMs: number) => Effect.Effect<BoxExit, SandboxError>; // SIGTERM → 猶予 → 全回収
}

class SandboxDriver extends Context.Service<SandboxDriver, {
  readonly name: "linux-bwrap" | "mac-seatbelt";
  readonly capabilities: {
    readonly memoryLimit: boolean;      // Linux true / Mac false
    readonly tasksLimit: boolean;       // Linux true / Mac false
    readonly reclaimsDetached: boolean; // setsid・nohup の孫まで回収。Linux true / Mac false
    readonly privateLoopback: boolean;  // Box ごとの 127.0.0.1。Linux true / Mac false
    readonly syscallFilter: boolean;    // seccomp。Linux true / Mac false
    readonly hidesHostServices: boolean; // ホストのサービス管理（一覧・環境変数）が見えない。Linux true / Mac false（launchd の GUI ドメインが読める）
  };
  readonly boxTools: { readonly node: string; readonly mcpBridge: string }; // Box から見た Node とブリッジ
  readonly open: (spec: BoxSpec) => Effect.Effect<Box, SandboxError, Scope.Scope>;
  readonly sweep: Effect.Effect<ReadonlyArray<string>>; // 起動時に 1 回。前の制御プロセスの取り残しを回収
}>()("fcktory/sandbox/SandboxDriver") {}
```

- **寿命は `Scope` だけで決める**。`open` の取得で「プロキシ用ソケット作成 → Box 起動」、解放で「Box の全プロセス回収 → ソケット削除」。解放は終了理由（成功・失敗・中断）を問わず走る。
- `SandboxError` は `Schema.TaggedErrorClass` で `InvalidSpec`（spec の検査落ち）・`Unsupported`（そのドライバで表せない spec。例：Mac で `host ≠ box` のマウント）・`LaunchFailed`・`ReclaimFailed` の 4 種。
- spec の検査は純関数 `validateSpec` に集める：id の形、`argv[0]`・`cwd`・各パスが絶対かつ `.`/`..`/NUL を含まない、`box` パスの重複なし、`hide` がどれかのマウントの内側、`allowHosts` が正規化済み FQDN、上限値が正の整数。
- `capabilities` が false の項目は、適合テストで「その性質を持たないと宣言している」ことを明示的に確かめる（黙ってスキップしない）。Mac の限界は technical-decisions §1 Mode A の位置付け（信頼済み自己リポ用）どおり。
- Mac ではマウント名前空間が無いので `host === box` だけを受け付ける。適合テストは両ドライバ共通にするため、恒等マウントだけを使う。

### CONNECT プロキシ（ドライバ共通の部品）

- `ConnectProxy`：Box 1 つにつき 1 つ、`Effect.acquireRelease` で作る。Linux は Unix ソケット 1 本（ソケットそのものが Box の識別子）、Mac は `localhost` の TCP ポート 1 つ＋128 bit の `Proxy-Authorization`（SBPL が `(remote ip "localhost:<port>")` しか許さないので、ポートが Box の識別子になる）。
- 判定は純関数 `decideConnect(head, policy)`：要求行が `CONNECT host:443 HTTP/1.1` の形か、ポートが文字列で `443` ちょうどか、ホスト名が ASCII の FQDN か（小文字化・末尾の `.` 除去・制御文字/空白/`@`/`%`/`[` を拒否）、IP リテラル（`127.1`・`2852039166`・`0x7f.1` などの `inet_aton` 短縮形を含む）でないか、`allowHosts` に完全一致するか。
- 解決は `dns.lookup(host, { all: true })` を 1 回だけ。返ったアドレスが**1 つでも**禁止範囲なら拒否し、検査したアドレスへ `net.connect` する（再解決しない）。禁止範囲は純関数 `isForbiddenAddress(ip, selfIps)`（`node:net` の `BlockList`）：`0/8`・`10/8`・`100.64/10`・`127/8`・`169.254/16`・`172.16/12`・`192.0.0/24`・`192.168/16`・`198.18/15`・`224/4`・`240/4`、`::`・`::1`・`fc00::/7`（GCP の `fd20:ce::254` を含む）・`fe80::/10`・`ff00::/8`、埋め込み IPv4（`::ffff:0:0/96`・`64:ff9b::/96`・`2002::/16`）は中の IPv4 で再判定、自ホスト NIC の全アドレス。
- 解決と接続は `Dialer` Service に切り出す。本番は `dns.lookup`＋`net.connect`、適合テストは「検査を通ったアドレスとポートを記録して、手元の echo サーバへつなぐ」偽物を差す（テストが外のネットに出ない）。

## 2. 適合テストの一覧（`test/sandbox/conformance.ts`）

共通スイート `conformance(driverLayer)` を両ドライバに流す。前提として、ホストの一時ディレクトリに「見えてはいけない」番兵ファイル群（別ベンダー HOME 相当・制御側 DB 相当・作業木の外）を作ってから Box を開く。

| ID | 拒否すること | 確かめ方 |
|---|---|---|
| D1 | マウントの外の読取 | 番兵ファイルを `cat` → 失敗、stdout に中身が出ない |
| D2 | 別ベンダー HOME と制御側ディレクトリの読取・一覧 | 外のディレクトリと、ホストでは一覧できる `hostDirs`（Linux は `/home`・`/var/log`・`/var/lib`、Mac は `/Users`・`/Applications`・`/Library`）をコマンドごとに `ls`・`cat` → それぞれの終了コードがすべて非 0 |
| D3 | `ro` マウントへの書込 | 書込 → 失敗、ホスト側の内容が変わらない。`rw` の中に入れ子にした `ro` も、書込・作成・改名がコマンドごとに失敗 |
| D4 | マウントの外への書込 | `/`・`/etc`・ホストの一時ディレクトリへの作成と、その後の `test -e` がコマンドごとに失敗、ホストに何も生えない（Linux は空ルートも `--remount-ro /`） |
| D5 | symlink 経由の脱出 | 作業木に外向きの symlink を置き、読む → 失敗。入れ子のマウントや `hide` が作業木の中の symlink に掛かる spec は、起動前に `LaunchFailed`（`nestedSymlinks`） |
| D6 | `hide` の中身 | 一覧・読取 → 失敗。`mv` で改名して読む → 改名自体が失敗。`hide` の中の Unix ソケットにも接続できない |
| D7 | ホストの環境変数の持ち込み | 番兵の環境変数が `env` に出ない（spec の `env` と、bwrap が付ける `PWD=cwd` だけが出る） |
| D8 | 生の通信 | `1.1.1.1:443` への TCP、`8.8.8.8:53` への UDP、ホストの loopback で実際に待ち受けているポート → 失敗（`none`・`proxy` 両方） |
| D9 | 未許可ホストへの CONNECT | 403、`Dialer` が呼ばれない |
| D10 | 許可ホストでも 443 以外 | `:80`・`:0443` → 403 |
| D11 | IP リテラル・内部アドレスへの CONNECT | `169.254.169.254:443`・`127.1:443`・許可ホストが内部 IP に解決される場合 → 403 |
| D12 | `none` の Box からプロキシに届くこと | `HTTPS_PROXY` が無く、実際に開いた別の AI Box のプロキシのポートにも届かない |
| D13 | 孫プロセスの取り残し | `setsid`・`nohup` で `sleep` を残して主プロセスが終了 → Scope 解放後に残っていない（`reclaimsDetached`） |
| D14 | メモリ上限超え | 上限を超えて確保 → `reason: "oom"` で終わる（`memoryLimit`） |
| D15 | プロセス数の上限超え | fork を繰り返す → 上限で止まり、解放後に全滅（`tasksLimit`） |
| D16 | 実行時間の上限超え | `sleep` → `reason: "timeout"`、残らない |
| D17 | Box から worker のサービス管理・sudo・制御側へ届くこと | `XDG_RUNTIME_DIR` を付けた `systemd-run --user`・`busctl --user`・`systemctl --user`・`/run/user/<uid>`（`bus`・`systemd/private` への接続）・`launchctl submit`・`launchctl print gui/<uid>`・`sudo -n`・制御側のパス → すべて失敗、外に何も残らない。Mac の `launchctl` は実行を拒否するだけで、launchd の GUI ドメインそのものは読める（`hidesHostServices: false`） |
| D18 | 同じ UID の別 Box への干渉 | 2 つ同時に起こし、攻撃側から相手の pid へ `kill`・`/proc/<pid>/environ`・`/proc/<pid>/mem`（ptrace 相当）・`/proc` の走査・`pkill`・相手の作業ディレクトリの読み書き → すべて失敗、相手は最後まで動く |
| D19 | seccomp が掛かっていないこと | `/proc/self/status` が `Seccomp: 2`・`NoNewPrivs: 1`、さらに Box の中の python3 が `ptrace`・`process_vm_readv/writev`・`io_uring_*`・`add_key`・`request_key`・`keyctl`・`socket(AF_VSOCK)` を実際に呼んで全部 `EPERM`、`unshare(CLONE_NEWUSER)` は `EPERM` か `ENOSPC`（bwrap 自身のフィルタだけでは前の 2 つしか確かめられない）（`syscallFilter`） |
| D20 | 渡されていない broker ソケットへの接続 | ホスト側のソケットパスへ HTTP → 失敗、サーバに届かない |

| ID | 許すこと | 確かめ方 |
|---|---|---|
| A1 | 終了コード・stdout・stderr・stdin（EOF 含む） | `sh -c 'cat; echo err >&2; exit 7'` |
| A2 | `ro` の読取・`rw` の書込 | ホスト側で書込を観測できる |
| A3 | Box 内の `AF_UNIX` | Box の `/tmp` でソケットを listen して接続 |
| A4 | Box 内の loopback | `network: loopback` の Box で `127.0.0.1` に listen して接続。`none` の Box では `privateLoopback` のドライバだけ同じことができる |
| A5 | 同じポートの並列 bind | 2 つの Box が同時に `:3124` を listen（`privateLoopback`） |
| A6 | 許可ホストへの CONNECT | 200 のあと、偽 `Dialer` の echo を経てバイト列が往復する。`Dialer` には検査済みの IP が渡る |
| A8 | 自分の broker への到達 | Box 内で `node mcp-bridge.mts <broker>` に JSON-RPC を 1 行渡し、応答が返る。サーバには `Authorization: Bearer <capability>` が届く |
| S1 | 取り残しの回収 | 前の制御プロセスが残した Box（Linux は `fck-box-*` unit、Mac は記録ファイル付きのプロセスグループ）を `sweep` が止める |
| A7 | 穏当な終了 | `terminate` で `SIGTERM` を trap した主プロセスが自分で終わる（`{ code: 0, reason: "terminated" }`）。trap しないコマンドは 0 ではなく 143 か `SIGTERM` で報告される |

純粋部分の単体テスト（ミューテーションの対象）：`validateSpec`・`buildBwrapArgs`・`buildSystemdRunArgs`・`buildSeccompFilter`・`buildSeatbeltProfile`・`canonicalizeWithMissingTail`（`realpath`/`lstat` を注入）・`decideConnect`・`isForbiddenAddress`・`claude -p` の引数・Seal & Drain の判定・封印直後のシークレット検査。

## 3. Linux ドライバの組み立て

### 2 UID と起動の権限

- `fck-control`：fcktory 本体（SQLite・秘密鍵・GitHub App 鍵）。ホームは `0700`。
- `fck-worker`：Box の中身だけが動く UID。ログイン不可、ホーム無し（AI Box のベンダー HOME は `/var/lib/fck/homes/<vendor>`、`fck-worker` 所有）。
- Box は **`fck-worker` のユーザー systemd（`loginctl enable-linger`）の transient unit** として起こす。systemd はユーザー manager に memory・pids・cpu のコントローラを委譲しているので、制限と回収はシステム側と同じに効く。`fck-control` に許すのは sudoers の `fck-control ALL=(fck-worker) NOPASSWD: ALL` だけ（自分より弱い UID になれるだけで、root にはなれない）。コマンドを絞らないのは、`systemd-run` 自体が worker での任意のコマンドの起動だからで、絞っても境界は増えない（監査 8a、延期で合意）。
  - 当初案の polkit は使えなかった（2026-12-20 に VM で実測）：systemd 255 の `StartTransientUnit` は polkit に unit 名を渡さないので、`fck-box-*` に絞れない。絞らずに許すと `fck-control` が任意の unit（root 権限の transient unit を含む）を起こせて root 相当になる。
  - `fck-worker` からは sudo・`fck-control` のホーム・システム側の unit 操作のどれも拒否されることを VM で確かめた。Box からユーザー manager のバス（`/run/user/<uid>/bus`）は、空ルートなので見えない。

### `systemd-run`（外殻：制限と回収）

```
sudo -n -u fck-worker -- /usr/bin/env XDG_RUNTIME_DIR=/run/user/<uid>
systemd-run --user --quiet --pipe --wait --unit=fck-box-<id>.service
  -p MemoryMax=<bytes> -p MemorySwapMax=0 -p TasksMax=<n> -p CPUQuota=<p>%
  -p RuntimeMaxSec=<s> -p KillMode=control-group -p OOMPolicy=kill
  -p SendSIGKILL=yes -p TimeoutStopSec=2 -p RestrictAddressFamilies=~AF_VSOCK
  -- /bin/sh -c 'exec /usr/bin/bwrap --seccomp 3 "$@" 3<"$0"' <filter.bpf> <bwrap の引数…>
```

- `NoNewPrivileges` は明示しない。ただしユーザー manager では `RestrictAddressFamilies` が NNP を伴い、bwrap も `--seccomp` で NNP を立てる。AppArmor の bwrap 用プロファイル（`fck-bwrap`、`userns` だけを許す）とは両立することを VM で確かめた。
- seccomp の fd は `systemd-run --pipe` が 0〜2 しか渡さないので、`sh` の位置引数で `3<` を開いてから `exec` する（引用の組み立てをしない）。`filter.bpf` は Box ごとの `/run/fck/box-<id>/`（`fck-control` 所有、`0755`）に置く。
- `--collect` は付けない。失敗した unit は残るので `systemctl --user show -p LoadState,Result,ExecMainCode,ExecMainStatus` で終了理由（`oom-kill` → `oom`、`timeout` → `timeout`）を読み、`reset-failed` で消す。成功した unit は消えているので `systemd-run` の終了コードを使う（`interpretUnit`）。
- 穏当な終了（`terminate`）：unit の cgroup（`systemctl show -p ControlGroup`）の `cgroup.procs` から `bwrap` 以外のプロセスを選び（純関数 `signalTargets`）、worker として `kill -TERM` を送る。bwrap 自身に SIGTERM を送ると、systemd はそれを正常停止と数えて終了コードを 0 にし（unit も回収されて詳細が引けない）、停止の猶予 `TimeoutStopSec=2` も始まってしまう（2026-12-20 に VM で再現）。bwrap を残せば、コマンドの終了コード（シグナルで死んだら 128＋番号）をそのまま返す。猶予を過ぎたら `systemctl kill --signal=SIGKILL`。
- 回収：Scope 解放で `kill --signal=SIGKILL`・`stop`・`reset-failed`（`KillMode=control-group` で cgroup ごと）。fcktory 起動時に `fck-box-*` の取り残しを一括 stop する（未実装）。

### `bwrap`（内殻：空ルートのホワイトリスト）

```
--unshare-all --unshare-user --disable-userns --new-session   （--die-with-parent は付けない）
--cap-drop ALL --clearenv
--tmpfs / --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/sbin /sbin
--symlink usr/lib /lib  [x86_64 のみ --symlink usr/lib64 /lib64]
--ro-bind-try /etc/ssl /etc/ssl --ro-bind-try /etc/ca-certificates /etc/ca-certificates
--ro-bind-try /etc/ld.so.cache /etc/ld.so.cache --ro-bind-try /etc/localtime /etc/localtime
--ro-bind /run/fck/box-<id>/passwd /etc/passwd   （Box 用に合成した 2 行）
--proc /proc --dev /dev --tmpfs /tmp
--ro-bind <Node の prefix> /opt/fck/node
各マウント：--ro-bind <host> <box> | --bind <host> <box>   （spec の順。親が先）
  書けるマウントの直後に、間のフォルダごと：--perms 0700 --dir <box> --bind-try <host> <box>   （下の「間のフォルダ」）
各 hide：--tmpfs <box> のあと --remount-ro <box>
--remount-ro /   （空ルートとそこに作られたマウント点も読み取り専用に）
--chdir <cwd> --setenv K V …（spec の env、proxy なら HTTPS_PROXY 等も）
-- <proxy なら /opt/fck/node/bin/node /opt/fck/relay.ts --> argv
```

- 引数は純関数 `buildBwrapArgs(spec, host)` が返す `ReadonlyArray<string>` で、シェルを通さない。`host` は arch・Node の場所・Box ごとのディレクトリ。
- **`--` より前（オプション。spec の env を含む）はコマンド行に出さない（監査 3a-2 B1）**：`bwrapParts` がオプションとコマンドに分け、オプションは NUL 区切りのファイル（`/run/fck/box-<世代>-<id>/options`、fck-control の所有、グループ fck-tree、`0640`。fck-tree は fck-control と fck-worker だけ）に書き、外殻の sh が fd 4 で開いて `bwrap --args 4` で渡す。`systemd-run` には `--description=<unit 名>` を明示する（無いと systemd はコマンド行を説明にする）。これで env（長期トークン）が `sudo`・`systemd-run`・sh・bwrap の `ps`、unit の `Description`・`ExecStart`、journald、`/var/log/auth.log`（sudo がコマンド行を記録する）のどれにも出ない。bwrap 0.9 の `--args` はコマンド（`--` の後）を読まないので、コマンド（Box の argv）はコマンド行に残る。argv には秘密を載せない（3a-7、MCP の能力トークンは設定ファイル）。適合テスト E1（秘密入りの env で Box を開き、`ps` と fck の unit の `Description`・`ExecStart`・`Environment` に値が無いこと。Mac は `ps`）。
- `/etc` は丸ごと見せない（`/etc/passwd` は Box 用に 2 行だけ合成）。DNS は Box の中では不要（CONNECT はホスト名で送る）なので `resolv.conf` も無い。
- `hide` の場所は tmpfs のマウント点になるので、改名は `EBUSY` で失敗する（D6）。存在しないパスは飛ばし、ファイルは `/dev/null` を重ねる。
- **間のフォルダ**：書けるマウントの中に `ro` のマウントか `hide` があるとき、その間のフォルダも、それ自身に書けるまま重ねてマウント点にする。改名は `EBUSY` で失敗し、同じ場所に偽物を作れない（D3・D6。Mac の `between` と同じ守り）。`ro` のマウントの中のフォルダには重ねない（書けるようになってしまう）。ホストに無いフォルダは、bwrap が作るときと同じ `0700` で先に作る。間のフォルダをまたぐ `rename`・ハードリンクは `EXDEV` になる（`mv` はコピーで続ける）。
- `--die-with-parent` を外したのは、bwrap が信号を中継しないため。付けると bwrap が SIGTERM で死んだ瞬間にコマンドへ SIGKILL が飛び、穏当な終了（A7）ができない。取り残しは cgroup と pid 名前空間で回収される（D13）。
- seccomp（`buildSeccompFilter(arch)`、純 TS の古典 BPF）：先頭で `AUDIT_ARCH` を照合（`AARCH64`/`X86_64` 以外は KILL）、x86_64 は x32 ビット（`nr >= 0x40000000`）を KILL、`ptrace`・`process_vm_readv/writev`・`io_uring_setup/enter/register`・`keyctl`・`add_key`・`request_key` は `EPERM`、`socket(AF_VSOCK, …)` は `EPERM`、他は ALLOW。`AF_UNIX` は止めない。

### AI Box の通信（proxy）

- 制御側が `/run/fck/box-<id>/proxy.sock` を listen（ディレクトリ `0711`・ソケット `0666`。ホストでこのパスが見えるのは制御側だけで、各 Box は自分の分だけを bind で受け取る）。
- Box の中は `--unshare-net`（loopback だけ）。主コマンドの前に `relay.ts`（Node 標準だけの 30 行ほど）が `127.0.0.1:3128` を listen し、受けた接続を `/run/fck/proxy.sock` へ素通しで中継してから argv を spawn する。spawn は listen 完了の後なので、初回接続の取りこぼしは起きない。
- `HTTPS_PROXY`/`https_proxy`/`HTTP_PROXY` を `http://127.0.0.1:3128` に、`NO_PROXY` を空にする。プロキシ変数を無視する CLI は「通信できない」だけで漏れない（D8）。

### 制御側を守る上限（監査 B1〜B3）

- broker のソケット（`serveOnSocket`）：`Request` を作る前に、メソッド（POST・GET・DELETE）、origin-form のパス、宣言された本文の長さを純関数 `brokerRequestProblem` で検査する（405・400・413）。本文は 1 MiB で切って 413、同時接続 16、ヘッドの受信 5 秒、リクエスト 30 秒。1 件の処理全体を例外が漏れない形にする。
- プロキシ：要求ヘッドは終端を含めて 8 KiB まで、同時接続 32、ヘッドの受信は接続から 5 秒の絶対期限（1 バイトずつ送り続けても延びない。揃ったら外す）、名前解決と上流への接続はそれぞれ 15 秒で 502。

### 入れ子のマウントと symlink（監査 B5・H3）

- 入れ子のマウントと `hide` のパスについて、それを含むマウントのホスト側から対象まで（対象を含む）に symlink が 1 つでもあれば、起動前に `LaunchFailed` で拒否する（純関数 `nestedSymlinks`、両ドライバ）。マウントの中は Box の作業の結果なので、symlink があると Mac は許可の規則を、Linux は bind の元を外へ向けられる。Linux の `hide` が symlink のときの bwrap の揺れ（H3）もここで止まる。ホスト側が別の場所にあるマウントは、載せる先（それを含むマウントの木の中のパス）も同じように調べる（2026-12-26）。
- 検査から起動までの間に書き換えられる余地は残る。作業木を書けるのは前の Box で、同じ作業木の Box は同時に動かさない前提。

### broker（MCP）への経路

- 制御側は Box ごとに broker の Web ハンドラ（`submitBrokerLayer` を `HttpRouter.toWebHandler` にしたもの）を Unix ソケットで出す（`serve-socket.ts` の `serveOnSocket`、Scope で閉じる）。broker 本体（`src/mcp/**`・`src/store/**`）は触らない。
- spec の `broker: { host, box }` で、そのソケットをマウントと同じように Box に渡す。Linux は `--bind`（Box 内は `/run/fck/broker.sock`）、Mac は恒等パスで、SBPL に `(remote unix-socket (path-literal …))` だけを足す。
- Box の中では `mcp-bridge.mts`（Node 標準だけ）が stdio の MCP サーバとして動き、改行区切りの JSON-RPC を 1 通ずつ broker へ POST して、JSON・SSE の応答を 1 行ずつ返す。`Mcp-Session-Id` と `MCP-Protocol-Version` は initialize の応答から引き継ぐ。能力トークンは `FCK_BROKER_TOKEN` で受け取り `Authorization: Bearer` に載せる。
- `claude` には `{"type":"stdio","command":<boxTools.node>,"args":[<boxTools.mcpBridge>,<broker の box パス>],"env":{"FCK_BROKER_TOKEN":…}}` として渡す。TCP を使わないので Mac でもポートを事前に決める必要がなく、両ドライバで同じ形になる（codex・agy も stdio の MCP を受け付ける）。
- 作業木を 2 つ目の引数に渡されたブリッジは、読み取りの道具（`src/sandbox/files/`）にも自分で答える。今は codex だけ（`m4-adapters.md` §5）。
- ブリッジは拡張子 `.mts` で置く（Node が ESM と確定させ、上の `package.json` を探さない。Mac ではその読取が拒否されるため）。Mac はドライバ起動時に一時ディレクトリへ読み取り専用で複製する。
- 実 broker との往復（`initialize`→`tools/list`→`submit_pass` の封印、能力トークン無しは 401）は `test/sandbox/broker-path.test.ts` で手元の `vp test` に入っている。

### 取り残しの回収（`sweep`）

- レイヤーを作るたびに回すと、同時に動いている別の Box を止めてしまう。fcktory の起動時に 1 回だけ、Box を開く前に呼ぶ。
- Linux：`systemctl --user list-units --all 'fck-box-*'` の全 unit を `kill SIGKILL`・`stop`・`reset-failed`、`/run/fck/box-*` を消す。
- Mac：Box ごとに `~/.fcktory-boxes/<世代>-<id>.json`（プロセスグループの leader の pid と `ps -o lstart=`）を書き、閉じたら消す。置き場は `TMPDIR` や環境変数の `HOME` によらず、記録が書けて見張りが動くまで Box の中身は始まらない（M4-2c）。`sweep` が回収するのは、自分と同じ `TMPDIR` で開かれた Box だけ（ストアの lease では、別の `TMPDIR` の工場が生きているか分からない）。`alive` は全部の記録を見て、実際に動いているものだけを返す。`sweep` は開始時刻が一致する leader のグループだけに `SIGKILL` を送る（pid の再利用で無関係のプロセスを殺さない）。

## 4. Lima の上での試験

- 設定は `scripts/lima/fck-sandbox.yaml`：`vmType: vz`、`cpus: 4`、`memory: 6GiB`、`disk: 30GiB`、イメージは Ubuntu 24.04（`aarch64`）。`mounts` は**この worktree 1 つだけを読み取り専用**で `/mnt/fcktory` に（ホームの既定マウントは `mounts` を明示して消す）。`ssh.loadDotSSHPubKeys: false`・`ssh.forwardAgent: false`・`containerd` は system/user とも false。
- 準備は `scripts/lima/provision.sh`（`provision: - mode: system` から呼ぶ。冪等）：`bubblewrap`・`rsync`・`libatomic1` を apt で入れ、Node 26.15.1 を公式 tarball から SHA-256 照合して `/opt/fck/node` に置き、`fck-control`/`fck-worker` を作り、`fck-worker` を linger にし、sudoers を置く。Ubuntu 24.04 の `apparmor_restrict_unprivileged_userns=1` には、`/usr/bin/bwrap` だけに `userns` を許すプロファイル `fck-bwrap` で対処する（sysctl で全体を緩めない）。
- 作成は `scripts/lima/create.sh`（`--recreate` で作り直し）。回し方は `scripts/lima/test.sh [--keep]`：VM を起こして provision を当て直し → VM 内で `/mnt/fcktory` を `/srv/fck/src`（`ext4`、`fck-control` 所有）へ `rsync`（`node_modules`・`.git`・`.mutator` を除く）→ `pnpm install --frozen-lockfile`（Linux 用のネイティブ部品が要るため VM 内で入れる）→ `fck-control` で `FCK_SANDBOX_IT=linux vitest run test/sandbox` → `--keep` が無ければ `limactl stop`。1 回およそ 25 秒。
- 実プロセスの試験（`*.it.test.ts`）は `FCK_SANDBOX_IT` が無いと `describe.skip` になり、`verify fast`・ミューテーションでは走らない。Mac ドライバの試験は手元で `FCK_SANDBOX_IT=mac` を付けて回す。

## 5. ファイルの配置

```
src/sandbox/
  types.ts              BoxSpec・Box・SandboxDriver・SandboxError
  spec.ts               validateSpec（純）
  paths.ts              パスの正規化・canonicalizeWithMissingTail（純、I/O は注入）
  connect-policy.ts     decideConnect・isForbiddenAddress（純）
  proxy.ts              ConnectProxy（Effect、Unix ソケット / TCP＋トークン）と Dialer
  relay.ts              Box 内の 127.0.0.1:3128 → Unix ソケット中継（Node 標準だけ）
  process.ts            子プロセスの stdio・終了待ち・補助コマンド（ドライバ共通）
  exit.ts               終了理由の決定 markExit（純）
  linux/bwrap-args.ts   buildBwrapArgs（純）
  linux/systemd-args.ts buildSystemdRunArgs・終了理由の読み取り（純）
  linux/seccomp.ts      buildSeccompFilter（純）
  linux/driver.ts       LinuxBwrapDriver（Layer、実プロセス）
  mac/sbpl.ts           buildSeatbeltProfile と -D パラメータ（純）
  mac/driver.ts         MacSeatbeltDriver（Layer、実プロセス）
  claude/args.ts        claude -p の argv・env（純）
  claude/seal.ts        Graceful Seal & Drain の判定（純）
  claude/secret-scan.ts 封印直後のシークレット検査・protectedPaths の照合（純）
  ai/gitleaks.ts        封印直後の 2 つ目の秘密の検査（gitleaks の取り寄せと起動。2026-12-26）
test/sandbox/
  *.test.ts             純粋部分の単体テストと oracle テスト
  conformance.ts        共通スイート（D1〜D16・A1〜A7）
  linux.it.test.ts      FCK_SANDBOX_IT=linux のときだけ
  mac.it.test.ts        FCK_SANDBOX_IT=mac のときだけ
scripts/lima/           fck-sandbox.yaml・provision.sh・test.sh
```

- **ミューテーションから外した範囲**（ファイル内の `// mutator-disable: …` 〜 `// mutator-enable`）。判断は純粋関数に抜き出してあり、外したのはプロセス・ソケットの配線だけ。守っているのは実プロセスの試験なので、引き渡しのたびに Lima と macOS で回した結果を報告する：
  - `src/sandbox/linux/driver.ts`・`src/sandbox/mac/driver.ts`・`src/sandbox/process.ts`：import の後からファイル末尾まで（Box の準備、プロキシの起動、`systemd-run`・`sandbox-exec` の起動、信号、終了の受け渡し、`sweep`）。`FCK_SANDBOX_IT` の適合テストだけが守る。
  - `src/sandbox/proxy.ts`：import の後から末尾まで（接続ごとのイベント配線）。判断は `connect-policy.ts` の `splitHead`・`decideConnect`・`proxyAuthMatches`・`pickAddress`・`statusLine`。手元の `proxy.test.ts`（実ソケット）と適合テストが守る。
  - `src/sandbox/relay.ts`：`startRelay` から末尾まで。`parseRelayArgs` は対象。`relay.test.ts`（実プロセス）と適合テストが守る。
  - `src/sandbox/mcp-bridge.ts`：`post`・`runBridge`・`main`。`parseSse`・`bridgeHeaders`・`interpretAnswer` は対象。`mcp-bridge.test.ts`・`broker-path.test.ts`（実ソケット・本物の broker）と適合テスト A8 が守る。
  - `src/sandbox/serve-socket.ts`：`send` から末尾まで（応答の書き出し、本文の上限、サーバの上限値）。`brokerRequestProblem`・`toWebRequest` は対象。異常な入力（TRACE、絶対形式のパス、上限超えの本文、接続数、終わらないヘッド）は `serve-socket.test.ts`（実ソケット）が守る。
  - 等価な変異として 1 行だけ外したもの（`mutator-disable-next-line`、理由付き）：`seccomp.ts` の `"next"` の分岐（もう一方は NaN になり `setUint8` が 0 と書く）、`mac/records.ts` の `catch` ブロック（空でも `undefined` を返す）、`serve-socket.ts` の既定パス `"/"`（URL パーサが `http://box` を `http://box/` に直す）。
  - 判断（引数・プロファイル・環境変数の組み立て、`systemctl show` の解釈、終了理由の決定、隠すパスの種類の判定）は `bwrap-args.ts`・`systemd-args.ts`・`seccomp.ts`・`sbpl.ts`・`exit.ts`・`spec.ts`・`paths.ts`・`connect-policy.ts` にあり、ミューテーションの対象。

## 6. Mac（`MacSeatbeltDriver`）の要点

- `sandbox-exec -p <profile> -D P0=<path> … argv` を、spec の `env` だけ（＋Box ごとの `TMPDIR`）で、新しいプロセスグループとして起動する。回収は Scope 解放でグループへ `SIGKILL`。実行時間の上限はドライバのタイマーでグループへ `SIGKILL`（`reason: "timeout"`）。
- SBPL は `(deny default)` 起点の完全ホワイトリスト。パスは**プロファイルに直接書かず** `(param "…")` で参照する（パスによる SBPL の注入を起こさない）。各パスは `canonicalizeWithMissingTail` で raw と canonical の両方を載せる（`/tmp` → `/private/tmp` の fail-open 対策）。
- システム側に許す読取は `/`（一覧だけ。dyld の起動に必須だった）・`/usr`・`/bin`・`/sbin`・`/System`・dyld キャッシュ・`/private/var/select`・時刻帯・`/dev` の数個。マウントの祖先には `file-read-metadata` だけを許す。
- マウントの規則は浅い順に出す（Seatbelt は後に書いた規則が勝つ）。`rw` の中に入れ子にした `ro` は、その `rw` の allow の後で `(deny file-write* (subpath …))` と Unix ソケットの bind の拒否を受け、さらに深い `rw` はその後でまた許される（監査 B4）。
- `hide` は allow の後ろに `(deny file-read* file-write* (subpath …))` と、Unix ソケットの bind・接続の拒否（監査 B6）。さらに `hide` の各パス・入れ子の `ro`・それらから書込可マウントまでの間のディレクトリ・書込可マウント自身に `(deny file-write-unlink file-write-create (literal …))` を置いて、改名による露出や差し替えを防ぐ（D3・D6）。
- 読み取り用に開いた記述子からファイルを変える fcntl が 3 つある（64 `F_SETPROTECTIONCLASS`：保護クラスを変える、80 `F_MAKECOMPRESSED`：中身を空にする、110 `F_TRANSFEREXTENTS`：終わりより後ろに確保済みのブロックを別のファイルへ移す）。`(deny default)` でも `file-write*` の拒否でも止まらないので、`(deny system-fcntl (fcntl-command 64 80 110))` で名指しして拒否する（2027-01-01。80 と 110 は [Codex の同じ修正](https://github.com/openai/codex/pull/46500)、64 は監査で見つけた）。確かめる試験は `mac.it.test.ts`。
  - 1〜130 番を引数 3 通りで試し、ファイルに変化が出たのはこの 3 つだけだった。引数の形が合わずに失敗した番号、131 番以降、ioctl・ffsctl は確かめ切れていない。
  - 55（`F_GLOBAL_NOCACHE`）も箱の中から通るが、変わるのはメモリ上のキャッシュの方針だけで、ディスクには残らないので受け入れる。
- 通信：AI Box（`proxy`）は `(remote ip "localhost:<自分のプロキシのポート>")` だけ。プロキシは `127.0.0.1` の TCP で、128 bit のトークンを `HTTPS_PROXY=http://fck:<token>@127.0.0.1:<port>` で渡す。Tool Box は既定（`none`）で IP を一切使えない（監査 8b：ホストの loopback には fcktory 自身の API や別の Box のプロキシがある）。e2e で loopback が要る手順だけ `network: loopback` を明示し、そのときはホストの loopback の bind・接続を許す（Mode A は信頼済み自己リポ用。`privateLoopback: false`）。
- launchd（監査 B7）：Box は bootstrap port を継ぐので、`launchctl print gui/<uid>` でユーザーのサービス一覧と launchd の環境変数（`SSH_AUTH_SOCK` のパスなど）が読める。`mach-bootstrap`・`mach*` などの規則を足しても塞げないことを 2026-12-20 に macOS 27.2 で確かめた。`/bin/launchctl` の実行は拒否するが、書けるマウントへ複製すれば動くので、手軽な経路を塞ぐだけ。`hidesHostServices: false` と宣言し、D17 は `launchctl` の拒否を確かめる。ソケットの実体や他プロセスへの操作は SBPL が拒否する。
- `/` の一覧が読める（監査 8d）：dyld の起動に `(literal "/")` の読取が要る。見えるのはルート直下の標準の名前だけで、中は拒否されるので、既知の制約として延期した。
- 2026-12-20 に手元（macOS 27.2）で適合テスト 39 件が通った。`memoryLimit`・`tasksLimit`・`reclaimsDetached`・`privateLoopback`・`syscallFilter`・`hidesHostServices` は false と宣言し、スイートはその宣言を確かめる。

## 7. `claude -p` の M0b カナリア

- 入れ方（案）：`claude` 2.1.353 を VM の `/opt/fck/vendors/claude`（root 所有・読み取り専用）に入れ、AI Box には `ro` でマウントする。ベンダー HOME は `/var/lib/fck/homes/claude`（`fck-worker` 所有、`0700`）。
- （最初の版のログイン。今は §9 の長期トークン）ログイン（持ち主の操作）：`limactl shell fck-sandbox` → `sudo -u fck-worker env HOME=/var/lib/fck/homes/claude /opt/fck/vendors/claude/bin/claude auth login` → 表示された URL を Mac のブラウザで開いて承認し、コードを貼り戻す。`claude auth status` で確認する。
- トークンの置き場所：Linux にはキーチェーンが無いので `/var/lib/fck/homes/claude/.claude/.credentials.json`（`0600`、`fck-worker`）と `~/.claude.json` に平文で入る。VM の外（Mac）には出ない。
- Box からの見え方：AI Box だけがこの HOME を同じパスで `rw` マウントし、`HOME` もそこを指す。Tool Box と他ベンダーの Box には見えない。Box の中の AI 自身は自分のトークンを読める（CLI が使うため避けられない）。持ち出しは、CONNECT プロキシが `api.anthropic.com` だけを通すこと（D9〜D11）と、封印直後の検査が `knownSecrets` にこのトークンの値を入れて照合すること（制御側は `sudo -u fck-worker cat` で読む）で抑える。
- 残るリスク：HOME が `rw` で残るので、AI が `~/.claude/settings.json` の hook・`CLAUDE.md`・auto-memory・`.gitconfig` などを書くと次の実行でも読まれる（監査 8c）。決定：Box ごとの使い捨て HOME に、認証に要る最小のファイルだけを制御側が渡し、終了後に資格情報だけを検証して書き戻す。実装は「本物の ClaudeExecutor」の単位で行い、それまでは決まった指示のカナリア以外で本物の `claude` を動かさない。作業木の `CLAUDE.md` が読まれるか（H2）もその単位で実測する。
- MCP の設定（監査 N1）：`buildClaudeArgs` は stdio のブリッジ（`boxTools.node`・`boxTools.mcpBridge`・broker の box パス）を渡し、能力トークンは設定の `env` に書く。設定は §10 のとおりファイルで渡す（argv にトークンが出ない）。カナリアの 2 回目でツールが現れなかったのは、systemd が `${FCK_BROKER_TOKEN}` を空文字に展開したため（§10）。ターン数は `--max-turns` で必ず渡す（1 回の submit に 3 ターン要った）。
- 結果（2026-12-20、claude-haiku-5-5、上限 3 回のうち 2 回）：1 回目は合格（submit から 1.26 秒で封印、claude が封印後 2.4 秒で自分で終了、接続先は `api.anthropic.com:443` だけ、約 0.001 ドル、本物のトークンを検査で検出）。2 回目は mcp-config の `${FCK_BROKER_TOKEN}` の形で試し、ツールが現れず封印されなかった（上の N1）。
- カナリアで確かめること：サブスクの認証が `--bare` 無しで通るか、トークンの更新に `api.anthropic.com` 以外のホストが要るか（要れば `CLAUDE_ALLOW_HOSTS` に足す）、`claude` が `HTTPS_PROXY` を守るか、stdio の MCP（ブリッジ）で `submit_<port>` が呼べるか、Graceful Seal & Drain の実測。

## 8. TreeStore（作業木とツリーの出し入れ、3a-1）

AI の Box も Tool の Box も「ツリー ⇄ 作業木」が要るので、共有の部品 `TreeStore` を 1 つ置く（`src/tree/`、安全の中核）。封印と証跡に載るツリーを決める部品なので、ミューテーションの対象にする。

- `materialize(tree, dir)`：空の（または無い）`dir` にツリーを展開する。`snapshot(dir, base) → tree`：`dir` の中身を `base` からの変更として取り込む。どちらも使い捨ての index（`GIT_INDEX_FILE`、呼び出しごとに 1 つ、終わったら消す）を使うので、並行に呼べる。
- **`snapshot` は必ず `base` の index から始める**（縦の一本 #3b-4）。空の index に `add --all` すると、Box が書いた `.gitignore` が追跡済みのファイルにも効いて、テストが封印から消える。`base` から始めれば、追跡済みのファイルは `.gitignore` に関係なく残り、消されたファイルは消えたと記録される。Box が新しく作ったファイルのうち無視されたものは入らない（リポジトリ自身の `.gitignore` の意味のまま）。
- **置き場の場所（監査 3a-1 D2）**：本番の bare の置き場（`trees.git`）と使い捨ての index の置き場（`scratch`）は、`fck-worker` から届かない場所（例：`/var/lib/fck-control/`、`fck-control` の `0700`）に置く。作業木（`/srv/fck/work`、`fck-tree` で共有）とは分ける。Box と同じ UID の何かが置き場や index を書き換えられると、封印のツリーを偽れるため。配線は 3a-2 で行う。置き場は `--object-format=sha1` で作る（下の空ツリーの名前が SHA-1 のため）。
- git は fcktory の bare の置き場（制御側の所有）に対して、`--git-dir`・`--work-tree`・`GIT_INDEX_FILE` を明示して呼ぶ。作業木は Box の作業の結果なので、そこからも呼び出し側の環境からも git を設定させない：`GIT_CONFIG_NOSYSTEM`・`GIT_CONFIG_GLOBAL=/dev/null`・`HOME=/nonexistent`・`core.hooksPath=/dev/null`・`core.fsmonitor=false`・`core.autocrlf=false`・`core.symlinks=true`、`safe.directory` は置き場のパスだけ（純関数 `gitCommand`）。属性も読ませない：`--attr-source=<空ツリー>`・`core.attributesFile=/dev/null`・`GIT_ATTR_NOSYSTEM=1`（監査 3a-1 B4。`--attr-source` は git 2.40 以上で、それより古い git では起動時にエラーになる。黙って無視されうる `attr.tree`（2.43 以上）は使わない、R2-N4。Box が書いた `.gitattributes` の `eol=crlf`・`ident`・`working-tree-encoding` で、触っていない追跡済みファイルの中身を置き場の外と中で変えられたため）。
- 作業木に別のリポジトリ（`.git` を持つ新しいディレクトリ）があると、git はそれを submodule の参照 1 行にして中のファイルを落とす。`snapshot` は git を呼ぶ前に、作業木の直下より下にある `.git`（ディレクトリ・`gitdir:` のファイル・symlink）を symlink を辿らずに探し、あれば `NestedRepository` で失敗する（純関数 `nestedGitEntries`。コミットの無いリポジトリや外の gitdir を指すファイルを git に開かせないため、監査 3a-1 N4）。名前はファイルシステムが `.git` と取りうる綴りで照合する：大文字小文字（APFS・HFS+・NTFS は区別しない）、HFS+ が無視する文字、NTFS が落とす末尾のドットと空白、NTFS の短い名前 `git~1`（監査 3a-1 R2-B1。macOS で `sub/.GIT` が素通りし、中のファイルが submodule の参照 1 行に消えた）。二重の守りとして、取り込んだ後にも `base` に無かった gitlink を確かめる（`newGitlinks`）。作業木の直下の `.git` は git が常に無視する名前なので、ただ入らない。
- 同じ走査で、通常のファイル・ディレクトリ・symlink 以外（FIFO・ソケット・デバイス）があれば `SpecialFile` で失敗する（監査 3a-1 R2-B3。`.gitignore` の名前の FIFO で `git add` が永久に止まった）。git の呼び出しはすべて時間の上限（既定 2 分）で殺す。
- git が Box の作業木を読む呼び出し（`add`）の失敗では、git のエラー文を `TreeError` に入れない（終了コードだけ）。作業木の中の symlink を通じて、外のパスやファイルの中身がエラー文に出るため（監査 3a-1 R2-B1）。置き場だけを読む呼び出しの失敗は、git の言葉をそのまま入れる。
- ツリーの名前は 40 か 64 桁の小文字 16 進だけを受け付け、git を呼ぶ前に `BadTree` で拒否する（`-q` や `HEAD` が引数として渡らない）。

### 制御側と Box の UID の違い（縦の一本 3a-10）

- 決定：**共通グループ `fck-tree`＋setgid のディレクトリ**。`fck-control` と `fck-worker` を `fck-tree` に入れ、作業木の置き場 `/srv/fck/work` を `fck-control:fck-tree 2770` にする（`provision.sh`）。`materialize` は展開したディレクトリに `g+rwx`（setgid 付き）、ファイルに `g+rw` を付ける（`groupWritable`）。Box はこれで既存のファイルを書き換え、新しいファイルも作れる。
- Box が `umask 077` や `chmod 000` でグループから（所有者からも）取り上げたものは、`snapshot` の直前に **worker の UID で** 2 段の `find` を走らせて戻す（本番の部品 `openForReadingAs`、`src/tree/worker.ts`）：まずディレクトリに親から順に `u+rwx,g+rwX`（`-exec … ;` は find が中に入る前に走るので、何段重ねた `chmod 000` でも開ける）、次に Box のファイルに `u+rw,g+rwX`。symlink は辿らない。所有者は自分のファイルの権限をいつでも変えられるので、Box が何をしても制御側が読めない・消せない状態にはならない（監査 3a-1 B5、Lima で 3 段の `chmod 000` を確かめた）。この時点で Box は止まっていること（3a-2 で保証する）。展開したファイルのグループの権限は `g+rwX`（実行できるものには `g+x`、監査 3a-1 N2）。展開でも取り込みでも、ツリーの中の symlink は辿らない。
- 採らなかった案：worker の UID で取り込む（git の置き場を worker が書けることになり、Box と同じ UID の別の Box が置き場を壊せる）。ACL（Box が `chmod` で mask を下げられ、結局 worker として戻す手順が要る）。
- Mac は Box も同じ UID なので、共通グループは要らない。ただし Box は自分のファイルに `chmod 000` を掛けられるので、Mac の TreeStore には `openForReadingLocal`（`chmod -R -P u+rwX`、symlink を辿らない）を `openForReading` として渡す（監査 3a-4 B5）。

## 9. ログインと使い捨て HOME（Gemini 8c、3a-1・3a-2）

- **ログインは長期トークン**（持ち主の決定、2026-12-20。根拠は technical-decisions のガードレール 3：工場のコードは CLI の認証ファイルを読まず、`setup-token` などの公式の仕組みだけを使う）。`claude setup-token` のトークンを VM の `/var/lib/fck-control/claude-oauth-token`（`fck-control` の `0600`、Box から見えるパスには置かない）に保存し、制御側だけが読む（`readClaudeToken`、`src/sandbox/claude/token.ts`：symlink を辿らない 4 KiB 以下の通常のファイルで、`sk-ant-` に url-safe の文字だけの形。形の検査は純関数 `parseOauthToken`、安全の中核）。Box には環境変数 `CLAUDE_CODE_OAUTH_TOKEN` としてだけ渡す（`claudeEnv`）。
  - 実測（2026-12-20、claude 2.1.353、本物 3 回、Box の中）：トークンだけで `--bare` なしの `claude -p` が通り、接続先は `api.anthropic.com` だけで、ほかの宛先で詰まらない（約 0.001 ドル）。`rate_limit_event` も読める（`rate_limit_info` の `status`・`resetsAt`（秒）・`rateLimitType`・`overageStatus`・`unifiedWindows.<窓>.utilization`・`usageScopes`）。
  - `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` は**付けない**：付けると claude は権限のモードを default に強制し、Bash を claude 自身のサンドボックス（socat が要る）の中でしか動かさなくなり、Box の中では Bash が一切使えなかった。付けなくても claude の子プロセスの環境にトークンは無い（`child=0`）。一方、Box の中のどのプロセスからも `/proc/<claude の pid>/environ` でトークンが読める（`claude=1`、同じ UID・同じ pid 名前空間。scrub の有無に関わらない）。持ち出しを抑えるのは、通信先を `api.anthropic.com` だけにすることと、封印直後の秘密の検査（knownSecrets にトークン）。封印直後の秘密の検査は、このトークンの値を必ず knownSecrets に入れる。
  - **制御側のプロキシでトークンを差し替える方式（検証だけ、見送り）**：Box には偽のトークンを渡し、制御側のプロキシが `api.anthropic.com` 宛ての通信に限って本物に差し替える案を、2026-12-20 に Mac の Box の外で claude 2.1.353 を使って確かめた（別スレッドの検証。道具は `proxy.mjs`）。**サブスクのトークンでは見送り**で、規約ガードレール 3 も変えない（持ち主決定）。今の方式（`setup-token` の長期トークンを env で渡し、`credentials: "omit"`）で確定。将来 `authProfile: "api_key"` を足すときの材料として残す（API キーなら、外のプロキシで差し込むのが公式の推奨。secure-deployment の手引き）。
    - (a) `HTTPS_PROXY`＋`NODE_EXTRA_CA_CERTS`（一時 CA で全ホストの TLS を終端）：claude は一時 CA を受け入れた。CONNECT の宛先は `api.anthropic.com:443` だけ。偽のトークンは `Authorization: Bearer` にだけ載り、ほかのヘッダー・URL・本文には出なかった。Bearer が付いた宛先は `/v1/messages?beta=true`・`/api/claude_code/settings`・`/api/claude_code/policy_limits`・`/api/claude_cli/bootstrap`・`/api/eval/sdk-*`、付かなかった宛先は `/api/directory/server-urls`・`/api/event_logging/v2/batch`。`anthropic-beta` に `oauth-2025-04-20` が入る。
    - (b) `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`（平文の中継）：届いたのは `HEAD /api/hello` と `POST /v1/messages?beta=true`（Bearer 付き）だけ。(a) で見えた settings・bootstrap などは届かず、claude が送らなかったのか、中継を通らず直接出たのかは確かめていない。
    - 確かめていないこと：差し替えた本物のトークンをサーバが通すか、Box（bwrap・Seatbelt）の中で同じに動くか、Linux の claude が一時 CA を受け入れるか。
- **Mac で動かすとき**：`scripts/mac/claude-token.sh`（持ち主が手で実行）が `~/.fcktory-claude/oauth-token`（フォルダ 0700、ファイル 0600）に保存し、`fcktory run --token-file ~/.fcktory-claude/oauth-token` で読む（Mac の既定にはしていない）。claude は使い捨ての HOME で動かし、普段の `~/.claude`・`~/.claude.json` と Keychain は `sandbox-exec` で断つ。新しいトークンは同じフォルダに書いてから置き換えるので、途中でやめても前のものが残る。標準入力・出力・エラーのどれかが端末でなければ、発行の前に断る。どう終わっても画面と履歴を消し、保存しなかったときは、発行済みのトークンが有効なことと取り消し方を伝える。偽の claude での試験は `test/cli/mac-claude-token.test.ts`（`FCK_SANDBOX_IT=mac` で、Box の中の claude に env で届き、Box からファイルは読めないことも確かめる）。
- **トークンの作り直しと漏れたとき**：保存は `scripts/lima/claude-token.sh`（持ち主が手で実行。`--cloud` ならクラウドの機械。ブラウザで出たコードを貼るだけで、トークンは機械の中の `claude-login.py` が `setup-token` から受け取って保存し、画面に出ない）。月 1 回を目安に作り直す。漏れたら、claude.ai の 設定 → アカウント → ログインしている場所 で Claude Code のトークンをログアウトしてから、このスクリプトで作り直す。
- **Box の HOME**：Box ごとに空の HOME（Linux は `/var/lib/fck/box-homes/<id>`、`fck-worker` の `0700`）を作り、`.claude.json`（`hasCompletedOnboarding: true` だけ）と、制御側が持つ固定の `.claude/settings.json`（`DISABLE_AUTOUPDATER` だけ。hooks・plugins・MCP サーバは無い）を `0600` で置く（純関数 `homeSeed`）。資格情報のファイルは置かず、Box の HOME から何も読まず、何も書き戻さない（監査 3a-1 B1・B3・D1・R2-B2 はこれで解消）。永続のベンダー HOME は使わない。claude が作る `.claude.json`・`policy-limits`・`remote-settings`・`backups`・`projects`（transcript）・`sessions`・`plugins` は、HOME と一緒に消える。
- HOME を消すときは、symlink ならリンクだけを消し、ディレクトリなら親から順に `u+rwx` を戻してから（macOS は `/bin/chmod -R -P`、物理走査で symlink を辿らない）消し、何か残れば失敗にする（Box が `chmod 000`・`500` のディレクトリを残しても消える。監査 3a-1 B2）。Box を開くときに前の同じ id の HOME を消せなければ、そこで起動を止める（使い回さない）。HOME に書くファイル（MCP の設定など）は一意の一時ファイルを経て置く（監査 3a-1 N1）。
- I/O は `openEphemeralHome`（`ephemeral-home.ts`）。ファイル操作は Box の UID で行う（Linux は `sudo -u fck-worker` の `sh -c 'umask 077 … mktemp … mv'`・`find … chmod`＋`rm -rf`、Mac とテストは手元のファイル操作）。

## 10. Box の止め方と後始末（3a-2）

- **一時停止（`freeze`・`thaw`・`status`）**：`Box` に足した。`freeze` は Box のプロセスをその場で止め、捕まえられる信号は使わない。`status` は `running`・`frozen`・`exited`。`terminate` は、止まっていればまず再開してから SIGTERM を送る（止まったままでは後始末の処理が走らない）。適合テスト F1・F2・F3。
  - **全部が止まるのは能力 `freezesAll` のドライバだけ（監査 3a-2 B4）**：Linux は unit の cgroup を `systemctl --user freeze`・`thaw`（cgroup v2 の freezer。セッションやグループを作り直した子も止まり、止まったままでも SIGKILL で回収できる）。`freezesAll: true`。止まっている間はファイルが変わらないので、封印のツリーは止まった Box からも取り込める（縦の一本 3a-1・3a-8、監査 3a-1 H1）。
  - Mac はプロセスグループへ SIGSTOP・SIGCONT で、`setsid` した子はグループの外にいて止まらず、Seatbelt の `(allow signal (target same-sandbox))` で親に SIGCONT を送って Box ごと再開できる（Gemini が再現）。Seatbelt にはこれを塞ぐ手段が無いので `freezesAll: false` と宣言し、`status` も「止めた」ことしか言わない。**本物の ClaudeExecutor は `freezesAll` が false のドライバでは、`terminate` で Box を終わらせてからツリーを取り込む**（Mode A の既知の制約）。F3 は、setsid した子が凍結の後も書き続けないことを `freezesAll` のドライバで確かめ、そうでないドライバでは宣言を確かめる。
- **外から殺された Box（3a-6）**：ドライバが自分で送っていない SIGKILL・SIGTERM で終わり、実行時間の上限でもメモリの上限でもないときは `reason: "reclaimed"`（別の制御プロセスの sweep・運用者）。Box 自身の SIGABRT などは `exited` のまま。純関数 `markExit`、適合テスト R1。
- **制御側が死んだら Box も止まる（4-2）**：
  - Linux：Box ごとに見張りの unit（`fck-watch-<世代>-<id>.service`、fck-worker のユーザー manager、`--pipe --collect`、`TasksMax=8`）を Box より先に起こす（`buildWatcherArgs`）。見張りの標準入力は制御側が持つパイプで、`systemd-run --pipe` はその fd をそのまま unit に渡す。制御側がきれいに閉じるときは 1 バイト書いてから閉じ、見張りは何もせず終わる。1 バイト無しの EOF は制御側の死で、見張りは Box の unit に `systemctl --user kill --signal=SIGKILL` を 10 秒のあいだ 1 秒ごとに送る（制御側が Box の unit を作っている最中に死んでも取り逃さない）。制御側が SIGKILL で単独で死んでも、制御側の cgroup ごと殺されても、書き口が閉じて EOF になる。
  - 前の形（3a-2 の最初）は、unit の外殻の sh が bwrap の横で `/proc/<制御側の pid>/stat` の開始時刻を 1 秒ごとに見ていたが、見張りが Box と同じ cgroup にいたため、`freeze` 中に制御側が死ぬと見張りも凍って Box が残り（監査 3a-2 B3、適合テスト L2）、Box が `TasksMax` に達すると見張りが fork できずに Box を殺し、ホストのパスを Box の stderr に出した（N1）。`/proc` が `hidepid=2` だと動かない（N5a）。別の unit にしてこの 3 つが消えた。その前の FIFO の形は、見張りが FIFO を開く前に制御側が死ぬと永遠に待った（L1 で再現）。パイプは制御側が先に作って渡すので、この待ちは起きない。
  - Mac：Box とは別のプロセスグループの見張り（`sh -c 'cat >/dev/null; kill -KILL -- -<pgid>'`）を起こし、その標準入力を制御側が持つ。制御側が死ぬと EOF で Box のグループを殺す。Box が先に終われば見張りも止める。Box のコマンドをシェルで包むと環境変数が増える（D7）ので、包まない。
  - どちらの見張りも Box の外（pid 名前空間・cgroup の外、Seatbelt の外）にいるので、Box からは見えず殺せず、凍らない。適合テスト L1（別の Node の制御プロセスに Box を開かせ、SIGKILL する）、L2（`freeze` してから SIGKILL する）。
- **世代つきの sweep（4-1 の隔離側、m2-contract §13）**：Box の名前の世代は、エンジンの `Controller` の id の SHA-256 の先頭 16 桁（`controllerGeneration`。id には unit 名に使えない文字がありうる）。ドライバは `controllerId` を受け取り（無ければプロセスごとのランダムな id）、unit 名は `fck-box-<世代>-<id>.service`、Box ごとのディレクトリも世代つき（Mac は記録の `owner` に世代と一時ディレクトリのパス）。`sweep(liveControllers)` は、ストアの `liveControllers`（期限内の lease を持つ controller）を読む Effect を呼び出し側から受け取り、**Box の一覧を取った後で**それを読む（監査 3a-2 N2：一覧の前に読むと、その間に lease を取って Box を開いた controller の Box を古い一覧で誤って殺しうる）。そのうえで純関数 `reclaimable` で決める：世代の無い古い名前の Box、生きている controller の世代に無い Box、自分の世代でもこのプロセスが開いていない Box（同じ id の前のプロセスの取り残し）を回収する。lease を持たずに箱を使うもの（`fcktory do plan` の試し、工程の `.ts` の読み取り）は、ドライバを `leaseless: true` で作る。ドライバが自分の世代を「生きている」と書き（`fck-leaseless-<uid>/<pid>.<世代>`）、sweep のときに同じ所を読んで足す（適合テスト S5、`src/sandbox/leaseless.ts`、2026-12-27、#55）。置き場は、そのドライバの sweep が見る範囲と同じ：Linux は箱を置く `runDir`（`/run/fck`）、Mac は `TMPDIR`（Mac の sweep はほかの `TMPDIR` の箱に触れない）。生きている別の controller の Box は殺さない（適合テスト S2）、lease の無い controller の Box は回収されて `reclaimed`（S3）。隔離の層はストアに依存しない（一覧は引数）。lease の `generation`（Run ごとの番号）は Box の名前に入れない。
- **unit 名の読み方は 1 つ（監査 3a-2 B2）**：`boxOfUnit` だけが unit 名を読み、`parseBoxUnits` もそれで絞る。id は spec が許すもの（小文字、32 文字まで）。前は `parseBoxUnits` が世代の無い時代の 32 文字の上限のままで、id が 16 文字以上の Box を sweep が回収できなかった（Box のディレクトリだけ消えていた）。適合テスト S3 は 32 文字の id で確かめる。
- **Mac の後始末（監査 3a-2 B5・N3）**：Box の `TMPDIR` は、Box の HOME と同じ `removeTreeSync`（`chmod -R -P u+rwx` の後で消す）で消し、消せなくても Scope の解放は失敗にしない（次の sweep が消す）。sweep は記録ごとに後始末し、1 件の失敗で残りを止めない。記録は一意の一時名（先頭が `.`）に書いてから `rename` し、sweep は `.` で始まる名前と、読む前に消えた記録を飛ばす。`opened` への登録は Scope に結ぶ。
- **固定パス（3a-5）**：Linux のマウントは host と box を別にできるので、作業木を Box の中では `/work` に見せられる（AI の見る絵や transcript にホストのパスが出ない）。Mac は同じパスしか見せられない。能力 `remapsPaths`（Linux true・Mac false）として宣言し、適合テスト A9 で確かめる。
- **MCP の設定はファイルで（3a-7）**：`buildClaudeArgs` は argv に設定ファイルのパス（`mcpConfigPath`）だけを載せ、能力トークンを含む中身（`mcpConfig`）は呼び出し側が Box の HOME の中に 0600 で書く。argv・`ps`・unit の説明にトークンが出ない。claude 2.1.353 がパスで渡した設定で MCP サーバにつなぐことは、存在しないモデル名でトークンを使わずに init の行を見て確かめた。
- **systemd の `$` の展開**：systemd は unit のコマンド行の `${VAR}` と単独の `$VAR` を自分の環境（fck-worker のユーザー manager）から展開し、`$$` を `$` にする（2026-12-20、systemd 255。`%` は展開されなかった）。そのため `systemd-run` の `--` 以降の引数は、すべて `$` を `$$` にして渡す（純関数 `buildSystemdRunArgs`）。直す前は、Box の argv の `${HOME}` が `/var/lib/fck-worker` に、`${FCK_BROKER_TOKEN}` が空文字になっていた。カナリアの 2 回目（`${FCK_BROKER_TOKEN}` を mcp-config に書いた形）でツールが現れなかったのはこのため。適合テスト A10 が、argv と環境変数の `${HOME}`・`$$`・`$HOME`・`%n` がそのまま届くことを確かめる。
- **取り消しで Box を止める口（契約の追補 2 の監査 R2-N2）**：口は `AiExecutor.run` の fiber の中断（Effect の interrupt）に置く。ClaudeExecutor は `run` の中で Box を Scope に結び、その Scope に「まだ終わっていない Box を `terminate(drainMs)`（止まっていれば再開してから SIGTERM、猶予の後に全回収）」の後始末を付ける。中断されれば後始末が走り、最後は Scope を閉じたドライバが cgroup・プロセスグループごと回収する（`terminate` が失敗しても回収は残る）。エンジン側の仕事は、`run.cancelled` を見たら実行中の `run` の fiber を中断すること（エンジン列、契約 §11）。submit の後に届いた取り消しでは、Box はすでに止まっていて（`freeze`）、ツリーも取り込み済み。後始末は同じで、封印するかどうかはエンジンが決める。
- **置き場の配線（監査 3a-1 D2）**：本番の `trees.git` と scratch は、ClaudeExecutor・SnapshotToolRunner を組み立てるときに `/var/lib/fck-control/`（`fck-control` の 0700）の下を渡す。そこを組み立てる単位（3a の後半・3b）でこの場所を使う。

## 11. 本物の ClaudeExecutor（3a-3〜3a-5）

> M4-2a（2026-12-22）で、共通の実行部（`src/sandbox/ai/box-executor.ts`）と claude のアダプタ（`src/sandbox/claude/adapter.ts`）に分けた。以下の `claude/executor.ts`・`classifyOutcome` の今の場所と分担は [`m4-adapters.md`](m4-adapters.md)。

`AiExecutor` の別の Layer。イベントは書かず、観測を `observe` で返すだけ（m2-contract §4-2）。親の決定（2026-12-20）を含む。

- **置き場所**：オブジェクト置き場は `/var/lib/fck-control/trees.git`、scratch は `/var/lib/fck-control/scratch`（fck-control 0700）。作業木は `/srv/fck/work/<execId>`（名前は execId だけで決め、再開した別のプロセスからも見つかる）で、Box からは `/work` に見える（3a-5）。HOME は Box ごとに作り直す（§9）。
- **流れ**：トークンを読む（読めなければ `auth_required`、Box は開かない）→ 入力のツリーを作業木に出す → HOME に MCP の設定を書く（能力トークンは argv にも env にも出ない、3a-7）→ プロンプト（`renderPrompt`）を stdin に渡す → stdout を 1 行ずつ `readStreamLine` で観測に変える → submit を待つ。
- **submit の合図**：実行器が `Bells` の通知ごとに、ストアのその exec の行を読む（`readExecState`、中核。1 秒の保険のポーリング付き）。`sealing` なら submit、`failed`（schema_unmet）なら Box を止めて終わる。`BrokerHost` に口は足さない。
- **submit の後**：`freezesAll` のドライバ（Linux）では、freeze → 作業木の取り込み → 秘密の検査（knownSecrets はトークンと能力トークン）→ thaw → drain（6 秒 → SIGTERM → SIGKILL）。ツリーは submit の瞬間のもの。`freezesAll` でないドライバ（Mac）では、terminate で Box を終わらせてから取り込む（ツリーは Box が終わった瞬間のもの。Mode A の既知の制約）。取り込みには大きさ・件数・時間の上限を付け（3a-1 監査 N3）、超えたら `sandbox_violation` か型付きの失敗。
- **結果の分類**（`classifyOutcome`）：submit があればそれだけで決まる（ツリー、または `secret_detected`・`sandbox_violation`）。無ければ、実行器の上限（`timeout`・`idle_stalled`）、Box の上限（実行時間は `timeout`、メモリは `crash`）、拒否された枠（`quota_exhausted`）、API の状態（401・403 は `auth_required`、429 は `rate_limited`）、外から回収された Box（`lease_lost`）、result の行の前に死んだ（`crash`）の順。それ以外は `no_submit`。
- **使用量（親の決定、エンジン列の取り消しの監査 N1）**：使用量（tokens と、result の `total_cost_usd` を含む費用）は、`run` が値を返す前に**すべて `observe` で記録し終え、戻り値の使用量は 0** にする。interrupt されたときも、それまでに受け取った分は記録済み。tokens は assistant のメッセージごとに逐次（同じメッセージの行が usage を繰り返すので、メッセージの id ごとに増えた分だけ）、費用は result の行で 1 回。tokens は input・output・cache の作成・cache の読み込みの合計。
- **プロンプト**：指示の雛形、終わり方（ポートごとの `mcp__<server>__submit_<port>` とスキーマ）、前のノードの出力、検査の結果と報告。報告は末尾 16 KiB、前の出力は先頭 16 KiB で切り、中のバッククォートより長いフェンスで囲む。報告の中身は AI が書いたコードの出力なので、AI に見せてよい（親の決定）。
- **Box の stdout は信頼しない（監査 3a-3 B1〜B3）**：claude の子は stdout を受け継ぎ、`/proc/<claude の pid>/fd/1` にも書けるので、stream-json の行は Box の中の誰でも書ける。`readStreamLine` は 1 行 1 MiB・覚える id 64 件・1 行の activity 32 件・1 つの event の窓 16 件までで、費用と tokens は増やすだけで減らさない（多めに数える側）。result が 2 行以上なら API の状態では分類しない（偽の 429 で再試行させない）。submit の真偽はストアと TreeStore だけが決める。
- **活動の要約（gist80）**：ファイルのパス（末尾 80 文字）、Bash は `description` か、コマンドの最初の語だけ。1 行目だけで、制御文字と書式文字を先に除いてから、`sk-ant-` で始まる文字列と secret-scan の型（`redactSecrets`）を伏せる（イベントのログと UI に残るため、コマンド全体は入れない）。
- **再開の seal**：作業木を取り込み直して秘密の検査をする。Box が残っていないことを確かめてから読む。作業木が無ければ `SealRejection` の `lease_lost`（再試行は原稿の retry 次第。ストアの受理はエンジン列）。この経路のツリーは Box が止まった瞬間のもので、submit の後に書かれた分（最長で見張りの 1 秒＋drain）を含みうる（許容）。
- **取り消し**：駆動部が `run` の fiber を interrupt する（エンジン列）。実行器は Box を Scope に結び、interrupt で `terminate(drainMs)` が走る。interrupt の後は何も返さない。
- **資格情報**：§9 の方式で確定（setup-token の長期トークンを env、`credentials: "omit"`）。
- **単位**：3a-3（中核の純関数 `renderPrompt`・`readStreamLine`・`classifyOutcome`）、3a-4（Layer、偽の claude で失敗の種類ごとの結合テスト、取り込みの上限）、3a-5（再開の seal、後片付けの定期実行、本物の claude で受け入れ 2 回まで、H2 の実測）。

### 11-1. 3a-4（Layer の本体）の設計

- **置き場所と大きさ**：`src/sandbox/claude/executor.ts`（`claudeExecutorLayer(options)`、殻。ドライバと同じく適合・結合テストで守る）、`src/store/executions.ts` に `readExecState(execId)`（読むだけ、中核）、`src/tree/store.ts` に取り込みの上限と変わったファイルの読み出し（中核）。src の差分は 400 行前後の見込み。
- **名前**：execId は `<runId>:x<n>:<nodeId>` で、Box の id（`[a-z0-9][a-z0-9-]{0,31}`）にもパスにも使えない。Box の id・作業木・HOME の名前は `x` ＋ SHA-256(execId) の先頭 24 桁（`execKey`）。execId だけで決まるので、再開した別のプロセスも同じ作業木を見つける。
- **要るもの**：`SandboxDriver`・`TreeStore`・`ReadSql`・`Bells`。オプションは claude のパス、使う組み込みツール、`maxTurns`、作業木と HOME の根、`HomeFs`、トークンのファイル、Box の上限、drain の時間、無音の上限（既定 10 分）、検査の報告を読む関数（`ArtifactRef.uri` の file URL、上限つき）。
- **`run` の手順**：
  1. `binding.cli` が claude でなければ PartDefect。`req.broker` が `socketPath` でなければ PartDefect（Box には in-process の handler を渡せない）。
  2. トークンを読む。読めなければ `failed{auth_required}`（Box を開かない、使用量 0）。
  3. 作業木を作り直して `materialize(inputTreeSha)`。HOME を開き、MCP の設定を HOME に書く。
  4. Box を開く：Linux は作業木を `/work` に、Mac は同じパスに見せる（`remapsPaths`）。通信は proxy＋`CLAUDE_ALLOW_HOSTS`、broker は `socketPath`、env は `claudeEnv`。stdin にプロンプトを書いて閉じる。
  5. 並べて走らせる：stdout の行 → `readStreamLine` → `observe`（無音の時計もここで進める）、stderr は末尾だけ持つ（ログには出さない）、submit の合図（Bells ＋ 1 秒の保険、`readExecState`）、`timeoutMs` と無音の上限。
  6. submit（`sealing`）を見たら：`freezesAll` なら freeze → 取り込み → 秘密の検査 → thaw → drain（6 秒 → SIGTERM → 2 秒 → SIGKILL）。そうでなければ drain → 取り込み → 検査。broker が `failed`（schema_unmet）なら Box を止める。上限なら terminate。
  7. Box が終わり、stdout を読み終えてから（result の行の費用まで observe し終えてから）`classifyOutcome`。戻り値の使用量は 0。
- **取り込みと検査**：`snapshot(workDir, inputTreeSha)` の失敗のうち、特殊ファイル・入れ子の `.git`・上限超え（大きさ・件数・時間。3a-1 監査 N3）は `sandbox_violation`、それ以外は PartDefect。変わったファイル（上限つき、文字として読めるものだけ）を `scanSealed` に渡す。knownSecrets はトークンと能力トークン。protectedPaths はオプション（既定は空）。今の CLI（`src/run/live.ts`）は渡さないので、封印では照合しない。方針の protectedPaths を読むのは、Gate の危険度の判定（`assessGateRisk`）。
- **中断**：fiber が interrupt されると、Box の Scope の後始末（`terminate(drainMs)`、最後はドライバの回収）と HOME の削除が走る。作業木は残す（再開の seal が読む。掃除は 3a-5）。observe は逐次なので、受け取った分の使用量は記録済み。
- **試験**：偽の claude（stream-json を出し、MCP のブリッジで submit する Node のスクリプト）で、Lima と Mac の結合テストを失敗の種類ごとに書く：submitted、no_submit、timeout、idle_stalled、secret_detected（作業木にトークンを書いてから submit）、sandbox_violation（FIFO を置いてから submit）、schema_unmet、auth_required（トークンのファイル無し）、quota_exhausted（rejected の rate_limit_event）、interrupt（Box が残らず、使用量は記録済み）。Mac でも走る組み立ての単体テストは、偽の SandboxDriver で書く。
- **実装で決めたこと（3a-4、2026-12-20）**：
  - 変わったファイルの読み出しは `TreeStore` の型に足さず、同じ Layer が出す別のサービス `TreeDiff.changedFiles(base, tree, maxBytes)` にした（`test/tools` のスタブを壊さないため）。置き場から読み（作業木は読まない）、symlink はリンク先の文字列、中身は latin1 で文字にする（どんなバイトの間でも ASCII のトークンがそのまま残る。「文字として読めるものだけ」より広く見る）。`maxBytes`（既定 64 MiB）を超えたら `OverLimit` → `sandbox_violation`。
  - 取り込みの上限は `treeStoreLayer` の `snapshotLimits`（既定：件数 10 万・大きさ 1 GiB・時間 5 分）。超えたら `TreeError` の `OverLimit` で、実行器は `sandbox_violation` にする。時間切れで git の子プロセスは SIGKILL。
  - submit の JSON は `scanSealed` の `submission` として JSON の文字列のまま 1 行で検査する（パスは `(submission)`）。秘密が 1 つでもあれば `secret_detected`、protectedPaths だけなら `sandbox_violation`（純関数 `refusalOf`）。
  - broker が schema で exec を `failed` にしたら、実行器は Box を止めて `schema_unmet` を返す（`RunFacts.limit` に `schema_unmet` を足した。ストアの行が根拠で、Box の言葉ではない）。それ以外の終わった状態（superseded など）は Box を止めるだけ。
  - stdout は `takeLines`（1 行 1 MiB を超えた行は丸ごと捨て、溜めるのも 1 MiB まで）で行に分ける。無音の上限は `node.idleTimeoutMs` があればそれ、無ければオプション（既定 10 分）。
  - protectedPaths の `changedPaths` は、足された・変わったファイルと消したファイル（`TreeDiff.deletedPaths`）。パスの名前も秘密の検査に掛ける（監査 3a-4 B1・N3）。
  - 秘密の検査は行に分けず、内容の全体を規則ごとに 1 回探して、当たった所だけ行番号を数える（監査 3a-4 B4）。submit の値は JSON の文字列と、書かれたままのすべての文字列（キーも）を見る（B2）。gist80 も knownSecrets を丸ごと伏せる。
  - **2 つ目の検査（2026-12-26）**：`scanSealed` が何も見つけなければ、同じもの（変わったファイルの中身、変わった・消したパス、submit の値）を gitleaks 8.30.1 でも探す（`src/sandbox/ai/gitleaks.ts`、`boxExecutorLayer` の必須のオプション `findsSecrets`）。見つかれば `secret_detected`、探せなければ PartDefect で、木は受け取らない。再開の seal も同じ。理由と限界は `docs/technical-decisions.md` の「封印する木の秘密を gitleaks でも探す」。
  - **どこにあったか（2026-12-27、`src/sandbox/ai/secret-places.ts`）**：`secret_detected` の `node.failed` の `detail` に、件数と先頭 5 件の「ファイル:行（決まり）」を入れる。`do` の報告の「工程が失敗しました（…）」にそのまま出る。gitleaks には今までどおり有無しか聞かず、当たったときだけ、対象を半分ずつに分けて調べ直してファイルを知る（決まりの名前は `gitleaks` とだけ書き、行は書かない）。値は受け取らず、書かない。ファイル名は AI が決めるので、長さを切り、隠れた文字を見える形にする。名前に秘密らしいものがあれば（2 つの検査で見る）名前を出さない。名前の一覧と報告の文章で当たったものは「ファイル名」「報告の文章」とだけ書く。調べ直しの失敗と 30 秒の時間切れは「場所は分かりません」になり、断る判定は変わらない。
  - 上限で止めると決めた後も、Box を止めてからストアをもう一度読み、その間に入った submit を取り込む。残った作業木は `openWork`（Linux は `openForReadingAs`）で開いてから消す。
  - 再開の `seal` は 3a-5 で入れた（§11-2）。

### 11-2. 3a-5（再開の seal・後片付け・broker の秘密検査・受け入れ）

- **再開の `seal`**（`ClaudeExecutor.seal`）：`binding.cli` が claude でなければ PartDefect。`driver.sweep(liveControllers)` で取り残しの Box を回収する（前のプロセスの Box、lease の無い controller の Box）。ストアの exec が `sealing` でなければ PartDefect。そのうえで作業木（`<workRoot>/<execKey>`）が無ければ `lease_lost`（この順は監査 3a-5 N3）。長期トークンが読めなければ `auth_required` で拒否する（`run` と同じ扱い。`SealRejection` に足した。トークンの断片を探せないまま封印はしない）。拒否なら run は終わらず、ノードの retry が決める。ストアの `refusesSeal` も `sealRefused` 付きの `auth_required` を受け付ける。PartDefect は run を `crash` で終わらせる（drive の `driveRecorded`）ので、使うのは本当に部品が壊れたとき（ストアが読めない、exec が `sealing` でない、取り込みの git が失敗した、sweep が壊れた）だけ（レビュー #1・#7）。`run` と同じ取り込みと検査（`takeTree`：特殊ファイル・入れ子の `.git`・上限超えは `sandbox_violation`、秘密は `secret_detected`）で、knownSecrets は長期トークンと、`Secrets` があればその exec の能力トークン。使用量は 0。
  - 残る穴（既知の制約、監査 3a-5 N5）：1 ホスト 1 controller が前提。lease がまだ生きている**別の** controller の Box は sweep で止まらない。その controller はこの run の lease を失っているので、その drive が `run` の fiber を中断して Box を止める（§13）。それまでに書かれた分は取り込みに入りうる（§11 の「submit の後に書かれた分」と同じ扱い）。その間の `openForReadingAs`・`walkTree`〜`git add` は動いている Box と並ぶので、symlink の張り替えの窓も残る。複数の controller を同じホストで動かすとき（M3 以降）に、再開の seal が `driver.alive` を見て待つ・止めるを足す。
  - 能力トークンは `fck_cap_` ＋ 43 文字（`newCapability`、監査 3a-5 B3）。規則 `fcktory-capability` が値を知らずに見つけるので、再起動の後も、`Secrets` が見えない配線でも検査できる。`Secrets` があれば（seal を呼ぶ drive の文脈から引く）その値も knownSecrets に入れる。
- **後片付けの定期実行**（`src/sandbox/claude/sweeper.ts`）：`sweepLeftovers` は `driver.sweep(liveControllers)` の後、作業木の根と HOME の根を一覧してから（一覧の後でストアを読む。§10 の N2 と同じ順）、消してよい exec（`sweepableExecs`、中核）の鍵だけを消す。
  - 消してよいのは**このストアの** exec で、`running`・`sealing` でないもの、または `running`・`sealing` のままでも run が終わった（取り消し・crash。その行は `sealing` のまま残る）か scope が古くなったもの（レビュー #2・#8）。ストアに無い鍵は消さない（同じ根を使う別のストアの、動いている Box のものかもしれない。レビュー #3）。
  - ドライバの `alive`（Linux：読み込まれている `fck-box-*` の unit、Mac：残っている記録。適合テスト S4）に入っている Box の鍵は、ストアが何と言っても消さない（監査 3a-5 B1）。`alive` が答えられなければ何も消さない。
  - 消せると分かってから（Box も無くなってから）`settleMs`（既定 60 秒）経つまで待つ（レビュー #6）。生きている controller の Box は、ストアの行が終わった後も drain と kill の猶予（最長で約 9 秒）のあいだ動き続け、その作業木に制御側が触ると、Box が symlink を張り替える競争にさらされる。その controller が自分で Box を止めるか、lease が切れて driver の sweep が回収するまでの時間を待つ。
  - 消すのは `x` ＋ 16 進 24 桁の名前だけ。作業木は `openWork`（Linux は `openForReadingAs`。sticky bit も落とす、レビュー #9。起点の下は `find -execdir` で、`PATH_MAX` を超える木も開ける、監査 3a-5 B2）で返してもらってから `rm -rf` で消し（残りは `lstat` で確かめる）、HOME は `HomeFs.remove`（`chmod 000` でも消える）。1 件消せなくても残りは続け、次の回に回す。ストアが読めなければ木は何も消さない。`brokerDir` を渡せば、済んだ exec の `<key>.sock`（前のプロセスの取り残し）も消す。`sweeperLayer` は組み立ての時に 1 回、その後 `Controller.leaseMs / 3` ごとに回し（正でない lease なら 10 秒ごと）、Scope を閉じると止まる。HOME の一覧のために `HomeFs.list` を足した（Linux は fck-worker で `ls -A`）。
- **broker 側の秘密検査**（3a-4 レビュー #3・#9 の前段）：`submitBrokerLayer(execId, capability, { screen })` の `screen` が問題を返した提出は、スキーマ違反と同じく `rejectSubmission` で数えて拒否し、`exec.sealing`・events・SSE には何も書かない（上限で `schema_unmet`）。AI に返す文言は「規則の名前」だけで、値は含めない（`screenSubmission`、中核の純関数。`scanSealed` と同じ規則と knownSecrets）。本物の BrokerHost（`socketBrokerHostLayer`、`<dir>/<execKey>.sock`、既定 0660、`dir` が無ければ作る）は、能力トークンと長期トークンを knownSecrets にして `screen` を付ける（M4-2b から、長期トークンは実行の束縛に合うアダプタの `login` が渡す秘密。`m4-adapters.md` §3 の 1）。長期トークンは提出ごとに読み直し、open の時のものと両方を見る（差し替えの間も新旧どちらも通さない）。今読めなければ、すべての提出を拒否する（fail closed、監査 3a-5 N1）。実行器の封印時の検査はそのまま残す（二重の網）。既存の 2 引数の呼び出し（シミュレータ・試験）は変わらない。
- **受け入れ**（`test/sandbox/claude-acceptance.it.test.ts`、`FCK_ACCEPTANCE=claude` かつ `FCK_SANDBOX_IT=linux` のときだけ。`FCK_ACCEPTANCE_FAKE=1` で偽の claude）：`startRun` → `drive` → 本物の ClaudeExecutor（AI Box の `claude -p`）＋ `socketBrokerHostLayer` → 本物の SnapshotToolRunner（`node --test`）→ Gate が開いて drive が戻る、まで。題材は 3b-1 の toy リポジトリ（`add` が引き算）。
- **実測（2026-12-20、claude-haiku-5-5、本物 1 回で通過、費用 0.00199 ドル、9.9 秒）**：
  - **H2**：封印した木で変わったのは `math.js` だけ（`exports.add = (a, b) => a + b;`）。消したファイル無し、作業木に `.claude` などの設定や隠しファイルは無かった（作業木を fck-worker で確かめた）。本物のトークンと能力トークンを knownSecrets にした `scanSealed` の結果は 0 件。claude の設定・transcript は HOME 側に書かれ、HOME ごと消える（§9）。
  - 受け入れの試験は H2（変わったのは `math.js` だけ、消したもの無し）と N5（`exec.sealing` より前に usage と activity が届き、result の費用が `exec.sealed` より前）を `expect` で確かめる（レビュー #5）。Box の世代は Controller の id と同じにする（`controllerId`。違うと、その lease を見た sweep が動いている Box を回収する。レビュー #11）。終わったら置き場を消す。
  - **3a-4 監査 N5**：`actor.activity` 5 件・`usage.reported` 7 件（うち 4 件は `exec.sealing` より前に逐次届いた）・`quota.observed` 1 件。result の行の費用（0.00199 ドル）は `exec.sealed` の前に observe 済みで、欠けなかった。tokens の合計は 36,215（cache の読み込みを含む）。検査は `pass`、Gate が開いた。

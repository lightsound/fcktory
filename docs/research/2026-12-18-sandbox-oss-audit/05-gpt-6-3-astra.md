# fcktory 隔離選定｜独立検証 2026-12-18

E2 を維持する。systemd がジョブを管理し、bubblewrap が可視範囲を限定し、箱外のプロキシが通信を認可する。Mac の同等保証は Lima 内に限定する。ホストカーネルを共有できない信頼水準なら別 VM を用意する。

指定2文書の隔離記述を照合。既存リポ変更、git、SSH、ログイン操作なし。Executor の GitHub 検索は再認証要求のため公開 GitHub と npm を直接参照。Linux 実行、Lima、4 CLI の疎通、性能、脆弱性の有無は未検証。以下は選定判断である。

## ○ srt は設計だけ採る

npm pack --ignore-scripts @anthropic-ai/sandbox-runtime で取得した [0.0.83](https://www.npmjs.com/package/@anthropic-ai/sandbox-runtime/v/0.0.83) の SHA-256 は 1be860bd2617d21bf67585dd10f92f781b2af5f5f27299f49badf63fe9848c85。展開約12 MiB、Apache-2.0、直接依存は @pondwader/socks5-server ^1.0.10、commander ^12.1.0、node-forge ^1.4.0、zod ^3.25.0。依存展開分は別。dist/sandbox の JS と同版タグの Linux TypeScript を照合。map に sourcesContent はなく、再ビルド一致は未検証。

- linux-sandbox-utils.js:1966、[TS:2436](https://github.com/anthropics/sandbox-runtime/blob/v0.0.83/src/sandbox/linux-sandbox-utils.ts#L2436)。writeConfig 有効時はホスト / を --ro-bind / / して書込先を再 bind。RO は読取可能。TS:2367 付近で denyRead の / を子ごとに展開し allowRead 例外を扱う。空の木に必要物だけを追加する構成とは異なる。control の 0700 は有効だが同一 worker 所有の他社 HOME は別途隠す必要がある。
- [TS:3699以降](https://github.com/anthropics/sandbox-runtime/blob/v0.0.83/src/sandbox/linux-sandbox-utils.ts#L3699-L3778)。制限時は別 netns。lo 上の socat から Unix ソケットで外の HTTP CONNECT / SOCKS5 に中継。直接 TCP/UDP を止める主因は経路分離。橋なしなら外部断。指定した橋の欠落は例外。socat 起動後に workload にかける [apply-seccomp](https://github.com/anthropics/sandbox-runtime/blob/v0.0.83/src/sandbox/linux-sandbox-utils.ts#L3617-L3642) は AF_UNIX の新規 socket 等を制約。allowAllUnixSockets で省略でき、欠品も JS:1041 と2900 付近で警告扱い。全非 HTTP 通信の検査ではない。継承 FD は別管理。
- sandbox-manager.js:536–565 は deny 優先、許可とコマンド別追加を扱う。domain-pattern.js:18 はポート指定可。[resolved-address-guard](https://github.com/anthropics/sandbox-runtime/blob/v0.0.83/src/sandbox/resolved-address-guard.ts) は直接接続で検査した解決先を再利用し IP 明示許可には例外がある。SOCKS 側にも guard 参照。上流 proxy に同じ保証を仮定しない。CONNECT は通信内容や送信先アカウントを保証しない。
- macos-sandbox-utils.js:756–785,907 は deny default から Mach lookup を許し securityd.xpc / SecurityServer を含む。Keychain 読取可否は ACL 等に依存。sandbox-utils.js:226–280 は /tmp の正規形を考慮。Mac arm64 27.2.1 (26B131) で自作 Seatbelt 規則 (allow default) と (deny file-read* (literal …)) を使い同じ一時ファイルを cat。/tmp/fck-r6-astra/test では終了0、/private/tmp/fck-r6-astra/test では EPERM 終了1。OS の比較で srt の不具合再現ではない。既存親を realpathSync し未作成の末尾を検査、可変 symlink を許可根にしない。
- 0.0.x の内部 API、環境探索、MITM・認証処理を含む更新面が採用コスト。内部 import、BPF 単独流用とも見送る。

## 比較と一次資料

◎採用、○設計参照・条件付き候補、×今回導入しない。以下は主に公開既定ブランチを参照。速度の実測順位ではない。

|候補|判断|
|---|---|
|[bubblewrap](https://github.com/containers/bubblewrap) + [systemd](https://man7.org/linux/man-pages/man5/systemd.kill.5.html)|◎ 空のルートに必要物を追加。停止と会計を PID ツリーから独立させる。|
|[Codex Linux](https://github.com/openai/codex/blob/main/codex-rs/linux-sandbox/src/lib.rs) / [Seatbelt](https://github.com/openai/codex/blob/main/codex-rs/sandboxing/src/seatbelt.rs)|○ lib.rs 冒頭は bwrap と no_new_privs + seccomp。Landlock 固定前提は古い。Mac の proxy_policy_inputs と canonicalize を参照。codex sandbox は単発確認用。内部 helper と Rust crate を4社共通の安定 API とみなさない。|
|[hakoniwa](https://github.com/souk4711/hakoniwa)|○ 最有力代替。pivot_root、v2/systemd、Landlock、seccomp。pasta は外部経路になるため無効化。出口認可とキャンセル管理は残る。|
|[nsjail](https://github.com/google/nsjail)|○ namespace、rlimit、Kafel、v2。複雑な syscall 制約に有力。systemd と cgroup 所有・権限の調整が必要。|
|[landrun](https://github.com/zouuup/landrun) / [agent-lock](https://github.com/yeet-src/agent-lock)|○ Landlock は ABI ごとの追加制約。× BPF LSM はホスト設定・ロード権限が必要。独立 lo と回収は別。|
|[Syd](https://man.archlinux.org/man/syd.1.en)|× seccomp 通知と Landlock。監視プロセス障害と大量ファイル操作の検証が増える。|
|[crun](https://github.com/containers/crun) / [youki](https://github.com/youki-dev/youki)|○ OCI 移行時。自前ディレクトリ rootfs ならイメージビルド不要。config.json、ID map、mount、状態、kill/delete、cgroup 管理選定が残る。まず crun。|
|[gVisor](https://gvisor.dev/docs/architecture_guide/platforms/)|○ systrap は E2 でも KVM 不要。外部 PR 用に rootless 時のマウント、通信、会計、syscall 互換性・I/O を別検証。|
|[OpenSandbox](https://github.com/alibaba/OpenSandbox) / [Daytona](https://github.com/daytonaio/daytona)|× 分散管理基盤。KVM 一律必須ではない。プールが必要になるまでサービス・イメージ管理を増やさない。|
|[coop](https://github.com/trailofbits/coop/blob/main/docs/getting-started.md)|○ Linux Firecracker/KVM、Mac Lima。Claude、Codex、Grok Build 向け。認証中継を参照。agy/devin 保証なし。|
|[microsandbox](https://github.com/zerocore-ai/microsandbox) / [BoxLite](https://github.com/boxlite-ai/boxlite)|× Linux KVM と OCI 管理。BoxLite は Mac Hypervisor.framework に対応。共有 FS、起動・キャッシュ費を要検証。[E2 は nested 非対応](https://docs.cloud.google.com/compute/docs/general-purpose-machines)。VM 必須なら N2 対応構成と別 GCE worker VM を比較。|
|追加 [systemd.exec](https://man7.org/linux/man-pages/man5/systemd.exec.5.html) 単独|○ RootDirectory、BindReadOnlyPaths、PrivateNetwork。非特権 user manager 制約と rootfs 保守からまず bwrap に集約。|

## 推奨実装と出荷条件

1. control の鍵・DB は別 UID 0700。worker に任意特権 unit 作成権限を渡さない。worker user manager または固定テンプレートに限定した launcher。bus、cgroupfs、親環境、不要 FD を渡さない。systemd-run は service 型、--wait --pipe --collect、Type=exec、MemoryMax、MemorySwapMax、CPUQuota、TasksMax、RuntimeMaxSec、KillMode=control-group、TimeoutStopSec、SendSIGKILL=yes。通常の unit 制限だけなら Delegate=yes 不要。親 controller の実効値を確認。
2. bwrap --unshare-all --die-with-parent --new-session --cap-drop ALL。userns 不可なら停止。最小の /usr、lib、ローダー、CA、CLI、合成 /etc、新規 /proc、/dev、tmpfs /tmp、作業木を配置。ホスト /run、/home、共有 .git 管理領域を含めない。依存は信頼済みロック別 ext4 から子マウントで RO、外部参照と入れ替えを検査。コピー不要でも mount 時間は残る。依存更新は別工程。追加 seccomp は libseccomp 等で各 arch 用に検証した FD を --seccomp に渡す。ネスト userns 制限とブラウザ自身の sandbox の両立を確認。
3. Tool は空 HOME、環境許可リスト、橋なし、lo のみ。AI は一社の永続 HOME を排他貸出し、可能なら更新対象だけ永続化。社別 UDS とジョブ限定 MCP のみ公開。socat は箱内 lo 限定、AF_UNIX 制限時は橋を先に起動し workload にだけ追加。MCP は任意 URL 取得や任意コマンドを許さない。箱外 Node CONNECT は完全一致 FQDN:443、IP 直指定拒否、A/AAAA と IPv4 mapped を検査し内部・metadata・予約宛先拒否、検査済み IP に直接接続。上流環境 proxy 無効。必要時だけ SOCKS を追加。非対応 CLI は停止。許可先への持出しや HOME 内トークン読取り自体を禁止するなら認証代理とアカウント制御が必要。
4. Effect v4 Layer で BoxDriver を差し替え、@effect/platform-node で argv 配列起動。Effect.acquireRelease で unit 名を先に確保、起動と中断を同期、終了時 systemctl stop、残存確認、橋と一時領域解放。回収不能なら worker 隔離。管理側突然死には RuntimeMaxSec と再起動時照合。新規 sandbox npm 依存ゼロ。
5. [Lima vz](https://lima-vm.io/docs/config/vmtype/vz/) は常駐 Ubuntu ARM64。ホーム共有、SSH agent 転送、自動ポート転送を切り、作業木と依存をゲスト内 ext4 に置く。ネイティブは信頼済み限定、Keychain 非依存を確認し固定ポート排他。共有 lo とプロセス群では setsid 回収や総量制限を保証できない。
6. 両 arch で別 HOME と DB のダミー拒否、同時 :3124、RO 変更不能、外部 TCP/UDP・DNS・metadata 拒否、橋故障時停止、4 社の認証更新と MCP、setsid 子停止後 cgroup 空、OOM と PID 上限を試験。git status、tsc、oxlint、E2E を裸・bwrap・必要なら runsc で同じ作業木、冷温別に反復し p50/p95 と最大 RSS を記録する。


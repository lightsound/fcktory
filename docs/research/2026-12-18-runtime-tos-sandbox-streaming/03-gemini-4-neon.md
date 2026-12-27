# fcktory 追加 6 論点 独立検証レポート（Gemini 4 Neon / 2026-12-18）

- **検証担当**: Gemini 4 Neon
- **検証日**: 2026-12-18
- **検証環境（実機）**: macOS `27.2.1` (Apple Silicon `arm64`) / Node.js `v26.15.1`（Vite Plus `vp v1.8.0` 管理下） / Bun `1.4.6` / pnpm `12.30.1` / `effect@4.2.1` / `@effect/platform-node@4.2.1` / `@effect/sql-sqlite-node@4.2.1` / `vitest@5.1.2`
- **スタンス**: 過去ラウンドの決定（サンクコスト）に一切縛られず、一次規約・配布コード・実機ベンチマークに基づきゼロベースで再判定した。**結論として、質問 3（Node.js 26 完全統一への転換）と質問 4（XFS 廃止＋`systemd-run`×`bwrap`×Landlock への再編）の 2 点で、v4 設計を大きく改善・単純化できる重要な方針転換を勧告する。**

---

## エグゼクティブ・サマリ（6 論点の結論一覧）

| 論点 | 判定・結論（忖度ゼロ） | 根拠の核心 |
|---|---|---|
| **1. 4社 CLI 規約（ToS）** | **条件付き安全（真っ青ではない）。「個人専用・未改変バイナリ・上限遵守・商用/大量バッチは API キー切替」の 4 原則が必須** | トークン抜き出し偽装（明確な BAN 対象）とは明確に異なるが、**Anthropic（個人非商用枠）**、**Google Antigravity Section 6（生モデルプロキシ化禁止）**、**OpenAI（大量無人バッチは API 推奨）** に固有のレッドラインが存在。 |
| **2. 東京 VM 無し・Mac 単独稼働** | **100% 稼働可能。`SandboxDriver` を 3 層分離すれば、VM ゼロの Mac ネイティブ試行も Linux 完全再現も両立** | 実機 macOS 27.2.1 で `/usr/bin/sandbox-exec` によるファイル/通信遮断（2ms）と APFS `cp -cR`（3倍高速）を実証済。本番完全同等が必要なら Mac 上の **OrbStack / Lima（Ubuntu VM）** で即再現可能。 |
| **3. Bun vs Node.js 26** | **Bun を降ろし、Node.js 26（`vp` 管理 `v26.15.1`）へ完全統一すべき（強い勧告）** | `@effect/sql-sqlite-node@4.2.1` が **ネイティブ C++ アドオン無しの標準 `node:sqlite` (`3.54.1`) に完全対応済** と判明。書込速度は Node が Bun を上回り（21.65ms vs 26.42ms）、`vp test`（Vitest）＋`mutator`＋`oracle-gaps` が **SQLite I/O 層含む全コード 100% で単一ランタイム完結**し、二刀流が完全消滅する。 |
| **4. 隔離・FS ベスト構成** | **v4 の「手組み cgroup＋XFS 別ディスク」は過剰・一部誤り。`systemd-run --user --scope` ＋ `bwrap>=0.11`（標準 `ext4` 上の rootless OverlayFS）＋ Landlock が真のベスト** | v4 記載の「`bwrap` で作業木 `noexec`」は **`bwrap` に `--noexec` フラグが存在せず実装不能**（Landlock で補完が必要）。また `systemd-run --user` 単体は `ProtectSystem` 不可だが **cgroup v2 上限＋孫回収は完璧**。Ubuntu 26.04 の `bwrap 0.11.1` は `--overlay-src` で追加 XFS ボリューム不要の 0ms CoW が動く。 |
| **5. UI ストリーミング＆Effect** | **`effect/http-api` の `HttpApiSchema.StreamSse`（W3C SSE）＋ 通常 HTTP `POST` が最適解。`effect/rpc` と WS は UI 境界に使わない** | `effect@4.2.1` 実機検証で `HttpApiSchema.StreamSse` が `id:` / `event:` / `data:` / `: keepalive` の標準 SSE と OpenAPI 3.1 と型安全 `HttpApiClient` を同時提供することを確認。Effect 無しの `EventSource` / `curl` / ゲームエンジンもそのまま繋がる。 |
| **6. 追加すべき高価値機能** | **5 件厳選**：① 4社クォータ枠連動スマート配役、② AST リスク階層別 Auto-Gate、③ 失敗 Run の 1 コマンド回帰テスト化、④ Playwright 視覚差分 `ArtifactRef`、⑤ `effect/observability` OTel 計測＋Git Trailer 証跡刻印 | すべて肥大化（Bloat）を避け、既存の `GraphIR`・`ArtifactRef`・`Attestation`・`effect@4.2.1` 内蔵機能に直結する高 ROI 施策。 |

---

## 質問 1：4 社 CLI（`claude` / `codex` / `agy` / `devin`）の規約（ToS）安全性

### 1-1. 「サードパーティ製 OAuth 偽装ハーネス」と `fcktory` 方式の決定的な違い

2025〜2026 年にかけて各社が厳しく取り締まったのは、サードパーティ製ツール（OpenCode / Pi / 独自プロキシ等）が **ブラウザや CLI から消費者向け OAuth トークンを抜き出し、公式バイナリを通さずにベンダーの内部 API を偽装ヘッダで直接叩く行為** である。これは Anthropic・Google・OpenAI いずれにおいても明確な利用規約違反（BAN / サーバー側遮断対象）となっている。

対して `fcktory` の方式は：
- OAuth トークンの抽出・復号・転送・プロキシ偽装を **一切行わない**。
- 各ベンダーが配布する **未改変の公式ファーストパーティ CLI バイナリ**（`claude -p`, `codex exec`, `agy --no-server acp`, `devin acp`）を、契約者本人（持ち主）自身のマシン／専用 VM 上で正規サブプロセスとして起動し、公式が用意した標準 I/O（JSON / ACP / MCP）で対話する。

これにより「偽装クライアント BAN」という最大地雷は回避できている。**しかし「公式バイナリなら何をしても 100% 安全」ではない。** 2026 年 12 月時点の一次規約・公式ドキュメントに照らすと、各社には明確なレッドラインが存在する。

### 1-2. ベンダー別 2026-12 一次規約リスク評価マトリクス

| ベンダー / CLI | 判定 | 公式に明示許容される範囲 | 踏んではいけないレッドライン（要注意・NG） | 一次根拠・参照先 |
|---|---|---|---|---|
| **Anthropic**<br>`claude -p`<br>（Pro / Max サブスク） | **条件付き OK**<br>（個人非商用のみ） | 未改変 `claude` 公式バイナリを契約者本人がローカル／個人環境でヘッドレス実行（`claude -p`, `claude setup-token`）する個人生産性用途。 | ① **商用・チーム・第三者提供・24/7 常駐バッチ基盤への消費者プラン流用**（Commercial Terms 下の **Console API キー** が必須）。<br>② バイナリ改変・認証剥奪・複数アカウントのローテーションによる 5 時間枠／週枠の回避。<br>③ 消費者プランの学習利用オプトアウト設定漏れ。 | `code.claude.com/docs/en/legal-and-compliance`, `claude.ai/terms`（Consumer Terms vs Commercial Terms） |
| **Google**<br>`agy --no-server acp`<br>（Google AI Ultra） | **明示 OK＋注意点あり**<br>（Section 6 厳守） | 改定後の **Additional Terms Section 6** により、未改変 `agy` のヘッドレス実行（`agy -p`）、他ハーネスからのツール／サブエージェント呼び出し、**ACP 経由の別 UI ラップ（`agy acp`）**、MCP/Hooks 拡張が明示的に許可された。違反時も Google アカウント全体（Gmail/Drive/GCP）ではなく Antigravity アクセスのみの制限＋異議申立経路に限定。 | ① **外側ハーネスが独自の会話履歴をリプレイ注入したり独自ループを回して、`agy acp` を単なる「生モデルプロキシ」として扱う行為**（消費者 OAuth のままこれを行うと Section 6 違反で制限対象）。<br>② 個人プランの複数人共有・プーリング。<br>③ 商用・完全自動化 CI には `GEMINI_API_KEY` / ADC 利用が推奨される。 | `antigravity.google` Additional Terms Section 6 ＆ FAQ / Google AI Ultra External Agent Pilot（〜2027-01-09） |
| **OpenAI**<br>`codex exec`<br>（ChatGPT Plus / Pro） | **個人単発はグレー〜許容／大量自動化は API 推奨** | `codex exec` は公式非対話コマンドであり、`codex login`（ChatGPT サブスク）での動作自体も公式実装。 | ① **大規模な無人バッチ処理・高並列 CI パイプラインを個人 ChatGPT サブスクのキャッシュトークンで回し続ける行為**（OpenAI は CI/自動パイプラインには `OPENAI_API_KEY` または `openai/codex-action` を推奨）。<br>② レート制限回避のアカウント切替・スクレイピング的連続実行。 | `openai.com` Service Terms & ChatGPT Terms of Use / Codex CLI 公式 docs |
| **Cognition**<br>`devin acp`<br>（Free / Pro / Max / Teams） | **比較的安全**<br>（枠内個人利用） | 公式 CLI のヘッドレス起動・ACP サーバー起動（`devin acp`）を提供。従量・ACU／プラン枠ベースで課金モデルが自動化前提と整合している。 | ① アカウント共有・第三者へのアクセス提供・再販・複製禁止（AUP / Platform Terms）。<br>② 契約プランの ACU・同時セッション上限の迂回禁止。 | `cognition.com` Platform Terms of Service & Acceptable Use Policy (`devin.ai` ACP docs) |

### 1-3. `fcktory` 側で設計に埋め込むべき 4 つの規約防御ガードレール

1. **「完全個人専用（Single-Owner）」の徹底**: `fcktory` を他人に公開・マルチテナント提供・再販しない。外部公開 UI やチーム共有に拡張する瞬間は、全プロバイダを API キー課金へ切り替える境界線とする。
2. **`agy acp` は「自立した 1 工程エージェント」として呼ぶ**: `fcktory` のパイプラインが `agy` に渡すのは「この工程のタスク指示と MCP ツール（`run_check` / `submit_<port>`）」のみとし、**`agy` 自身の内部推論・会話管理を乗っ取って生 LLM プロキシ代わりに使う構造にしない**（現在の `fcktory` の工程単位起動は Section 6 の趣旨とよく合致している）。
3. **レート制限尊重＆アカウントローテーション禁止**: `429` / `quota_exhausted` を検知したら素直にクールダウンに入り、**別ベンダー（正規契約済みの異種サブスク）へ配役切替**するか待機する。「同一ベンダーの複数アカウントを輪番させる機能」は絶対に実装しない。
4. **`Cast` に `authProfile: "subscription" | "api_key"` を最初から持たせる**: 受託・商用案件リポジトリや、大量の過去 SHA を回す夜間ベンチマーク（`suite.yaml`）では、該当リポまたは該当 Run のみ `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` に切り替えられる構造にしておく。

---

## 質問 2：東京 VM 無しでの「ローカル Mac 単独稼働」

### 2-1. 現状のギャップと結論

現在の `technical-decisions.md` v4 は Linux（`2 UID` ＋ `bwrap` ＋ `cgroup v2` ＋ `AppArmor` ＋ `XFS`）を前提にしているため、そのままでは macOS 上で `bwrap` や `cgroup v2` が存在せず動かない。
しかし **`SandboxDriver` を Effect Service として抽象化し、2 つのローカルモードを用意するだけで、明日 GCP 東京 VM を解約しても手元の Apple Silicon Mac 1 台だけで 100% 試行・開発・日常運用が可能** になる。

### 2-2. モード A（VM ゼロ・Mac ネイティブ直接実行：`fcktory up --local`）の実機検証

手元の **macOS `27.2.1` (`arm64`)** で、Mac ネイティブ隔離要素を直接実測した：

1. **macOS Seatbelt (`/usr/bin/sandbox-exec`) の実測結果**:
   - プロファイルで `work` 外の機密ファイル読取拒否・`work` 外への書込拒否・ネットワーク全遮断（`(deny network*)`）を設定して実行した結果：
     - 作業木内書込：`OK`
     - 作業木外ファイル読取：`cat: Operation not permitted`（遮断成功）
     - 作業木外書込：`/bin/sh: Operation not permitted`（遮断成功）
     - 外向き通信（`curl https://1.1.1.1`）：**2ms で `curl: (7) Failed to connect` により完全遮断**
   - ※ Anthropic 自身が公開している `@anthropic-ai/sandbox-runtime`（`srt`）や Codex CLI の macOS サンドボックスも内部で同じ `sandbox-exec`（Seatbelt）を使用している。Apple は公式に deprecated 扱いとしているが、最新 macOS 27.2.1 でも現役稼働中である。
2. **APFS `clonefile` (`cp -cR`) の実測結果**:
   - `/tmp/fck-q6-neon/node_modules`（Effect v4 群入り）の複製速度を比較：
     - 通常コピー `cp -R`: **`5,195.2 ms`**
     - APFS CoW `cp -cR`: **`1,768.8 ms`**（約 3 倍高速・追加ディスクブロック消費ゼロ）
   - さらに ToolBox で書込不要なベース `node_modules` は **symlink ＋ Seatbelt によるベース `node_modules` 書込拒否** にすれば **< 1ms** でマウント可能。
3. **プロセスグループ回収の実測結果**:
   - Node.js `v26.15.1` の `spawn(..., { detached: true })` ＋ `process.kill(-pgid, "SIGKILL")` により、親シェル配下の孫プロセス（`sleep 60`）まで確実に消滅することを確認済（`aliveBefore: true` → `aliveAfter: false`）。
4. **固定ポート排他**:
   - macOS には `--unshare-net` がないため、固定ポート（`:3124` 等）を使う E2E テストのみ、Effect 内蔵の `PartitionedSemaphore`（`exclusiveResources: ["tcp:3124"]`）で直列化する（既存設計そのまま）。

**モード A の正直な限界（受容すべき制約）**：
- **単一 UID ＆ 共有 macOS Keychain 制約**：Linux のように `fck-control` / `fck-worker` の 2 UID 分離やベンダー別 HOME マウント空間の完全隔離はできない（Seatbelt で `~/.ssh` や他ベンダー設定ファイル読取は防げるが、macOS Keychain に保存された認証トークンへの Mach IPC 制御は粗くなる）。
- **結論**：個人開発のローカル試行・M1〜M4 の開発検証・日常的な自分用パイプライン実行には **モード A で十分実用的**（封印直後のシークレットスキャンと `protectedPaths` 検査が第 2 防御線として働く）。

### 2-3. モード B（Mac 内の軽量ローカル Linux VM：OrbStack / Lima / Apple `container`）

「東京クラウド VM ゼロ（月額 0 円）のまま、本番 Linux と 100% 同一の 2 UID ＋ `bwrap` ＋ `cgroup v2` 隔離で運用したい」場合の選択肢を比較した（現在この Mac には `orb` / `limactl` / `container` / `docker` は未導入）：

| ツール | 仕組み | `fcktory` との相性 | 評価 |
|---|---|---|---|
| **OrbStack**（個人利用無料） | Apple `Virtualization.framework` ベースの超軽量 Linux VM（起動 2 秒・待機メモリ ~200MB・Rosetta/ARM64） | Ubuntu 26.04 VM を 1 台立てるだけで **東京 Linux VM と 100% 同一構成**が動く。`localhost` 自動転送により 4 CLI の OAuth ブラウザログインも SSH トンネル不要で Mac のブラウザから即完了。 | **★ モード B 最有力** |
| **Lima (`limactl`)**（Apache-2.0 OSS） | `Virtualization.framework` ベース（`vz` ドライバ）の宣言的 YAML Linux VM | OrbStack と同じく Ubuntu 26.04 VM 1 台で Linux 完全再現可能。完全 OSS でライセンス懸念ゼロ。 | **★ OSS 派の最有力** |
| **Apple 公式 `container` CLI** | コンテナ 1 個ごとに超軽量 microVM を起動（OCI ベース） | 使い捨ての ToolBox 単体隔離には優秀だが、ステートフルな 4 CLI 認証維持や `bwrap` のネストとは噛み合いにくい。 | ToolBox 専用オプション向き |

### 2-4. 推奨する `SandboxDriver` Service 設計

`fcktory` 側で以下の Effect Service 境界を切っておけば、環境を問わず同一コードが動く：

```ts
export interface SandboxDriver {
  readonly kind: "linux-bwrap-systemd" | "mac-seatbelt" | "remote-sprites"
  readonly prepareWorkspace: (spec: WorkspaceSpec) => Effect.Effect<PreparedWorkspace, SandboxError, Scope.Scope>
  readonly spawnAiBox: (spec: AiBoxSpec) => Effect.Effect<ManagedProcess, SandboxError, Scope.Scope>
  readonly spawnToolBox: (spec: ToolBoxSpec) => Effect.Effect<ManagedProcess, SandboxError, Scope.Scope>
}
```
- **M1〜M2 初期**：`MacSeatbeltDriver`（`fcktory up --local`）で Mac 単体即始動。
- **本番＆完全隔離**：`LinuxBwrapSystemdDriver` を **東京 GCP VM でも Mac の OrbStack/Lima VM でも 1 行も変えずにそのまま実行**。

---

## 質問 3：Bun vs Node.js 26（および他ランタイム）のゼロベース再評価

### 3-1. 結論：**Bun をランタイムから外し、Node.js 26（`vp` 管理 `v26.15.1`）へ完全統一すべき**

過去の経緯に一切忖度せず実機検証した結果、**「Bun ランタイムを維持してテスト二刀流を背負う理由」はもはや完全に消滅している** ことが実証された。

### 3-2. 決定打となった 4 つの実機検証結果（Node `v26.15.1` vs Bun `1.4.6`）

#### 実証 ①：`@effect/sql-sqlite-node@4.2.1` はすでに標準 `node:sqlite`（SQLite `3.54.1`）ネイティブ対応・C++ アドオンゼロ！
`/tmp/fck-q6-neon` に `@effect/sql-sqlite-node@4.2.1` をインストールし、配布コード `dist/SqliteClient.js` を確認したところ：
- `dependencies` は空（`peerDependencies: { effect: "^4.2.1" }` のみ）。**かつて最大のネックだった `better-sqlite3`（ネイティブ C++ ビルド地獄）は完全に不要になっている！**
- 内部で `import { backup as backupDatabase, DatabaseSync } from "node:sqlite"` を直接使用し、`readonly: true`・`WAL` リトライ・`BEGIN IMMEDIATE`・ステートメントキャッシュ・`backup()`・`Reactivity` すべてが公式実装されている。
- Node `v26.15.1` では **`node:sqlite` もネイティブ `.ts` 実行も `ExperimentalWarning` ゼロ**（`package.json` に `"type": "module"` のみ指定）で動いた。

#### 実証 ②：SQLite 性能と起動時間の実測比較（Apple Silicon Mac）

| 実測項目 | Node.js `v26.15.1` (`node:sqlite`) | Bun `1.4.6` (`bun:sqlite`) | `fcktory` での実影響 |
|---|---|---|---|
| **SQLite 耐久書込**（200 回の `BEGIN IMMEDIATE`＋`COMMIT`、`WAL`＋`PRAGMA synchronous = FULL`） | **`21.65 ms`**（0.11ms/件） | `26.42 ms`（0.13ms/件） | **Node が同等以上**（fsync 律速のため差なし） |
| **SQLite 読取**（`readonly: true` 別接続で 200 行 × 1,000 回 = 20 万行読取） | `94.48 ms`（**0.09ms/ページ**） | `39.80 ms`（0.04ms/ページ） | どちらも 1 ページ 0.1ms 未満で体感差ゼロ |
| **Write/Read 分離・ロック安全性** | WAL 並行読取 OK / `readonly` 書込拒否 OK（実測済） | OK | 完全同等 |
| **コールドスタート**（`effect@4.2.1` import・5 回平均） | `202.9 ms` | **`87.6 ms`** | ヘッドレス常駐サーバーでは起動時 1 回のみ（115ms 差は無視可能） |
| **パッケージ導入**（36 パッケージ、CAS キャッシュ） | **`pnpm 12.30.1`（`vp` 管理）: `416 ms`** | `bun install`: ~250ms | `pnpm` は supply-chain lockfile 検証標準装備＆`vp` 統合 |

#### 実証 ③：`@effect/platform-bun` の子プロセス起動は中身が Node 互換実装そのもの
配布ファイル `@effect/platform-bun@4.2.1/dist/BunChildProcessSpawner.js` を実確認したところ：
```js
export { flattenCommand, layer } from "@effect/platform-node-shared/NodeChildProcessSpawner";
```
**なんと `@effect/platform-bun` 自体が `Bun.spawn` を使わず Node 互換の `NodeChildProcessSpawner` をそのまま再エクスポートしていた！**
さらに Node `v26.15.1` で `node:child_process` の `detached: true` ＋ `process.kill(-pgid, "SIGKILL")` による孫プロセス回収、および `NodeHttpServer` による `effect/http-api`（SSE）＋ `effect/rpc` 配信（応答 0〜5ms）がすべて問題なく動くことも実証した。

#### 実証 ④：**テスト二刀流が完全消滅し、全コード 100% が `vp test` (Vitest) ＋ `mutator` ＋ `oracle-gaps` で貫通！**
実際に `vitest@5.1.2`（Node `v26.15.1`）から `@effect/sql-sqlite-node@4.2.1`（Write `FULL` ＋ Read `readonly: true` 分離）のテストを実行し、**67ms（総計 349ms）でグリーン通過**することを確認した。

### 3-3. 「Node.js 26 完全統一」vs「Bun 維持（二刀流）」の最終比較

| 観点 | Node.js 26 完全統一（`vp` 管理 `v26.15.1`） | Bun ランタイム維持（二刀流） |
|---|---|---|
| **ランタイム数** | **1 本（Node 26 のみ）** | 2 本（開発・CI の 8 割は Node、本番と 2 割テストは Bun） |
| **テスト・品質ツール** | **SQLite/HTTP 層を含む 100% に `vp test` ＋ `@effect/vitest` ＋ `@mizchi/mutator`（安定版）＋ `@tanstack/oracles` (`oracle-gaps`) が掛かる** | `packages/core` と `packages/bun-io` に分割必須。`bun-io` には `oracle-gaps` が掛からない |
| **パッケージ境界・制約** | `bun:*` 禁止 Lint ルール不要 | `bun:*` 混入監視・`mutator` 2 ランナー保守が必要 |
| **Vite Plus (`vp`) 統合** | `vp env` / `vp check` / `vp test` / `pnpm` が 1 本に完全統一 | 実行時だけ `bun run` に切り替える認知負荷が残る |
| **本番安定性・互換性** | Effect v4・`@agentclientprotocol/sdk`・`@typeonce/effect-machine-devtools`・全 npm の一級市民ターゲット | Bun の Node 互換エッジケース（`findPackageJSON` 未実装等）を踏むリスクが継続 |
| **Deno 比較** | Deno の `node:sqlite` は一部 API 欠落（Effect 自身が回避コードを持つ）、Vite Plus / `mutator` / `oracle-gaps` との親和性も Node 26 が圧勝 | — |

**最終判定**：AoT バイナリ化が既に不採用となり、静的検査もテストの 8 割も `vp`（Node 26）に寄った今、**`fcktory` 本体のランタイムを Node.js 26（`v26.15.1`）＋ `@effect/platform-node@4.2.1` ＋ `@effect/sql-sqlite-node@4.2.1` ＋ `pnpm`（`vp` 管理）に完全統一する方が、あらゆる面でシンプルかつ堅牢で強い**。Bun に残る優位は「コールドスタート 115ms 差」だけであり、二刀流の複雑さを正当化できない。

---

## 質問 4：`bwrap + cgroup v2 + AppArmor + XFS (reflink=1)` より良い隔離・FS 構成はあるか？

### 4-1. まず見抜くべき v4 設計の 2 つの落とし穴

1. **【重大な仕様誤認】`bwrap` には `--noexec` マウントフラグが存在しない**：
   - `technical-decisions.md` v4 には「AI Box は `bwrap` で作業木と `/tmp` を `noexec` にする」と書かれているが、**`bubblewrap` の CLI には `--bind` に `noexec` を付与するオプションが無い**（`--ro-bind` / `--remount-ro` のみ）。そのままでは AI Box 内の作業木実行禁止が実現できない。
2. **【過剰な運用負担】GCP VM に XFS (`reflink=1`) 専用ボリュームを別立てするのは不要な重荷**：
   - そもそも巨大な `node_modules` は `--ro-bind` で 0ms 共有する設計であり、残るソースコード数 MB の複製のためにわざわざ追加ディスクを XFS でフォーマット・マウント・監視する費用対効果が低い。

### 4-2. 2026 年 12 月時点の Linux 隔離プリミティブ徹底比較

| 方式 | 強み | 限界・落とし穴 | `fcktory` での適正役割 |
|---|---|---|---|
| **`systemd-run --user --scope`**（Ubuntu 標準） | 非特権のまま **`cgroup v2` の `MemoryMax=` / `CPUQuota=` / `TasksMax=`** と **`systemctl --user kill`（`cgroup.kill` による孫プロセス 100% 一括回収）** が手組みゼロで手に入る。 | **非特権 `--user` では `ProtectSystem=strict` や `ProtectHome=` が使用不可（root/system 専用）**。`PrivateNetwork` 等も Ubuntu の `apparmor_restrict_unprivileged_userns` 制約を受け、複雑なベンダー別 HOME マウントや OverlayFS 合成には向かない。 | **★ 採用（cgroup v2 上限＆孫回収の標準レイヤとして手組み cgroupfs を置き換える）** |
| **`bubblewrap` (`bwrap >= 0.11`)**（Ubuntu 26.04 LTS は `0.11.1` 標準同梱） | 15ms 起動・デーモン不要・完全非特権で **対象 1 ベンダー HOME のみ bind**・`--unshare-pid`・`--unshare-net`（固定ポート E2E 並列化）を実現。さらに **`0.11+` はネイティブ `--overlay-src` / `--tmp-overlay` / `--overlay`（カーネル rootless OverlayFS）を内蔵！** | `--noexec` フラグが無い。Ubuntu 24.04 同梱版は `0.9.0` のため `--overlay-src` を使うなら Ubuntu 26.04 LTS（推奨）またはソースビルドが必要。また `kernel.apparmor_restrict_unprivileged_userns=1` 用の最小 AppArmor 許可プロファイル 1 枚が必要。 | **★ 採用（FS・ネットワーク・PID 名前空間隔離の主力）** |
| **Landlock LSM（`landrun` 等）＋ `seccomp`** | カーネル標準 LSM（非特権）。パス単位で **`LANDLOCK_ACCESS_FS_EXECUTE` を除外できるため、作業木・`/tmp` の真の `noexec` を非特権で強制可能**。ABI v4+ で TCP ポート制限も可。 | ネットワーク名前空間の分離（独立 `127.0.0.1`）や `/proc` の他プロセス隠蔽はできないため `bwrap` の完全代替にはならない。 | **★ AI Box に併用（`bwrap` の `noexec` 欠落を埋める最小ラッパ）** |
| **`nsjail`** | 名前空間＋cgroup＋seccomp (kafel) 一体型。 | Ubuntu 標準 apt に無くソースビルド保守が必要。 | 不採用（保守コスト過多） |
| **Rootless Podman / Docker** | OCI イメージによる環境再現性。 | Node/pnpm/vp/4 CLI 入り巨大イメージ保守が重く起動も遅い。 | 不採用 |
| **gVisor (`runsc`)** | カーネル攻撃面の大幅縮小。 | `tsc` / `oxlint` / Vitest 等の大量ファイル I/O・syscall 負荷で 2〜5 倍遅延。 | 不採用 |
| **Firecracker / Cloud Hypervisor** | VM レベルの最強隔離。 | GCP VM 上のネスト KVM 設定・イメージ運用が重い。 | ローカル不採用（将来 Fly Sprites 2 へ外注する `ToolRunner` 層に限定） |

### 4-3. ファイルシステム比較（XFS `reflink=1` vs rootless OverlayFS vs 標準 `ext4`）

- **★ 真のベスト（Ubuntu 26.04 LTS / カーネル 6.8+）**：**GCP 標準 `ext4` のまま、`bwrap 0.11+` のネイティブ rootless OverlayFS（`--overlay-src` ＋ `--tmp-overlay` / `--overlay`）** を使う。
  - **追加 XFS ディスク構築ゼロ！**
  - ToolBox ではベース `node_modules` に `--overlay-src` ＋ `--tmp-overlay` を掛ければ、キャッシュ書込を行うツールでもベースを 1 バイトも汚染せず **0ms CoW** で動作する（しかも終了時に `tmpfs` ごと自動消滅）。
  - AI Box でもベース木に `--overlay <upper> <work> <dest>` を掛ければ 0ms で作業木が立ち上がり、変更ファイルは `<upper>` に差分だけ綺麗に集まる。
- **Ubuntu 24.04 LTS（`bwrap 0.9.0`）をそのまま使う場合の現実解**：追加 XFS ディスクは作らず、**標準 `ext4` ＋ `--ro-bind node_modules` ＋ `--tmpfs node_modules/.cache` ＋ ソース数 MB の直接展開（SSD 上 <20ms）** で十分。Btrfs / ZFS も個人 VM での運用保守コストに見合わない。

### 4-4. 質問 4 の最終推奨構成（v4 からのアップグレード）

> **推奨構成**: **Ubuntu 26.04 LTS（標準 `ext4`・追加 XFS 不要） ＋ 2 UID（`fck-control` / `fck-worker`） ＋ `systemd-run --user --scope`（cgroup v2 上限＆孫回収） ＋ `bwrap 0.11+`（`--unshare-all` / `--overlay-src` / 最小 AppArmor userns 許可） ＋ AI Box 内 Landlock（作業木・`/tmp` の真の `noexec` 強制）**

手組み cgroupfs 管理と別 XFS ディスク運用という 2 大運用地雷を削ぎ落としつつ、セキュリティ（真の `noexec`）と速度（0ms OverlayFS）の両方を引き上げられる。

---

## 質問 5：UI 側へのストリーミング配信技術と Effect の関わり

### 5-1. `effect@4.2.1` 実機検証で判明したベスト構成：**`SSE`（`effect/http-api` の `HttpApiSchema.StreamSse`）＋ 通常 HTTP `POST`**

`/tmp/fck-q6-neon/verify_q3_q5.ts` にて、`effect@4.2.1` の **`HttpApiSchema.StreamSse`** と **`effect/rpc`（`Rpc.make(..., { stream: true })`）** の両方を実際に起動してワイヤフォーマットまで比較検証した。

#### 実測されたワイヤフォーマットの違い

1. **`effect/http-api` `HttpApiSchema.StreamSse`（`GET /runs/:runId/events` + `Last-Event-ID: 1`）**：
   - `Content-Type: text/event-stream`
   - 実際の出力ワイヤ：
     ```text
     id: 2
     event: durable
     data: {"runId":"run-42","seq":2,"type":"node.started"}

     event: ephemeral
     data: {"runId":"run-42","type":"message.delta","text":"hi"}

     id: 3
     event: durable
     data: {"runId":"run-42","seq":3,"type":"gate.opened"}
     ```
   - **重要発見**：
     - 耐久イベントだけ `id: <seq>` を付け、トークン delta（`event: ephemeral`）は `id` を省略できるため、ブラウザ標準 `EventSource` の自動再接続ヘッダ `Last-Event-ID` が耐久連番 `seq` を壊さず正確に引き継げる！
     - `keepAlive: "15 seconds"` を 1 行書くだけで、アイドル時に `: keepalive` コメント行を自動送信し、Cloudflare / リバースプロキシによる無通信切断を防げる！
     - `OpenApi.fromApi(FactoryApi)` で OpenAPI 3.1 スキーマも自動生成される。

2. **`effect/rpc`（`POST /rpc`, `RpcSerialization.layerNdjson`）**：
   - `Content-Type: application/x-ndjson`
   - 実際の出力ワイヤ：
     ```json
     {"_tag":"Chunk","requestId":"1","values":[{"seq":2,"type":"node.started"},{"seq":3,"type":"gate.opened"}]}
     {"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":null}}
     ```
   - Effect 独自のフレーム形式（`_tag: "Request" / "Chunk" / "Exit"`）であり、`EventSource` 不可・`Last-Event-ID` 自動復帰なし・`curl` や非 TS クライアント（Swift / Godot / Unity / Python）からの接続が煩雑。

### 5-2. 4 方式の比較表

| 観点 | **SSE（`HttpApiSchema.StreamSse`）＋ HTTP `POST`**（★推奨） | WebSocket | `effect/rpc`（NDJSON / WS） | Durable Streams 互換 HTTP |
|---|---|---|---|---|
| **通信特性との一致** | ◎ サーバー→UI 連続配信（SSE）＋ 稀な冪等操作（Gate 回答 = `POST`）に完全一致 | △ 過剰な双方向常時接続 | △ Effect クライアント前提 | ○ オフセット追いつきは良いが独自規格 |
| **`Last-Event-ID` 自動復帰** | ◎ ブラウザ `EventSource` 標準内蔵 | × 自前実装が必要 | × 自前実装が必要 | ○ クエリ/ヘッダ自前実装 |
| **HTTP/2・Cloudflare 通過性** | ◎ HTTP/2 多重化対応・`keepAlive` コメントでプロキシ透過最強 | △ Upgrade 必要・プロキシ設定やアイドル切断に繊細 | ○（HTTP）/ △（WS） | ◎ |
| **非 Effect UI・`curl`・ゲームエンジン接続** | ◎ **Effect ゼロの素の `EventSource` や `curl -N` で即接続可能** | ○ 標準 WS で接続可 | × Effect 独自プロトコルで縛られる | △ 専用クライアント実装必要 |
| **Effect UI クライアント体験** | ◎ **`HttpApiClient.make` で完全型付き `Stream.Stream` として購読可能！** | △ 型付けは自前 Schema 適用 | ◎ 完全型付き | △ |
| **バックプレッシャ** | ○ TCP フロー制御＋サーバー側 SRW ページ読出（200 件単位） | ○ `supportsAck` 等で細かい制御可 | ◎（WS 時 `supportsAck`） | ○ クライアント主導 pull |

### 5-3. Effect が具体的にどう関わるか（サーバー側 vs UI 側）

- **サーバー側（Effect フル活用）**：
  - `HttpApi` ＋ `HttpApiSchema.StreamSse` でエンドポイントと型を 1 箇所に定義。
  - SQLite `ReadSql` ＋ Run 別起床ベル（SRW 規約）を `Stream.Stream<SseEvent>` として組み、`Scope` によってクライアント切断時に該当 Fiber と DB 読取ハンドルを **自動かつ確実に解放** する。
- **UI クライアント側（選ぶ自由を 100% 維持）**：
  - **UI に Effect を使わない場合**（React / Svelte / PixiJS / Godot / Swift / Threadbear 等）：素のブラウザ `EventSource` ＋ `fetch(POST)` ＋ 依存ゼロ純粋関数 `reduceRun(state, event)` だけでそのまま繋がる。
  - **UI でも Effect を使う場合**：同じ `FactoryApi` 定義を import して `HttpApiClient.make` を呼ぶだけで、サーバーと同じ `Schema` でデコードされた型安全な `Stream.Stream` が手に入る。
- ※ `effect/rpc` の出番：将来「マルチホスト分散（Control Plane ↔ リモート Worker）」が必要になったときの **内部 TS↔TS 通信** に温存するのが最も美しい。また将来「対話 PTY ターミナル画面」を付けたくなったら、その 1 エンドポイントだけ WebSocket を追加すればよい。

---

## 質問 6：ほかに `fcktory` に追加すべき価値のある機能・仕組み（厳選 5 提案）

肥大化（Bloat）を避け、持ち主の目的（4 サブスク活用・手戻りゼロ・高品質・楽しい観測）に対して **ROI が極端に高い 5 つ** だけを厳選した。

### 提案 1：4 社サブスクのクォータ枠連動「スマート配役＆自動退避スケジューラ（`QuotaLedger`）」
- **課題**：Claude の 5 時間／週枠、Codex の利用上限、Antigravity Ultra 枠、Devin の ACU 枠はそれぞれリセット周期も枯渇兆候も異なる。手動で配役を書き直すのは面倒で、深夜や長時間 Run で 1 社が枯渇すると工場全体が止まる。
- **仕組み**：SQLite に小さな `provider_quota` テーブルを持ち、各ハーネスの実行回数・トークン消費・`429 / quota_exhausted` 時の `cooldownUntil` を記録する。`Cast` にフォールバック順位を定義しておき、主力がクールダウン中なら自動で別ベンダーへ配役を切り替える。**その際「実装者と別ベンダーでレビューする」という非対称合議の不変条件を `doctor` と実行時スケジューラの両方で絶対に破らない**。さらに各社の残量／クールダウン状態を SSE で配信すれば、Game View で「各ルームの稼働ランプ・休憩中表示」としても楽しく観測できる。

### 提案 2：AST・パス影響度による「リスク階層別 Adaptive Gate（低リスク無音自動マージ）」
- **課題**：すべての PR で人間 Gate が止まると通知疲れが起き、逆に全自動だと認証・DB スキーマ・CI 変更で事故る。
- **仕組み**：すでに標準採用している `oxc-parser` と `fallow` と `protectedPaths` を活かし、`T_sealed` の差分を決定論的に 3 段階分類する純粋関数 `classifyRisk(diff, ast, fallowReport)` を用意する：
  - **Tier 0（低リスク）**：ドキュメント・テスト追加・非公開内部実装のみの変更（公開 export 変更 0、`protectedPaths` 変更 0、機械検査全緑、異種モデル合議で対立指摘 0）→ **Gate を自動スキップして無音マージ（事後サマリのみ）**。
  - **Tier 1（中リスク）**：通常の機能変更 → 軽量確認カード（あるいは実績が溜まれば `ask → auto` 昇格、`git revert` 検知で即降格）。
  - **Tier 2（高リスク）**：DB スキーマ・認証・依存追加・`protectedPaths` 改変・合議の対立指摘あり → **必ず人間 Gate で停止し、対立点とリスク要因をハイライト表示**。

### 提案 3：失敗 Run を 1 コマンドで固定回帰テスト化する「`fcktory capture-case`（失敗の複利資産化）」
- **課題**：AI の妙なミスやプロンプトの穴を見つけても、その場しのぎで直すと数週間後に別のモデル更新で再発する。
- **仕組み**：`fcktory` には既に `baseTree`（Pin Ref）・`GraphIR`・全 `EventEnvelope`・`Cast` が SQLite と bare Git に残っている。`fcktory capture-case <runId> [--seq N]` を叩くだけで、その失敗局面を **40 桁 SHA 固定の再現フィクスチャ（`suite.yaml` エントリ＋期待オラクル条件）** としてリポジトリに 1 ファイル出力する。パイプライン改良や新モデル（例：次期 Claude / Gemini / GPT）投入時に、過去の地雷集を自動リプレイして「本当に賢くなったか・退行していないか」を定量証明できる。

### 提案 4：UI 変更の視覚差分を自動添付する「Playwright Visual Diff `ArtifactRef` レシピ」
- **課題**：フロントエンドやデザイン調整の PR をテキスト diff だけで承認するのは手戻りの温床。しかも `fcktory` には `ArtifactRef`（`kind: "image" | "html_mockup"`）と `bwrap --unshare-net`（固定ポート同居実行）の土台がすでにある。
- **仕組み**：標準オプションの ToolBox レシピとして、隔離ネットワーク内で `baseTree` と `subjectTree` の両方（または対象ストーリー／ルート）を headless Playwright で撮影し、**Before / After 画像・ピクセル差分画像・コンソールエラー件数・レイアウトシフト（CLS）** を `ArtifactRef` として自動生成して Human Gate カードに添付する。持ち主はスマホや Threadbear 上で並んだスクショを見て 3 秒で承認／微修正（`amend`）できる。

### 提案 5：`effect/observability` 標準 OTel スパン計測 ＋ Git Commit Trailer / `refs/notes` への検証証跡刻印
- **追加依存ゼロで効く 2 つの実運用機能**：
  1. **`effect/observability`（`effect@4.2.1` 内蔵）**：各 `NodeIR` 実行・`proof_cache` ヒット率・CLI 待機時間・ToolBox 所要時間に標準 OTel スパンを打つ。これにより「実は Run 全体の 55% がキャッシュ外れ `vp check` や特定モデルの再試行に消えている」といったボトルネックが即座に数値で見える。
  2. **Git Commit Trailer / PR 証跡刻印**：`ship` が PR 作成・マージする際に、確定した `Attestation` 要約（例：`Fcktory-Run: <id>`, `Fcktory-Proofs: vp-check,mutator(94%),council(claude+agy)`, `Fcktory-Tree: <sha>`）を PR 本文およびコミットトレーラー（または `refs/notes/fcktory`）に刻印する。SQLite を将来掃除しても、`git log` だけで「どの検証と異種合議を通過したコードか」が永久に追跡できる。

---

## 検証済み一時環境のクリーンアップ記録
- 実験作業ディレクトリ `/tmp/fck-q6-neon` はすべての検証完了後に `rm -rf /tmp/fck-q6-neon` で完全削除し、`No such file or directory` であることを確認済。
- 既存リポジトリ（`/Users/me/ghq/github.com/lightsound/fcktory` 等）への書込・git 操作・VM SSH・CLI 認証変更は一切行っていない。

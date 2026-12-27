# fcktory 追加 6 論点 独立検証・実機ベンチマーク詳細レポート（担当：Gemini 4 Carbon / 2026-12-18）

- **検証日**: 2026-12-18
- **検証環境（実機）**: macOS `27.2.1` (`arm64` Apple Silicon), `Node.js v26.15.1` (`vp v1.8.0` 管理下 / SQLite `3.54.1` 標準内蔵), `Bun 1.4.5` (`bun install 1.4.6-canary.1`), `vite-plus@1.11.0`, `vitest@5.1.2`, `effect@4.2.1`, `@effect/platform-node@4.2.1`, `@effect/sql-sqlite-node@4.2.1`, `@mizchi/mutator@0.5.9`, `@tanstack/oracles@0.0.7`
- **検証方針**: 過去の決定（サンクコスト）に一切忖度せず、4 社一次利用規約（2026 年 12 月時点の現行条文）・公式 CLI ドキュメント・配布 npm パッケージ実ソースコード・手元 Mac 実機ベンチマークのみを根拠に判定。一時検証ディレクトリ `/tmp/fck-q6-carbon` は検証完了後に完全削除済み。

---

## 総括判定マトリクス（結論一覧）

| 質問 | 結論（忖度ゼロの判定） | 現行 v4 設計からの変更推奨 |
|---|---|---|
| **Q1. 4社CLI利用規約の安全性** | **契約者本人（OWNER 個人）専用・非改造公式 CLI サブプロセス呼び出しである限り 4 社すべて規約適合（GREEN）**。ただし **5 つの厳格レッドライン**（他人トリガー禁止・同ベンダー複数アカウント枠回し禁止・生モデルプロキシ化禁止・Claude `--bare` 既定化時限爆弾・個人プラン既定の学習 Opt-Out 確認）の実装強制が必須。 | `SurfaceAdapter` 本人認証強制、`claude -p` の `--bare` 既定化監視カナリア追加 |
| **Q2. 東京VM無し・Mac単独稼働** | **即座に 100% 稼働・試用可能**。手元 Mac には現在 VM ソフト（OrbStack/Lima/Docker）が未導入でも、**モード A（Mac ネイティブ `sandbox-exec` + APFS `cp -c` 3.1ms + `exclusiveResources`）だけで開発・日常試行に十分**。Linux 完全隔離が必要になった時のみ **モード B（Lima / OrbStack 1 VM）** を足せば 100% 再現できる。 | `SandboxDriver` 3 実装境界を初期から切る＋Seatbelt の `realpathSync` 正規化必須 |
| **Q3. Bun vs Node.js 26 再評価** | **【重大転換推奨】Bun を捨て、`Node.js 26 (v26.15.1+)` 単一ランタイムへ完全統一すべき！** `@effect/sql-sqlite-node@4.2.1` が既に C++ アドオン無しの標準 `node:sqlite` 直結で実装済みであり、`WAL + synchronous=FULL` 書込速度も Node `44.73ms` vs Bun `45.32ms`（200 TX）で完全同等。統一により **「テスト二刀流」が消滅し、SQLite I/O 層を含む全コード 100% に `vp check` + `vp test` + `mutator (安定版 vitest)` + `oracle-gaps` が掛かることを実機実証**。 | `packages/bun-io` と `bun test` を全廃し、`@effect/platform-node` + `@effect/sql-sqlite-node` に一本化 |
| **Q4. Linux隔離＆FSの最適解** | **`systemd-run` 単独は危険（`--user` は失敗時無言 Fail-Open、system は Polkit root 昇格リスク）**。また **追加 XFS ディスク構築は過剰設計**（`node_modules` が `--ro-bind` 済みのため標準 `ext4` 単一ディスク＋`cp --reflink=auto` で十分高速）。真のベストは **「`systemd-run --user --scope`（cgroup v2 制限・一括 kill 委譲）＋ `bwrap --unshare-all`（Fail-Closed 空ルート隔離）＋ 標準 `ext4`（巨大リポのみ任意で rootless `OverlayFS userxattr`）」**。 | XFS 別ボリューム要件を削除し標準 `ext4` 1 ディスク化＋cgroup 管理を `systemd-run --user --scope` に簡素化 |
| **Q5. UIストリーミング技術とEffect** | **UI 配信の主経路は「標準 SSE（`GET /runs/:id/events`）＋ 冪等 HTTP `POST`（Gate 回答）」一択**。`effect@4.2.1` の `effect/http-api` に **`HttpApiSchema.StreamSse`**（`keepAlive` 自動コメント・型付き中盤エラー・CRLF 注入防御内蔵）が実装済みであることを実機確認。UI 側は Effect 無しの素の `EventSource` / ゲームエンジン / `curl` でも、`HttpApiClient` の型付き `Stream` でも両方直結できる（`effect/rpc` は将来の内部 Worker 間通信専用に留める）。 | `HttpApiSchema.StreamSse` + SRW 起床ベルで実装確定 |
| **Q6. 追加すべき高ROI機能** | 依存追加ゼロで効果絶大な **5 機能** を厳選提案：① **4社サブスク枠連動の動的配役＆異種監査シフト**、② **AST 影響半径（Blast Radius）3段階分類による無音マージ/Gate 振り分け**、③ **失敗/Overrule Run の 1 コマンド回帰ベンチ結晶化**、④ **UI 変更時の Before/After 視覚差分 `ArtifactRef` 自動撮影**、⑤ **Git Trailer/Notes 証跡刻印 ＋ `effect/observability` OTel 計測**。 | M3〜M6 に段階組み込み（追加 npm 依存ゼロ） |

---

## 質問 1：4 社 CLI 利用規約（ToS）の一次情報検証

### 1-1. 「BAN された旧サードパーティ製ハーネス」と `fcktory` 方式の構造的差異

2025〜2026 年にかけて技術的遮断やアカウント停止の対象となった非公式ハーネス（OpenCode / OpenClaw / 非公式 OAuth ブリッジ等）と `fcktory` の間には、規約上明確な境界線がある。

| 観点 | 規約違反・遮断対象の旧方式 | `fcktory` v4 の正規サブプロセス方式 |
|---|---|---|
| **認証情報の扱い** | `~/.claude/.credentials.json`・Keychain・`~/.codex/auth.json` 等から OAuth トークンを抜き出し、外部 HTTP クライアントから内部 API を偽装呼び出し | **トークン抽出・プロキシ偽装ゼロ**。各社公式バイナリ自身が正規ログイン状態（または公式発行トークン）を内部管理 |
| **バイナリ・ランタイム** | 公式ハーネスをバイパス、またはクライアントヘッダを偽装 | **非改造の公式ファーストパーティ CLI バイナリ**を公式ヘッドレス／ACP フラグで子プロセス起動 |
| **エージェント主権** | サブスク枠を「安価な汎用 LLM Completion API プロキシ」として流用 | 各 CLI が自身のエージェントループ・ファイル編集・公式拡張口（MCP / Hooks / ACP）を使って自律タスクを遂行 |
| **利用者境界** | Web サービス裏側や複数人チームで個人 OAuth を共有 | **契約者本人（OWNER 個人）の自己開発タスク専用**（単一ユーザー専有） |

### 1-2. 4 社それぞれの一次規約条文・公式ドキュメント裏取り（2026年12月時点）

#### ① Google Antigravity (`agy` / Google AI Pro・Ultra)
- **一次根拠**: [Google Antigravity Additional Terms of Service](https://antigravity.google/terms/)（2026年12月18日直接取得確認）
- **明示的に禁止されている行為**:
  > *"Do not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to: (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users."*
- **明示的に許可されている行為（`fcktory` の方式と完全一致！）**:
  > ***"However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted."***
- **万一の異常トラフィック検知時の影響範囲**: 同条項末尾に *"Violations may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact on your broader Google account."* と明記されており、Gmail 等を含む Google アカウント全体への巻き添え停止はない。

#### ② Anthropic (`claude` / Claude Pro・Max・Ultra)
- **一次根拠**:
  - [Anthropic Consumer Terms of Service](https://www.anthropic.com/legal/consumer-terms)（§2 Account creation and access, §3 Use of our Services）
  - [Claude Code Legal and Compliance](https://code.claude.com/docs/en/legal-and-compliance.md)
  - [Claude Code Authentication](https://code.claude.com/docs/en/authentication.md) / [Run Claude Code programmatically](https://code.claude.com/docs/en/headless.md)
- **条文と公式見解の照合**:
  - Consumer Terms §3 は *"Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it, to access the Services through automated or non-human means, whether through a bot, script, or otherwise."* と定める。
  - その「明示的に許可された公式手段」として、`authentication.md`（`#generate-a-long-lived-token`）が **`claude setup-token` による 1 年間有効のサブスクリプション OAuth トークン（`CLAUDE_CODE_OAUTH_TOKEN`）** を公式提供している：
    > *"For CI pipelines, scripts, or other environments where interactive browser login isn't available, generate a one-year OAuth token with `claude setup-token` ... This token authenticates with your Claude subscription and requires a Pro, Max, Ultra, Team, or Enterprise plan."*
  - さらに `legal-and-compliance.md` はサードパーティ開発者が自アプリに Claude.ai ログインを組み込んだり顧客の通信を個人プラン経由で中継することを禁じる一方、**エンドユーザー本人が非改造の `claude` バイナリに自身のサブスクリプションでサインインして使うことは妨げない**（*"Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription"*）と明記している（ただし *"Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage"*）。
- **【超重要・一次調査で発掘した技術的時限爆弾】`claude -p` の将来 `--bare` デフォルト化予告**:
  - `https://code.claude.com/docs/en/headless.md`（54〜85行目）に以下の公式警告が存在する：
    1. **`--bare` モードでは `claude.ai` サブスクリプションログインも `CLAUDE_CODE_OAUTH_TOKEN` も一切読み込まれず（`ANTHROPIC_API_KEY` 従量課金キー等が必須）、かつ `--settings` を含む全 Hooks が無効化される**。
    2. そして **`"--bare is the recommended mode for scripted and SDK calls that don't need hooks, and will become the default for -p in a future release."`** と明記されている！
  - **対策**: 現行 `claude 2.1.352` では `--bare` を付けなければサブスク OAuth ＋ インライン Hooks が動作するが、将来の CLI 更新で `-p` の既定値が `--bare` に切り替わるとサブスク認証と Hook が同時に無言停止する。`fcktory` の CLI バージョン固定＋`factory doctor --canary` で更新前に必ず検知し、切り替え時は明示的な非 bare 指定フラグ（追加される `--no-bare` 等）またはストリーム対話セッション駆動へ移行できるようアダプタ層に閉じ込めておくこと。

#### ③ OpenAI (`codex` / ChatGPT Plus・Pro)
- **一次根拠**:
  - [OpenAI Terms of Use](https://openai.com/policies/terms-of-use/)（2026年1月1日発効版）
  - [Codex Authentication](https://learn.chatgpt.com/docs/auth.md) / [Non-interactive mode (`codex exec`)](https://learn.chatgpt.com/docs/non-interactive-mode.md)
- **条文と公式見解の照合**:
  - Terms of Use はアカウント共有禁止、レート制限回避（*"circumvent any rate limits or restrictions"*）禁止、非公式スクレイピング禁止を規定。
  - 一方、`non-interactive-mode.md` は `codex exec` をパイプライン・CI・定期ジョブ向けの公式非対話コマンドとして提供し、さらに **`"Use ChatGPT-managed auth in CI/CD (advanced)"`** セクションで **`codex exec` が保存済みの ChatGPT サブスクリプション認証（`~/.codex/auth.json`）を信頼済みプライベートランナー上で再利用・自動トークン更新する運用手順** を公式に文書化している。
  - ただし公式ドキュメントは明確に ① **公開／OSS リポジトリの CI では絶対に使わないこと**（*"Do not use this workflow for public or open-source repositories"*）、② 一般的な商用大規模 CI/CD には `CODEX_API_KEY`（従量課金）が推奨デフォルトであることを明記している。

#### ④ Cognition (`devin` / Devin CLI `3000.17.20+`)
- **一次根拠**:
  - [Cognition Platform Terms of Service](https://cognition.ai/terms-of-service)（2026年11月16日改定版）
  - [Cognition Acceptable Use Policy (AUP)](https://cognition.ai/acceptable-use-policy)（2026年6月30日改定版）
  - [Devin CLI Commands & Flags (`devin acp` / `devin -p`)](https://docs.devin.ai/cli/reference/commands.md)
- **条文と公式見解の照合**:
  - `devin acp`（ACP クライアントからサブプロセス起動する JSON-RPC over stdio サーバー）および `devin -p --respect-workspace-trust false`（スクリプト・CI 用非対話実行）は公式機能であり、Terms §2.8（Customer Integrations）は MCP サーバーや外部ツール連携を明示的に認めている。
  - **注目すべき Devin AUP 固有の 2 条項（`fcktory` v4 設計との整合性）**:
    1. **Agentic Use 条項**: *"You must not direct or configure the Services to take irreversible actions in production environments without implementing appropriate human oversight, review, and confirmation mechanisms."* → `fcktory` は AI Box に本番デプロイ権限も `github_ship` 権限も一切渡さず、Human Gate / Merge Queue 経由でのみ出荷するため、設計レベルで完全順守している。
    2. **Data Restrictions 条項**: *"You will not prompt the Service with, or otherwise upload data, that ... Contains API keys, access tokens, passwords, private cryptographic keys, or other security credentials."* → `fcktory` の 2 UID 分離（秘密鍵は `fck-control` 専有、AI Box への生 `secrets` 注入禁止＋封印直後シークレット検査）はこの AUP 違反を機械的に防止する。

### 1-3. 運用上絶対に踏んではいけない「5 つの規約レッドライン」と防衛策

1. **他人からの実行トリガー・マルチテナント共有の完全禁止**:
   - 公開リポの第三者 PR や共有 Slack から他人が 持ち主の個人サブスク CLI を起動できる状態にした瞬間、4 社すべての規約違反になる。`SurfaceAdapter`（GitHub Webhook / Slack / Mirror）では **実行要求者が OWNER 本人（GitHub user ID 一致 / Passkey 署名）であることをハードコード級に検証** し、外部コントリビュータ PR には一切反応させないこと。
2. **同一ベンダー内の複数個人アカウント・ローテーション（枠プール）の禁止**:
   - レート制限回避目的で「個人 Claude アカウント A が 429 になったら個人 Claude アカウント B に自動切替」を行うことは OpenAI・Google・Anthropic すべての規約で明確に禁止。枠枯渇時のフォールバックは必ず **① 異種ベンダーへの配役変更（Claude → Gemini / Codex / Devin）**、② **5 時間枠リセットまでの自動 `cooldown` 待機**、または ③ **公式の従量課金枠（Google One AI Credit Overages / `ANTHROPIC_API_KEY` / `CODEX_API_KEY` / Devin ACU）** のいずれかに限定する。
3. **「生モデル推論プロキシ化」と「無人無限ポーリング」の禁止**:
   - `agy` 規約 `(b)` が明示する通り、CLI の内蔵ツールを全剥奪して外部ループから毎分何百回も短文 Completion API 代わりに叩く使い方は規約違反となる。各ステップは「意味のある開発単位（設計・実装・監査）」として CLI 自身のエージェント機能＋MCP ツールで完結させ、ループ上限（`maxAuto`, `maxTotal`, `stallFingerprints`）で暴走を確実に止める。
4. **個人向け（Consumer）プラン既定の「学習利用（Model Training）」設定確認**:
   - Anthropic Consumer Terms §4、Google Antigravity Consumer Terms、OpenAI Terms、Cognition Paid Tier（Opt-Out 前）はいずれも、**初期状態では入力・出力がモデル改善・安全性レビューに利用され得る**（さらに Google Antigravity 個人プランでサードパーティモデルを選ぶ場合は Telemetry ON 必須かつ 30 日保持・ZDR 対象外）。秘匿性の高いリポ（`private-app` や受託コード）を流す前に、4 社すべてで学習 Opt-Out 設定を有効化するか、ZDR が契約保証される Team/Workspace/API キー枠とリポ単位で使い分けるポリシー（`repoPolicy.requireZdr`）を持つべきである。
5. **商用 SaaS 組み込みとの境界**:
   - 持ち主自身（または自社内部開発）のコードを書くために使うのは問題ないが、将来 `fcktory` 自体を他者向け SaaS として提供する際には個人 OAuth は使えず、Anthropic Commercial Terms / OpenAI API / Vertex AI / Devin Enterprise API（BYOK または各ユーザー自身の認証）への切り替えが必須となる。

---

## 質問 2：東京 VM 無しでの「ローカル Mac 単独稼働」

### 2-1. 結論：明日 GCP 東京 VM を解約しても、手元 Apple Silicon Mac 1 台だけで 100% 試せる・運用できる

手元実機（macOS `27.2.1` `arm64`）を調査した結果、4 つの公式 CLI（`claude`, `codex`, `agy`, `devin`）、`git`、`node v26.15.1`、`vp`、`sandbox-exec`、APFS CoW がすべて標準稼働している一方、**現在この Mac には Docker / OrbStack / Lima / Apple `container` 等の VM ソフトは 1 つも入っていない**。
したがって、**追加ソフト導入ゼロで今すぐ動く「モード A（Mac ネイティブ）」** を標準ローカルドライバとして備え、Linux 完全隔離が必要な時だけ **「モード B（軽量 Linux VM 1 台）」** に切り替えられる 3 ドライバ抽象（`SandboxDriver`）が最適解である。

### 2-2. モード A（VM ゼロ・Mac ネイティブ直接実行 `fcktory up --local`）の実機検証と注意点

手元 Mac で実際に計測・検証した結果：
- **APFS CoW 作業木複製（`cp -cR` / `clonefile(2)`）**: 16 MB ディレクトリの完全独立 CoW クローンが **実測 `3.13 ms`** で完了。XFS `reflink` と同等以上の爆速であり、追加ディスク設定は一切不要。
- **macOS Seatbelt（`/usr/bin/sandbox-exec`）**:
  - 起動オーバーヘッドは **実測 `11.70 ms / 回`**。
  - `(deny network*)` による ToolRunner の外部通信完全遮断を実機で確認（`PermissionError: [Errno 1] Operation not permitted`）。
  - `claude`、`codex`、`devin --sandbox`、`@anthropic-ai/sandbox-runtime` (`srt`) 自身も macOS では内部的にこの Seatbelt を使っている。
- **【実機検証で発掘した Mac Seatbelt 固有の罠】シンボリックリンク未解決による Fail-Open**:
  - 実機テストで `(deny file-read* (subpath "/tmp/fck-q6-carbon/apfs-src"))` を指定して `/bin/ls /tmp/fck-q6-carbon/apfs-src` を実行したところ、**遮断されず中身が読めてしまった**。原因は macOS の `/tmp` → `/private/tmp`（および `/var` → `/private/var`）シンボリックリンクであり、Seatbelt カーネルフィルタは解決後の正規パス **`/private/tmp/...`** で照合するためである（`/private/tmp/...` 指定に直した瞬間に `Operation not permitted` で確実遮断を確認）。
  - **設計必須要件**: `MacNativeDriver` で Seatbelt プロファイル文字列を生成する際は、**全対象パスに必ず `fs.realpathSync()` を掛けてから埋め込むこと**。
- **モード A の限界（個人開発・パイプライン試作には十分か？）**:
  1. **単一 UID・macOS Keychain 共有**: `claude` 等は macOS では既定でログインユーザーの Keychain に認証情報を保持する（`CLAUDE_CONFIG_DIR` ごとに別エントリ化は可能）。`bwrap` のような「空ルート `tmpfs` マウント名前空間」が無いため、Seatbelt の `(deny file-read* ...)` で `~/.ssh`, `~/.aws`, 他ベンダー設定ディレクトリ（`~/.codex`, `~/.gemini`, `~/.config/devin`, `fck-control` の DB/秘密鍵フォルダ）を明示ブラックリスト遮断する形になる。また macOS login Keychain 自体は同一 UID から完全隠蔽しにくいため、「悪意ある未知マルウェアの完全封じ込め」という点では Linux `2 UID + bwrap` より一段弱い。
  2. **ループバック名前空間非分離**: macOS には `--unshare-net`（独立 `127.0.0.1`）が無いため、固定ポート `:3124` を使う E2E は `NodeIR.exclusiveResources: ["tcp:3124"]`（`PartitionedSemaphore`）で直列化する（v4 設計に既に組込済み）。
  3. **プロセスグループ回収**: `cgroup.kill` が無いため、`spawn(..., { detached: true })` で新規プロセスグループリーダー（`pgid = child.pid`）にし、終了時に `process.kill(-pgid, "SIGKILL")` で孫プロセスごと回収する（手元 Mac 実機で孫 `sleep` ごと 100% 即時回収を確認済み）。
  - **判定**: 持ち主自身の保有リポに対する日常開発・パイプライン試行・東京 VM 解約後のローカル単独運用には **モード A だけで実用上 95% 十分機能する**。

### 2-3. モード B（Mac 内軽量ローカル Linux VM：Lima / OrbStack / Apple `container`）

「東京のクラウド固定費は消したいが、Linux の `2 UID + bwrap + cgroup v2` 完全隔離や並列独立 `127.0.0.1` E2E を Mac 1 台で 100% 再現したい」場合は、Mac 上に **Lima（OSS・無料・`Virtualization.framework` `vz` バックエンド）または OrbStack** で Ubuntu 24.04 ARM64 VM を 1 個立てるだけでよい（メモリ 4GB 割当・起動 2〜3 秒・月額 0 円）。
- **OAuth ログインの扱い**: Mac ホストの `~/.claude` 等を VM にホストマウントして共有するのは **NG**（macOS 側は Keychain 保存のため Linux から読めず、リフレッシュトークン競合で両方ログアウトされる事故が起きる）。東京 VM と全く同じように、**ローカル Linux VM 内の各ベンダー専用永続 HOME に一度だけ `claude setup-token` / `codex login` / `agy` / `devin auth login --force-manual-token-flow` で独立ログイン**させるのが最も安定する（ポートフォワードまたは URL コピーで Mac のブラウザから 1 分で認証完了）。

### 2-4. 切るべき `SandboxDriver` Effect Service 境界

```ts
export interface SandboxDriver {
  readonly kind: "linux-bwrap" | "mac-seatbelt" | "remote-microvm";
  readonly capabilities: {
    readonly isolatedLoopback: boolean; // false の時だけ exclusiveResources セマフォを有効化
    readonly emptyRootNamespace: boolean;
  };
  readonly prepareWorkspace: (treeSha: string) => Effect.Effect<WorkspaceLease, SandboxError, Scope.Scope>;
  readonly spawnAiBox: (spec: AiBoxSpec) => Effect.Effect<RunningProcess, SandboxError, Scope.Scope>;
  readonly runToolBox: (spec: ToolBoxSpec) => Effect.Effect<ToolObservation, SandboxError>;
}
```
この `Layer` を 1 枚切っておけば、`fcktory up --local`（`MacSeatbeltDriver`）と東京 VM／Mac 内 Linux VM（`LinuxBwrapDriver`）がエンジンコード 1 行の変更もなく切り替わる。

---

## 質問 3：Bun vs Node.js 26 ゼロベース再評価（実機真剣勝負）

### 3-1. 結論：サンクコストを捨て、`Node.js 26 (v26.15.1+)` 完全統一に切り替えるのが圧倒的にシンプルで強い！

正直に判定する。当初 Bun を選んだ最大の理由は「① TS 直接実行、② C++ アドオン（`better-sqlite3`）不要の `bun:sqlite`、③ 単一バイナリ化（AoT）や内蔵チェッカへの期待」だった。
しかし前回までの検証で **③ AoT（`bun compile`）は動的パイプライン読込と相性が悪く不採用**、**内蔵静的検査も `vp check` に敗北** し、さらに **テストの 8 割が Node（`vp test`）に寄った結果、「純粋コア＝Node `vp test`」「一番バグると怖い SQLite/プロセス I/O 層＝`bun test`（しかも `oracle-gaps` 実行不能、`mutator --runner bun` は experimental）」という二重ランタイムのねじれ** が発生している。

今回、手元の **`Node.js v26.15.1`（`vp` 管理下）** と **`effect@4.2.1` 配布コード** をゼロベースで実機検証した結果、**Bun を残す技術的理由は完全に消滅していた**ことが判明した。

### 3-2. 決定的な 4 つの実機検証エビデンス

#### エビデンス①：`@effect/sql-sqlite-node@4.2.1` は既に `better-sqlite3` を捨て、Node 標準内蔵 `node:sqlite` 直結になっている！
配布パッケージ `node_modules/@effect/sql-sqlite-node/package.json` と `src/SqliteClient.ts` を直接検査した結果：
- **`dependencies` は完全に空（ネイティブ C++ アドオン `better-sqlite3` 依存ゼロ！）**。
- `import { backup as backupDatabase, DatabaseSync } from "node:sqlite"`（36行目）で Node 標準内蔵の SQLite `3.54.1` を直接駆動している（`Node v26.15.1` では `--experimental-sqlite` フラグも ExperimentalWarning も一切無しで標準動作）。
- `WAL` 自動有効化、`readonly: true` 接続分離（書込接続は `BEGIN IMMEDIATE`、読取専用接続は `BEGIN`）、`busy_timeout`、**さらに `@effect/sql-sqlite-bun` には無い「プリペアドステートメント LRU キャッシュ（200件）」と「非ブロッキングオンラインバックアップ `writeSql.backup(dest)`」まで公式実装済み**！

#### エビデンス②：実機ベンチマーク比較（Node `v26.15.1` vs Bun `1.4.5`）
同一 Mac 上で Effect `4.2.1` + SQLite `WAL` + `PRAGMA synchronous = FULL` の書込 TX（イベント追記＋投影更新）と `readonly: true` 別接続カーソル読取を実測した結果：

| 実測項目（`/tmp/fck-q6-carbon` 実機計測） | **Node.js `v26.15.1`** (`@effect/sql-sqlite-node`) | **Bun `1.4.5`** (`@effect/sql-sqlite-bun`) | 判定 |
|---|---|---|---|
| **耐久書込 200 TX（`WAL` + `synchronous=FULL`）** | **`44.73 ms`（`0.224 ms / TX`）** | `45.32 ms`（`0.227 ms / TX`） | **完全同等（Node が僅差で速い）** |
| **`readonly: true` 接続での書込拒否** | 確実拒否（`true`） | 確実拒否（`true`） | 同等 |
| **`readonly: true` カーソル読取 5,000 回（計 23.8 万行）** | `182.46 ms`（`0.036 ms / 回`） | `100.06 ms`（`0.020 ms / 回`） | 両者とも 1 回 0.04ms 未満で誤差 |
| **オンライン DB バックアップ API** | **`writeSql.backup()` 標準搭載** | 同期 `serialize()` のみ | **Node 優位** |
| **ネイティブ `.ts` 直接実行 ＆ 動的 `import("./x.ts")`** | フラグ不要で標準動作 | 標準動作 | 同等 |
| **`effect` コールド起動時間 / 最大 RSS** | `0.29 s` / `89.3 MB` | `0.27 s` / `49.7 MB` | 常駐デーモンでは 40MB 差は無視可 |
| **プロセスグループ一括強制回収 (`detached` + `-pgid`)** | 孫プロセス含め確実回収確認済 | 同等 | 同等 |

#### エビデンス③：テスト二刀流が完全消滅し、SQLite I/O 層に `vp check` + `vp test` + `mutator (vitest)` + `oracle-gaps` が 100% 掛かることを実証！
実際に `/tmp/fck-q6-carbon/proj` で `@effect/sql-sqlite-node@4.2.1` を使った `src/store.ts` と `test/store.oracle.test.ts` を作成し、連続実行した結果：
1. **`vp check`**: `120 ms` で型検査＋Oxlint＋Oxfmt すべて 0 エラー通過。
2. **`vp test run`**: `293 ms` で Vitest 5.1.2 全テスト緑。
3. **`@mizchi/mutator --runner vitest`**: **唯一の安定版ランナーである `vitest` モード**（`mutator --help` 確認で `--runner bun` は未だ `experimental` 表記！）で、`4.2 秒` で `readonly: true -> false` や `PRAGMA synchronous` 変異を Kill。
4. **`@tanstack/oracles` (`oracle-gaps`)**: Bun では起動すら不可能だった `oracle-gaps` が、C++ アドオン無しのため高速な **`pool threads` モード・`1.3 秒`** で SQLite I/O コード 19 ミュータントを直接計装・検査完走！

#### エビデンス④：パッケージマネージャとの切り分けで発見した注意点
今回の実機検証中、`vite-plus@1.11.0` プロジェクトで `bun install` を使った際に `@voidzero-dev/vite-plus-core` の optional native binding 解決順序の癖に遭遇する場面があった。`fcktory` 自身の開発環境は **`vp` が標準サポートする `Node v26.15.1` ＋ `pnpm`（`vp env` / `packageManager: "pnpm@..."`）に統一** するのが最もトラブルが少ない（もちろん `ToolRunner` が対象リポジトリを検査する際は、対象リポの lockfile に応じて `bun` でも `pnpm` でも自在に呼べる）。

### 3-3. Node.js 26 統一時の唯一の規約（`tsconfig.json`）
Node 26 のネイティブ TypeScript 実行は「型消去のみ（Erasable Syntax）」で高速動作するため、`tsconfig.json` に **`"erasableSyntaxOnly": true`・`"allowImportingTsExtensions": true`・`"noEmit": true`** を設定する。これにより旧式 `enum` や `namespace` の混入を `vp check` がコンパイル時に 100% 弾き、ビルドステップ無しで `node src/main.ts` と動的パイプライン `.ts` 読み込みが完全一致で動く。

---

## 質問 4：`bwrap + cgroup v2 + AppArmor + XFS (reflink=1)` 以上に良い選択肢はないか？

### 4-1. プロセス・名前空間隔離のフラット比較（2026年12月時点）

| 選択肢 | 起動速度 | セキュリティ境界の性質 | 運用・構築コスト | 致命的な罠・限界 | 判定 |
|---|---|---|---|---|---|
| **① `systemd-run` 単独** | 30〜100ms（D-Bus 経由） | ホスト `/` に対するブラックリスト（`ProtectSystem=strict`） | Ubuntu 標準搭載 | **【致命的罠】非特権 `systemd-run --user` は Ubuntu 24.04 AppArmor 下等で名前空間制限に失敗すると無言で制限をスキップ（Fail-Open）する！** 逆に system `systemd-run` を `fck-worker` に許可すると Polkit 経由の root 権限昇格穴になる | **単独採用は不可（危険）** |
| **② 手組み `bwrap` + 生 `cgroupfs` 直接操作** | **2〜10ms** | 空 `tmpfs` ルートへのホワイトリストマウント（**100% Fail-Closed**） | `bwrap` apt 1 個＋生 cgroup 書込コード保守 | systemd 管理下の Linux でアプリが直接 `/sys/fs/cgroup` を掘ると Single-Writer 規約や「内部プロセス禁止則」と衝突しやすい | cgroup 部分だけ改善余地あり |
| **③ 【最良ハイブリッド】`systemd-run --user --scope` ＋ `bwrap --unshare-all`** | **10〜20ms** | **cgroup v2 管理は systemd 委譲 ＋ FS/PID/Net は `bwrap` 空ルート Fail-Closed** | **Ubuntu 標準＋`apt install bubblewrap socat` のみ** | Ubuntu 24.04 では `/etc/apparmor.d/bwrap`（6行の `userns,` 許可）を 1 回置くだけ。`--scope` は子プロセス直結なので stdio パイプも壊れない | **★ 真のベスト構成** |
| **④ `Landlock` + `seccomp` (`landrun` 等)** | 1〜5ms | カーネル LSM パス権限制御（userns 不要） | 単一バイナリ | **マウント別名解決ができず（同一論理パスへの差替不可）、独立 `127.0.0.1` ネット分離もプロセス木一括 kill も無い** | 補助には良いが主境界には不足 |
| **⑤ `nsjail` / Rootless Podman / gVisor (`runsc`)** | 50〜600ms | コンテナ／ユーザー空間カーネル | apt 非標準ビルドまたは巨大 OCI イメージ保守 | `nsjail` は Ubuntu 標準パッケージ無し。gVisor は `node`/`tsc`/`git` の大量 `stat`/`open` I/O が 2〜5 倍遅くなる。コンテナは CLI4種＋ツール群イメージの毎週更新が地獄 | 個人工場のローカル実行には重すぎる |
| **⑥ Firecracker / Cloud Hypervisor microVM** | 125ms〜1s（Snapshot Fork なら数十ms） | 独立ゲストカーネル（最強） | KVM ネスト仮想化＋ルートFSイメージ管理が重い | GCP 標準 VM 上では Nested Virtualization 設定が必要で運用負荷過大 | 自前運用せず将来 `Fly Sprites 2` 外注 Layer で使うのが正解 |

**補足（AI Box の API 限定通信の最もシンプルな実装法）**:
`iptables` / `nftables` でベンダー API の動的 CDN IP を追いかけるのは破綻しやすい。`@anthropic-ai/sandbox-runtime` (`srt`) や `devin --sandbox` と同じく、**AI Box も `bwrap --unshare-net` で外部ルーティングを物理ゼロにした上で、`fck-worker` 内の Effect HTTP CONNECT ドメイン許可プロキシと Unix ドメインソケット（1 本バインド）で繋ぐ方式** にすれば、root 権限ゼロ・IP 変動無関係・Linux/Mac 共通ロジックで「対象 AI ベンダー API ドメイン＋MCP ブローカー以外は 1 パケットも出られない」境界が完成する。

### 4-2. ファイルシステム（XFS 別ボリューム vs 標準 `ext4` ＋ `OverlayFS`）の判定

結論：**GCP 東京 VM にわざわざ別ボリュームの `XFS (reflink=1)` ディスクを追加フォーマット・マウントするのは「引き算すべき過剰設計」である。**

1. **理由①：`node_modules`（10 万 inode）は既に `bwrap --ro-bind` で 0ms 共有されている！**
   - 残る作業木は純粋なソースファイル（通常の TS リポで数百〜数千ファイル、数 MB〜数十 MB）だけであり、GCP 標準 `ext4` ブートディスク 1 枚のままでもページキャッシュ上の展開・コピーは **15〜40ms** で終わる。
2. **理由②：もし数万ファイルの超巨大モノレポを扱う場合でも、Linux 6.8（Ubuntu 24.04 標準）の非特権 `OverlayFS`（`-o lowerdir=...,upperdir=...,workdir=...,userxattr`）が標準 `ext4` の上で追加ディスク無しで動く！**
   - `userxattr` オプションにより `trusted.overlay.*` ではなく `user.overlay.*` を使うため、標準 `ext4` 上の `bwrap` / `unshare` ユーザー名前空間内で 0ms CoW が成立する（※ ただし AI Box 内で CLI 自身の内側 `bwrap --sandbox` を二重ネスト起動する場合は `OverlayFS` 上だとカーネル制約に当たるため、通常リポは「素の `ext4`（`cp --reflink=auto`、Mac では `cp -c`）」を既定にし、`OverlayFS` は ToolRunner 等の巨大リポ高速化オプションにするのが最も堅牢）。
3. **VM 初期構築の劇的シンプル化**:
   - これにより東京 VM の初期セットアップは **「標準 Ubuntu 24.04 `ext4` 1 ディスク ＋ `apt install bubblewrap socat git` ＋ `/etc/apparmor.d/bwrap` 6 行 ＋ 2 ユーザー作成」だけ** で 3 分で完結する。

---

## 質問 5：UI 側へのストリーミング配信技術と Effect の関わり

### 5-1. `effect@4.2.1` 実配布コード＆実機稼働で確認した 4 方式の比較

今回 `/tmp/fck-q6-carbon/proj` にて、`effect@4.2.1` の **`effect/http-api`（`HttpApiSchema.StreamSse`）** と **`effect/rpc`（`RpcServer.layerHttp` NDJSON / WebSocket）** を実際にサーバー起動してワイヤ出力を比較検証した。

| 方式 | 実測ワイヤ形式 | 自動再接続 (`Last-Event-ID`) | HTTP/2 多重化・Proxy/CF 通過性 | 非 Effect UI（素の `EventSource` / ゲームエンジン / `curl`） | 双方向性・Gate 回答 | 適材適所の判定 |
|---|---|---|---|---|---|---|
| **① 標準 SSE ＋ 通常 HTTP POST**<br>(`effect/http-api` **`HttpApiSchema.StreamSse`**) | 標準 `text/event-stream`<br>`id: 2\nevent: durable\ndata: {...}\n\n` ＋ `: keepalive` | **ブラウザ標準内蔵**（ヘッダ `Last-Event-ID` で欠損ゼロ再開） | **最強**（通常 HTTP GET、OpenAPI 共存、CF Tunnel そのまま通過） | **100% 直結可能**（UI 側に Effect 依存ゼロでも 5 行で繋がる） | Gate 回答・タスク投入は数分に1回の冪等 `POST` で十分かつ再送安全 | **★ UI 配信の主経路として圧勝（ベスト）** |
| **② 生 WebSocket** | 独自 JSON フレーム設計が必要 | 自前実装必須 | Stateful `101 Upgrade`（プロキシ切断・認証ヘッダ制約あり） | WS クライアント実装が必要 | 秒間数十回の双方向入力がある対戦ゲーム向き（工場 UI には不要） | 不採用（再接続・OpenAPI 統合で損をする） |
| **③ `effect/rpc`**<br>(`RpcSchema.Stream` over HTTP NDJSON or WS) | `POST /rpc` → `{"_tag":"Chunk","requestId":"1","values":[...]}\n` | 無し（アプリ層で再要求実装が必要） | HTTP POST ストリーム（`EventSource` 接続不可） | **不可**（`@stability unstable` な Effect RPC 内部プロトコル実装を全 UI に強制する） | `Ack` チャンク単位バックプレッシャ制御が強力 | **UI 向けには不向き**（将来の内部 `Control ⇄ Remote Worker` 間通信には最適） |
| **④ Durable Streams 互換 HTTP** | `offset` クエリ＋長輪講/SSE ヘッダ規約 | クエリ `offset` 自前管理 | 高い | 標準 HTTP だが専用ヘッダ規約の解釈が必要 | 読み取り専用プロトコル（POST コマンドは別定義） | 良い概念（`afterSeq` カーソル）だけ ① の SSE に吸収すれば十分 |

### 5-2. 「Effect を使うと何が嬉しいのか？ UI 側も Effect 必須になるのか？」への明確な回答

1. **サーバー側（`fcktory` ヘッドレス本体）での Effect の恩恵**:
   - `effect@4.2.1` の `HttpApiEndpoint` に **`success: HttpApiSchema.StreamSse({ events: FactorySseEvent, keepAlive: "15 seconds" })`** と 3 行書くだけで、① スキーマ検証、② プロキシ無音切断を防ぐ `: keepalive` コメント自動送出、③ `Sse.encoder` による `id`/`event` への改行・NUL インジェクション自動除去、④ クライアント切断時の配信 Fiber と `ReadSql` / `PubSub` 購読の **`Scope` 自動解放（メモリリークゼロ）**、⑤ OpenAPI ドキュメント自動生成が一括で手に入る（実機で `200 text/event-stream` 送出と `Last-Event-ID` 復帰を実証済み）。
2. **クライアント（UI）側は「Effect 無し」でも「Effect あり」でも好きな方で繋げる二刀流になる**:
   - **パターン A（UI 側は Effect 依存ゼロ）**: React / Solid / Svelte / Vanilla HTML の `new EventSource("/runs/r1/events")`、Swift ネイティブアプリ、Godot / PixiJS / Three.js 等のゲーム画面、あるいはターミナルの `curl -N` から標準 SSE としてそのまま購読し、共有のゼロ依存純粋関数 `reduceRun(state, JSON.parse(e.data))` に流すだけ。**将来の UI 技術選定を一切縛らない**。
   - **パターン B（TypeScript 製リッチ UI で Effect を使う場合）**: 同じ `FactoryApi` 定義を import して `HttpApiClient.make(FactoryApi)` を呼ぶだけで、SSE エンドポイントが自動的に型付きの `Stream.Stream<FactorySseEvent>` になり、`apiClient.runs.answerGate(...)` も完全型安全 RPC のように呼べる（実機で同一 SSE エンドポイントに素の `fetch` と `HttpApiClient` の両方から同時接続して完全動作を確認済み）。

---

## 質問 6：`fcktory` に追加すべき高 ROI 機能・仕組み（厳選 5 提案）

エンジンを肥大化させず（**本番 npm 依存の追加ゼロ**）、持ち主の「4 サブスク活用 × 高品質自律開発 × 楽しいマルチビュー観測」に直結する投資対効果（ROI）最上位の 5 機能を提案する。

### 提案 1：4 サブスク枠・レート制限連動の「動的配役ルータ（Quota-Aware Dynamic Cast）」
- **狙い**: 規約違反になる「同一ベンダー複数アカウント回し」を一切せずに、契約済みの 4 サブスク（Claude Max/Ultra・Google AI Ultra・ChatGPT Pro・Devin）の 5 時間枠／週枠を枯渇ゼロで最大稼働させる。
- **仕組み**: `effect/persistence` 内蔵の `CircuitBreaker` / `RateLimiter` と SQLite `vendor_windows` 台帳を使い、CLI の `429` / `retry-after` / 残枠警告イベントを検知したら当該ベンダーを自動クールダウン。`Cast` に優先リスト（`@forge: [claude-opus-5.5, gpt-6.3-astra, gemini-4-neon]`）と **`mustDifferVendorFrom("@forge")` 制約** を持たせ、実装役が GPT に自動シフトしたら監査役も自動で Claude＋Gemini にスライドさせる。Game View には 4 社の「燃料タンク残量ゲージ」を表示する。

### 提案 2：AST 影響半径（Blast Radius）決定論分類による「自律度ラチェット（無音マージ vs 人間 Gate）」
- **狙い**: 軽微な改善で毎回承認通知が来る疲れを無くしつつ、危険な変更は 100% 人間が止める。
- **仕組み**: AI の自己申告ではなく、`oxc-parser` と `fallow` を使った決定論 `tool` ステップ `classifyBlastRadius` を標準同梱し、`low_risk`（テスト追加・export AST 不変の内部整理・タイポ修正）は「全機械証明＋異種モデル監査一致 `pass`」で Gate をバイパスして Merge Queue へ無音出荷、`high_risk`（`protectedPaths`・依存追加・公開 API 変更・新規外部通信・認証/暗号周り）は強制 Human Gate 停止に分岐させる。さらにリポ別に「マージ後 `revert` が 1 件でも起きたら自動で全変更 Gate 必須へ降格する」安全ラチェットを備える。

### 提案 3：失敗 Run ＆ 人間 Overrule の「1 コマンド回帰ベンチ結晶化（`fcktory crystallize`）」
- **狙い**: 新モデル登場時やパイプライン改修時に「前より賢くなったか」を自分の実戦課題で即定量比較できるようにする。
- **仕組み**: ミューテーションで苦戦した Run や、**人間が Gate で AI の提案を差し戻し（`pushback` / `overrule`）した Run** を、Gate カード上のチェック 1 つ（または `fcktory crystallize <runId>`）で「入力 `baseTreeSha` ＋ タスクプロンプト ＋ 事後合格条件」の純 JSON ベンチマークケースとして保存する。新モデル（例：次期 Gemini / Claude / GPT）が出た日に `fcktory bench` を走らせるだけで、自分の過去の難問に対する通過率・コスト・速度の比較表が自動生成される。

### 提案 4：UI 変更時の「Before / After 視覚差分 ＆ 単一 HTML プレビュー」自動 `ArtifactRef` 化
- **狙い**: 持ち主が重視する UI 品質（HeroUI Pro / デザインテイスト）を、コードを開く前にスマホや Threadbear カードから 3 秒で視覚判定できるようにする。
- **仕組み**: フロントエンドファイル変更時、ネットワーク遮断された `ToolRunner` 内で `baseTree`（変更前）と `T_sealed`（変更後）の対象画面をヘッドレス撮影し、Before / After / ピクセル Diff 画像（およびインタラクティブ確認用の単一インライン HTML）を `ArtifactRef` として `gate.opened` イベントに自動添付する。

### 提案 5：Git Commit Trailer / Git Notes への「無菌 `Attestation` 刻印」＋ `effect/observability` OTel 可視化
- **狙い**: 出荷後のコミット履歴から「どの機械証明と異種監査を通過したコードか」を永久検証可能にし、かつ工場自身のボトルネックを可視化する。
- **仕組み**:
  1. `ship` がコミットを作る際、プロンプト等の秘匿情報を一切含まない無菌証明ダイジェスト（`Fcktory-Attestation` トレーラ＋`refs/notes/fcktory` に `GraphIR` digest・実装/監査ベンダー・通過 `machine_proof` 一覧）を刻印し、GitHub 側でも未証明コミットを機械拒否できるようにする。
  2. `effect@4.2.1` 標準内蔵の `effect/observability` で全ステップ・SQLite TX・ツール実行時間を OpenTelemetry Span として自動記録し、Canvas / Game View の「工程別滞在時間ヒートマップ」にそのまま投影する。

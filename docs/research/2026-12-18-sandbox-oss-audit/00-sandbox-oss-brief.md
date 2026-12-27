# fcktory 最終深掘り調査ブリーフ（質問 4）：サンドボックス・プロセス隔離における最適 OSS の徹底探索と実コード検証（2026-12-18）

## 1. 背景とあなたのミッション
持ち主の次世代カスタムパイプライン×ヘッドレス配信ソフトウェアファクトリ **`fcktory`**（`/Users/me/ghq/github.com/lightsound/fcktory`）は、ランタイムの **Node.js 26 LTS（`vp` 管理）＋ Effect v4（`effect@4.2.1` フル採用）** への統一、標準 W3C SSE（`HttpApiSchema.StreamSse`）配信、規約ガードレールまで確定しました。

残る最後の技術選定として、持ち主から **「Linux（および Mac 単独モード）の隔離・サンドボックス周りについて、自前構成（`systemd + bwrap + 標準 ext4 + ドメイン許可プロキシ`）以上に良い OSS（ライブラリや CLI ツール）がないか、5 モデル全員で最後に徹底的に調べてほしい」** という依頼が出ました。

文書上の暫定メモや先入観に一切忖度せず、**実際の配布 npm パッケージの中身（`npm pack` してソースコードを読む等）・GitHub 一次ソース・手元 Mac 実測** に基づいて独立に検証し、最終結論を出してください。

## 2. 安全境界（厳守）
- 参照（読み取り専用）：
  - `/Users/me/ghq/github.com/lightsound/fcktory/docs/tech-stack.md`
  - `/Users/me/ghq/github.com/lightsound/fcktory/docs/technical-decisions.md`
  - ※ 文書内の隔離 OSS に関する暫定記述は鵜呑みにせず、ゼロベースで批判的に再検証すること。また **`docs/research/` 配下の過去レポートは閲覧禁止**（独立思考のため）。
- **既存リポジトリ完全読み取り専用**：リポジトリの編集・git 操作・東京 VM への SSH・各 AI CLI のログイン状態変更は一切禁止。
- `/tmp/fck-r6-<自分のモデル識別子>` での一時的な `npm pack` ソース読解や無害なローカル実験は推奨します（終了前に必ず `rm -rf` で削除すること）。サブエージェントの起動は控え、あなた自身が直接一次情報を検証してください。

## 3. `fcktory` の隔離要件とホスト前提（評価基準）
1. **稼働ホスト**：
   - **主力**：東京 GCP VM（現行は `e2-standard-4` Ubuntu Linux。注：GCP E2 シリーズはネスト仮想化 `/dev/kvm` 非対応。もし `/dev/kvm` 必須の microVM 系 OSS が圧倒的に優れるなら N2 インスタンス等へ変える価値があるかどうかも含めてフラットに評価せよ）。
   - **ローカル単独**：手元 Apple Silicon Mac（VM ゼロの Mac ネイティブ実行、または Mac 上の Lima `vz` Ubuntu ARM64 VM）。
2. **守るべき 2 種類の箱（Box）**：
   - **AI Box**：未改変の公式 CLI 4 種（`claude`, `codex`, `agy`, `devin`）を起動。**① 対象 1 ベンダーの永続認証 HOME だけが見え、他ベンダー HOME や `fck-control` の秘密鍵・SQLite は見えないこと**、**② 作業木と RO `node_modules` にアクセスできること**、**③ 外向き通信が「当該 1 ベンダーの API ドメイン群 ＋ ローカル MCP ブローカー」のみに制限されること（生 TCP/UDP での秘密持ち出しも防げること）**、**④ メモリ上限と終了時の孫プロセス完全回収（`setsid` 脱走防止）**。
   - **Tool Box（`ToolRunner`）**：決定論検査やテスト・固定ポート（`:3124` 等）E2E を高速実行。**認証ゼロ・外部通信完全遮断（独立 `127.0.0.1` ループバック）・RO `node_modules` 0ms 共有・メモリ/CPU/PID 上限・孫プロセス完全回収・`git`/`tsc`/`oxlint` 数万ファイル I/O で遅くならないこと**。

## 4. 徹底調査・比較してほしい OSS 群（および独自発掘！）

以下の候補（さらにあなたが知る 2025〜2026 年の有望 OSS があれば追加発掘せよ！）を実際に調べ、**「そのまま採用すべき OSS があるか」「特定 OSS を部品利用すべきか」「Effect で薄い自前ラッパー（`systemd + bwrap` 等）を書く方が良いか」** を判定してください：

1. **Anthropic 公式 OSS `@anthropic-ai/sandbox-runtime`（`anthropic-experimental/sandbox-runtime` / `srt`）の実ソースコード検査（最重要）**：
   - `/tmp/fck-r6-<model>` で `npm pack @anthropic-ai/sandbox-runtime` を展開し、**実際の TypeScript 実装コード** を直接読んで検証せよ！
   - 確認点：① Linux での `bwrap` マウント構成はどうなっているか？（ホスト `/` を RO マウントして `denyRead` で隠すブラックリスト型か、空ルートからのホワイトリスト型か？ AI Box の「他ベンダー認証 HOME 隠蔽」や `2 UID` と噛み合うか？）、② 通信制限（HTTP CONNECT + SOCKS5 プロキシ + `socat` + `seccomp` BPF による非 HTTP ソケット遮断）の実装品質と抜け穴の有無、③ macOS Seatbelt プロファイル生成の品質（`/tmp` → `/private/tmp` 等の symlink 正規化や Keychain 扱い）、④ 依存パッケージの重さ・ライセンス・安定度、⑤ `fcktory` の本番 `dependencies` に入れる価値があるか、それとも設計パターン（または一部）だけ参考にして Effect ネイティブ（`@effect/platform-node`）で書くべきか？
2. **OpenAI `openai/codex` 等のオープンソース実装に含まれるサンドボックス機構**：
   - Codex CLI が公開している Linux（Landlock + seccomp）や macOS（Seatbelt）のサンドボックス実装・クレート・CLI で単体利用できるものや盗むべき設計はあるか？
3. **Linux ネイティブ隔離・コンテナランタイム系 OSS**：
   - **`hakoniwa`**（`souk4711/hakoniwa`：Rust 製・namespaces + `pivot_root` + Landlock + seccomp + cgroups v2/systemd + `pasta` 統合 CLI/lib）
   - **`google/nsjail`**（namespaces + cgroup v2 + Kafel `seccomp-bpf` + rlimits）
   - **`landrun`**（`zouuup/landrun`）等の単体 Landlock / seccomp ラッパー、eBPF LSM 系（`agent-lock` 等）
   - **`Syd` / `sydbox`**（Rust 製 `seccomp-unotify` + Landlock v6/v7 アプリケーションカーネル）
   - **デーモンレス低レベル OCI ランタイムの直接利用（`crun` / `youki`）**：Docker/Podman の巨大イメージビルド無しで、ホストのディレクトリを rootfs bundle（`config.json` 動的生成）として `crun`（C 製超高速 OCI ランタイム、cgroup v2・namespaces・seccomp・rlimits 標準統合、Ubuntu `apt` 収録）で直接叩くアプローチは `systemd + bwrap` より優れるか、それとも煩雑か？
   - **`gVisor`（`runsc --platform=systrap` rootless）**
4. **AI エージェント特化サンドボックス / microVM 系 OSS**：
   - **`OpenSandbox`** (`open-sandbox.ai`)、**`Trail of Bits coop`** (`trailofbits/coop`)、**`microsandbox`**、**`BoxLite`**、**`Daytona`** 等：機能・KVM 必須性・イメージ管理コスト・I/O 速度の観点で個人工場 `fcktory` に合うものはあるか？

## 5. 最終アウトプット要件
1. 調査・実コード検証の詳細レポート全文を `/Users/me/.gemini/antigravity-cli/brain/76706151-849c-4d86-b714-56976e8f8215/scratch/round6_<自分のモデル名>.md`（または自身の scratch フォルダ）に保存し、**保存先フルパスを最終返答の 1 行目に記載**せよ（`/tmp/fck-r6-*` は必ず削除すること）。
2. 最終返答では 1,500〜2,000 文字以内で：
   - 検証した主要 OSS ごとの「採用可否（◎採用 / ○部品・設計借用 / ×不採用）」と技術的根拠（とくに `@anthropic-ai/sandbox-runtime` の実ソースコード診断結果！）
   - **`fcktory` が最終的に採るべき「最もシンプルで堅牢な Linux ＆ Mac サンドボックス確定構成（具体的なバイナリ・npm 依存の有無・Effect での包み方）」**
   を忖度なく明快に提示せよ。
3. 必ず `end_turn(needs: "nothing", archive: true)` でスレッドを完了・アーカイブして終了せよ。

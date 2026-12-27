# fcktory 独立競合検証・v2 技術設計レビュー

2026-12-18 JST ｜ Astra 担当分 ｜ 対象は architecture-blueprint.md（以下 BP）、technical-decisions.md（以下 TD）、競合調査 00-brief.md

## 判定

**M1 のイベント核は着手可。未信頼コードを認証済み CLI と結ぶ M2、出荷権限を解放する M3 は現状の仕様では不可。** Effect v4、effect-machine、TS → 静的 IR、7 演算子、単一ライター、表示を投影にする判断は維持する。設計の中心を「どのツリーを誰がどの条件で検査し、何を許可したか」に置く。次の 5 点は実装前に仕様を上書きしたい。

|優先度|反例と影響|合格条件|
|---|---|---|
|P0 証跡|TD §2 の図では AI が選んだ任意コマンドの成功と、実行後の「現 Tree」を検査キャッシュに載せうる。テスト中の編集で未検査の木を合格にできる|AI 内側ループは助言専用。信頼された検査定義で凍結入力を別環境に再展開し、検査者だけが証跡を発行|
|P0 提出|TD §3 の「受理後の編集は無視」では次段に同じディレクトリの変更が漏れる。並列 submit、通信断、古いリースが競合|最初の有効な提出で書き込み権を閉じ、封印・検証・保存後のみ採用。次段は保存済み実体から作る|
|P0 隔離|TD §2・3 の agy / Devin の引数は手元で失敗。Codex の shell 制御は全機能の許可リストではない。ACP 承認要求は任意|バイナリ別に起動・実効権限を検査。認証側から作業木への直接書込権を外し、未確認の組合せは実行不可|
|P0 出荷|Tree SHA はリポジトリ、base、承認内容、検査規約、送信先、現時点の結合結果を同定しない|出荷対象の複合ダイジェストに証跡・承認・実行を束縛。外部での更新競合も拒否|
|P1 耐久性|書いた tree 単体では増分 bundle の手順にならない。PubSub 通知喪失、購読フィルタ、再試行で表示や起動が欠落|CAS に復元可能な閉包、DB にイベントと起動意図、購読者に走査済みカーソルを残す|

### 調査範囲と証拠の強さ

- **実測**はこの Mac でのバージョン、ヘルプ、feature 表、npm メタデータ、Bun のメモリ内試験。**ソース確認**は公開版のタグ、配布 tarball を保存せず展開した宣言・実装、公式仕様。**提案**は本報告の設計、SQL、試験条件。時点の違う main とリリースを同一視しない。星数や他環境の処理時間、過去の事故件数は根拠に使っていない。
- 指定ブリーフ、上記 3 文書以外のプロジェクト資料、他モデルの個別報告は未閲覧。既存リポジトリ操作、Git コマンド、SSH、ログイン変更、CLI へのモデル要求、パッケージ導入、MCP 登録なし。Executor は再認証要求のため認証を変更せず公開資料を参照。実際の ACP/MCP 往復、Linux・XFS・APFS、認証更新、WAL の電断、Effect 統合ビルドの成否は未確認。ここでの実測から「完全互換」「脱出不能」「半日で完了」とは結論できない。

## A. 競合の再評価

### 直接 4 対象

|一次資料|定義・並列・反復、ツール|配信・保存の評価|取り込む点 / 持ち込まない点|
|---|---|---|---|
|[Archon](https://github.com/coleam00/Archon)・[公式 Pack](https://github.com/dynamous-community/archon-software-factory/blob/main/README.md)|YAML グラフ、依存・反復・子工程、bash/script、人による判断。Pack の land_gate は既定 shadow、policy は明示設定。land_policy、ホスト検査、条件付き validate_command がある|本体は DB にイベント、トランスクリプト、費用を保存。UI への通知と履歴を別契約にする。SSE の件数や同梱版の bindings 数は未追認|提案と実際の着地を分け、結合木を再検査。「標準 build/check に専用ノードがない」と「検査手段がない」を混同しない。ポリシー文章の解釈だけで権限を付与しない|
|[cezar reference](https://github.com/open-mercato/cezar/blob/main/docs/reference.md)・[互換契約](https://github.com/open-mercato/cezar/blob/main/BACKWARD_COMPATIBILITY.md)|v2 名前付き出力、loop、parallel、gate.human、check.onFail.retryOn。verdict 欠落時は同じセッションで一度催促|実行グラフと履歴の UI は参考。BP の afterSeq、ファイル容量、履歴上限は今回の固定版の保証にしない|exit 分類をツールごとに定義。CEZ:VERDICT の末尾依存を外す。npm view の latest は 0.20.0、要求 0.21+ の公開 npm 実績とは区別|
|[TAKT workflows](https://github.com/nrslib/takt/blob/main/docs/workflows.md)|YAML、並列の子工程、検査の適用範囲、反復。旧 command gate の run_at: before_report と machine_checks を区別。Quint の ITF trace をプロジェクト側で再生できる|実行試行ごとのファイルと検査結果を分離。今回の資料からストリームに連番再開の保証は導けない|Machine Checked は一致する必須 builtin が検証した範囲に限定。任意の成功からレビュー観点全体を除外しない。Quint/Alloy の名前で実装との対応まで証明済みにしない|
|[Open Factory Spec §5.3](https://github.com/warpdotdev/open-factory-spec/blob/main/SPEC.md)|0.2.0、入れ子スコープ、同一 worker は inline、別 worker は child run。条件付き辺は順序あり。human gates、runner、scorer、suite|可搬な宣言仕様。実行時の配信順序やクラッシュ復元は別途必要|到達性、包含関係の循環禁止、独立ベンチを借りる。「全条件を常に root Foreman が自然言語で判定」は過大。各 scope の worker が駆動し、gate 回答を参照可能。エンジン側に反復上限と判定型を持たせる|

### 追加の重要候補と反証

|候補|制御・実行・外部ツール|ストリーム・耐久性|fcktory への帰結|
|---|---|---|---|
|[Codex App Server](https://developers.openai.com/codex/app-server/)・[exec-server](https://github.com/openai/codex/blob/main/codex-rs/exec-server/README.md)|thread → turn → item、承認・割込、実験的 dynamicTools と item/tool/call。別実験機能にプロセス・FS の実行サービス|JSON-RPC 通知と thread 再開。dynamicTools は省略して resume すると以前の定義を戻しうる|JSONL で足りない双方向制御の比較対象。権限は復元しない。exec-server は自動的に無認証 Tool Box になる製品ではない。安定した全社共通 API に昇格させない|
|[OpenAI Agents SDK Sandbox Agents](https://openai.github.io/openai-agents-js/guides/sandbox-agents/)・[Python 版](https://openai.github.io/openai-agents-python/sandbox_agents/)|Manifest、付与する操作、実行先を分離。通常の runner から使用|session、session state、snapshot の寿命を区別|作業内容、起動記述、認証セッションを別 ID にする。サブスク CLI の認証互換は仮定しない|
|[DBOS TypeScript](https://docs.dbos.dev/typescript/tutorials/workflow-communication)・[Client](https://docs.dbos.dev/typescript/reference/client)|耐久メッセージ、冪等キー、待機と再開|workflow 内のストリーム書込に exactly-once、readStream で再読可。外部 CLI 実行にまで保証は及ばない|「既存基盤はすべて配信が二級」は反証される。自前の理由は小規模な単一正本、IR・証跡と同じトランザクションを所有できること|
|[Durable Streams Protocol](https://github.com/durable-streams/durable-streams/blob/main/PROTOCOL.md)|ワークフロー非依存の HTTP 配信仕様草案|offset、catch-up、live tail、EOF を明示|追いつきとライブ配信を同じ読み出しに統一。Run 終了後に scorer が出るなら業務終了と配信終了を区別|
|[Inspect AI Agent Bridge](https://inspect.aisi.org.uk/agent-bridge.html)・[OpenAI workflow evals](https://developers.openai.com/api/docs/guides/agent-evals)|隔離した外部エージェントと評価側を分離。失敗した trace を固定ケースに変換|試行・採点と本番の状態遷移は別|検査者が正解・隠し検査を所有。固定記録から判定の差を測る。API ブリッジを CLI ログインの代替にはしない|
|[Fabro ACP](https://github.com/fabro-sh/fabro/blob/main/docs/public/core-concepts/agents.mdx)|グラフ内で ACP stdio。local / Docker / Daytona。認証をコマンドに任せられる|sandbox 内で取消・変更追跡。BP のイベント永続化原則は独立に採れる|**「API キー＆Daytona 前提」は訂正必須**。同じ小型レシピを比較する最有力候補。ACP が持つ権限は個別評価|
|[zeroshot](https://github.com/the-open-engine/zeroshot)・[Smithers](https://github.com/smithersai/smithers)|map、構造化判定、quorum と、TS による耐久実行|グラフ構造・キャッシュ表現を比較。UI 再生保証は別途検査|quorum は作業数の充足まで。異論を消す合否多数決に流用しない。実行計画生成でユーザーコードを特権実行しない|
|[AgentRail](https://github.com/agentrail-co/software-factory/blob/main/docs/security-model.md)・[Attractor](https://github.com/strongdm/attractor/blob/main/attractor-spec.md)|fresh offline verifier、base 由来の検査、正確な plan hash / commit、goal_gate と retry_target|資格・検査結果を実行エージェントから独立管理。これだけでログ同期は解決しない|最優先で借りるのは独立再検査。必須 gate への到達とその成功を別に証明|
|[Symphony](https://github.com/openai/symphony/blob/main/SPEC.md)|上限は issue の state 別。stall_timeout_ms とワークスペース復旧|オーケストレータ状態と tracker を照合|station 別スロットは応用案。無音の solver、承認待ち、モデル停止を分け、heartbeat と進捗を別タイマーに|
|[Vercel world-local 5.7.1](https://registry.npmjs.org/@workflow/world-local/-/world-local-5.7.1.tgz)・[Mastra](https://mastra.ai/docs/workflows/overview)・[LangGraph](https://docs.langchain.com/oss/javascript/langgraph/persistence)|ステップ境界、suspend/resume、チェックポイント|world-local の dist/storage/events-storage.js と dist/db/driver.js で一括更新と bun:sqlite を確認。Mastra は resumeStream、LangGraph は checkpoint|再生一般が作業木と必ず衝突するわけではない。未完了副作用を再実行する境界が問題。自作でも同じ責務が残る|
|[AG-UI](https://docs.ag-ui.com/concepts/events)・[ACP](https://agentclientprotocol.com/protocol/tool-calls)・[Pixel Agents](https://github.com/pixel-agents-hq/pixel-agents)|投影プロトコル、入力通知、描画例。グラフ実行器は別|AG-UI Custom で独自イベントを運べる。Pixel Agents は Hooks が既定、推測は fallback|「描けない」は言い過ぎ。標準だけで工場固有の合流と再開の意味は決まらない。無音を承認待ちへ変換しない|

比較は一次資料で確認できた範囲に限定した。特に可変の main にしか見えない機能を、BP に載ったバージョンへ遡及させない。追加候補をすべて依存に入れる必要はない。Fabro と自前の最小実装を同じ「編集中断 → 別 Worker 復元 → Gate 二重回答 → base 更新」で比べる方が、星数やファイルの大きさより採否を決めやすい。

## B1. 東京 VM・Mac・Mirror とスナップショット（TD §1）

### 最初の運用形態

最初は 1 台の Linux VM に Control、Worker、資格情報を持つ最小の Shipper を別権限で置く。単一の SQLite 所有者だけが書く。Mac ネイティブは信頼済み開発に限定。Mac で未信頼コードを扱う場合は Linux VM 内に Worker を置く。単一プロセスの Layer 差し替えは論理テストには良いが、同一メモリ内の GitHub 鍵は隔離できない。鍵を使わない模擬 ship の間だけ許す。分散 RPC は最初にデータ契約を固定し、24 時間の閲覧需要が実証されてから Mirror を追加する。

- **01:00 JST 停止を想定**。実機の停止設定は照会していない。例として 00:45 から drain、00:55 で新規書込停止。実値は最長の中断・CAS 転送・確認時間の p99 と余裕から逆算。新規 lease を止め、既存は期限内だけ更新。最後の確定点を外部保存 → 読み戻し確認 → checkpoint.committed → lease.released の順。途中編集は別の draft として未検証扱い。失敗なら完了を記録せず、前の確定点から再開。強制停止を常に試験する。Control も同時停止なら同じ VM 内だけの退避はディスク喪失対策にならない。
- **Lease** は laneId、workerInstanceId、execId、epoch、expiresAt を正本で検査。期限は Control 時刻、起動世代も含める。失効と再付与で古い実行は復活させない。lease の検査を開始時だけに置かず、提出・証跡・CAS 参照公開・合流・出荷要求ごとに同一 TX で再検査。旧 Worker は別の書込領域しか持たない。CAS は不変で重複可、参照の公開は条件付き。Gate 待機は lease と枠を解放する。
- **Git の復元手順**。[write-tree](https://git-scm.com/docs/git-write-tree) は index を木にするだけで未追跡ファイルを自動収集しない。[bundle](https://git-scm.com/docs/git-bundle) は名前付き ref を要求する。初期は完全な内容マニフェストとファイル CAS でもよい。Git 方式なら以下の手順を仕様化する。今回は実行していない。

```text
quiesce writers → freeze immutable source S
seed private temporary index from base tree
apply S's additions, replacements, modes and deletions under trusted path policy
write-tree → T
commit-tree(T, parent=retainedBase) → C
pin private ref refs/fcktory/checkpoints/<opaque-id> → C
bundle create using that ref, excluding only a verified receiver prerequisite
store {objectFormat, baseOid, treeOid:T, commitOid:C, ref, prerequisites,
       bundleDigest, fileManifestDigest, policyDigest, environmentDigest}
on receiver: verify digest + prerequisites → bundle verify → import into quarantine
→ validate object connectivity, ref, parent and C^{tree} == T → materialize → compare manifest
```

  真っさらな index、空ファイル、未解決マージを区別。追跡済み削除・意図した新規だけを明示収録し、候補側の .gitignore に採否を委ねない。hooks・fsmonitor 以外に attributes、clean/smudge、改行、外部 diff、textconv、グローバル設定も管理する。Git 操作は鍵を持たない専用環境で行う。LFS 本体と gitlink 先は親の bundle だけで復元できない。初版は拒否または別 CAS に固定。大文字小文字、Unicode、symlink、実行ビット、空ディレクトリや生成物を区別し、復元不一致は停止。増分の基点を GC 対象から外し、欠落時は完全版を再要求。永続化前に DB から参照しない。

### Mirror の権限と承認

「Zero-Secret」は **出荷鍵・CLI 資格なし**まで。ソース、会話、ログ、HTML は秘密になりうる。公開用投影だけを複製し、認証、ACL、遅延表示、保存期限、暗号化を設計する。認証画面と未信頼 HTML は別オリジン、スクリプト・ネットワーク・親操作を封じ、回答は信頼した画面で行う。可変 URL だけでは承認の証拠にならない。Mirror 自体の改変まで脅威に入れるなら、別の信頼済みクライアントが署名した表示対象・選択肢を独立に確認する。Mirror 自身に署名させる設計では解決しない。

```ts
type Subject = {
  repoId: string; baseRef: string; baseOid: string; headOid: string
  objectFormat: "sha1" | "sha256"; sourceTree: string; combinedTree: string
  graphDigest: string; policyDigest: string; evidenceDigest: string
  artifactsDigest: string; action: "publish_pr" | "merge"
}
type Answer = {
  audience: string; runId: string; gateId: string; revision: number
  subjectDigest: string; optionsDigest: string; optionId: string
  formDigest: string; principalId: string; nonce: string; expiresAt: number
}
```

Control が発行した challenge に束縛した正規化データを検証。失効・使用済み nonce、受信者、回答者の現在権限、選択肢とフォーム、revision、現在の Subject を確認。直接回答と Mirror 回答は同じ条件付き更新に通し、最初の有効な一件だけを gate.resolved とする。同一操作の再送は保存済み受領票、異なる回答は競合。オフライン表示は「受付済み・未確定」。期限切れ、微修正、base 更新、木不一致は再検査・再承認。拒否や取消が後着した場合の緊急停止は別の命令にする。

**最後の競合**。[GitHub の merge API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request) の sha は head の条件。base を読み直した直後に更新される余地がある。対応するリポジトリでは [merge_group](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#merge_group) の対象を必須検査にし、承認済み結合木と一致しない場合は停止。サーバー側で条件を強制できない間は PR 作成まで。自動マージ予約も効果の発生時点で再検証が必要。応答喪失時は目的の ref・PR・merge 状態を照合し、確認不能なら unknown のまま止める。

## B2. 認証とサンドボックス（TD §2）

### 手元のバイナリ検証

|対象|実測・公開ソース|設計の変更|
|---|---|---|
|Codex CLI 0.171.0|features list は shell_tool stable true。codex --disable shell_tool features list で stable false、終了 0。unified_exec、hooks、apps、plugins、browser_use、computer_use は true のまま。npm の @openai/codex latest は 0.179.0|版とバイナリ digest ごとに再検査。true の行だけで実際に露出するとは判定しない。下記の限定的な保証を使う|
|Claude Code 2.1.352|--tools は内蔵ツール一覧。--strict-mcp-config は指定外 MCP 設定を除外。--restricted はコード実行系除外、plugin LSP 停止、設定書込の承認等。--bare は OAuth 前提に合わない|MCP だけに寄せる場合、--restricted と --tools ""、--strict-mcp-config、対象 MCP の個別許可を候補にする。--permission-mode acceptEdits が MCP 許可を意味するとは読めない。--setting-sources ""、管理設定、拒否時挙動を別試験|
|agy 1.6.0|agy acp --no-server --help は終了 1、flags provided but not defined: -no-server。agy --no-server acp --help は 0。acp の一覧に --sandbox、--process-per-session、--include-default-customizations（既定 true）あり。--model は通常モード側|グローバル引数を前へ。候補は agy --no-server acp --process-per-session --sandbox --include-default-customizations=false。ヘルプ受理はデーモン非接続の証明ではない。ACP 初期化でモデル設定能力を検出|
|Devin 3000.17.20 (5f23852263c1)|devin acp --process-model in-process --config /dev/null --help は終了 2、unexpected argument '--config'。devin --config /dev/null --sandbox acp --process-model in-process --help は 0。親の --sandbox は Research Preview で exec tool 用。acp --agent-type review には shell もある|実行時は有効な専用設定を親に渡す。in-process は daemon 分離のみ。--model は曖昧名、--refusal-fallback と環境変数がある。実際のモデル・提供者を記録、許可外なら裁定不可|

**Codex の結論。** [0.171.0 の登録処理](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/core/src/tools/spec_plan.rs#L1232-L1352) で add_shell_tools は ShellTool=false なら UnifiedExec 分岐の前に return。したがって unified_exec=true が残ってもこの経路の exec_command / write_stdin は登録されない。逆に UnifiedExec のみを切ると one_shot 経路がある。同じ関数群で MCP リソース・補助機能・協調機能は別途追加され、[apply_patch はモデル能力で登録](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/core/src/tools/spec_plan.rs#L1483-L1486)される。[ShellSnapshot 初期化](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/core/src/session/session.rs#L1498-L1522)も別条件。**標準 shell ツールの登録停止は裏付けあり。プロセス生成ゼロ、MCP だけの露出、認証付き往復成功は未証明。** 代わりに OS で効果を制限する。

起動候補の例。下記は設定方針で今回実行していない。専用 CODEX_HOME では管理済み設定を読み、--ignore-user-config でその設定自身を消さない。全設定を別途渡す方式なら --ignore-user-config でも認証の参照は残る。非 Git ディレクトリに --skip-git-repo-check、JSONL に --json、ネイティブ出力は codex **exec** --output-schema FILE。--trust は --ephemeral でも信頼を保存すると実機 help が明記するため使わない。--ephemeral の場合は session resume を前提にしない。

```text
codex --no-daemon -a never exec --strict-config --skip-git-repo-check --json
      -s read-only --disable shell_tool --disable hooks --disable shell_snapshot
      --disable apps --disable plugins --disable browser_use --disable computer_use
```
```toml
web_search = "disabled"
[mcp_servers.fcktory]
url = "http://127.0.0.1:PORT/mcp" # 起動時に実ポートへ置換
bearer_token_env_var = "FCK_EXEC_TOKEN"
required = true
enabled_tools = ["read_source", "apply_change", "run_check", "submit_pass", "submit_fail"]
```

[設定仕様](https://developers.openai.com/codex/config-reference/) の enabled_tools はそのサーバー内のリスト。実機 codex mcp add --help に --url と --bearer-token-env-var がある。静的に registered でもプロジェクト信頼・管理設定・接続先・認可で使えない場合は停止。偽陽性を防ぐため M0 では起動時の全ツールと実際の副作用の双方を検査する。

### 防御の境界を改める

1. AI Box の cwd は無害な固定ディレクトリ。リポジトリ内容を読む必要があれば秘密を含まない不変ビューを渡す。read_source、apply_change(expectedRevision, patch)、run_check、必要なら exec_sandbox で編集と実行を仲介。AI Box が直接編集できない場合もマイクロループは維持できる。認証 HOME をツールで自由に読める CLI は未信頼用途から外す。別 UID は自分自身の OAuth 漏洩まで防がない。ベンダー別に加えアカウント・信頼域・実行ごとの一時領域を分け、更新は認証主体単位に直列化、履歴・設定・plugin・memory を別管理。Mac の Keychain は単一 DB という事実だけで全項目の読み出し可否を断言しない。
2. RO の .env は読める。秘密はマウントしない。既存パスの RO 化は存在しない名前、入れ子設定、親の置換、AGENTS.md、LSP、エディタ、package scripts、ワークスペース依存を覆えない。設定を信頼済み基点から配り、候補変更はデータとして別審査。特権ホストから候補の TS、設定、エディタを起動しない。ソースを扱うゲートウェイはディレクトリ FD 基準、Linux は [openat2](https://www.man7.org/linux/man-pages/man2/openat2.2.html) の RESOLVE_BENEATH とリンク禁止等、通常ファイル・サイズ・リンク数・デバイス検査、同じ FD に対して処理。文字列の prefix や realpath 後の再 open に依存しない。
3. [ACP の session/request_permission](https://agentclientprotocol.com/protocol/tool-calls) は MAY。[session/new.mcpServers](https://agentclientprotocol.com/protocol/session-setup) は接続情報で排他的ツール制御ではない。要求が来たら拒否できても、要求のない内部処理は覆えない。terminal、fs、外部ツール、プロキシ、継承 FD、共有ソケット、クラウドメタデータへの接続を別々に制限。認証 CLI は必要な提供元とブローカーだけへ通信。Tool Box への環境変数は空から組み立てる。--unshare-net だけでファイルや Unix ソケットは消えない。
4. engine・secret を持つ shipper・候補を読む verifier を分離。BP の tool.secrets は無認証方針と衝突。任意コマンドに secrets を渡す型を廃止し、秘密を要する操作は登録済み固定 API へ。fork、shadow、レビューセッションには出荷能力を一切継承しない。

## B3. ポート別 MCP と提出競合（TD §3）

**ポート別ツールは採用可。ただし型を通った AI の主張は検査結果と別。** 単一ツールも {port: enum, payload: ...} を object で包めるため、必然的に root oneOf になるわけではない。ポート別方式の利点は異なる payload と許可を独立定義できること。ステップ単位で必要なものだけを公開し、port ID を正規化した際の名前衝突、接頭辞込みの長さ、禁止文字、列挙数、サイズ、深さを doctor で拒否する。

- [OpenAI strict function calling](https://developers.openai.com/api/docs/guides/function-calling/) は各 object に additionalProperties:false、properties 全件を required、欠損可能な値は null との union が基本。ネスト内も検査。Effect の optional をそのまま出すと一致しない。MCP、プロバイダによる変換、ネイティブ出力は別契約。実際の tools/list と送信形式の fixture を版別に保存する。巨大な findings は上限・分割・件数・完了印を持たせる。切断、refusal、未提出を成功へ修復しない。承認や証跡を AI の引数にしない。
- [effect 4.2.1 の配布物](https://registry.npmjs.org/effect/-/effect-4.2.1.tgz) src/ai/McpServer.ts:2863–2897,3418–3440,3556–3576 を確認。layerHttp は単一エンドポイント、認証と bind はホストの責任。**Struct の成功値では outputSchema が生成されうる**。Schema.String の成功値に JSON テキストを返すか、registerToolkit の content mapper で text block に変換し、wire 上で outputSchema と structuredContent がないことを assert。スキーマ違反はハンドラー前で弾かれる場合があり、常に isError:false を返す前提は外す。業務上の差戻し accepted:false と RPC エラーを分け、回数制限は exec 全体に掛ける。Claude の個別 issue の版横断再現は未確認。二重出力回避は互換性方針とする。
- [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) の Origin、ループバック、初期化・版、Content-Type、Accept、セッション、再接続を検査。セッション ID は認証情報の代わりにしない。POST/GET/DELETE 全てで認可。v4.2.1 の sessionful と sessionless の違いを固定し、両端の共通版だけを選ぶ。ツール一覧の使い回しで別 exec のポートを見せない。別 netns の 127.0.0.1 は別物。接続が必要な AI 側専用ソケットと信頼済み stdio アダプタ、または同じ名前空間の小型中継を使う。Tool Box に中継を置かない。
- Bearer は短命、使途・execId・epoch・許可操作に限定。argv、URL、共有ファイル、トレース、MCP デバッグログ、プロンプト、Tool Box 子環境に含めない。環境変数方式でも同じ CLI プロセスは読める。可能なら中継が認証し、クライアントには限定接続だけ与える。リダイレクト禁止、応答上限、同時要求上限、期限・失効、構造化ログの許可リストを設定する。

### 一回の提出をどう確定するか

```text
Running(revision=r, epoch=e)
 → Sealing(submissionId, payloadDigest, r, e)
 → Sealed(snapshotRef, outputRef)
 → Settled(result, cleanupStatus)
例外経路  Sealing → Interrupted / Quarantined
```

1. すべての編集を revision 付きで仲介。提出と編集を同じ lane の直列処理に載せる。認証・形式・port・expectedRevision 検査後、TX1 で現役 lease と Running を条件に予約、イベント、後続処理の意図を同時保存。遅い I/O は TX 外。複数のリクエストが同じ revision を見ても勝者は高々 1。JSON-RPC の id は業務冪等キーにしない。
2. 勝者の確定後は新たな編集・実行を拒否。進行中の書込は直列化して待つか破棄。CLI が MCP 応答を待っている最中に CLI 終了を待つとデッドロックする。推奨方式では不変 revision を直ちに切り離し、CLI から書けないコピーを保存。直接編集方式なら全書込主体の静止と独立コピーが実証できない限り不採用。既存の書込 FD がある状態で単なる chmod に頼らない。
3. CAS 保存・digest 再確認後、TX2 でも現役 epoch と予約 ID を再照合し Sealed を記録。ここで accepted:true と固定受領票を返し、権限を読取専用の受領確認に縮小。応答喪失時は同一キー・同一内容で同じ受領票、異なる内容や別 port は競合。重複提出は記録するが再遷移しない。制御された停止と異常終了を分け、プロセス回収後に settled。候補の再利用は CAS からのみ。予約後クラッシュなら保存済み revision から再開、確認不能なら新 attempt。予約だけでは成功しない。
4. 最終レビュー文の完了が必要な工程では、submit は候補の予約に限定し turn の正常終端と整合を検証してから採用。明示的な提出で完了する工程と混ぜない。安全上の矛盾は別の拒否イベントで出荷を止める。AI の pass で ship へ直行する辺は doctor が拒否。

```sql
-- TX1 の中心。全書込主体が同じ規約を使い、更新件数 1 のときだけ追記する。
UPDATE executions SET state='sealing', submission_id=:sid, payload_digest=:digest
 WHERE exec_id=:exec AND state='running' AND revision=:r AND epoch=:e
 AND EXISTS (SELECT 1 FROM leases l WHERE l.lane_id=executions.lane_id
             AND l.worker_instance=:worker AND l.epoch=:e
             AND l.expires_at>:control_now)
 RETURNING exec_id;
-- 同一 TX で event と再構築可能な outbox を INSERT。0 件なら既存 receipt を照合。
```

**小規模反例試験**。Bun 1.4.6 で check開始 < 結果受領 < 提出 に編集 1 回を挿入する全 4 順序を列挙。開始時の木を検査し、結果受領時の木に証跡を付けるモデルでは「開始 T0 → 編集 T1 → 成功受領 → 提出 T1」の 1 件で誤承認。実行が同じ木を読み続ける場合には混在入力という別の問題も生じる。検査開始時の不変コピーに結果を束縛し、提出時と一致しなければ再検査する。Bun 内蔵 SQLite 3.54.0 の :memory: で上の簡略版（id、epoch、state、port と event）を実行。更新と INSERT 後の例外で両方を rollback、旧 epoch、現 epoch の 1 件目、2 件目はそれぞれ false / true / false。pass→fail と fail→pass の双方でイベントは先着 1 行。実ディスクや並行プロセスの電断試験とは別。

## B4. Effect v4 と永続化（TD §4）

|npm view と公開配布物|確認事項|
|---|---|
|[effect 4.2.1](https://registry.npmjs.org/effect/-/effect-4.2.1.tgz)、[@effect/sql-sqlite-bun 4.2.1](https://registry.npmjs.org/@effect/sql-sqlite-bun/-/sql-sqlite-bun-4.2.1.tgz)、[@effect/platform-bun](https://www.npmjs.com/package/@effect/platform-bun/v/4.2.1)|両 adapter の peer は effect ^4.2.1。src/SqliteClient.ts は既定 WAL、busy_timeout 5 秒、Semaphore(1)、書込接続 withTransaction は BEGIN IMMEDIATE、同期ドライバ、streaming query 非実装|
|[machine 0.48.0](https://registry.npmjs.org/@typeonce/effect-machine/-/effect-machine-0.48.0.tgz)、[devtools 0.48.0](https://www.npmjs.com/package/@typeonce/effect-machine-devtools/v/0.48.0)|共に peer effect ^4.0.0。Node 下限は順に 20、22.22.0。devtools の bin は effect-machine。実機 Node v26.15.1。peer は満たすが CI 実行は未証明|
|[ACP SDK 2.15.0](https://www.npmjs.com/package/@agentclientprotocol/sdk/v/2.15.0)、[Claude ACP 0.118.1](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp/v/0.118.1)、[Codex ACP 2.16.1](https://www.npmjs.com/package/@agentclientprotocol/codex-acp/v/2.16.1)|存在確認。SDK の zod peer は ^3.25.76 または ^4.0.0、@modelcontextprotocol/server ^2.4.0 は optional。CLI の版、ACP の wire 版、npm の版は別々に管理|

**記載例の修正**。effect 配布物 dist/Schema.d.ts:1284,1402,2241,4238 に従う。BP の多引数 Literal と AnyNoContext、TD の decodeUnknownEither はこの版に揃わない。サンプルは次の方向に統一する。

```ts
import { Schema, Result } from "effect"
const ArtifactKind = Schema.Literals(["git_diff", "html_mockup", "check_report"])
type Ports = Readonly<Record<string, Schema.Codec<unknown, unknown>>>
type PortOutput<P extends Ports> = {
  [K in keyof P & string]: { port: K; output: P[K]["Type"] }
}[keyof P & string]
const Pass = Schema.Struct({ summary: Schema.String })
const parsePass = (input: unknown) => {
  const r = Schema.decodeUnknownResult(Pass, { onExcessProperty: "error" })(input)
  return Result.isSuccess(r) ? { accepted: true, value: r.success }
                             : { accepted: false }
}
```

デコード成功後の Type と永続化する Encoded を区別。Codec が表せても JSON に載らない値は境界で拒否する。ステップ原稿の Schema、run 関数、keyBy 関数そのものは IR に格納できない。executorId、schemaId、keySelectorId、コードと規約の digest、検査済み設定だけを格納し、当時の executor が無ければ復元を保留。候補 PR の TS を Control が import することは禁止。

**Machine**。dist/Machine.d.ts:5148–5167,5604–5623,5705–5772 にある実契約は Machine.toStep(machine, { self })、必要に応じ parent / children。start と send の Exit を検査し、返った state と start/stop 対象を扱い、work の結果は settle 等で入力する。機械は同期でも work に effect() のような実行時値がある。結果丸ごとの JSON 保存は不可。初版は外部 invoke や内部 timer を持たない遷移に限定し、ドメインの決定イベントと {commandId, executorId, inputRef, epoch} に変換する host を置く。DI なしでも Date.now、乱数、グローバル可変値は使えるので lint と二重再生試験を併用。workflow/WorkflowEngine.ts:742 に layerMemory もあり「Cluster が必須」は不正確。別の耐久履歴と再試行責任を持ち込まないため今回外すのは合理的。

### 正本から起動を失わないための規約

- events は UNIQUE(runId,seq)、UNIQUE(eventId)、全体 gseq、原因となる commandId とイベント内 ordinal を持つ。失敗時に番号を消費しないよう Run カウンタを同じ TX で更新。実行命令を復元できる command.requested と終端を記録。gates、leases、outbox、cache は再構築可能な投影。古いバックアップ復元時は新世代を発行し、過去の lease が生き返らないようにする。
- 入力受理 → 純粋な遷移 → events / 状態投影 / outbox を短い 1 TX → COMMIT → 通知。SQL 接続の所有者を一本化し、別の bun:sqlite ハンドルと Effect SQL で 1 TX を構成しない。同期 transaction コールバック内で await しない。外部 API、CAS 転送、PubSub 待ちは TX 外。CAS は耐久化 → digest 検証 → 参照 commit。孤児は猶予を設け mark-and-sweep、参照中の親 bundle も保持。
- PubSub.bounded の遅い購読者が writer を止めないよう、通知は別 Fiber の sliding などで最新位置だけ渡す。欠落は DB の seq 範囲読出しと定期照合で回復。巨大な読取 TX は [WAL の checkpoint](https://www.sqlite.org/wal.html) を妨げるためページごとに閉じる。busy 待ちで heartbeat が止まらないよう DB 処理を専用 Worker に分け、タイムアウトを計測。出荷・承認は [synchronous=FULL](https://www.sqlite.org/pragma.html#pragma_synchronous) を明示確認。ディスク満杯なら受領票を返さない。
- クラッシュ後は未送信を再発行。送信済み応答不明は実行先に同じ commandId で照会。純粋検査は同じ snapshot から再試行、AI はセッションと課金の二重化を確認できなければ unknown、書込は旧領域を放棄し新 attempt、ship は外部照合優先。dispatch の再送と一度だけの効果を区別。watchdog はプロセスグループ、[cgroup.kill](https://docs.kernel.org/admin-guide/cgroup-v2.html)、空確認、両パイプの継続 drain、出力上限を担当。最終化処理が動かない電断でも次回掃除する。
- DB の schemaVersion、イベント payload 版、graphDigest、reducerVersion を独立管理。旧イベントは追記のまま upcast、未知の必須イベントは停止、古い snapshot は破棄可能。移行前に整合バックアップと CAS 保持、別 DB に再投影して件数と状態 digest を照合。投影再生・fork は外部命令を配信しない。DB のみのコピーや projection の欠損から出荷を再発行しない。

## B5. map、合流、再開（TD §5）

**現在の制約で変更パッケージごとの検査は可能。動的に選んだ上位 N 案の書き込み試作は不可能。** map 本体の readonly/empty 限定が理由。事前に固定した N 枠へ別々の出力を配る par、または各候補に独立した snapshot を渡し patch artifact を返す方式を先に採用。後に資源上限付き isolated_write を導入する。mutator や compiler が書く scratch と、成果物として採用するソースへの書き込みは別権限にする。

```ts
type Seg =
  | { kind:"loop"; node:string; entry:string; iteration:number }
  | { kind:"map"; node:string; expansionId:string; key:string }
  | { kind:"par"; node:string; activation:string; branch:string }
  | { kind:"call"; node:string; activation:string }
type ItemRef = { key:string; inputDigest:string; inputRef:string; ordinal:number }
type Expansion = {
  expansionId:string; templateDigest:string; keySelectorId:string
  manifestRef:string; manifestDigest:string; count:number; joinPolicyDigest:string
}
```

- PathSeg の両方の optional が存在する状態や、同じノードへ二度入る区別の欠落を解消する。論理 ID は run・scope・node・activation、試行 ID はそれに attempt を加える。名前の連結ではなく正規化した構造を使う。key はマップ内で一意、空文字・衝突・過大長を拒否。パスなら正規化による衝突も停止。順序が意味を持つランキングは ordinal を保存するが、ID にはしない。
- map.expanded を一意に commit してから子を起動。再起動時は入力列挙をやり直さず manifest から未完了集合だけを復元。selector を任意関数にしない。キーが同じでも inputDigest が違えば別キャッシュ。明示的再評価は新 expansion。ループの現在回数は各 entry、暴走防止予算は全 Run で単調に消費する。深さ、最大積、並列数、時間、トークン、CAS 容量の上限を課す。
- **反例**。成功 A と成功 B の any で先着を選ぶと完了順を入れ替えれば勝者が変わる。quorum も同様。全イベント順列で同じ完全状態を求める TD §5.4 は成立しない。all は独立な枝の因果順を保つ並べ替えに対する業務結果の一致、any は同一ログの再生一致と勝者の一意性を検査する。順序非依存が必要なら全候補を待ち、固定した比較規則と key で決める。時刻や seq、履歴そのものは比較対象から外す。
- join.resolved に対象集合 digest、採用キー、証跡、失敗・除外理由、締切イベント、取消対象を含める。0 件の all は空集合と明示、検査では no_targets を別ポートへ。any の空集合、quorum が実現不能な場合は即座に終了。業務 fail と基盤障害、取消を区別。遅れて到着した結果は監査・費用だけに加え、勝者を上書きしない。取消後の write lease 消滅まで領域を再利用しない。

**レシピ例（擬似コード）**

```text
変更一覧(base, source) → 逆依存を含めた package 集合を固定
→ map(packageId, allSettled, readonly + scratch)
    → par(AST, typecheck, mutation, formal)
→ 必須検査の適用件数・未確定件数を集計 → repair / blocked / review

par(設計 A, B, C) → 作者を伏せた独立評価 → rank をイベント化
→ selectTopN(score desc, key asc) → map(案ID, patch artifact)
→ 個別の不変候補へ適用・再検査 → 合流 → 人の選択 → 結合木再検査
```

lockfile、共通設定、削除、依存グラフ解決失敗は全体検査へ拡張。形式検証では対象モデル・実装対応・仮定・seed・探索上限・反例・solver 版を保存。有限状態の探索成功を一般証明として表示しない。証明の欠落や timeout は inconclusive。AST のコメント処理はライセンス、指示コメント、型やビルド抑制、ソースマップに意味があるため、対象ルールを固定し再パース・ビルドを行う。異種モデル審査は実提供者とセッション系譜で独立性を検査し、単独指摘を反証対象として残す。

## B6. .git を隠した差分検査と並列環境（TD §6）

### Git が必要な工程を限定する

[git clone --shared](https://git-scm.com/docs/git-clone#Documentation/git-clone.txt---shared) は元の object store に依存し、元が prune すると破損し得る。--no-checkout は .git の非表示を保証しない。実 Gitdir と index はエンジン側の別領域に置き、Box へは materialize したファイルのみ。取得時に非公開 ref へ明示的に固定し GC 保護、あるいは独立コピーにする。--no-write-fetch-head だけでは参照保持や並行 GC を解決しない。40 桁固定も避け objectFormat と OID を検証する。.worktreeinclude を候補から無条件に解釈しない。

エンジン内の専用差分サービスが baseTree と subjectTree の 2 つを固定し、Git の raw / name-status -z 相当のパスとモード、rename 元先、削除、binary、追加行区間、unified diff、全体 digest を生成。比較起点も固定し、PR の merge-base と出荷直前の結合木検査を混ぜない。外部 diff/textconv は無効。生パスをシェルに展開せず、非 UTF-8 は可逆符号化か明示拒否。差分と実際の入力の digest を検査器が照合する。

|操作|.git 非公開時の扱い|
|---|---|
|[git diff](https://git-scm.com/docs/git-diff)|HEAD、index、merge-base 等を要求する通常の使い方は失敗する。2 つの展開済みパスなら --no-index が使えるが差分ありは exit 1。履歴や index の代替にはならない|
|[ast-grep scan](https://ast-grep.github.io/reference/cli/scan)|パスを指定して検査できる。Git 呼出し必須という前提は誤り。設定、隠しファイル、ignore の扱いを揃え、期待した件数との照合を行う。差分フィルタは検査側の責務|
|[Fallow global flags](https://fallow.tools/docs/cli/global-flags/)・[security](https://fallow.tools/docs/cli/security/)|--changed-since や --base の Git 解決を避け、対応するコマンドは --diff-file / --diff-stdin。差分行への絞込は base と head の全解析結果比較とは異なる。削除だけで変化した参照先の検出には両方を解析。対象なしで 0 findings を自動合格にしない|
|[StrykerJS](https://stryker-mutator.io/docs/stryker-js/configuration/)・[incremental](https://stryker-mutator.io/docs/stryker-js/incremental/)・[探索の変更](https://stryker-mutator.io/blog/announcing-stryker-js-5-brave-new-dimension/)|ファイル探索は v5 で Git 依存を外した。mutate に対象ファイルや file:startLine-endLine の範囲を指定。glob と範囲を同じ指定に混在させない。incremental は前回レポートとの比較で Git 差分とは別。テスト、設定、依存変更時は再利用を見直し、変異 0 件や全除外を別扱い|
|独自 Git 依存の検査|まず外部で差分を計算。外せなければ必要な履歴のみの使い捨て合成リポジトリを無認証・非通信の別 Box に生成。元の .git、alternates、remotes、credential helper、hooks を共有しない。履歴近似で意味が変わる検査は unsupported とする|

### 依存、隔離、資源

- **Bun 1.4.6 の bun install --help** は --ignore-scripts がプロジェクトと trusted dependencies を含む全 lifecycle scripts を止めると明記。TD §6 の「trustedDependencies のみ例外」はそのコマンドでは成立しない。取得フェーズは scripts 禁止、必要な native build だけを別の使い捨て・無認証・通信遮断環境で固定手順により実行。候補の trustedDependencies や registry 設定で例外を承認しない。bun --no-env-file --config=/dev/null -e は成功したが、子コマンドを含む preload 防御の実証にはならない。
- lock の SHA だけでは OS、arch、libc、Bun/Node ABI、workspace manifest、patch、依存選択、registry、install policy、ビルド成果物を識別できない。これらを含めてキー化し、一時領域で作って検証後に不変公開。絶対 symlink や workspace リンクが旧領域へ戻らないことを検査。所有者の異なる UID だけに依存せず親を含む RO マウント、キャッシュは別領域。Tool の作業結果を共有 cache へ逆流させない。
- XFS の同一マウント上で実際に reflink=always を試し、未対応なら明示的に RO ベースと分離 scratch へ。APFS も生成元が同一ボリュームか、書き込み時に原本と他 lane の digest が不変かを確認する。異なる inode だけでは CoW の証拠にならない。多数の小ファイル、CoW 後の追加容量、空き inode、p95 を測る。1 秒未満は未検証。AppArmor の有効規則と bwrap の権限をホストごとに試験し、障害時は隔離なしで続行しない。
- 同じ E2E とサーバーを同一 netns に置く判断は妥当。起動時の loopback、IPv4 / IPv6、ready 応答の識別子、タイムアウト、終了後の残留を検査。Chromium sandbox を一律無効にするのは防御層を失う。必要なら専用 VM と明示的な承認済みプロファイルに限定。CPU、メモリ、PID、ディスク、出力を制限する。
- exclusiveResources は worker / namespace / protocol / address / port を含む。複数資源は全件予約または固定順で取得、期限切れ後も子プロセス消滅を確認。Mac 内の別プロセスはセマフォを知らない。bind 失敗時に他人のサーバーを自分のテスト対象として続行しない。可能なら動的ポートと FD 引渡し。Linux でも共有 DB、ブラウザプロファイル、ハードウェア、ベンダー同時枠は排他が要る。

## C. 8 不変条件と 7 プリミティブの修正表

|BP の条件|機械的に検査する形|
|---|---|
|1 TS / IR / events|信頼済み原稿を隔離コンパイル。IR に closure を入れない。正本はイベントと参照先の不変データ。参照欠損では再実行せず停止|
|2 共通 Step|kind ごとの判別共用体。AI に proof 発行・secret 指定不可。業務 port、基盤 Failure、出荷 command は別型。許可 port と終端を網羅|
|3 保存後配信|TX 内でイベントと命令意図を確定。通知が全滅しても DB から復帰|
|4 耐久と一時|delta が消えても最終発言、検査証跡、選択肢、終了理由は再構築可能。途中の全文字やアニメのフレーム一致は保証外|
|5 先出し検査|source + check 定義 + toolchain + input + scope + 結果の発行主体を照合。pass でも限定した観点のみ抑制|
|6 異種合議|全 fallback 候補を doctor 検査し実行時も再確認。CLI 名をベンダーの代理にしない。覆した指摘と理由を保存|
|7 Gate|待機中の資源を解放。出荷対象 digest・revision・回答者・期限・選択肢へ束縛。微修正は新候補|
|8 秘密と出荷|鍵保持者は未信頼コードを解釈しない。任意 tool は秘密なし。検査・申請・実行を別 capability にする|

**演算子は 7 個で足りる**。step は入力・出力・信頼域・再試行分類、seq は複数 port の暗黙成功を禁止、on は全 port の接続または明示終端を要求。par は候補集合・join・敗者処理を固定、map は上記 manifest、loop は検出した指紋と予算超過を別の終端にする。shadow は独立 quota・低優先度・出力の非干渉・キャンセルを要し、同じ枠を取り切れば「本編に影響なし」は偽になる。rank、reduce、証跡集約は純粋な登録済み step。取消・期限・補償・crash 復元は全演算子に共通の host 契約に置く。pushback は上限付き loop または新 Run へ変換し、過去の成功を上書きしない。

## D. EventEnvelope と 3 ビュー

**欠落の反例**。seq 41 が Chat、42 が Game、43 が Chat。Chat だけを購読すると 42 を永久に取りに行く。もう一つの反例は snapshot=41 取得後、購読前に 42 が commit し、以後イベントが来ない場合。単純な PubSub ではその 42 は来ない。

```ts
type Events = {
  "run.created": { graphRef:string; graphDigest:string; castRef:string; parent?:Ref }
  "message.finalized": { messageId:string; actorId:string; bodyRef:string; finish:string }
  "actor.activity": { actorId:string; kind:string; phase:"start"|"end"; callId:string }
  "map.expanded": Expansion
  "join.resolved": { expansionId:string; selectedRef:string; cancelledRef:string }
  "gate.opened": { gateId:string; revision:number; subjectDigest:string; optionsRef:string }
  "gate.resolved": { gateId:string; revision:number; receiptRef:string }
  // 実装では node, edge, queue, check, usage, artifact, command も同様に列挙
}
type Ref = { runId:string; seq:string }
type Durable = { [K in keyof Events]: {
  v:2; eventId:string; runId:string; seq:string; gseq:string; recordedAtMs:number
  scope:readonly Seg[]; causes:readonly Ref[]; type:K; data:Events[K]
}}[keyof Events]
type Frame = { streamId:string; filterDigest:string; after:string
  scannedThrough:string; events:readonly Durable[] }
type Delta = { runId:string; execId:string; messageId:string; chunkIndex:number; text:string }
```

1. 版本付き union で type と data を連動。ノードイベントには activation、execId、attempt、workerInstance、epoch を必須化。agent の actorId と Worker を区別。seq/gseq は 64 bit を JSON で十進文字列化し比較は数値として行う。ULID の時刻順で再整列しない。複数親は causes または集合参照。外部再送は sourceId と sourceEventId で重複排除。大きい IR や結果は BlobRef とし、閲覧権をイベントと揃える。
2. 最初は全耐久イベントを購読、一時だけ別。絞り込みが必要になったら、同じ Run・権限・filterDigest の snapshot を一貫した読取位置 H で作成。以後 DB から (H,上限] をページ走査し、該当 0 件でも scannedThrough を返す。クライアントは frame 全体の適用後に位置を保存。フィルタ・権限変更は新 snapshot。長い切断で保持範囲外なら明示 reset。PubSub は起床合図だけ、起床後と定期的に DB を読み直す。
3. [SSE](https://html.spec.whatwg.org/multipage/server-sent-events.html) の id は走査位置。一時通知には id を付けず、空 id でリセットもしない。自動 Last-Event-ID はアプリの永続適用完了を表さない。処理失敗時は適用済み cursor を明示して再接続、重複を除外。snapshot と replay は projectionVersion で互換性を判定。クロス Run 集計には gseq 用の別 cursor を使う。
4. Chat は message.finalized と tool.finished、Canvas は edge.traversed と node の待機・取消・省略、Game は queue.changed、actor.spawned / ended、handoff、token の分岐合流を耐久化。Gate 待ち、通信途絶、作業中、状態不明を区別する。usage は差分と累積値の種別を持ち未観測は null。delta は仮表示で最終本文に置換。任意 seq で表示できても fork できるのは依存データの揃った確定点だけ。fork の旧承認、認証、外部副作用を再利用しない。60fps、95% 帯域削減には計測が必要。

## E. M0 の合否表と推奨順

|順|試験|通過条件|
|---|---|---|
|1|合成イベントとメモリ DB で提出、lease 失効、同時 Gate、遅延応答、空 map、入れ子、any 取消を生成|確定提出・承認は各世代で高々 1、古い結果が後続を起動しない。全再生と全 snapshot 境界からの再生が一致|
|2|固定版の型検査・machine check・Bun SQLite・MCP tools/list を CI で起動|実配布版で compile、未知フィールド拒否、必要なポートのみ、意図しない outputSchema なし。通常、拒否、切断、再送を fixture 化|
|3|各 CLI を隔離した試験環境で起動し、架空の秘密と無害な試験ファイルで拒否・許可両方を確認|必要な MCP は読取→変更→検査→提出まで成功。禁止された書込・起動・外部接続・既存 daemon 接続は 0。未確認のアダプターは無効のまま|
|4|検査中編集、削除のみ、rename、binary、LFS、未追跡、差分なし、対象 0 件、依存変更、偽の成功スクリプト|想定した対象数と証跡が一致。対象漏れ・別ツリー・検査定義変更を緑にしない|
|5|CAS 直前直後、TX 前後、通知前、ship 応答前、VM 停止直前で強制中断。別 Worker へ移動|確定点だけから復元、復元木一致、発行済み副作用を二重化しない。判断不能は安全停止。古い mirror 回答と base 更新を拒否|
|6|Linux で固定ポート 2 系統、遅い購読者、容量不足、CoW 後の書込、子プロセス残留|相互混線・原本変更・孤児なし。writer 遅延、再開時間、転送サイズの p50/p95/p99 を記録|

上記は残る統合試験の計画。今回通したのは表の一部に相当するメモリ試験、実機引数、配布物の静的確認まで。**最初の実装は単一 Linux・単一 CLI・鍵なし・固定検査 1 つで「異なる木を絶対に合格させない」ことを示す**。その後に Gate、別 Worker 復元、異種合議、最後に出荷権限を加える。Mirror とゲーム表示の実装を先行させる必要はない。

# fcktory 独立設計レビュー　M1 の検証時間と M2〜M4 の最小実装

2026-12-19 JST ／ GPT-6.3 Astra ／ #2〜#5 の親スレッド向け判断材料

**推奨順は、全件検証の再利用を有効化 → 既存の GraphIR 解釈を一本化 → Linux 実機で無課金の隔離試験 → Claude 1 本で封印と証跡の往復 → 同じ試験を Mac でも完了 → Gate・出荷 → 並列と異種評価。** M2 の完了条件には両 OS を残す。4 モデルを同時に走らせ続ける必要はない。

読取対象は作業中のローカルツリー。別相談の成果物、他スレッドの実行ログ、作業中の一時ディレクトリは参照していない。検証・ベンチ・実機カナリアは未実行。25〜35 分は依頼時の値で、以下の時間・行数・枠の閾値は提案値。根拠は v5 の docs/tech-stack.md §①〜④・⑦、technical-decisions.md §1〜4・M0b/c、architecture-blueprint.md §2〜5、現物の src・test・各設定・依存実装。行番号は閲覧時点。

## 1　検証は回数と対象を分離する

### 1.1　読めた数値と読めなかった数値

|観測|判断|
|---|---|
|src は 22 ファイル 6,543 行、型専用 3 本を除く 19 本。最終集計時の test は 15,484 行、うち `*.oracle.test.ts` が 17 本 10,775 行（作業中に計 61 行増加）|テスト全体が実装の 2.37 倍。比率だけで削除しない。高コストの統合例に何を背負わせているかを見る|
|.mutator/report/mutation.json は約 19 MiB、schemaVersion 2、0.5.9、comparison available。3,687 件 = CompileError 2,018（54.7%）＋ Killed 1,668（45.2%）＋ Ignored 1。Survived、NoCoverage、Timeout はいずれも 0|型で弾かれた件数を実行検出に足さない。Ignored は reducer 341 行付近の「event.data は nullish にならない」1 件（1j0qq6zs0w0）。理由を維持し型契約変更時に再審査|
|report.files の source と現ソースが異なるのは engine/simulate、ir/doctor、ir/dsl、stream/api、stream/server、cli/cli の 6 本|現 HEAD の合格根拠に流用不可。report に経過時間や Oracle の再利用率はない。今動いているジョブの成否も不明|
|変異数は simulate 683、doctor 644、reduce-run 401、comment-hygiene 368、executions 326。上位 2 本で 36.0%。proof-cache は 16/16 が CompileError|発生数は実行時間に比例しない。proof-cache の挙動は実 SQLite と独立モデルで直接見る|
|Killed の全件で killedBy が 1 件。うち 1,395（83.6%）は Oracle 側。simulate.oracle が 345、doctor.oracle が 291、通常の comment-hygiene.test が 215|早期打ち切りなので「唯一そのテストしか検出できない」とは読めない。testFiles の 2,135＋288 は coveredBy / killedBy 参照 ID 数でテスト総数でもない（mutator/src/mte-report.ts:95 付近）|

現在の scripts/verify.ts は 622 行、spawnSync で 8 ゲートを直列に回し、失敗後も続行する。G6 は固定パスの JSON を読む。G7 は毎回 package.json の **--no-store** が有効で、全ソース指定、seed 20261218。G8 も毎回全ファイルを再 parse する。第一仮説は G7 の再計算と統合テストの繰り返し。G6/G7 のどちらが何分かは未確定で、架空の短縮率は置かない。

### 1.2　インストール版から決まる制約

- **@mizchi/mutator 0.5.9** の bin は dist/cli.js。src/cli.ts:35–90、options.ts、run.ts、reuse.ts、snapshot-store.ts、since.ts を照合。標準で snapshot を再利用する。.mutator/scopes/snapshot.json と旧 .mutator/snapshot.json、include/exclude・shard 別の名前空間がある。バージョン、Node、lock、tsconfig、runner 設定、計装条件等を照合する。--shared-cache は Git common dir に保存する明示オプション。作業木間で初期は共有しない。--report-dir は報告先だけ。--full-dry-run は全テストの coverage 再収集で、Vitest の前回 verdict を必ず無効化するスイッチではない。
- --since &lt;ref&gt; --scope scope --include-test-changes で関数単位と変更テストを含む。既定は node。**--reporter json だけで差分を判定しない**。mte-report.ts:59–91 では diff 外を再検査しても Pending に写す。gate.ts:12–33 は recheck も報告対象だが得点は diff 内、--fail-on-survived は NoCoverage と子プロセス由来の一部を取りこぼす。--reporter agent の stdout JSON は reported() の counts、gaps、warnings、scope を持つ（agent-report.ts:84–150）。差分ではこれを検査。--reporter は反復可能。--critical は重要範囲の未検出・未実行を追加拒否する選択肢。--experimental-callgraph、--skip-subsumed、--skip-hangs、--mutants-per-line、--time-budget は合格経路に入れない。
- **@tanstack/oracles 0.0.7** の bin は oracle-gaps/index.mjs。args.mjs:44–90、index.mjs:683–702、evidence.mjs:44–61/498 以降、check.mjs:10–38/2374–2434/2959–3023/3753–3788/3928 以降による。通常の単発起動でも OS temp のパッケージ固有ストア（evidence.sqlite 等、直近 4 版）を使う。--no-store はメモリのみ。--daemon と同時指定不可。--out は出力先であり再利用を妨げない。--daemon は起動代の追加対策として後で測る。実行中は cwd に .oracle-gaps-<pid> もできる。ここを他の検査から隔離する。
- キーにはツール本体、設定、lock、Node、seed、読んだ環境やモジュール等が入る。未捕捉の fs、NODE_OPTIONS を落とす子、解決先を変える新規ファイル、前回の残骸に依存するテストに穴がある。--audit-reuse 0.01 は再利用からの再判定で、--sample のような対象削減とは違う。differed が非空なら停止し cold で照合。--contexts 既定は並列度−2、上限16。--pool は通常 threads、native addon 等で forks。--first-limit と --mutant-limit は廃止済みで効果なし。
- --diff-base は新側の変更行と重なる変異に限定し、未追跡の指定ソースは全行。所有者を絞る --only と挙動が異なる。--gaps-of、--sample、--only も部分検査。--ordinary は生存変異に通常テストを追加で当てる参考情報のみ。通常テストで Oracle の穴は閉じない。**終了 0 は完走のみ**。provisional=false でも部分検査はあり得る。

### 1.3　実装する 4 モード

package.json の verify は全件のまま。verify:fast、verify:diff、verify:cold はそれぞれ `node scripts/verify.ts fast`、`node scripts/verify.ts diff`、`node scripts/verify.ts cold` にする。既存の個別コマンドは維持。oracles から --no-store を除き cold の呼出側だけで足す。scripts はモード→対象集合→実行→結果検査の 1 本。別のビルドツール、独自キャッシュ DB は作らない。

|呼び出し・用途|検査範囲|時間目標（同一機、他の重量ジョブなし）|
|---|---|---|
|verify:fast 編集ごと|G1,2,3,4,5,8。全通常テスト＋全 Oracle の通常実行をまず残す。G6,7 の変異は起動しない|warm p95 <20 秒。準備・G1/2 1秒、G3/4 の長い側 13秒、G5/8・起動等 5秒|
|verify:diff 小変更の提出前|fast → G6 差分 → G7 全 runtime --source と --diff-base &lt;base&gt;。部分検査と明示|小さい葉 1 本の p50 <60 秒、p95 <120 秒。大変更は対象外|
|verify 統合・マージ前|8 ゲート全対象、G6 snapshot と G7 標準 store、差分・サンプル指定なし|無変更 warm p50 <120 秒、p95 <180 秒。内訳予算 20＋55＋100＋5 秒。葉 1 本変更の p95 も別集計し次の目標を180秒に置く|
|verify:cold 初期基準・夜間・リリース・疑義時|同じ全件、専用のクリーンな検証用 worktree、ローカル .mutator なし・shared-cache 無効、G7 --no-store。固定 seed|まず M1 の 35 分以内を再現。短縮は二次。cold と warm の判定不一致 0|

1. fast は同じテスト入口を使い、vite.config.ts の test.include は `test/**/*.test.ts` のまま（oracle-gaps/check.mjs:1198–1208 は test.projects を拒否）。G1/2 の後、読み取り専用の G3 と G4 を並走、空いた枠で G5/8。最大子 2、G4 の --maxWorkers は例えば 4 から比較。G3 の自動修正禁止。G6/7 は相互にも他の走査とも重ねない。spawnSync は Promise.all で並列化できないため必要部分だけ非同期 spawn＋終了・signal・stderr・出力上限処理へ。G1〜5/8 が落ちたら重量処理は始めない。時間超過ならまず統合 fixture を減らし、それでも遅ければ fast に限り通常全件＋重要 Oracle ファイルを明示選択。diff 以上は G4 全件。グローバル exclude で Oracle を消さない。
2. diff の基準は対象ブランチと HEAD の merge-base を SHA に固定。未コミット、未追跡、rename、delete も列挙。G6 の追加引数は上記 --since 一式＋--reporter agent、G7 は同じ SHA。テストのみ、共有 helper、owner 変更、型専用、削除・移動、解決先の変化、設定・lock、基準不明、対象ありで判定 0 は全件へ昇格。新規モジュール解決等は cold。純文書のみは fast と対象なしを明示。再試行用 --only に合格資格を与えない。影響範囲が広い変更でも時間切れ合格はない。
3. full の G6 は --reporter json --reporter agent --report-dir <この実行専用temp> を同時指定。全 runtime の source 実体、バージョン・root、対象、実行前後の入力ハッシュ、件数と警告を確認。Killed と CompileError を分け、既知理由つき Ignored だけ個別審査。未検出、Pending、未知状態、未収集は拒否。Timeout / RuntimeError は status.ts で detected でも別集計し再現・原因確認までは緑にしない。diff は agent の scope=diff と counts/gaps/warnings を見る。全件の「全ファイル必須」を差分 JSON に適用しない。
4. G7 は既存の owns、全件時の judged 集合、baseline、全 outcome=killed を維持し、選択引数・seed・nondeterministic・skipped・evidence.differed も確認。除外、型判定、cut は理由と増分を記録。diff は全体の所有宣言を検査し判定対象だけを比較。G4 は現在 numTotalTests>0 だけで抜けを検知できない。収集ファイル集合、skip/todo、失敗 0 も見る。G5 は .fallowrc.jsonc の supportEntry 固定、10 規則 error、無視ゼロを維持。bannedDependencies の実体も G1 と照合する。新スクリプトを増やさず既存入口から import。
5. 短縮検証は同一機・固定入力の初回 store 充填→無変更→葉の 1 条件変更→テストのみ→共通 schema→復元。無変更 20 回、各変更 5 回から開始、少数例は全値表示。cold は別の清浄な同内容ツリーで並走させず比較。ゲート別 wall、最大 RSS、G6 状態別数、G7 evidence.reused/(reused+computed)、cut/budget/rerun、結果 ID と判定を保存。G7 無変更の再利用率目標 ≥95%。差分 0 件を高得点にしない。冷温で同一変異の結果が割れたら再利用を止める。時間未達時は G7 --contexts 2/4/既定、G6 -j 2 --max-workers 4 と既定を一因子ずつ比較。毎回変わるパスや環境の読み込み、テスト横断 import、SQLite 初期化を先に調査。G6 --shard 1/2 等は独立 CPU がある時だけ、全片揃って初めて合格。

### 1.4　恒真テストにしない削減順

- test/engine/simulate.oracle.test.ts:126 以降は happy-path の digest、215 件、130 tokens、$0.13 まで固定。ここはワイヤ互換の代表例 1 本を残し、他は「実在辺のみ」「全 prefix の reduce と snapshot 一致」「後着 submit は無効」「木が変われば古い承認で出荷不能」の観測へ。SSE と GET が同じ誤った reducer を使っても成立するため test/reducer/model.ts の独立期待も残す。histories.ts の固定 seed 120 例は単なる削減対象にしない。
- doctor.oracle の期待診断表、dsl.oracle の canonical 実装、events.oracle の lifecycle 複製を一律に共通化しない。入力 builder は共有可、期待値の計算に本体の関数・定数を import しない。全診断文や内部順を固定する前に仕様上の code・対象 ID・副作用不在を問う。proof-cache.oracle の 6 軸を 1 軸ずつ変える独立 Map は良い例。
- 高コストな store＋HTTP の起動は transport 契約と 1 本の縦断例へ寄せ、分岐の組合せは純粋な決定関数に当てる。test/support/harness.ts は既に TestClock、使い捨て DB、非 darwin 分岐。製品の FULL/fullfsync や SRW は緩めない。実 OS・有料 CLI は別の適合試験。通常テストでは無課金の実子プロセスと匿名 fixture を使う。
- 残存ごとに「外部から異なる反例」「不要コードの削除」「等価性の理由と審査」に分類。テストが現実装の戻り値から expected を作る、例外なら無条件成功、所有名だけ付ける行為は不可。--kill-matrix は必要時に限定し重複候補を抽出。削除前後で既知不具合の負例、全件の未検出 0、Oracle gap 0、機械遷移と OS 適合を保つ。変異ゼロの薄いファイルへ無意味な分岐を増やさず、意味のある隣接責務とまとめる。

## 2　M1 から引き継ぐ境界と修正順位

### 2.1　本番投入前の差分

|優先|現物の根拠|最小の変更|
|---|---|---|
|P0 証明の対象|store/proof-cache.ts:6–74 の 6 要素に baseTreeSha はあるが、schema/types.ts:82–107 の machine_proof へ渡っていない。treeKind は逆に cache key にない。engine/simulate.ts:189–221 は treeKind と base を比較しない。reduce-run.ts:142–158 は前周の機械証明を意図的に残す|差分の base、source/combined、検査対象集合を証跡と再利用判定の両方に束縛。後述の二段階判定へ。旧証跡で不足する項目は不適合|
|P0 承認の対象|stream/api.ts の answer は任意 port、任意 selectedKey・tree・policy を許す。server.ts:150–207 は POST 値から承認を組む。events.ts は open・ID 等を検査するが提示時の対象に結びつかない。create は空 data の run.created まで|gate.opened に対象、許可選択肢と版を固定し、解答は選択と期待版だけ。所有者認証後に writer 内で照合しサーバーが承認生成。create も信頼された pipeline ID を解決し検査済み graph と実行条件を記録|
|P0 封印・中止|executions.ts:310–330 は running→sealing と exec.sealing を同一 TX に保存。その後の exec.sealed で SQL 行を閉じる処理は見当たらず、events.ts:234–260 の中止・旧世代処理も running だけ。node-exec-machine / gate-machine は src 内に定義だけ|実行開始・終了を command として一本化し、同じ writer TX に機械遷移・イベント・実行行更新を置く。sealing 中の cancel/supersede を含め、遅れて届く成功で復活させない。Machine 検査の緑だけで配線済みと判断しない|
|P0 事前漏えい|seal は任意 output をイベントに保存し SSE へ流せる。封印後のファイル検査だけでは遅い|送信前にサイズ上限・スキーマ・秘密検査、疑わしい出力は非公開隔離。耐久ログには許可した構造と参照だけ。一時配信、stderr、診断にも同じ制約|
|P1 IR のズレ|dsl.ts:70、doctor.ts:51、simulate.ts:248 の 9 ポート集合が同形。portsOfNode も重複。doctor.ts:84–257 の厳格制約と executions.ts:10–147 の codec 変換は目的が違う。simulate.ts:323 は $defs 固定だが他は definitions も解決|ポート記述と参照解決を共有し、strict は追加ポリシーにする。doctor で実 codec コンパイルも確認。継続可否と証明可能な pass は別判定にし、未知の終了コードや任意の名前で証明を作らない。fixture の任意 Schema 自動生成を拡張しない|
|P1 模擬結果が制御に混入|simulate.ts:601 以降は DB、HTTP、SSE、シナリオ、GraphIR、比較を同居。架空の木、固定 deps、初回 fail、訪問回数で Gate 回答。:853 は hit でも recordProof。:1300 付近で map は src/a.ts ひとつ、par は逐次、:1371 は ID 接頭辞・station 名と固定 finding、特別扱いは主に all|観測値、架空値、選択スクリプトは模擬 Layer へ。木は scope ごとの結果。shadow は構造で判定。非対応 join、stall、retry、executorDigest 等を本番が黙殺しない。未対応の live プランは副作用前に拒否|
|P1 入力と配信|serve.ts は store と Bells を内部提供。server.ts は SRW＋5秒保険、全 Run 共通の sliding ベル。MCP は外周認証・非 object 捕捉・手動 decode。readPorts は状態を問わず毎回読み、declared[port] を参照|composition root で store/Bells を 1 回だけ構築、HTTP と worker が共有。SSE は現状維持。MCP は Object.hasOwn、実行単位に codec を保持、全操作に生存・世代検査。先着後も submit の最終 CAS は残す。通知が増えてから run 別ベルを検討|
|P2 制御外の肥大|ir/doctor 981 行、dsl 752 行。hygiene 322 行で MagicString・oxc は devDependencies。verify はコメント数と scan で二重 parse、runtimeSources と機械探索も再 parse。stripCommentedOutCode は本番から未使用。cli は reference 固定。ACP は schema/types.ts の型参照だけ|1 回の検証で AST とコメントを共有。診断を shape、制御フロー、配役規則の純関数に整理。型だけの SDK を接続済みと数えない。自動削除を AI の書込経路に載せない。M3 の oxc/fallow は信頼済み検査レシピで走らせ、本番 5 依存を守る|

維持するのは store/sql.ts の WAL＋別 Read、events.ts のコミット後通知・連番・投影、ゼロ依存 reduceRun、機械の snapshot、MCP の schema_unmet、HTTP のローカル冪等性。store/idempotency.ts は JSON.stringify の順序依存があるため canon 化する。外部 PR 呼出をこの TX で囲まない。schema/types.ts と event.ts の二層は UI の実行依存を切る意味があり、同型検査を保つ。不要な汎用 DB 抽象、イベントバス、第二のスケジューラは増やさない。

### 2.2　移行手順と契約

1. referencePipeline/Cast/Policy、fixture 用サンプル生成、擬似 submit、Gate 回答、SSE 読取・比較を分離。simulate CLI は残す。既存 executeRegion、findForwardTargets、advanceFrom、back-edge と loop 予算を移して共通化し、辺を (fromNodeId,port) で一度索引化。包含集合を毎回走査する pickContainer は compile 後の索引へ。包含が同一の入れ子は DSL の親子順を確定しバージョン付き IR に保存、サイズだけで推論しない。frontier[0] 以外が消えないことを複数入口の反例で固定。
2. 再開が必要な境界から再帰の継続を値にする。純粋な decide(graph,index,progress) が「次ノードの開始、辺の確定、待機、終了」のいずれかを返す。progress は scope、次の入口、attempt、loop の自動/人間/総数・停滞、選択 port と outputRef、treeRef、未完了 exec、後に join の未完了集合。現在の UI RunState だけに復元情報がすべてあるとは仮定しない。初期は events 再畳み込み、遅くなったときだけ asOfSeq 付き投影を同じ TX に追加。入力・carry・版固定した cast/policy と基点も復元可能にする。
3. 副作用は単一の drive に集める。claim の一意性は (runId,canonicalScope,nodeId,attempt)、実行ごとに別 execId。直前 seq・世代と稼働状態を writer で検査し意図を先に保存。TX を閉じて外部処理、完了と選択辺を再び原子的に記録。再起動時に sealed は再実行せず後続だけ、sealing は残存 Box 回収後に木を安全に確定できる場合だけ続行、running で結果不明の AI は自動再課金せず中断を明示。Tool は同じキーで再検査可能。失効した scope と重複完了は副作用なし。出荷は外界照合で再開。
4. Effect 4 は既存の Context.Service＋Layer を使う。サービスの形は次で足りる。共通エンジンが Machine と event を所有し、各アダプタから任意の EventDraft や次ノード ID を注入させない。

|境界|入力→戻り値|模擬と本番|
|---|---|---|
|Executor.run|AI node、binding、execId、入力参照、workspace → 受理済み結果参照と終了情報、実 provider、使用量|fixture CLI と Claude。両方とも同じ受理・封印手順。executorId と digest は信頼済み登録表で照合|
|SandboxDriver.open|解決済み BoxSpec → Scope 付き起動・停止ハンドル|Executor と ToolRunner の内側だけで消費。OS 選択は起動時。simulate で OS 一式をモックしない|
|ToolRunner.check|不変 TreeRef、check spec、diff 参照 → pass / fail / inconclusive / error と ArtifactRef|fixture 観測値または隔離した実ツール。証明発行は共通側|
|Gate と Ship|提示の確定→待機、承認集合と対象→出荷結果|待機は共通動作。模擬は外から既存 POST で回答。M3 で実 Ship を提供。未提供を模擬成功にしない|

5. 受入は同じ小 GraphIR を (a) シナリオ、(b) ローカルの無課金子プロセスで走らせ、ID・時刻・usage を正規化した辺、scope、port、木と証跡を比較。各耐久境界で DB を再オープンし「二重開始 0、二重証明発行 0、古い承認の採用 0、イベントに欠番 0」を確認。模擬だけに残る分岐規則 0、実行側の HTTP 自己呼出や SSE 成功待ち 0。

## 3　M2 #3　まず 1 本の実行を安全に終える

### 3.1　契約とサイズ

本番コードの概算。移動分、テスト、OS の配備設定を除く。行数超過は設計の見直し点であり安全条件を削る理由にしない。

|単位|追加行の目安|使うもの|
|---|---:|---|
|共通 drive の再開、claim、Machine 配線|180–280|Context.Service、Layer、Effect.scoped、既存 SqlClient.withTransaction|
|BoxSpec、資源解放、適合判定|60–90|Effect.acquireRelease、Scope、FileSystem、Path|
|Linux service＋bwrap、ABI 別 cBPF|120–180＋60–100|effect/process の ChildProcess、NodeChildProcessSpawner、Uint8Array|
|Mac Seatbelt と固定資源ロック|100–160|同じ起動器、realpathSync.native、既存 writer|
|専用 CONNECT とリレー|140–220|Scope、Stream、node:http の connect、node:net、dns、os|
|QuotaLedger|90–140|Schema、Clock、DateTime、SQL、PartitionedSemaphore、TestClock|
|Claude JSONL、MCP 受理と終了|150–230|Stream、Schema、Effect.timeout、Fiber、Scope|
|隔離 Git、snapshot、秘密・保護対象検査|180–290|ChildProcess、FileSystem、Digest、既存検査レシピ|
|run_check と証跡再利用・検疫|130–210|Effect、既存 proof_cache、Schedule、ArtifactRef|

総枠は約 1,200〜1,900 行。本番 npm 追加 0。外部コマンドごとの Service や汎用プラグイン OS、クラスタロック、別 workflow、常駐ジョブキューは入れない。effect/src/process/ChildProcess.ts:604 以降の additionalFds、effect/crypto の Digest、effect/persistence の RateLimiter・CircuitBreaker は実在する。後二者は 429 の永続的なリセット時刻・複数窓を代替しないので初版では使わない。

### 3.2　OS の順序と実証

**LinuxBwrapDriver を先行**。主力 VM と Mac 上の Lima で同じ実装を使え、最初にネットワーク・孫回収・ABI の難所を潰せる。Mac ネイティブは同じ契約確定後の第二実装。手元で VM が準備できない期間は Mac の無課金適合を先に進めてもよい。Linux 合格を代行させない。M0b は一方で入口確認、#3 の完了は両方。未対応ホストは fail closed、隔離なしフォールバックなし。

- Linux は control/worker の 2 UID。service 作成権限は固定された起動仕様だけ、worker に管理ソケットや任意 unit 操作を渡さない。systemd-run の一意な transient service に MemoryMax、Swap、CPU、Tasks、Runtime、KillMode=control-group を設定。Scope 解放時は unit stop と残存 0 を確認。bwrap は空 root、--unshare-all、--disable-userns、--die-with-parent、--new-session、--cap-drop ALL、--clearenv、許可マウントのみ。整合性を検証した依存 tree を read-only、Box ごとに専用 tmp・HOME。Tool は外向き回線なし、AI は専用 UDS だけ。全体 HOME・他 Box・.git・DB・SSH・ホスト socket は不可。
- 見落としやすいのは FD の境界。[systemd-run --pipe](https://man7.org/linux/man-pages/man1/systemd-run.1.html) の標準 3 本から任意 FD 3 の継承を仮定できない。**service 内の信頼済み起動部から直接 bwrap に additionalFds.fd3 を供給**し、固定入力を書いて EOF、stdin は CLI 用に独立させる。[bwrap の FD 仕様](https://github.com/containers/bubblewrap/blob/main/bwrap.xml)に対して実際の拒否で確認。単に argv が一致した試験では代用不可。
- cBPF は [Linux の seccomp 指針](https://docs.kernel.org/userspace-api/seccomp_filter.html)に従い arch 先行、対応 ABI だけ採用。x86_64 は x32 も拒否。arm64 と x86_64 の番号表を混ぜない。設計既定の VSOCK、io_uring、鍵、ptrace/他プロセスメモリ等を拒否。通常の AF_UNIX は残す。160 B への固定は不要。長さ・分岐先・終端と未知 ABI 拒否は Mac 上の純粋な表試験、適用は Lima の実 Linux、実配備と ABI が違えば対象 Linux でも必須。テスト用小プロセスで無害な呼出結果とフィルタ有効状態を照合し、OS 元来の未対応や別ポリシーによる拒否だけで合格させない。
- Mac は deny default、sandbox-exec -D、未作成の最深既存親を正規化し raw/canonical と親の rename/unlink も検査。通信は専用 loopback port とランダムな 128 bit 以上の Proxy-Authorization。fixed port は exclusiveResources で同時利用を排除。独立したプロセスグループの終了を監視し、離脱した孫の回収やネットワーク制限を証明できない構成は無効。Lima へ誘導。Mac と Linux の隔離強度が等しいと表示しない。
- 適合は匿名 fixture、ホスト共有オフのゲスト ext4 と実 Mac に同じシナリオを配る。許可ファイル操作・UDS・loopback 成功、範囲外 read/write・未作成パス・symlink・親置換・他 Box・.git・直通ネットワーク・未許可 CONNECT 拒否、終了/取消/タイムアウトで孫・socket・ロック残存 0、Linux の同ポート同時利用と Mac の排他を確認。各 OS 20 回連続、成功側も検査。失敗/未実行を skip 緑にしない。有料 CLI をこの反復に入れない。

### 3.3　CONNECT、枠、Claude

- 1 Box 1 policy 1 socket を acquireRelease。Linux は見える UDS を一本に絞り Box 内に loopback リレー。Mac はポート再利用時も token を再発行。CONNECT 以外と曖昧な authority、userinfo、IP 直接、非 443、未知 FQDN、ワイルドカード一致を拒否。正規化後の完全一致を Box の固定リストと比較。ヘッダ長、接続数、idle、総時間を制限し、両方向切断と backpressure を伝播。認証値・本文をログに出さない。
- 1 接続で dns.lookup(all:true) を 1 回。空・混在・未知 family は拒否。[BlockList.check](https://nodejs.org/api/net.html#blocklistcheckaddress-type) は型既定が IPv4 なので family を明示。非公開・予約・loopback・link-local・CGNAT・multicast・IMDS・自 NIC・IPv4 埋め込みと変換系の扱いを固定し、不明は拒否。許可済み数値 IP へ net.connect し再解決禁止。上流成立後に 200、head を欠落させない。DNS のみ差し替えた二回答テストと実 socket で検証。共有 CDN 上の TLS 内部ホスト・送信内容は CONNECT のみでは保証できない。作業木への秘密混入防止と CLI の機能制限を独立に保つ。
- RoleBinding.reservePercent を活用。vendor/account/window ごとの最新観測、observedAt、resetAt、予約中の exec を quota.observed と投影で保持。単位を正規化し **全窓で残率−未精算見積−次回上限が取り置き以上** のときだけ writer 内で予約。実測の遅延、観測欠落・期限切れ、上限不明は自動連投不可。初回は明示された少量のカナリア枠だけ。厳密な将来消費保証がないサブスクではソフト制限と表示。枠待ち前に Box と permit を解放し nextEligibleAt を保存、再起動時も再評価。429 は reset まで同一枠停止。fallback は実 vendor、ZDR、公開設定、独立性を再検査。二重予約・期限境界・時計進行を TestClock で検査。
- Claude は pinned 版の非 bare -p、stream-json、明示したブローカーと許可ツールだけ。安全な作業ディレクトリ、設定の出所を限定し、対象 repo の hooks、MCP、自動設定と生シェルを遮断する。実機で認証種別、実モデル、MCP 初期化、1 回の submit、終了、枠イベントの有無を検査。**[Claude 公式の bare モード](https://code.claude.com/docs/en/headless#start-faster-with-bare-mode)ではサブスクログインが使えず Hook も走らない。** --bare は負のカナリアで、既定変更や設定混入時に停止することを確かめる。通常 -p の自動読込にも注意。認証情報の読み出し・移送や API 課金への自動切替は行わない。
- submit 1 件目だけを writer で sealing にし、新しい MCP 権限を即失効。書込停止または受理時の独立 snapshot を確定し、stdout/stderr を上限付きで排出しながら自然終了を 5 秒（上限 8 秒）待つ。TERM→猶予→KILL→子孫回収。強制終了だけなら sessionResumable=false。未受理・回収不能・対象不明は成功不可。確定した T_sealed を直ちに秘密・protectedPaths 検査し、通過前は公開・後続・昇格不可。受理後の無許可変更は seal.drift で隔離。先行チェック後に正当に編集された場合のキャッシュ miss と区別する。

### 3.4　run_check の一巡

1. 制御側で許可 checkId を信頼済み recipe に解決。書込と snapshot を直列化し、隔離した Git index と専有 bare で追跡対象の追加・削除・モードも含め T_snap を作成。書込停止できなければ独立コピーを固定し、整合が取れない読取りは破棄。元の index を触らず、任意 filters、hooks、外部 diff、textconv を起動しない。秘密候補や制御ファイルは外部へ渡す前にも検査。ファイル名・リンク先・rename の両端、バイナリ・submodule・検査不能なサイズも扱い、不明を安全とみなさない。
2. Tool Box に不変入力と専用 scratch だけを渡す。Git metadata は既定 none。control が base→T_snap の NUL 区切り manifest と unified diff を生成。fallow dead-code --diff-file - --format json は unified diff を stdin へ（fallow/capabilities.json:380、プロジェクト全体の指摘も残る）。vp check と oxc は snapshot の実体を検査。cache や生成物は別領域。検査設定そのものの変更は基点の保護ポリシーで遮断。**工場自身の verify:diff は Git を使う。** Git 非公開 Box に --since / --diff-base を流用せず、制御側で選んだソース全体を --include / --source で検査するか全件へ戻す。
3. 6 キーは維持し、checkSpecDigest に recipe 版、treeKind、covers、対象、適用ポリシーを正規化して含める。toolchain は OS/ABI と実ツール、deps は lock と実依存を識別。baseTreeSha は全木検査だけ空文字、差分では必須。machine_proof にも base を残す。旧キーは版変更で失効。hit は出典 runId/seq と同一 subject を確認し、その Run に一度だけ証明を関連付け、Tool 起動 0。実行中の同一キーは必要になってから合流。INSERT OR IGNORE だけでは二重起動を防げない。
4. miss の pass だけを格納。成果不良 fail に限り同一木・同一環境・新品 scratch で追加 1 回。fail→pass または矛盾は inconclusive、同じ fail が続けば修正ポートへ。環境 error と初回 inconclusive は再試行せず停止。単純な Effect.retry だと初回 fail が消えるため 2 観測を明示保存。封印検査済みかつ T_snap=T_sealed と全キー一致時だけ公式採用。異なる木では旧証跡を採用せず新しい木を検査。失敗、AI、承認をキャッシュしない。目標は hit 時の再実行 0、DB 参照 p95 <50 ms（Git 生成・安全検査別）、同一失敗の実行上限 2 回。

## 4　M3 #4　承認と出荷は別々に再開可能にする

- **Gate（160–240 行）**。専有 bare の refs/fcktory/pins/&lt;run&gt;/&lt;gate&gt; で対象 tree を指す commit を保持。先に比較・更新で pin を作り、次の TX で gate.opened と対象、policyDigest、選択肢、scope、版、carry/ArtifactRef を確定。両者は一つの TX にできないので未参照 pin を照合回収。待機中は Box・worktree・CLI・permit・専有接続すべて 0。再起動して同じカードを復元。回答は owner、Idempotency-Key、gateId、期待版、port、selectedKey を確認。同一再送は元の応答、別内容・旧版・二重回答は 409。解答後も参照中の pin は GC しない。
- **差分とリスク（90–150 行）**。最後に承認した同じ系譜の T1→新 T2 を先頭にし、base→T2 も常時参照可。初回や承認なしでは base から。前回提示のみなら「前回提示」と区別。pushback / amend は宣言済みの戻り辺だけ、指示は carry。自動回数だけリセットし総数は維持。T2 が変われば再承認。diff manifest、oxc の公開 export/型・依存変化、fallow JSON の波及を信頼した検査器で評価。Tier 0 は文書等に限定、1 は通常変更、2 は公開 API・認証・DB・lock・検査設定・対立・解析不能。protectedPaths 違反は承認による迂回不可。M3 は全 Tier で人間確認、無音出荷は M4 実績後の別判定。
- **SurfaceAdapter（50–90 行）**。既存 snapshot、SSE、回答 POST に対する「未決一覧・カード・回答」の薄い変換だけ。最初は本人用の最小 Chat/Threadbear 接点 1 本。イベント ID で再接続し一時イベントを再送しない。Bearer ヘッダが必要な現状では fetch stream 等を使い、URL に token を入れない。別の会話基盤、永続 UI DB、WebSocket、外部公開は先送り。
- **Ship（200–320 行）**。現在有効な人間承認を gate・版・policy・sourceTree（選択時は artifactDigest との対応まで）で照合。全 requiredChecks の対象木、base、treeKind、spec、deps、toolchain、pass を照合。checkId が同じで spec が違う定義は事前拒否。実行時の禁止事項と独立性も再検査。source の事前証明と combined の統合証明を別スコープにし、未生成の結合木を PR 作成の前提にしない。
- 既存 dsl.ts:746 の Digest.Digest.digestHex(Digest.sha256, UTF8(canonicalJson(...))) を共用。simulate の node:crypto による policy 計算も移す。証明の順序を安定化し schema 版・subject・配役・run を含む manifest を凍結。commit 自身の SHA をダイジェストに入れない。Fcktory-Run と Fcktory-Attestations を commit-tree と PR に記載、refs/notes/fcktory に公開可能な JSON を保存。ハッシュは署名ではない。信頼済み writer・保護された ref と必須 CI で検証。notes は別 ref なので明示的な同期と競合処理が必要。秘密、プロンプト、資格情報は刻まない。
- ローカル意図を (repo,run,action,baseOID,sourceTree,manifestDigest) で一意化。親、作者、時刻、メッセージを固定し commit OID を記録。期待旧 OID を照合して `fcktory/<runId>` を更新、head/base で既存 PR を照合し upsert、queue 在籍を照合して投入。応答喪失時は各段階で外界を再照会。別人の head、重複 PR、base ドリフトは conflict に戻す。push 権限は control の ship のみ。
- [GitHub Merge Queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) は先行 PR を含むため、merge_group の実 head で required CI を再判定する。PR 作成、queue 投入、merge 確認を区別。combined の再検査を満たせなければ完了にしない。Queue 無効なら保護規則を確認し PR まで、無保護の直 merge は禁止。各副作用の直後に停止して再開し、同一意図で commit・PR・queue が各 1、木違いで出荷 0 を合格条件にする。

## 5　M4 #5　同じエンジンに実行先を増やす

|追加分の目安|実装と受入|
|---|---|
|Codex 90–150 行、fs_* 100–160 行|codex exec にプロセス限定設定、shell 無効。fs_read/list/search は Box 内の隔離した root だけ。上位移動、絶対パス、リンク差替え、特殊ファイル、.git、秘密、保護対象を拒否。読取は不変 snapshot または範囲外が見えない隔離プロセスで行い realpath 後に host が開く競合を避ける。サイズ・深さ・件数・時間上限。書込は許可された編集経路だけ。M0c で探索→編集→submit の成功と拒否を実証|
|ACP 共通 150–230 行、agy/devin 差分各 30–60 行|@agentclientprotocol/sdk 2.15.0 のルートは dist/v1/stable/acp。client().onRequest("session/request_permission", …)、ndJsonStream、connectWith を使用（bindings.d.ts:650 以降、methods.d.ts:26–42）。AcpPermissionFirewall は自前の小さな拒否優先関数。execute、fetch、範囲外編集、未知 kind、曖昧な対象、常時許可を拒否。不要な terminal/fs capability は広告しない。許可要求を通らない内蔵ツールも想定し OS 境界は外さない。submit 後は prompt 応答待ち、期限超過で session/cancel、送信完了後に stdin EOF、排出・回収。SDK close だけに頼らない。実バイナリごとに拒否・EOF・実 provider を確認|
|par/map 180–280 行|事前に固定入力と keySelectorId から一意な項目を安定順で展開、重複・上限超過拒否、空集合の結果も規定。map.expanded に keys と復元可能な入力参照を記録し、再開時は再列挙しない。Effect.forEach の bounded concurrency と資源許可を共用。par の all/allSettled から開始、any/quorum は満たした枝・順序を永続化し未完了を取消回収できるまで明示拒否。quorum は進行条件に限定。shadow は本編の成否に影響させない|
|isolated_write と統合 80–140 行|同じ基点から枝ごとに別 worktree と index、Box には .git 非公開。patch と base・結果木・digest だけを成果物にして選択後に直列適用、競合は人間へ。統合木を再検査し枝の証跡を横流ししない。write_exclusive は排他、並列 gate は初期拒否。並行 2 から開始、同一作業木への複数 writer 0|
|fingerprint と reconcile 100–160 行|同じ Run/レビュー目的の範囲で、base・正規化した変更対象のパス/モード/blob・依存/設定・レビュー規則を SHA-256 化。初版は全 source tree を含めて安全側に倒す。実 vendor/model/role、入力、policy、covers、carry が同じで完結済みの同一レビューだけ再要求を抑制。失敗・未完・別ベンダー枠は抑制しない。一般 AI キャッシュにしない。停滞は同一木＋未解決 finding 集合の反復を stallFingerprints で打ち切る|
|capture/replay 110–180 行|M3 後半で Pin と case.json の最小保存。GraphIR・入力・base・期待不変条件・版・匿名化した証拠の digest を記録。M4 で検証後に別 runId と隔離木で再実行。既定は無課金の記録再生、明示 A/B だけ枠確認して実モデルを呼ぶ。元の承認・出荷・外部副作用は再生しない。合否、残存指摘、使用枠、時間で比較。bundle は移送時だけ|

reconcile は場所・規則・根拠で正規化し agreed / solo / contested に分類。2 対 1 でも単独の重大指摘を消さない。反例テスト、独立した反証担当、未解決なら Gate の順。review と実装の実 vendor が fallback で一致すれば別配役に戻す。par に station 名を見て架空の合議を出す責務はない。M4 の完了は 4 CLI の M0c 相当実証、2 枝で衝突と復旧、同一入力の追加レビュー 0、別会社の必須審査の欠落 0、失敗 case 1 件の比較再生。

## 6　実装作業の worktree とモデル配分

これは実施案。今回 worktree、ブランチ、エージェント、外部サービス操作は作成・開始していない。

**波 0**　#2 の検証完了と親の固定 SHA を待つ。親で G1〜8 の入口と計測、次に共有契約を 2 コミットに分ける。契約は既存の利用箇所と一緒に導入して dead export を作らない。共通ファイルの所有者を親 1 人に固定。GraphIR/イベント版、Progress、BoxSpec、ToolResult、ProofSubject、GateSubject、失敗種別、fixture、SQL migration の境界と import 方向を決め、契約 SHA から各 worktree を兄弟ディレクトリに切る。各枝は下記の専有パスと対応する test 配下のみ。共有契約の追加要求は親が直し全枝へ同じコミットを配る。

|作業木案|専有領域|実装担当|実装から独立した監査|
|---|---|---|---|
|int（親）|package/lock、scripts、vite、fallow、src/{schema,ir,reducer,store,cli,stream,mcp}、既存 simulate、共通テスト、最終配線|Opus 5.5|Astra、承認経路は Helium も短い反例確認|
|engine|src/engine/drive*、progress* と自分のテスト。既存 simulate 切替は親|Opus 5.5、int 作業後に着手|Astra、再開と多重入口|
|box|src/sandbox/**、専用適合試験|Mythos 5.2|Astra、隔離と終了競合|
|check|src/check/**、snapshot・proof 判定の純関数と専用テスト。DB 書込は親契約経由|Astra|Mythos 5.2 または Opus の新規セッション|
|claude|src/harness/claude* と src/quota/**|先に空いた Opus、または Mythos|Astra、未知枠・封印 race|
|M3 以降の再利用|src/gate/** と surface/** は Opus、src/ship/** は Astra、M4 の harness/acp/** は Mythos、harness/codex/** と review/** は別波|同時に最大 2〜3 本に抑える|Anthropic 実装は OpenAI、OpenAI 実装は Anthropic。Helium は横断の少数反例|

**波 1**　engine / box / check を同じ契約から並列化。**波 2**　engine → check → box → claude の順で親へ取り込み、親だけが CLI と Layer を配線。共通ファイルを各枝で個別修正しない。各枝は fast、diff はマシン合計 1 ジョブ、全件は統合木で同一パスを使い再利用。node_modules の実体共有 symlink、.mutator 共有、--shared-cache、別枝の daemon、共通 DB・port・Git index・FETCH_HEAD を避ける。pnpm の不変 store は利用可。提出時は許可パスの diff と重複を機械確認し、契約逸脱を統合前に戻す。これで同一ファイルの競合を防いでも意味の競合は残るため統合後に縦断試験が要る。

**枠の仮置き**　依頼時の手動観測を使い、実施前に再観測する。Opus と Mythos は同一ベンダー・同一週枠で互いの最終監査者にはできない。週間 96% を二重計上しない。たとえば Claude 週 30%、Codex 週 25%・5h 30%、Gemini 週 15%・5h 30% を本人用に残すと、観測上の余地はそれぞれ週 66pt、週 30pt/5h 40pt、週 2pt/5h 28pt。窓の分母は異なるので加算やトークン換算をしない。未提示の短期窓も確認。Claude で実装量、Astra で証跡と境界監査を優先し、Helium は消費上限が週 2pt に収まる場合だけ 1 回の独立反例監査。足りなければ待機し、別の必須監査を同社で代用しない。統合担当が他社実装も編集した境界は第三社が確認。見積もり不明ならその境界を独立コミットのまま保ち、監査可能になるまで出荷しない。

## 7　親が最初に採用する変更

1. G7 の --no-store を cold 側へ移し、実行ごとの結果と再利用率を残す。**vite.config.ts に test.projects を追加しない**。oracle-gaps/check.mjs:1198–1208 が明示拒否する。通常・Oracle の分割が必要でも CLI の対象指定で行う。
2. 固定の擬似結果を Layer に移し、受理→封印→再開、証明→承認→出荷の対象一致を同じ実行器に通す。安全境界の反例を先に固定する。
3. 第 2 エンジン、全枝で毎回 cold、実装の内部数値を追う巨大な期待表の増設をやめる。4 CLI 同時開発、分散実行、独自キャッシュ、Tier 0 自動出荷、複数 UI は本段階の短縮に寄与しない。

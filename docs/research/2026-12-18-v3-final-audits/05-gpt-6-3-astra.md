# fcktory v3 独立最終監査 — GPT 6.3 Astra

2026-12-18 JST ／ 対象は指定の最終監査ブリーフ、[技術設計 T](file:///Users/me/ghq/github.com/lightsound/fcktory/docs/technical-decisions.md)、[ブループリント B](file:///Users/me/ghq/github.com/lightsound/fcktory/docs/architecture-blueprint.md)、[README](file:///Users/me/ghq/github.com/lightsound/fcktory/README.md)。以下の T/B 数字は今回読んだ版の行番号。現時点のリポジトリには設計があり、稼働する fcktory 実装を検査した結果ではない。例示コードは契約案。

## 結論　CONDITIONAL GO

**M0 と、修正した契約を使う無課金 M1 シミュレータへは進める。現行文面のままの未信頼コード実行・証跡に基づく自動出荷は NO-GO。** M2 は単一の隔離プロファイルを合格させてから、M3 はまず人手承認付き PR 作成まで。後述する出荷条件を満たさないリポジトリでは auto-merge を公開しない。

v3 で残すものは、静的 GraphIR、助言と公式検査の分離、ポート別提出、SQLite への先行記録、構造化 Seg、合流決定の記録、作業木の再展開。これらはそれぞれ違う失敗を防ぐ。修正の要点は **「どの瞬間の何を誰が確定できるか」を一つの実行契約にすること**。追加のワークフロー製品や新しい構文は不要。

|優先度|残る失敗と根拠|実装を許せる条件|
|---|---|---|
|P0 出荷|B63,100–101,266 は Tree SHA。T83 の複合値も head の交替、base 再読後の競合、複数 PR を含む群を拘束できない。B171 は AI にも github_ship を付けられる。|出荷権限を固定の Control 実行器に限定。対象・操作ごとに承認し、サーバー側で最終候補にも強制。|
|P0 証跡|T122–128,160 の予約後もネイティブ編集可能。別ディレクトリで検査しても、候補側のテスト定義・書込可能な検査対象・偽のレポートを信用すれば空合格。|提出と封印の意味を分離。書き手全停止、対象固定、信頼済み検査定義、検査範囲の照合。|
|P0 失効・復旧|T79 の文言は正しいが T160 の SQL は期限と現行 Lease を見ない。T185–188 の正本から予約や outbox を復元するイベントが未規定。|現行権限の条件付き確定、再送の同一性、外部結果不明時の照合を規定。|
|P0 隔離|T131–141 のスイッチと UID だけでは同一認証主体間の混線、読み書き可能な永続 HOME、AI のネットワーク・VM 資格、CI 上の権限を閉じない。|未信頼実行は検証済み Linux プロファイルだけ。各 CLI は能力ごとに不合格なら無効。|
|P1 M1 前|B179–186,234 は Gate 戻り先・回答・ループ消費・キャッシュに関する遷移が空白。実装次第で承認の使い回しは P0。|既存 loop と on へ静的に下げ、修正世代を記録。Gate・出荷・AI 書込みの結果再利用を初期無効化。|
|P1 実測|T151,160–161 の入力検証は Effect 既定で余分なキーを落とす。strict でも不正入力が通常応答にならない。内部状態の素の JSON 復元も失敗。|Tool.Strict、検証層別の再試行、公式 snapshot codec。|
|P1 配信・並列|T186 のベル単独は最後の通知を失いうる。T215 の all も fail-fast なら結果は非可換。|購読先行＋DB 再照会、合流の順序意味論と取消の確定。|
|P2 順序|M0 半日必須の中に M4 の全能力・Linux 負荷試験がある。M4 表には map がない。|各危険機能を有効化する直前に該当試験を割り当てる。|

## 1　前回論点の再判定と、今回の直接検証

- **改善済み**　T80 の明示 index と保護 ref、T128 の助言の格下げ、T133–134 の親フラグ順、T161 の文字列成功型、T209–215 の Seg と勝者記録は有効。助言中に T0→T1 と編集しても、公式検査が本当に T1 を読み、証跡も T1 固定なら旧来の誤帰属を防げる。
- **条件が残る**　チェックポイントの前提オブジェクト保持、予約時点の内容、検査器の信頼性、現行 Lease、Gate の戻りと出荷の原子性は別々に検証が必要。T92,117,128 の倍率・所要時間、B238 の帯域削減率はこの環境の独立測定値ではない。SLO や正しさの根拠にしない。

### 手元で再現した事実

Darwin arm64、Bun 1.4.6、同梱 SQLite 3.54.0、Node 26.15.1。リポジトリ変更、Git 操作、SSH、CLI ログイン変更、AI ターン実行、他の個別レポート閲覧は行っていない。Executor は再認証要求のため接続を変更せず、サービスの非公開状態に依存しない公開仕様、手元の配布物、公開 npm tarball を読み取りで照合。以下は実測と有限モデルを区別した。

1. **SQLite 実測**　`:memory:` に executions(x,running,4) と leases(x,4,expires=100,active=1) を置いた。now=100 で T160 そのままの条件は changes が **1、続けて 0**。先着制御は成立。実行行を running に戻し、期限を未来にして現行 Lease だけ epoch=5 にしても旧式は **1**。現行行と `expires > now` の EXISTS 付きは両ケースで **0**、正当な epoch=4 では **1→0**。同じ実行行も必ず同一 TX で失効させる実装なら世代交替の例は防げるが自然期限切れの条件は要る。模擬 step_cache(impl,T0) は同じ入力で T1 を返し、T0+revision2 は miss。実装未定のキャッシュの反例である。
2. **同期設定**　Bun の `db.transaction(...).immediate()` 内で `PRAGMA synchronous=FULL` は “Safety level may not be changed inside a transaction”。メモリ DB は journal_mode=memory。M0 のメモリ試験で WAL 耐久性は証明できない。
3. **MCP 登録境界**　手元の effect@4.2.1 dist を Node で直接ロード。実物の `McpServer.registerToolkit` に捕捉用 addTool を与え、生成 descriptor と登録済み handle を呼んだ。HTTP/CLI 往復までは行っていない。下表は実行結果。
4. **遷移復元**　@typeonce/effect-machine@0.48.0 と上記 Effect を組み合わせ、構造的な root と子 Idle→Ready を宣言。start/send は同期 Exit。state の JSON 往復後に send すると `execution` 参照 TypeError。snapshot の単純な JSON 往復後も resume が MachineSchemaDecodeError。元 snapshot の resume は成功。**Machine.encodeSnapshot → JSON 往復 → Machine.decodeSnapshot → step.resume → send** は Ready に到達。符号化結果は `{"_tag":"MachineSnapshot","version":2,"active":[{"path":""},{"path":"Idle"}]}`。内部状態の直列化を想定した実装は避ける。
5. **通知**　実物の `PubSub.sliding(1)` に購読前に1件送信後、subscribe→take は20msで None。購読後 A→B を送って take は B だけ。通知に runId を載せ、受信側が自分以外の通知を無視する実装は A の最終更新を失いうる。

|ツール定義（parameters は Struct({summary:String})、success は String）|descriptor|正常入力|余分な extra:1|必須 summary 欠落|
|---|---|---|---|---|
|既定|additionalProperties:true、outputSchema 無し|text 1個、isError:false|成功、ハンドラは summary だけ受領|InvalidParams -32602、未到達|
|.annotate(Tool.Strict,true)|additionalProperties:false、outputSchema 無し|同左、structuredContent 無し|-32602、未到達|-32602、未到達|

再現の核（Node が対象の固定版を解決できる前提、通常の import を省略）。

```ts
const submit = Tool.make("submit_pass", {
  parameters: Schema.Struct({ summary: Schema.String }),
  success: Schema.String
}).annotate(Tool.Strict, true)
const kit = Toolkit.make(submit)
let registered: any
await Effect.runPromise(McpServer.registerToolkit(kit).pipe(
  Effect.provide(kit.toLayer({
    submit_pass: x => Effect.succeed(JSON.stringify({ accepted: true }))
  })),
  Effect.provideService(McpServer.McpServer, {
    addTool: (r: any) => Effect.sync(() => { registered = r })
  } as any) // 観測用テストダブル限定
))
console.log(JSON.stringify(registered.tool))
for (const p of [{summary:"ok"}, {summary:"ok",extra:1}, {}])
  console.log(await Effect.runPromise(Effect.result(registered.handle(p))))
```

根拠は [Effect 配布版](https://registry.npmjs.org/effect/-/effect-4.2.1.tgz) の src/ai/McpServer.ts:3492–3502,3542–3544,3560–3576,3607–3646,3733–3744 と Toolkit.ts:435,501付近、[Machine 配布版](https://registry.npmjs.org/@typeonce/effect-machine/-/effect-machine-0.48.0.tgz) の src/Machine.ts:7024,7103,7654–7755 と internal/machine/serialization.ts。成功値を Struct のまま保ちたければ registerToolkit の content マッパーで text 化できるが、初期は String が簡単。

## 2　提出境界の再設計

### 2.1　短い反例と有限検査

予約 R → 応答 A → ネイティブ書込 W → 終了 X → 木抽出 S → 公式検査 P → 次段 N。**S を展開し直しても W は既に S に含まれる**。P が S を検査していれば未検査木への合格ではない。しかし提出要約・選択した案と実体がずれる。異常終了で途中保存されたファイルも同じ問題になる。

Python のメモリ内全順列で R<A<X<S<P<N、W<X と失効 F を各1回に限定。R では有効な場合だけその時の木を記録、P は S の木を検査、N で公開を数えた。24列中の結果（失効は不可逆、次段公開前まで同じ権限を要するモデル）。

|条件|公開数|予約時と相違|失効後公開|
|---|---:|---:|---:|
|R だけ現行確認|20|14|17|
|全境界で確認|3|2|0|
|全境界＋予約対象と封印木の一致|1|0|0|

最初の行は T79 を省いた実装の危険性。2行目の反例は RAWXSPNF。3行目は安全側に拒否するため進捗性の証明ではない。実ファイルを予約時に無停止で読み取れば W と競合する。**この比較を成立させるには事前に不変値が必要**。

### 2.2　二つの契約を混ぜない

**推奨する最小実装**　書込み AI は `submit_ready` で「編集を終える意思」だけ提出。応答は `{accepted:true,phase:"reserved",receipt}`。成果物は停止後に初めて確定し、予約から静止までの編集が入り得ると仕様に明記。合否、要約による出荷選択、差分の同一性は後段の固定木から導出する。審査・選択など既存の不変入力に対する submit_pass 等はそのまま使える。この契約で「提出後の編集を排除」とは表示しない。

**提出したバイト列の維持が要件なら**　先に `prepare` で全書き手が止まった一貫した候補を別領域に確定し、ブローカー発行 candidateId を返す。提出はその ID だけを選ぶ。以後のワークツリーは丸ごと捨て、終了回収後にその候補を正式封印する。あるいは提出 RPC を保持したまま外部監督者が書き手を静止し、候補を固定してから予約を COMMIT。複数ファイルの順次コピー、reflink、単なる SIGSTOP は木全体の原子的スナップショット保証を持たない。OAuth 更新中の強制停止もある。最初は前者の意思提出を勧める。

### 2.3　停止プロトコル

```text
Running → Reserved → Quiescing → Sealed → Checking → Decided
             │            │          └─ 復元可能な最初の公開点
             └────────────┴─ 権限失効・静止不明・不完全 → Aborted / 新attempt
```

1. Worker は raw 引数境界で認証、サイズ・回数制限。Control が port と正規化 payload、実行権を検証し予約イベント・投影・停止命令を短い同一 TX で保存。Worker が SQLite を直接共有しない。応答が消えたら同一 exec/epoch/port/payload digest の再送は同じ受領票、別内容は conflict。RPC id は一時的。失効後は照会のみで権限を復活させない。
2. 予約とともに新規副作用要求を閉じる。Broker から再照合するため遅延要求も拒否。既存助言ジョブは最初から別の使い捨て clone で実行し、取消・回収する。提出ハンドラの中で CLI 終了を待たない。**応答待ち CLI と CLI 待ちハンドラの循環**を防ぐ。応答の書出し成功は受信の証明にならない。送信失敗でも別 supervisor が予約を基準に進む。
3. stdout/stderr と RPC を上限付きで読み続ける。短い flush 期限後、ACP v1 は session/cancel 通知、未処理の権限照会へ cancelled、元の session/prompt の応答を期限内で待つ。session/close は能力広告時のみ。stdio 終了まで別管理。ネイティブ JSONL は自然完了猶予→TERM→KILL。いずれも全体締切を持ち、接続終了を無期限に待たない。例として flush 250ms・通常終了承認 2秒・TERM 後 2秒から実測調整。タイマーは TX 外。
4. CLI 終了理由と業務結果は分離。予約後の計画取消は crash と区別し、予約前の exit 0 も無提出なら成功にしない。強制終了・予期しないクラッシュで書込み一貫性が不明なら初期は破棄。固定候補済みなら静止・完全性確認後のみ再開可。exit code だけで合格を出さない。ユーザー取消・Lease 失効は成功に優先するよう同一 writer が順序付ける。
5. Linux は broker 本体を外に置き、専用 cgroup v2 下の全書き手を監督。kill 発行、子の wait、cgroup.events の populated=0、外部の共有書込み FD/別 daemon なしを確認。回収不能なら隔離・再利用禁止。プロセス障害では acquireRelease は走らないため起動時に孤児を清掃。凍結する方式では frozen=1 を待ち、応答を書き出す側を凍結群に入れない。[カーネル仕様](https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html)・[ACP 取消](https://agentclientprotocol.com/protocol/prompt-turn)。
6. 不変 CAS へ保存→読戻し→Control で fence を再確認して sealed 公開。検査は独自の新しい実行権で割当て可。予約だけ残る死亡時は書込み中のディスクを「確定」と推定しない。最新の確定点から別 attempt。sealed 後なら AI を再課金せず検査以降を再送。

## 3　Gate、静的グラフ、キャッシュ、3画面を同じ意味にする

### 3.1　戻り先はコンパイル時に列挙する

`step(gate)` が持つ静的ポートを choose / approve / amend / back_design / back_impl / reject にする。N 案が動的ならポートは choose 1本、値として optionId を運ぶ。ID は gate.opened の凍結済み選択肢に限定。行先の文字列を回答側から受け取らない。既存の on と loop.repeatOn を使い、複数の戻り先は次周の先頭にある固定 dispatch で選ぶ。8番目のコンビネータ不要。

```text
loop revision(max=3, 初回含む)
  dispatch.design → design → implement → check
  dispatch.impl   →          implement → check
  check.pass → gate                         check.fail → repeat(impl)
  gate.approve → 終了                       gate.reject → 停止
  gate.back_design → repeat(design)         gate.amend / back_impl → repeat(impl)
  exhausted → 自動続行禁止、選べない戻り先はカードから除く
```

- doctor は後退辺を対応する囲いの再入だけに限定。後退辺を除いたグラフが DAG、全循環路で有限予算を消費、入口で必要な値・木が定義済み、ship に至る全経路で同一対象の必要検査・承認が支配することを検証。分岐先をまたぐ飛び込み、解決済み join の枝、別 call、shadow、ship の再実行は禁止。par/map 内部の案への差し戻しは親展開を新規起動し対象キーを選ぶ。
- 各 loop entry の iteration は局所表示、Run 全体の残予算は安定した loop 定義 ID と全体の実行上限で管理。外周再入、再起動、キャッシュヒットで予算を戻さない。ネスト時は局所上限と全体予算を別に明記し、独立枝が最後の1枠を奪い合う場合は展開時にキー順で先取り。maxItems × 内周 × retry の上限、同時数・ディスク容量も検査。試行 retry は同じ論理実行の attempt+1、異議・修正は新しい iteration/exec。stall は同じ論点と入力文脈の連続回数。新しい人間の指示で局所 stall の比較対象が変わっても硬い予算は不変。
- amend は「選択＋修正依頼」。修正が反映された別成果へ出荷承認を継承しない。単なる注記は approve の comment と区別。choose は候補選択権だけ。選択済みパッチを統合したら新しい木を検査する。ship 用 Gate は exact subject に対する別の権限。同じ UI を再利用できる。
- Gate 待機に入る前に checkpoint を読戻して pin、Lease・枠を解放。回答の正当性は未解決 gateInstance に紐付け、解放済み Worker Lease を要求しない。再開に新 Lease。セッションのパスや実ファイルが変わった場合は Fresh＋handoff を既定にする。

```ts
type Answer =
  | {kind:"choose", optionId:string}
  | {kind:"approve", commentRef?:string}
  | {kind:"amend", optionId:string, instructionRef:string}
  | {kind:"back_design"|"back_impl", instructionRef:string}
  | {kind:"reject"}
type GateCommand = {
  runId:string, gateInstanceId:string, revision:number,
  challenge:string, optionsDigest:string, subjectDigest:string,
  answer:Answer, requestId:string
}
```

Control は認証済み principal、権限と失効、期限、対象、選択肢、フォーム・メモの内容ハッシュ、challenge の未使用、予算を確認。署名なら回答内容まで含めた正規バイト列に結び付ける。二端末・オフライン重複では同一 requestId と内容なら前回結果、異なる内容は競合。open→resolved、予算消費、修正指示、採用辺、次の実行意図を1 TX で確定。古いカードは stale。期限や残予算の判断を壁時計から再演しない。Gate 期限切れはエンジン入力として記録。

### 3.2　再開と再利用を分ける

1. 同じ exec の確定済み結果からの復旧は journal。ここで AI を再実行しない。別 exec に過去の結果を転用する仕組みが step_cache。**初版で汎用 step_cache は削れる**。Gate、ship、外部副作用、AI 書込み、判断・shadow のキャッシュは初期無効。再利用を始めるなら、入力が閉じた決定的検査だけ。
2. `back_impl(T0,「別案で」)` で前と同じ T0 を使うと入力ハッシュだけでは旧 T1 が復帰する。人間の指示を次の実入力にも含め、redo 対象は lookup を無条件で飛ばす。後から AI 再利用を解禁する場合も revisionId、選択 artifactDigest、指示、親結果とセッション文脈を依存として伝播。新しい実行はキャッシュ命中時も node.reused(sourceExecId,key,resultRef) と新しい辺を記録し、過去のイベントや他 Run のキャッシュを一括削除しない。
3. 検査キーは `H(version,trustDomain,repo,baseTree,testedTree,scopeManifest,checkSpec,checkerImage,deps,platform,policy)`。差分検査なら base 必須。再利用時も対象・証跡発行主体・期限・CAS 存在を再検証。再検査を明示要求された場合は bypass。新世代で木が同じなら独立した純粋検査を再利用可とする余地はある。旧 Gate・ship の権限は再利用しない。時刻やランダム性を含む検査は原則対象外。

### 3.3　投影に必要な最小の事実

例として seq 40 で gate.opened(G1,rev1,T1,optionsRef)、41 で gate.resolved(G1,back_impl,instructionRef,decisionId)、42 で edge.traversed(eBack,token2)、43 で loop.iteration.started(entry=L,iteration=2,remaining=1)、44 で node.queued(exec2,inputRef,redoOf=exec1)。前周の成果は履歴として残す。seq 41 で古いカードは確実に閉じ、seq 44 で新規実行の表示になる。

|同一ログ|Chat|Canvas|Game|
|---|---|---|---|
|40|G1 の選択肢・対象|Gate 待機|枠を外し荷物待機|
|41–43|差し戻し先と理由を1件|戻り辺通過＋1、2/3 周|旧 token を終え、token2 を返送|
|44以降|新試行の行。旧結果は履歴|exec2 を現行にする|実際の actor.spawned で着席|

DB の1 TX 内の中間 seq をシーク可能にするなら reducer は全 prefix で有効にし、操作可能な最新状態はバッチ末尾に限定。簡単には決定と予算消費を gate.resolved 一件にまとめ、辺・キューは別の観測事実にする。Chat の本文は message.finalized(textRef) 等の確定イベントが必要。delta しか無い本文や動作途中のピクセルは復元不能。seek は閲覧専用、fork は pin のある再開可能な checkpoint だけ。新 Run に旧 challenge・未送信命令・出荷権限は移さない。

## 4　出荷・隔離・証跡の信頼境界

### 4.1　承認してからマージされるまで

T20 の要約は T83 の baseRef と action を落としており、B63,100,101,266 はさらに弱い。T83 の「base が進んで combinedTree が変わった場合」だけを条件にすると **baseOid だけ変化した場合** に自身の digest 定義と食い違う。

- `Candidate = H(domainVersion,repoId,baseRef,baseOid,headOid,sourceTree,combinedTree,action,target,mergeMethod,policyDigest)`。head がまだ無い設計選択は別種の ArtifactSubject とし、PR 作成前は計画された commit と宛先 ref を固定。Proof は candidate または厳密な検査入力 digest を参照、証跡一覧を安定順に集約して `Subject=H(Candidate,evidenceDigest)` とする。Proof が自分込みの Subject を参照する循環を避ける。全ハッシュは版付き正規符号化、ID を固定し、可変 URL は承認対象の代用にしない。
- control の固定 shipper は出荷時に live ref、対象 PR、発行済み proof、最新の許可方針、承認・拒否を照合。厳密承認では1項目の差でも取り直す。再検査だけで新しい木の承認が済むルールにしたければ、許される変化を明示した別 action が必要。
- **競合反例**　base=B0 確認→別 PR マージで B1→head=H のまま merge。GitHub の [merge REST API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request) の sha は PR head の条件。base の比較交換ではない。SQLite ロックでも他者を直列化できない。[Merge Queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) を使うなら、保護規則でバイパスを塞ぎ、信頼した発行元の必須チェックが **実際の merge_group 候補とその構成** を照合する。群に他 PR が混入すれば単独 PR の combinedTree と違う。対象不一致は保留・再検査・再承認。Queue があるだけでは承認は移転しない。非対応環境は PR 作成まで。
- PR 作成の push 自体が CI を動かし得る。Actions 定義・依存・権限変更は別の許可対象。候補コードを機密付きジョブで実行しない。[GitHub の注意点](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)。出荷要求送信後の取消は撤回を保証できない。dispatch 前の取消と送信済みの照会・補償を区別。
- 出荷再送は outbox だけでは at-least-once。送信先・操作・対象から安定した operationId を作り、固定 head ref と OID、既存 PR、キュー状態、merge 結果を照合。成功直後にクラッシュしても無条件で再作成しない。判断不能は unknown のまま止める。受理・キュー入りと merged を別イベントにする。

### 4.2　検査と資格の境界

- `PortResult.machineProofs?` (B151) を外部入力から除く。AI の pass は申告。公式 checker が生成した **観測値** を Control が台帳に登録し、ship はそこだけ参照。tool の一般コマンド、Gate、AI には github_ship を付与不能にする。Capability は Control 内の登録固有情報。秘密そのものを IR、CAS、Worker や汎用 tool に渡さない。
- T128 の「別ディレクトリ」だけでは不十分。候補が自身の verify スクリプトを成功のみへ変更、検査中に別テストが検査対象を変更、過去の report を同名で配置するケースを拒否。政策・判定ロジック・最低件数・必須テスト・実行ツールを信頼側で固定。検査対象を RO 化し、出力やビルドは新規 scratch へ。書込み必須の検査は各々新しい clone で行い、実際に観測した対象と検査範囲を明示。候補制御テストの成功は「そのテストが成功した」という狭い証拠に限る。偽レポートを信用しない。Worker 自体を信頼しない要件なら、Control が自己申告を署名しても不足し、信頼した別検査環境が必要。
- sourceTree 検査と出荷の combinedTree 検査を区別し、後者に必要な検査を再実行。検査結果は pass / fail / no_targets / inconclusive と基盤障害を分ける。no_targets は政策が対象外と認めた場合のみ充足、0件から自動 pass にしない。covers は観測範囲の説明で、レビューの禁止理由にしない。
- T140 はベンダーごとの UID。同じベンダーのアカウント A/B で UID が同じなら 0700 は境界にならない。別 Run の同 UID プロセス、共有 HOME の hooks・履歴・セッション・ソケット、IPC、/proc、認証用環境、クラウドのメタデータ、ホスト管理ソケットも対象。初期は認証主体単位で同時1、アカウント・信頼領域ごとに専用 HOME と mount/PID 境界、必要な認証用 egress だけ許可。AI の Read が自分の認証ファイルを読める構成は CLI フラグだけでは救えない。CLI 自体を自分の認証について信頼する範囲を明記。Mac は信頼対象のみ。
- T137 の RESOLVE_BENEATH は配下に留まる symlink を許容し、O_NOFOLLOW 単独は末尾のみ。[openat2](https://man7.org/linux/man-pages/man2/openat2.2.html) で dirfd＋BENEATH＋NO_SYMLINKS、必要時 NO_XDEV、開いた FD で通常ファイル・サイズ・リンク数・モードを確認。未信頼名を再度パスで開かない。初期は特殊ファイル・未許可 hardlink・衝突名を拒否。RO 設定の上書きマスクで候補変更が消えたり、検査時に使った内容と出荷木が違ったりしないよう、保護パス変更を別審査する。
- 秘密スキャンを T138 の出荷時だけに置くと、既に stdout、プロンプト、成果物やミラーへ出た内容に効かない。アップロード前の縮約・除去・権限、Blob ごとの Run 認可、期限、履歴保持を設定。HTML は別 origin＋sandbox＋制限 CSP、外向き通信・トップ遷移・認証 Cookie・親への操作を制限。file:// の自由リンクは公開せず、認可済みソース参照へ変換。Mirror は署名済み回答の中継だけ。サーバー自身に承認権を与えず、信頼する認証者と署名対象、再送・取消・期限を規定。署名だけで誤った内容の表示は防げないため、重要操作は信頼された画面で再表示する。

## 5　CLI と MCP の実用契約

|手元版・根拠|確認できたこと|M0 で残す試験|
|---|---|---|
|Claude Code 2.1.352 --help|既定対話、-p は print。--tools は built-in の可用性、--allowedTools は許可の指定。--restricted は bypassPermissions を拒否、明示設定・managed settings に注意。|T131 に非対話起動、出力形式、編集・個別 MCP の許可、拒否時停止を明記。--strict-mcp-config と setting-sources だけで自動許可を想定しない。設定・隠しパス、外部 Read、補助プロセスを負試験。|
|Codex 0.171.0 --help と features list|T132 の並びで help 成功。7個を disable した features list にも unified_exec / browser_use_external / browser_use_full_cdp_access / multi_agent が true。親無効で実効無効な可能性があり、これ自体は実行可能の証明ではない。|実際の登録ツール・ファイル読み方・編集権限・モデル・子起動を確認。shell を消した状態で検索・読取りが成立するか確認し、必要なら RO の read/search broker だけ追加。apply_patch の可用性と書込み許可は別。|
|agy 1.6.0|T133 の親フラグ順で help=0、T150,166 の agy acp --no-server --help は1。--sandbox の記述は端末制限。|--no-server を親に固定。process-per-session の子を含めて回収。MCP HTTP 能力・headers、モデル選択の実効値、端末禁止を確認。|
|Devin 3000.17.20|親 --config /dev/null --sandbox acp --process-model in-process --help は0、acp 後の --config は2。in-process は daemon 不使用を意味する。--refusal-fallback は別モデル候補を持てる。|実設定読込み・既定 MCP 登録なし・実モデルの同定は未確認。CLI 名とモデルベンダーを分離し、実行時に不明・重複なら独立審査の票にしない。|

- [ACP SDK 2.15.0](https://registry.npmjs.org/@agentclientprotocol/sdk/-/sdk-2.15.0.tgz) の README と schema/v1/schema.json:6216–6244,6313–6340,6993,7346 を確認。既定 import は ACP v1。v2 は experimental/v2。SDK の major と wire を同一視しない。v1 の HTTP MCP は name/url/headers と transport の識別を確認し、session/new の前に initialize で能力確認。モデル指定は広告された configOptions 等に従う。許可要求は認めた操作だけ、未知は拒否。
- 課金前の検査対象は実際の tools/list。ルート object、全階層の required と additionalProperties:false、nullable、名前の文字種・長さ・prefix 後の衝突、参照・深さ・サイズ・モデル別制限を検査。B144 の Codec は scalar、変換、非 JSON 値も許す。wire を JSON 値限定にし、デコード済み値を再デコードしない。ポート別だけで全ベンダー互換にはならない。[OpenAI strict 条件](https://developers.openai.com/api/docs/guides/function-calling)。
- T151 の「検証失敗も必ず isError:false」は撤回。**プロトコル/構造違反は標準エラー、業務拒否のみ String の accepted:false** が最小。構造違反は handler 外で回数と期限を数える。どうしても通常応答にそろえる場合は addTool の登録 handler を包み既知の InvalidParams だけ変換。未知ツール、壊れた JSON-RPC、認証失敗には成功風の応答を返さない。B248 の1回再要求と T151 の最大3回を統一し、別 step の retry.max と乗算させない。初版は初回＋修正1回。ネイティブ schema 副経路は実測上必要になるまで保留。
- [MCP HTTP 仕様](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) に従って Origin 検査、loopback 限定、Host・認証・セッション対応・要求ごとの exec/epoch/tool/budget の検証。トークンを引数、履歴、永続設定やログに残さない。Tool Box からは到達不能にする。別 netns の 127.0.0.1 は Worker ホストに届かない。stdio が使える構成は専用接続に寄せ、HTTP が必要な CLI のみに橋渡し。受け側と同じ namespace に CLI を安易に置かない。30行の見積りに認証・切断・サイズ制限を含めた保証はない。

## 6　イベント正本と分散境界

### 6.1　SQLite と outbox

[sql-sqlite-bun@4.2.1 配布物](https://registry.npmjs.org/@effect/sql-sqlite-bun/-/sql-sqlite-bun-4.2.1.tgz) src/SqliteClient.ts:187,268–284 は WAL、Semaphore.make(1)、書込可能接続の BEGIN IMMEDIATE を確認。Effect SQL の withTransaction は Effect を包む。bun:sqlite の同期コールバックとは API が異なる。Semaphore は当該インスタンス内。複数 Layer や別プロセスを横断した単一 writer 保証はない。

- writer は1つに固定し、Effect の外部取得を済ませ、writer 内で最新状態と fence を再照合。短い同期区間を厳守するなら書込みアダプタ内部だけ raw bun:sqlite の transaction.immediate を Effect.sync で包む。Effect SQL を選ぶなら同じ書込みを二経路にせず、トランザクション中の任意 Effect を API で禁止。どちらでも同期 I/O はイベントループを止める。遅延実測後に必要なら専用 Worker thread へ。
- WAL と synchronous=FULL を writer 接続の開始時に設定・読戻し。電断で消える NORMAL の seq をクライアントや外部副作用に先に渡すと B209 の再開単調性を失う。監査・出荷用途は常時 FULL が簡明。[SQLite 同期設定](https://www.sqlite.org/pragma.html#pragma_synchronous)。DB 喪失から古いバックアップへ戻す場合は log generation を変え再同期。Reader はページ単位で閉じ、ネットワーク待ち中に TX を保持しない。[WAL checkpoint starvation](https://www.sqlite.org/wal.html)。
- 単一 TX の単位は受信キーの重複排除、現行検証、run ごとの seq 範囲確保、events 追記、投影更新、outbox 挿入。UNIQUE(run_id,seq)、一意 gseq、安定した producer/commandId、同一キー異内容拒否。再送ごとに新 ULID を振ると重複が通る。番号は rollback 可能なカウンタで管理、INSERT OR IGNORE 前の採番消費を避ける。大きな整数は wire 上で精度を失わない表現にする。
- 例示する予約条件。:now は Control がロック取得後に決める。時計巻戻り・再起動時は旧 Worker の継続を暗黙許可せず世代を更新。下記は投影の一部で、認証済み実行主体、Run の取消、Gate 等の追加条件も同 TX で検証。

```sql
UPDATE executions AS x SET state='sealing', receipt=:receipt
 WHERE x.exec_id=:exec AND x.epoch=:epoch AND x.state='running'
 AND EXISTS (
   SELECT 1 FROM lane_leases AS l
    WHERE l.lane_id=x.lane_id AND l.exec_id=x.exec_id
      AND l.worker_instance_id=:worker AND l.epoch=x.epoch
      AND l.revoked_at IS NULL AND l.expires_at>:now
 )
 RETURNING exec_id;
```

- 0行なら安定キーで既存の受領票か拒否かを判定。古い Worker に CAS の bytes を upload できても、公開参照への昇格は許さない。Lease 交替・失効・取消・予約・封印・検査・Gate 解決・命令の予定と結果は再構築可能なイベントにする。期限切れを replay 時の Date.now で作らない。Worker 解放後の ship は現在の Control 操作権で再検証。
- outbox の commandId を `(run,decisionSeq,ordinal)` 等から固定し、受取側も inbox で重複排除。発行前死亡は再送、実行中死亡は照会、外部成功後・記録前は照合。Worker に耐久 inbox がなければ AI の二重課金まで防げない。公約は確定結果が高々一つ。events から導出できない結果・配送状態は明示的に事実として残す。復元時のイベント fold は外部コマンドを実行せず、復元後に未決だけを調停。
- `Machine.toStep` の start/send の Exit、Step の失敗、想定外の work を区別。effect-machine の work identity をプロセス越しに再利用しない。保存するのは業務事実と、必要なら版付き encodeSnapshot。自動的に業務 command が出るわけではない。決定関数 `decide(current,input) → facts` と `evolve(current,fact)` を分け、発行命令も fact とする。UI reduceRun は公開事実の投影。特殊な codec 依存や復元不一致なら snapshot を捨て全履歴から復元。unhandled を無言で成功にしない。

### 6.2　SSE の末尾欠落を閉じる

read R、subscribe S、wait W、commit C、bell B。C<B と R<S<W を満たす10通り中 **RCBSW** で最後のイベントが無期限に見えない。S<R<W なら同じ10通りで0。ただし C の直後にプロセスが落ちると B 自体がない。対策は次の通り。

```text
購読を確立（初期は省略して短いポーリングのみでもよい）
cursor = 検証した復帰位置
repeat:
  SELECT ... WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?
  ページをメモリに移し read TX を閉じる
  非空なら順次送信し次の SELECT へ
  空なら購読通知 または 再照会期限の早い方を待つ
```

- 通知は全接続で意味の同じ Unit か Run 別にする。グローバル sliding(1) の Run 別フィルタは禁止。再照会に jitter、遅い接続は送信バイト上限・時間上限で切断し cursor 復帰。PubSub の非ブロック性は DB・CPU 負荷ゼロを意味しない。
- snapshot は同じ読取時点の asOfSeq と投影、graphRef、reducer/schema 版を返す。再接続時は有効な同一 Run の Last-Event-ID を初回 after より優先。ID は受信位置であって UI 適用の ACK とは限らない。重複は無視、飛び・未来・保持範囲外・世代不一致なら最後の適用位置から取り直す。イベントを適用してから cursor を進める。[SSE 仕様](https://html.spec.whatwg.org/multipage/server-sent-events.html) では id 無しイベントにも直前の lastEventId が見え得る。ephemeral の型で分離し cursor 更新禁止。耐久チャネルは全件、認可上伏せる必要がある場合は安全な同 seq プレースホルダまたは権限別ストリームを使う。
- T206 のキー列や B229 の GraphIR を直接入れると B97 の数 KB と衝突。graphRef、展開 manifestRef、本文 ref＋要約に上限。reducer 内で I/O はしない。必要な不変データを事前検証して入力へ渡すか、小さな構造イベントを分割する。履歴の保持期間と CAS の GC 根を一致させる。

### 6.3　Seg・展開・合流

Seg は両文書で一致。識別子は (runId, 構造化 scope, nodeOccurrenceId, attempt)。同じ step 定義の2回使用を区別し、edgeCount も scope とグラフ全体の集計を区別する。entry、expansionId、activation は事実として記録し再生成しない。map はキーの重複・長さ・正規化衝突を投入前に拒否、キーと item digest と表示順を固定。0件・quorum の k と達成条件・全失敗・残数不足・timeout を定義。

all の最初の失敗で兄弟をキャンセルすると「失敗理由と生成物」の可換性はない。全件待機＋キー順集約、または allSettled から純粋な判定を導出。any/quorum は Control が受け入れた順で join.resolved を1回記録し勝者・採用成果・取消対象を固定。遅着は課金・清掃の事実だけ反映し採用を変えない。shadow はゲート・ship・本流書込み・本流キャッシュ更新を禁止し、別の低優先予算か空き枠限定。終了後の score/usage を本流終端の再開と混同しない。

## 7　並列作業木・差分検査・将来の差し替え

### 7.1　作業木と依存

- T80 の `bundle create` には実際の正の名前付き ref と、増分なら負の前提が必要。[git-bundle](https://git-scm.com/docs/git-bundle) の仕様通り、別 Worker の空環境で増分単体からは復元できない。初期は自己完結 bundle か、親なしの内部 checkpoint commit と別管理の base 情報を選べる。履歴全体の機密・容量も比較。増分を選ぶなら親依存リストと全オブジェクトの保持、定期的な全量化、隔離 repo で verify→展開→期待 tree・manifest 一致を必須にする。T243 の1本の runId ref は独立枝の全 commit を保持しない。各生存 checkpoint を個別 pin。ベースや非公開 OID をいつでもリモートから取得できる前提を置かない。
- 許可パスの新規・削除・実行ビット・バイナリ・改行・symlink・LFS・submodule を明示。マスクで見えない既存ファイルを削除扱いしない。未許可の変更を黙って捨てず失敗させる。Git 属性変換、case/Unicode、checkout 後のバイト差を検証。検査と出荷の展開規則を固定。B100 の BaseSHA+diff は表示用に限定し、再開は検証済み checkpointRef から。
- T79 の Drain は新規のほか更新期限・長時間 E2E 開始を制限し、停止時刻を越える活性を与えない。停止猶予内に静止→確定→受領確認できなければ未確定を破棄し、直前の公開点に戻す。解放未送信は Control の失効で回収。Gate 待機は既に解放済み。01:00 を過ぎても稼働し続けた Worker からの旧結果を拒否。
- Bun 1.4.6 install --help で --ignore-scripts が root と trusted dependencies も含むこと、--backend=clonefile の存在を確認。取得時に候補の .npmrc、bunfig、任意 URL、git/file 依存、patch、workspace 外リンクを無制限に解釈しない。信頼済み設定・レジストリ制限・integrity・容量制限を適用。[Bun 設定](https://bun.com/docs/runtime/bunfig)。ネイティブ生成物は libc、Node/Bun ABI、ビルダー image、ツールチェーン、ビルド手順と入力もキーに加える。未信頼ビルドの出力を全リポ共通の信頼キャッシュに昇格しない。
- [GNU cp](https://www.gnu.org/software/coreutils/manual/html_node/cp-invocation.html) の --reflink=always は能力不足時に失敗。手元の macOS man cp は **-c が条件により普通のコピーへフォールバック**、man clonefile はディレクトリ直接クローン非推奨。別 inode や原本不変だけでは全量コピーとの差は分からない。CoW 必須なら対象ボリュームで明示 API の成否を確認。隔離の要件は相互書込み不能。性能要件は別に計測。初期は RO 依存＋プロジェクト別 scratch、上限付き通常コピーも許容し、XFS を一律の着手条件にしない。
- 固定ポート同居は T246 が妥当。Linux でも共有 socket、DB ディレクトリ、デバイス、外部サービスなどの exclusiveResources は有効。netns で独立する TCP だけ省略。Mac ではホスト単位で排他し、既に動く外部プロセスとの衝突を bind 失敗として処理。既存サーバーへの誤接続は起動 nonce で防ぐ。chromiumSandbox:false を唯一の設定にせず、外側隔離と最小権限を別途検証する。

### 7.2　.git を隠した検査

|検査|一次確認|空合格を避ける運用|
|---|---|---|
|ast-grep|[scan](https://ast-grep.github.io/reference/cli/scan) は複数パス、既定はカレントディレクトリ。|0件で起動しない。信頼済み config/rule、argv 配列、ignore・隠しファイル・未対応言語、読み込んだ規則数、対象件数を照合。解析がファイル横断に依存する規則は全体へ。|
|fallow|手元キャッシュの darwin-arm64 3.58.0 --help。--diff-file は行で絞り、プロジェクト所見は残る。--churn-file の説明は audit / impact / --changed-since が Git 必須と明記。|bare の解析経路を固定。Git 無しで audit が代替可能とは扱わない。削除・rename・依存変更は同一条件で base/head 全体解析を比較。ignore、サイズ上限、parse error を可視化。|
|StrykerJS|[mutate 設定](https://stryker-mutator.io/docs/stryker-js/configuration/#mutate-string) は file:startLine-endLine、同一指定内の glob 併用不可。|重複 hunk をまとめて安全な設定配列に変換。特殊文字のあるパス、複数範囲、改行・削除境界は固定版で照合。曖昧なら当該ファイル全体か inconclusive。変異0、未カバー、タイムアウト、テストなしを区別。|

**共通処理**　エンジン生成 manifest に base、実検査木、old/new path、status、mode、変更後の行、バイナリ識別を入れる。rename は名前変更に弱い検査で delete+add としても扱う。削除だけなら変更後の行は空でも依存先は影響を受ける。unified diff はこの表現から作る従属データ。入力名をシェル連結しない。実行済み範囲・スキップ理由を記録し、必要範囲との不一致を拒否する。動作の完全性は3ツールとも実 fixture で未検証。

### 7.3　将来の拡張

T70 の WorkerTransport と T53 の CAS は使える。ただし T111 の Worker Host=fck-engine と Control の専有資格を物理的に混同しない。Effect Service の差し替えは権限分離を自動で実現しない。最小の追加契約は次の2つでよい。

```ts
type CheckJob = {
  commandId:string, executionGrantRef:string, inputTreeRef:string,
  checkSpecDigest:string, imageDigest:string, diffRef:string,
  limits:Limits, network:"none", deadlineMs:number
}
// ToolRunner.run(job) → ObservationRef, inspect(commandId), cancel(commandId)
// BoardAdapter.ingest(externalEventId, principal, request) → command proposal
// BoardAdapter.project(runId, seq, publicFact) → delivery receipt
```

- [Sprites 2.0](https://www.fly.io/blog/sprites-2/) は checkpoint fork とホストのネットワーク制御を紹介している。将来逃がすのは再実行可能な重い CheckJob だけ。クリーンで秘密なしの初期イメージ、ホスト側の入出力転送、外向き・私設網・サービス公開を閉じたプロファイル、ジョブ単位の破棄・期限・費用上限・孤児回収が可能な場合に限る。ソース持出し許可、閉域の実効性、結果の信頼を別判定。CLI HOME、GitHub 鍵、他 Run 内容、Control DB は fork しない。ベンダー側を信頼しないなら助言に限る。
- [Vercel Board](https://vercel.com/blog/introducing-vercel-board) は実験的な外部メッセージ保管先。inbox は外部 ID で重複排除、許可済み workflow と repo だけを起動できる要求へ変換。outbox は公開可の要約と権限付きリンクのみ、由来 ID で反射ループ防止。投稿文をコマンド・承認・権限情報にしない。切断や順序逆転でも正本は SQLite、必要に応じ最新 seq から再投影。どちらの製品にも初期依存不要。

## 8　二文書の修正リストと引き算

|箇所|統一案|
|---|---|
|T78,205 vs B160–175,184|関数・Schema・keyBy は信頼済み authoring/registry のみ。IR は executorId、input/port schemaId、keySelectorId、version digest、JSON config。登録実装の更新で古い Run の意味を変えない。任意 TS を Control で評価しない。|
|T83,136–141 vs B63,100–101,151–175,266|Subject と checkpoint の一元定義。古い secrets 宣言を削除。kind 別の判別共用体と runtime 検証、proof は別台帳。shipper だけが署名・書込み権限を解決。|
|T151,160 vs B142,174,248,265|schema 再要求と障害 retry を別カウンタへ。retryOn 終了コード分類を tool adapter に明示。基盤障害 / 検査結果 / プロトコル拒否を混同しない。|
|T79,185–188,206–216 vs B196–221,229–240|lease、予約、封印、出荷意図・照合、再利用、確定本文、取消も耐久化。イベント型と data の対応を閉じる。seq と gseq を使い分け、channels は一時層だけ。|
|T133 vs T150,166、B264|agy 親フラグ順を全文統一。PathSeg は Seg に統一。M0＋M1〜6 と表記。|
|T201,216,251–260 vs B263–269|M4 に map/isolated_write を加える。M3 で異種審査が要るポリシーは M4 まで模擬出荷に限定。M5 の fork を再開可能な確定点に限定。|

```ts
type StepIR = CommonJSON & (
  | {kind:"ai", role:string, profileId:string, capability?:never}
  | {kind:"tool", checkSpecId:string, capability?:never}
  | {kind:"gate", optionSetRef:string, returnPorts:readonly string[], capability?:never}
  | {kind:"ship", action:"create_pr"|"enqueue_merge", capability:"github_ship"}
)
// CommonJSON は JSON ID と設定のみ。ship は信頼側 registry と policy の一致が別途必要。
// 外部の PortSubmission = {port, output}。artifact ID の所有と実体も照合する。
```

**削減順**　汎用 AI キャッシュ、ネイティブ構造化副経路、無条件の複数 transport、最初からの distributed Worker と Mirror、全 join 種、XFS 必須化を後ろへ。最初の経路はローカル模擬 ship、登録済み1 CLI、1本の bounded loop、1 Gate、検査の再実行、SQLite 読み出し。PubSub は測定後に遅延を下げる補助として追加できる。M1 は7プリミティブの構造と拒否規則まで定義し、実行未対応を doctor が確実に弾く。**先に削らないもの**は権限分離、現行 fence、検査対象の同一性、確定後の再展開、承認の一回性、外部結果不明時の停止。

## 9　実証ゲートの改訂案

T251 の現行規定は6試験すべてを M1 前とする。以下は工程変更の提案であり、既存条件に合格したとの報告ではない。

|解禁対象|必須試験と合格判定|
|---|---|
|M0→無課金 M1|登録した全ポートの descriptor と不正入力、snapshot codec、擬似 Gate の競合回答・同一指示再提出・上限境界、全 prefix で fold と復帰一致、旧 epoch・自然失効・重複・末尾通知欠落を検査。意図した拒否と正当な進行を両方 assert。|
|M2 単一 CLI|実際の tools/list と call を HTTP/stdio 採用経路で実行。提出直後切断・直後編集・並列ツール・親死亡・残存子・権限照会待ち・強制終了を注入。秘密読取りと直接 shell の許可0、成功は同一封印木だけ。実ファイル WAL、CAS 保存前後と outbox 前後の kill、別 Worker 復元、Drain 期限を確認。|
|M2 検査器ごと|.git なしの削除のみ、rename、隠しファイル、同一ファイル複数範囲、0件、解析不能、検査定義改変、出力偽装、依存の相互汚染。必要検査の空合格0。|
|M3 Gate・PR|2端末、遅れた Mirror、選択肢差替え、amend 後の旧承認、fork、baseOid のみ変更、同じ木の別 head、外部成功直後断。対象違いの許可0、二重 PR 0、不明は保留。auto-merge は別に merge_group 差替え・規則バイパス不可を確認。|
|M4 並列と他 CLI|各 CLI の独立した合格表、vendor 不明時の拒否、allSettled の順列、any/quorum の決定後に来た旧枝、上限の積と再起動、2系統の固定ポート、原本不変と cgroup 清掃。|
|M5/M6 と常時閲覧|遅いクライアント、長時間 reader、同時 Run の通知圧縮、履歴切詰め・世代変更・古い snapshot、Blob 欠落、HTML の隔離、shadow の資源競合。差分再生と全再生の業務状態一致、writer 遅延・WAL 増加・メモリ上限を測定。|

**未実施の範囲**　Linux VM、認証付き4 CLI の実ターン、MCP のネットワーク越し往復、実ファイル WAL の強制停止、Git bundle 復元、検査器の実 fixture、GitHub 出荷、Sprites/Board 実サービス、devtools の CLI 実行、全依存の完全互換性。今回の直接検証は API・登録境界・ヘルプ・メモリ試験まで。判定はこれらを区別した設計上の条件付き承認である。

## 付録　有限モデルの追試

下記はファイル不要の Python 3。予約時と封印時の木、公開前の失効を切り分けた最小モデルで、実際のファイルシステムや OS の証明を行うものではない。

```python
import itertools as it
# reserve(R) < reply(A) < writer-exit(X) < seal(S) < proof(P) < advance(N)
# edit(W) while writer alive, lease revoked(F)
cases=[s for s in map(''.join,it.permutations('RAXSPNWF')) if ''.join(c for c in s if c in 'RAXSPN')=='RAXSPN' and s.index('W')<s.index('X')]
for policy in ['only_reserve','fence_each','bind_expected']:
 badack=[];stale=[];published=[]
 for s in cases:
  valid=True;tree=0;reserved=False;sealed=None;proof=None
  for c in s:
   if c=='R' and valid:reserved=True;expect=tree
   if c=='W':tree+=1
   if c=='F':valid=False
   if not reserved:continue
   if policy!='only_reserve' and not valid:continue
   if c=='S' and (policy!='bind_expected' or tree==expect):sealed=tree
   if c=='P':proof=sealed
   if c=='N' and proof!=None:
    published.append(s)
    if expect!=proof:badack.append(s)
    if not valid: stale.append(s)
 print(policy,len(cases),len(published),len(badack),len(stale),badack[:1],stale[:1])
# R=read db, S=subscribe, C=commit, B=bell, W=enter wait, no later events
for order in ['RSW','SRW']:
 cases=[s for s in map(''.join,it.permutations('RSCBW')) if ''.join(c for c in s if c in 'RSW')==order and s.index('C')<s.index('B')]
 lost=[s for s in cases if s.index('C')>s.index('R') and s.index('B')<s.index('S')]
 print(order,len(cases),lost)
```

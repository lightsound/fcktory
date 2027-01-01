# M3 契約コミット（M3-0b、2026-12-21）

[設計の不変条件 1・2・7・8](../architecture-blueprint.md)、[v4 修正 #1・#4・#6 と高 ROI 機能 #2〜#4](../technical-decisions.md)、[M2 契約](m2-contract.md) §4・§11・§14-1・§18 を引き継ぐ。

## 0. 分担

SQLite の events が正本。v1 の欄を任意で増やし、旧ログを移行せず読めるようにする。契約の実装はエンジン・イベント・投影・HTTP・部品の境界まで。以下の部品を同時に作れる。

| 単位 | 実装するもの | 接続先 |
| --- | --- | --- |
| Wave 1 | 封印後の差分・リスク解析とカードの作成、SurfaceAdapter | `GateDesk.prepare` と `present`、snapshot/SSE、回答 POST |
| Wave 2 | 証跡の刻印と GitHub App による PR・Merge Queue 操作 | `Shipper.ship` の要求と結果 |
| Wave 3 | capture と端から端までの受け入れ | `TreeStore.pin`、記録済みの入力・回答・出荷結果 |

部品はイベントを書かない。配線の合流点は CLI。現時点で live の desk は Pin と標準出力まで、live の Shipper は未接続のため呼ぶと PartDefect。simulate は同じ駆動部に台本を接続する。

## 1. Gate のカードと承認

- 駆動部が Run 内で一意な `gateId` と、主系列の封印木 `sourceTreeSha` を決める。任意の `GateDesk.prepare` に、これらと node・scope・state・options・policyDigest・baseTreeSha・protectedPaths・previousApprovedTreeSha を渡す。取得できるのは `diffArtifact?: ArtifactRef`、`risk?: GateRiskReport`、`artifacts?: ReadonlyArray<ArtifactRef>`。部品からツリーや ID は上書きできない。
- `gate.opened.data` に gateId・options と上の 2 つの承認用 SHA、差分・リスク・添付を保存し、GateView に投影する。保存後に `present`。再開時は同じカードを提示し、解析はやり直さない。開く前のクラッシュでは prepare が再実行されるので、Pin と成果物の保存は冪等にする。旧ログに SHA がないときは提示時に主系列から復元する。待機中の AI・検査の枠はゼロ。
- `previousApprovedTreeSha` は同じ Gate ノード・同じポリシーの、提示木と一致した直近の approve。ループの周回を除いた scope が同じものに限る。差し戻しそのものは承認に数えない。承認歴がなければ省略し、表示の基点は base。期限切れの承認木は差分を先頭に出すためだけに使う。リスク判定は base からの変更全体を見る。
- `POST /gates/:gateId/answer` は所有者認証と Idempotency-Key 必須。runId・port に任意の selectedKey・comment・sourceTreeSha・artifactDigest・policyDigest を添える。approve には policyDigest と、木または成果物の指定が要る。同一キー同一要求は元の応答、コメントを変えて再送すると 409。古い周回の ID、提示木と異なる SHA は 409 で現在のカードを閉じない。未知の ID は 404。ポリシーの一致は出荷時にも照合し、成果物だけへの承認では出荷しない。

### 1-1. 差し戻しの 4 条件（v3 監査）

1. pushback / amend は宣言したポートから外側 loop の戻り辺へ進む。AI と Gate の汎用キャッシュは持たず、再起動時も events から次の手を決める。再利用できるのは決定論検査の proof_cache のみ。
2. 人間の戻りで humanRound を増やし、自動周回の起点を更新して maxAuto を戻す。maxHuman と、初周を含む maxTotal は戻さない。予算切れは onExhausted または budget_exceeded。
3. 次の loop.iteration.started で前周の Gate は superseded、対応する人間承認は有効な証跡集合から消える。同じ SHA でも再承認が必要。変更後は新しい木に人間承認と必須検査の両方を束縛する。機械証明は同じ条件の木でのみ再利用できる。
4. N 択は selectedKey で運ぶ。静的ポートを選択肢ごとに増やさない。gate.resolved の gateId・nodeId・scope・port・selectedKey?・comment? を `inputOf` が `AiInput.gates: ReadonlyArray<GateInput>` に復元する。影の分岐を除き、ループを除いた scope と nodeId ごとに最新 1 件を回答順に渡す。Claude にも人間のフィードバックとして JSON で渡す。回答コメントは UTF-8 で 64 KiB まで（超過は 400）、プロンプトの Gate 欄は最新順で合計 16 KiB まで。コメントはログとプロンプトに残るので秘密は入れない。

`test/engine/m3-contract.test.ts` は自動再試行を毎回挟み、回答ごとに drive を再開し、pushback → amend → approve まで AI 6 回を確認する。上限超過は `test/engine/decide.test.ts` と loop-budgets-hold、静的結線は doctor の検査で固定する。

## 2. Pin と必須検査の信頼範囲（M2 §14-1 N3）

- `TreeStore.pin(refName, treeSha): Effect.Effect<void, TreeError>`。専有 bare Git の `refs/fcktory/pins/<runId>/<seq>` に限定。Run ID は英数字・ハイフン・アンダースコア・ピリオドの 1〜128 文字で、先頭と末尾のピリオド、連続するピリオド、末尾の .lock、制御文字を禁止。seq は先頭ゼロなしの正の安全整数。新規 live で Gate・ship があるときは開始時にも ID を検査する。
- Git のオブジェクト型が tree であることを確かめ、`git update-ref --no-deref` で新規作成。再試行は同じ木だけ成功し、既存 Pin は動かさない。駆動部は prepare 前にログと lease を再確認する。CLI は prepare 中に開く予定の seq（直前の asOfSeq + 1）で Pin を作る。DB と Git は別なので取り消しやクラッシュで未使用 Pin は残り得る。回収は別途、capture が要る基点木も別に Pin する。
- `RepoPolicy.protectedPaths?: ReadonlyArray<string>` を CLI で受け、run.created に記録。未設定のキーを除いた全ポリシーの canonical JSON が policyDigestOf の対象。パスはリポジトリ相対・区切りは /。CLI は空文字、絶対パス、バックスラッシュ、親ディレクトリ成分に加え、何も守らない書き方になる `!` で始まる指定と、前後に空白のある指定を拒否する（`fcktory do` の設定も同じ）。照合は `protects`（`secret-scan.ts`）：* と ? は 1 区間内、** は区間をまたぐ。フォルダに当たれば中身も守る（`.github`・`packages/*`）。空と `.` の区間は無視し、何も残らない指定（`.`）は全部を守る。`{ts,js}` と `[jt]` は、文字そのものとしても、Node の `path.posix.matchesGlob` の選択肢としても読み、どちらかで当たれば守る。`{docs/,./notes}` のように、選択肢の先頭の `./` と末尾の `/` は無視しても読む。大文字と小文字は、封印の検査では区別し（Mac では、Node の読み方の `*`・`{}`・`[]` は区別しない）、危険度の判定では区別しない。追加・変更・削除を対象にし、移動は旧名と新名の双方を見る。
- `GateRiskTier = "tier0" | "tier1" | "tier2"`。GateRiskReport は tier と文字列配列 reasons・changedPaths・deletedPaths・protectedHits（一致したパス）を持つ。Wave 1 は封印後に diff と oxc-parser / fallow から分類する。検査設定など保護対象への変更は Tier 2 で人間レビュー必須。依存（部品の一覧・固定ファイル・取り寄せ先の設定）と、自動で動くもの（CI・フック・コンテナ・更新ボットの設定）の変更も Tier 2（一覧は `src/gate/risk.ts`。言語の版の指定、画面のデプロイ設定、Makefile、エディタ設定は入れていない）。テストファイル（`*.test.ts` など）を消す変更と、別の場所や別の語尾（`.spec.ts`・`.TEST.ts` など）に移す変更も Tier 2。検査が集める名前と場所はリポの設定しだいで、ここからは分からないため。同じフォルダの中で語尾を変えない改名だけは数えない（設定がファイルの名前を 1 つずつ挙げていれば、それでも動かなくなりうる）。git が改名と見なさないほど中身も変えたものは、削除として数える。中身を空にする・skip にする変更は、ここでは見ない。駆動部も protectedHits が空でなければ tier2 に引き上げる。M3 は Tier 0 でも承認を省略しない。既存の隔離側の書き込み禁止設定とは独立に扱う。
- 必須検査の証明は「その封印木で所定の command が宣言した終了コードを返した」まで。テストの網羅性、依存先や設定の正しさはレビューと人間の Gate で確認する。リスク解析器が未接続の段階では保護パスの検出自体は行わない。

## 3. 出荷と取り消し（M2 §11 H1）

- decide の shipReady と駆動部は同じ `shipAttestations` を使う。主系列で最後に解決した Gate が approve の場合だけ、その Gate 自身の証明（対象木・policyDigest 一致）を先頭に、requiredChecks の宣言順で重複を除き、各検査の一致する最新 pass を 1 件ずつ選ぶ。照合するのは checkId・checkSpecDigest・toolchainDigest・depsDigest・treeSha。不足時は外を呼ばず blocked。最後が pushback・amend・reject なら、予算切れの onExhausted が ship でも前段の承認を使えない（監査 N2）。
- claim 後も Resume 時も、呼び出し直前に catchUp し、running、最新の木と証跡、ensureFence を順に照合する。既に取り消されていれば内部の Refused で再投影し、終端を返す。lease を失えば中断する。
- `Shipper.ship` へ runId・node・scope・state・treeSha・baseTreeSha・attestations・policyDigest・env（baseTreeSha・toolchainDigest・depsDigest）を渡す。戻り値は port（shipped / conflict）と任意の branch・commitSha・prUrl・prNumber・attestationsDigest・queued。ship.completed.data に保存し、node.completed には port のみを同一トランザクションで書く。
- 最終読取の後から外部実行中までの取り消しは GitHub と原子的にできない。取り消しが先にログを閉じたら完了追記は拒否され、再投影後の cancelled を維持する。外の PR は残り得る。終端の Run から再出荷や自動取り消しはせず、ブランチと刻印から照合する。未終端で完了記録前に落ちた場合のみ同じ claim から再試行する。
- Wave 2 は `fcktory/<runId>` をキーに既存 PR（終了済みも含む）を検索し、競合・応答喪失時にも再照合する。異なる木や base を上書きせず conflict。検索と作成の間の競合にもリモート側の重複抑止が要る。effect/crypto で証跡のダイジェストを計算し、Fcktory-Run・Fcktory-Attestations と refs/notes/fcktory に刻印する。結合木の保証は Merge Queue / Strict Branch Protection が担う。

## 4. 再開拒否（M2 §18 N3）

`RunRefused.reason` は説明用。任意の code は lease_held・invalid_spec・toolchain_mismatch・not_found・mode_mismatch・policy_mismatch・exists。CLI が取得を待つのは lease_held のみ。取得後に lease を失った場合は code を付けず停止する。

## 5. 模型と検証（M2 §4 の続き）

`pnpm models` は設計時に実行する。既存の 3 者書き込み模型に `models/m3-gate-ship.tla.ts` を追加。1 Run、最大 3 周、木 A/B、必須検査 1 個、レビューと差し戻し判断、PR キー 1 個に縮約した。無変更の次周と木の変更をともに許す。3 周目の差し戻しでは予算切れの辺から ship に達する。直前のレビューで承認済みでも最終回答が差し戻しなら dispatch できない。承認対象なしは成果物だけの承認を含む。古い木は HTTP より緩く受け入れ、出荷時の照合も単独で検証する。dispatch は最終読取の境界。外部反映前後のクラッシュで claim に戻り、同じキーの upsert を再試行する。

全規則で既存 468 状態、M3 285 状態を通過。各規則を単独で外したときの反例は次のとおり（数値は反例の状態数）。

| M3 の規則 | 破れる性質 | 状態数 |
| --- | --- | ---: |
| finalGate | finalDecisionRespected | 12 |
| matchGate | currentCard | 9 |
| expireApproval | noCarryOver | 4 |
| matchSource | sourceMatches | 6 |
| requireApproval | hasApproval | 6 |
| requireProof | checkedTree | 6 |
| recheckCancel | noLateDispatch | 6 |
| upsertPR | singlePR | 9 |
| terminalGuard | cancellationFinal | 8 |

有限の安全性検査であり、実 GitHub が冪等なことや処理の進行は保証しない。特に upsert はリモートで重複を吸収できるという仮定。Wave 2 の実機試験で検証する。

変更前の RED（1933c19）では gates が undefined、Claude の入力からコメントが欠落、古い ID / 木への回答が 500 / 200、取り消し後に Shipper が呼ばれ、構造化結果が port の SchemaError になった。pin と lease_held も未実装。protectedPaths のダイジェスト反映は既存処理で通った。simulate の 212 イベントは gate.opened 3 件の sourceTreeSha を別に検査すると、残りのダイジェストは M2 と同一。

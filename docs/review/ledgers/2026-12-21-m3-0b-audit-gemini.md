# M3-0b 独立監査 1 往復目（Gemini、2026-12-21）

監査 76528824、対象 4a2adfe。main d25d9e0 に rebase した 93f6e68 で再現する。行は監査時。親 8f5319b1 の仕分けで N2 も安全として扱う。

## 受領した指摘と修正方針

| ID | 重要度・区分 | 箇所 | 主張と対応 |
| --- | --- | --- | --- |
| B1 | Blocking・安全／原稿 | src/tree/store.ts:262–276 | Pin 再試行で同じ木への symref を追って成功する。直接 ref か確認する。 |
| B2 | Blocking・安全 | src/store/events.ts:175–185,255–261、src/reducer/reduce-run.ts:334–338 | 直接 append が別の承認木を受理し表と投影がずれる。書込トランザクションで拒否する。 |
| B3 | Blocking・安全／原稿 | src/sandbox/claude/prompt.ts:90–98、src/stream/api.ts:58 | Gate コメントの入力とプロンプトが無制限。UTF-8 バイト上限を設ける。 |
| B4 | Blocking・安全 | src/reducer/reduce-run.ts:303–365、src/engine/attest.ts:18–55、src/stream/server.ts:105–206、src/sandbox/claude/prompt.ts:90–98 | 投影・証跡配列・成果物承認・コメント再送と古い回答・プロンプトの oracle が不足。履歴と独立モデルを拡張する。 |
| N1 | Non-Blocking・原稿 | src/engine/drive.ts:658–689 | claim 後の取り消しで prepare が走る。直前に最新ログと lease を見る。 |
| N2 | Non-Blocking → 安全／原稿 | src/engine/attest.ts:24–31 | 最終 Gate 差し戻しでも予算切れ辺から前段の承認で出荷される。最後の本編 Gate 自身の approve を要する。 |
| N3 | Non-Blocking・原稿 | src/cli/run.ts:132–196、src/cli/run-spec.ts:314 | 不正な Git 用 Run ID が副作用後に拒否される。spec 読取直後に拒否する。 |
| N4 | Non-Blocking・細部／仮説 | src/tree/store.ts:262–276、src/cli/run-spec.ts:111、test/engine/m3-contract.test.ts:150–214 | 元の Git エラー消失、空木・拡張子・整数境界、不正な保護パス、再開時の取消・lease 喪失と低リスク判定を検査する。APFS の大小文字衝突は別記する。 |

## 再現と処分

変更前に回帰テストを実行し、oracle が出した再現コマンドでも失敗を確認した。既存動作を固定した項目は RED と区別した。

| ID | 処分 | 変更前の観測 → 修正と検証 |
| --- | --- | --- |
| B1 | fixed-now | 実 Git で同じ木への symref が成功。再試行時に for-each-ref で ref 名・空の symref 欄・木を全照合する。同じ直接 ref のみ再試行成功。別の木、間接参照、切れた参照は失敗。 |
| B2 | fixed-now | 別の木への承認を append すると attestations に seq 4 が残った。validateDraft 内で両方の木があり不一致なら InvalidRunTransition（既存 HTTP 写像は 409）。投影と表とログが変わらず、同じ Gate に正しく回答できる。 |
| B3 | fixed-now | 65,537 バイトが HTTP 200、同じキーで 65,536 バイトが 409、長文末尾 END までプロンプトに残った。UTF-8 の上限で 400 → 200。全 Gate 合計で最新から見出し・囲みごと 16 KiB 以下。多バイトとバッククォートを検査。 |
| B4 | fixed-now | reducer の追加履歴 4 件で独立モデルとの不一致を再現し、5 欄・コメント・承認木・不一致破棄をモデル化。出荷 oracle の最終拒否 3 件は N2 で修正。証跡の宣言順・重複除去・最新一致、成果物のみの 200 → blocked、同じキーのコメント変更 409、StaleCard・StaleScope は元から通る動作を固定。プロンプトの RED は B3 と共通。 |
| N1 | fixed-now | claim 後の取消でも prepare が 1 回。直前の再読取と running 判定、既存の fence 確認で 0 回。 |
| N2 | fixed-now | doctor 診断 0 の review → final → 予算切れ ship で pushback / amend がともに shipped。最後の本編解決 Gate 自身に approve を要求し、外部呼び出し 0 回、blocked。M3 §3 と M2 §3-7 の契約改訂に従い前段承認を許した decide の期待を訂正。旧 gate-variants の confirm 単独では blocked を再現し、成功経路には明示の最終承認を追加、confirm 単独は拒否例に追加。模型は 285 状態で通過、finalGate を外すと 12 状態で違反。 |
| N3 | fixed-now | 不正 ID でも broker ディレクトリで失敗。spec 読み取り後すぐに Gate / ship の ID を検査し、状態を作る前に UserError。 |
| N4 | fixed-now | lock 失敗で show-ref のエラーになり、不正パスは後段の CLI 検査まで通過。元の update-ref エラーを保持し、空・絶対・逆斜線・親成分を spec で拒否。空木、.LOCK、整数上限、Resume(shipping) の取消と lease 喪失、空の protectedHits で tier0 は既存動作を固定。 |

**N4 の APFS 仮説のみ confirmed-open**。大小文字を区別しない APFS の loose ref では、大小文字だけ違う Run ID が同じ Pin を指し、別 Run の作成が失敗する可能性がある。未検証。既存 ID と出荷ブランチの互換性に関わるためこの単位では正規化しない。Wave 2/3 の Pin・出荷担当が該当ボリュームで異なる木と同じ seq の 2 Run を試し、再現時に小文字への制限または一意な符号化を判断する。

## 中核ミューテーション結果（`427b5ab` → 本コミット）

`427b5ab`（`main` `cdc940a` へ rebase 後は `a11f9e6`）の本番コード（`src/**`）は監査 2 往復目 `APPROVED` 済みのため 1 行も変更せず、M3-0b で変更した安全の中核 8 ファイルの残存 13 件についてテスト追加と等価確認を行った。

- **初回から Survived 0（追加対応なし）**：`src/engine/attest.ts`（30/30）・`src/engine/plan.ts`（7/7）・`src/tree/git-args.ts`（74/74）
- **テスト追加で Killed（11 件、`mutator --runner vitest --shared-cache --reporter agent --only` で全件 Killed を確認）**：

| key | 箇所 | 変異 | 追加テスト | 結果 |
| --- | --- | --- | --- | --- |
| `10q86mq83t7` | `src/tree/store.ts:253` | `^` アンカー除去 | `test/tree/store.test.ts`（前置付き `foo/refs/fcktory/pins/run1/1` を `BadRef` 拒否） | Killed |
| `z51sj4ccgq` | `src/tree/store.ts:255` | `"invalid pin ref"` → `""` | `test/tree/store.test.ts`（`BadRef` の `message === "invalid pin ref"`） | Killed |
| `1mj0bwu6m83` | `src/tree/store.ts:259` | `treeSha === EMPTY_TREE` → `false` | `test/tree/store.test.ts`（新規 bare repo で `EMPTY_TREE` を pin 後に `git fsck --strict` 通過） | Killed |
| `nfhwhktkxs` | `src/tree/store.ts:259` | `treeSha === EMPTY_TREE` → `!==` | `test/tree/store.test.ts`（同上、`EMPTY_TREE` 時に `mktree` 欠落で `git fsck --strict` が失敗） | Killed |
| `14uh4clqj3v` | `src/tree/store.ts:261` | `"pin target is not a tree"` → `""` | `test/tree/store.test.ts`（blob 対象 `pin` で `BadTree` と `message === "pin target is not a tree"`） | Killed |
| `1cqsdiy4828` | `src/store/events.ts:203` | `"GateResolved"` → `""` | `test/store/store.test.ts`（B2 で `InvalidRunTransition.event === "GateResolved"`） | Killed |
| `cjfl9ayzlr` | `src/sandbox/claude/prompt.ts:98` | `"json"` → `""` | `test/sandbox/claude/prompt.test.ts`（Human Gate 節が ```` ```json ```` フェンスで始まること） | Killed |
| `s80hzltm37` | `src/reducer/reduce-run.ts:314` | `event.data.sourceTreeSha === undefined` → `false` | `test/reducer/reduce-run.test.ts`（旧ログの `sourceTreeSha` 省略 `gate.opened` で `Object.hasOwn(gate, "sourceTreeSha") === false`） | Killed |
| `s72sxp2nis` | `src/engine/start.ts:64` | `some` → `every` | `test/engine/m3-contract.test.ts`（AI + Gate 混在グラフで `invalidRefRunId` と `startRun(mode: "live")` が不正 ID を拒否） | Killed |
| `254brogu58p` | `src/engine/start.ts:153` | `own.mode === "live"` → `true` | `test/engine/m3-contract.test.ts`（`mode: "simulate"` で Gate 含むグラフでも D15 範囲内 `bad..name` を受理） | Killed |
| `tgkug6k5ta` | `src/engine/start.ts:156` | `` `invalid run id for Git refs '${own.runId}'` `` → `` `` `` | `test/engine/m3-contract.test.ts`（`RunRefused.reason` が `"invalid run id for Git refs 'bad..name'"`） | Killed |

- **等価ミュータント（2 件）**：
  - `1z3j270ha5g`（`src/tree/store.ts:259` `treeSha === EMPTY_TREE` → `true`）：空入力 `git mktree` は冪等な空木作成のみで非空木の pin 結果・`git fsck` に影響しない等価。なお `src/tree/store.ts:259` の 3 変異は実測で `1z3j270ha5g` が `-> true`（等価）、`1mj0bwu6m83` が `-> false`、`nfhwhktkxs` が `-> !==`（いずれも上記 `git fsck --strict` テストで Killed）であった。
  - `1twqch7j1jy`（`src/engine/start.ts:170` `own.instructions === undefined` → `false`）：M2 締め台帳（`docs/review/ledgers/nightly-mutation.md`）の `255cdjovzzo` と同一、`JSON.stringify` で `undefined` プロパティが省略され永続化結果が同一の等価。
- **既存 M2 台帳記録済み分（変化なし）**：
  - `src/tree/store.ts` の既存 23 Survived / 4 NoCoverage（`docs/review/ledgers/nightly-mutation.md`・`2026-12-20-m2-iso-audit-gemini.md` と同一）
  - `src/engine/start.ts` の既存 `2fjuj5gsrko`（`nightly-mutation.md` と同一）

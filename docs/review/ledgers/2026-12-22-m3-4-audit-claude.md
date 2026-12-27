# M3-4 独立監査 1 往復目（2026-12-22）

Claude Opus 5.6 Low、監査スレッド `7141af42`。対象は `0afabf6`。行番号は修正前。

## 受領した指摘と仕分け

| ID | 重要度・区分 | 箇所 | 指摘と修正方針 |
| --- | --- | --- | --- |
| B1 | Blocking・安全 | src/ship/github-api.ts:288–330,486 | 照合後の head 差し替えを防ぐため投入時に expectedHeadOid を必須化。既にキューにある場合も PR と head・base を再照合する。 |
| B2 | Blocking・安全 | src/ship/shipper.ts:412 以降 | 同じ木に戻した未レビュー履歴や main 書き換え後の古い親を許す。回収経路すべてで取得済み base の first-parent 1000 件以内に唯一の親を要求する。 |
| N1 | Non-Blocking・原稿で再現 | src/ship/shipper.ts:103,535、src/cli/run-spec.ts:341 | 別ホスト・別リポへのトークン送信を防ぐ。spec 読取と出荷前の両方で API ホストと owner/repo を照合する。 |
| N2 | Non-Blocking・原稿で再現 | src/cli/live.ts:643、src/cli/run.ts:259 | 記録直後のクラッシュで再開始不能。Run 未作成時だけ残存記録を置換し、中断・欠陥も含めて後始末する。 |
| N3 | Non-Blocking・Git 単体 | src/tree/git-args.ts:40 | fetch の自動回収で古い未 Pin オブジェクトが消え得る。全呼び出しで自動 GC と maintenance を止める。 |
| N4 | Non-Blocking・安全のテスト | test/ship/shipper.test.ts:522 以降 | branch 新規限定、notes 非強制、author/committer、親の木、複数 PR、作成応答 head/base、未承認時の Git と不正 URL 時の拒否理由・API 回数を観測する。 |
| N5 | Non-Blocking・テスト安定性 | test/ship/shipper.test.ts:1631,1853 | 他プロセスの askpass とストア宣言がテストを壊す。専用一時領域で隔離する。 |

## 再現と修正

修正前の実装に対し、実 Git のローカル bare リポジトリ、ループバックの模擬 GitHub API、SQLite を使用した。実 GitHub への送信はない。出荷・Git 引数テストは **12 failed / 40 passed**。N4 は既存の防御が正しいため、別コピーで防御を外したときの失敗と区別した。N5 は専用の一時領域に同居プロセスを模擬した。

| ID | 判定 | RED の観測 | 修正と GREEN の観測 |
| --- | --- | --- | --- |
| B1 | fixed-now | GraphQL 直前に head を変更しても投入数 1。投入済みの場合、head・base・PR を変えても shipped、変えなくても最後の通信は POST のまま。 | GitObjectID! の expectedHeadOid に検証済み SHA を渡す。差し替えは投入数 0。投入済み応答は再 GET し、同一リポジトリ・ブランチで一意の同一 PR（番号・node ID）の head・base を照合。不一致・消失は conflict、一致した open は queued、マージ済みは再投入せず成功。エラー混在や不正な JSON も成功にしない。 |
| B2 | fixed-now | 未レビュー変更の revert、同一木の別ルートへの main 書き換え、マージの第 2 親経由でしか届かない混入履歴の 3 件が shipped。 | 全回収経路から検証関数に取得済み base SHA を渡す。親の木と独立に rev-list --first-parent --max-count=1000 の行全体で親 SHA を照合。3 件と push 競合時の混入は conflict。正当な既マージ PR、同じ木のまま main が進んだ場合も成功。 |
| N1 | fixed-now | 別ホストで token 発行処理まで到達（通信前に fetch で遮断）。spec も別ホストを受理。 | 両入口から同じ検証を呼ぶ。生の HTTPS URL を正規ホスト・owner/repo と厳密一致で比較し .git の有無のみ許可。GitHub.com と GHES（ポート含む）、別 owner・別 repo・末尾 /・正規化で消えるパス、明示ローカル許可の範囲を検査。拒否時の API 呼び出し 0。 |
| N2 | fixed-now | Run のない同一 ID の 2 回目が EEXIST。 | スナップショット取得後に SQLite の書き込み権を確保し、Run の不在確認から一時ファイルの rename と startRun まで直列化。既存 Run は拒否。onExit で失敗・中断・defect・Run 未作成の正常終了の記録を削除。残存ファイルからの再開始、作成後の変更拒否と元の記録保持を確認。既存の再開テストも本番と同じ記録→Run 作成順に合わせた。 |
| N3 | fixed-now | 共通 argv の厳密比較で -c の 2 組が欠落。 | gc.auto=0 と maintenance.auto=false を gitCommand に固定。既存の環境・他の引数を含めて一致。古いオブジェクトの経時消失を Run 全体で再現したものではない。 |
| N4 | fixed-now | 未修正の防御で 8 件成功。別コピーで branch・既存 notes の push に --force を指定し、識別情報・親の木・複数 PR・作成応答の照合を省くと 8/8 件失敗。 | fetch 後に実リモートを進める。fast-forward 可能な競合 branch の SHA が残り、競合 notes を直接の親として全ノートを保持。生 commit の 1 項目だけ変更し note を複製、親の木だけの異常では親を main 上に置いた。複数 PR、POST の head/base の各不一致は conflict。テスト 5 はローカル・リモート全 ref、7 は拒否理由と各回の API 0 件も固定。 |
| N5 | fixed-now | 共有 TMPDIR に別の askpass を生成すると 7 が残骸と誤認。別の生存 PID のストア宣言で 8 が対象外の理由で拒否。2/2 件失敗。 | モジュール読込前に専用ルートを作り fck-stores を分離。各テスト中の tmpdir はその fixture に限定。干渉条件のある一時領域で 7・8 を含む 11/11 件成功。 |

受領 7 件、fixed-now 7 件。法則の変更なし。監査の再現例を基に、同一の木に戻る履歴と、親の木だけが違う履歴を別々に検査した。

## 品質ゲート（Node 26.15.1）

- 初回 `node scripts/verify.ts fast` は 6/6 PASS（4480 件）。続いて競合回収、PR の同一性、API 応答と URL の負例を追加した。
- `FCK_SANDBOX_IT=mac npx vitest run test/cli/m3-acceptance.it.test.ts` は 4/4 PASS。
- `node scripts/verify.ts diff --base 0afabf6` は 1 回実行（1 分負荷 11.12、他 mutator なし）。ゲート 4 で 4489 件中 1 件失敗し、ゲート 6 は起動せず。レポート退避用に TMPDIR を /tmp 配下（wheel グループ）に変えたため、`test/tree/store.test.ts:279` で setgid が残らず 0o2070 に対し 0o070。ゲート 4 と同じコマンドおよび同テスト単独で再現し、標準 TMPDIR（staff）では成功。テスト本体と権限は変更していない。
- diff コマンドは繰り返さず、未実行だったゲート 6 を標準環境で 1 回実行（1 分負荷 11.26、他 mutator なし）。`scripts/verify.ts` の引数と同じく `mutator --runner vitest --since 0afabf6dab1e0e7f2be145d50f5cf5344f461220 --include-test-changes --scope scope --shared-cache -j 4 --include src/ship/github-api.ts --include src/ship/shipper.ts --include src/tree/git-args.ts --fail-on-survived --reporter agent`。CLI の 3 ファイルは中核対象外。
- ゲート 6 の agent レポートは **Killed 677 / Timeout 2 / Survived 403 / NoCoverage 138 / CompileError 868**。全 2088 件の選択理由は changedTest。未検出・未到達は計 541 件で、ゲートの合格条件を満たさない。Git 共通引数は残件 0 件（gc.auto と maintenance.auto の削除を両方検出）。初回レポートと修正後の通常テストの結果は分けて扱う。
- 変更行と重なる 7 件は下表。残り 534 件は末尾に記録した。親スレッド 8f5319b1 の指示により、12:46 JST の 1 分負荷 24.35 で待機を打ち切った。AGENTS.md #5 の 30 分上限を適用し、`--only` は未実行。追加テストによる検出はミューテーションで再確認していない。
- 追試用の通常テストは 18/18 PASS（GraphQL 成功・失敗、伏せ字、URL 異常、親の追加・件名だけの変更・note 欠落、回収競合、複数 PR、作成応答）。N2 は単独呼び出しで WriteSql がないと失敗する退行も再現し、単独時には DB を開き、CLI では開始トランザクションを使うように修正。単独呼び出し・終了時の掃除・再開の 3/3 PASS、修正後の Mac 受け入れも 4/4 PASS。

### 変更行に残った 7 件

行番号は修正後のソース。いずれも初回は Survived。テストの行番号は `test/ship/` 以下。

| ソース | key | 変異と確認状況 |
| --- | --- | --- |
| github-api.ts:331 | `1tvkj6j53om` | 既投入を表す内部値「already」を空文字にする。呼び出し側は「queued」だけを即時成功とし、どちらも再照合するので現状は等価。shipper.test.ts:489 で再 GET と一致・不一致を検証。 |
| github-api.ts:490 | `hrkle2km2o` | 新規投入成功時の即時 return を削ると不要な再 GET が発生。github-api.test.ts:28 で REST と GraphQL の 2 回だけで成功することを追加確認。 |
| github-api.ts:520 | `3wtixjyz4k` | 再照合の競合理由を空にする。github-api.test.ts:59 で理由に enqueue を含み、番号と URL を保持することを追加確認。 |
| shipper.ts:145 | `20gr6zlu586` | 不正な API URL の理由を空にする。github-api.test.ts:165 で apiBaseUrl を明示した拒否を追加確認。 |
| shipper.ts:151 | `1wi53togzgh` | 宛先不一致の理由を空にする。github-api.test.ts:144 で owner/repo に言及することを追加確認。 |
| shipper.ts:162 | `o4iw5g4sl1` | file URL の pathname の先頭判定を空文字にする。URL パーサーを通ったホストなしの file URL では pathname が必ず / で始まるため等価。github-api.test.ts:144,165 で非ローカル拒否と明示許可を確認。 |
| shipper.ts:1007 | `25hsdv31r55` | notes 再取得値と初回値の選択を論理和から論理積にする。shipper.test.ts:592 で open → merged の途中の再取得時だけ正当な note が見える履歴を追加し、回収成功とブランチ非再作成を確認。 |

最終 `node scripts/verify.ts fast` は標準環境で **全 6 ゲート PASS、4498 テスト成功**。この結果にミューテーションは含まれない。

<details>
<summary>変更行以外の残件（行番号と key）</summary>

変更テストから選択された既存部分。未到達は異常応答・OS 依存の失敗など該当経路を通らず、未検出は入力の境界・副作用・エラー文言などをテストが区別できなかったもの。今回の 7 件に関係する安全判定を優先し、残りは 30 分枠のため未解消。既存部分も一律に等価とは判定していない。

#### `src/ship/github-api.ts`

| 対象 | 状態 | 件数 | 行番号と key |
| --- | --- | ---: | --- |
| 入力・ブランチ名・エラー変換 | 未検出 | 39 | `15:qecjsybery` `15:dzv38wakq9` `15:1afr2jsjjoc` `15:1tgmnrheou` `15:1xui8mtg0u0` `25:19934l88jv6` `111:1dmkk46iz8p` `111:1xxamiqd70v` `111:7c1sayqyxp` `111:8jjhvey9zy` `111:204gvyc0uht` `111:1dd86bchbs7` `111:2bmbdefieeq` `111:1y2o8tuq0u1` `111:dzchon9zy1` `111:q3hwe08sfl` `111:1mrh8o6cs22` `112:qpv9wrsm2b` `114:1escpd5u9lc` `115:i3eq9u78h1` `116:130bei41w5d` `117:t0ox9wbtyn` `117:21aqa7syhtf` `119:a95dsvqslj` `120:2be9dz8pp9n` `129:26psflews6a` `128:1jbbso9pbvp` `129:1r8yz1v0daj` `129:2bxi41rnpa1` `129:1zm859jotqw` `129:1q7zhw3ekmt` `129:hevymdvqyg` `129:2405lzdb0j5` `129:agfw5vjfua` `129:1qt8mnug0h9` `129:mzh61mkm8c` `129:18pzlo92kg` `129:ttutqu0m74` `133:2az52c57oxz` |
| 入力・ブランチ名・エラー変換 | 未到達 | 4 | `100:z7db7l1h2v` `100:1j00fbl0zjx` `101:l20iw9c1eb` `102:1izo7vo5c1o` |
| PR 応答の解釈と既存 PR の判定 | 未検出 | 13 | `149:24yhcl41x4` `151:j903ivid2f` `153:2egmahduiml` `155:axbdzg0wxi` `178:27qelu30z45` `178:27vnt636l5i` `182:1epn5kxc5h0` `209:1wkmpzgfuro` `214:b0mho15ppy` `221:19g4xwkc0me` `229:q7o72uytax` `235:t5qmfajgh2` `238:1yjm4waq3xs` |
| PR 応答の解釈と既存 PR の判定 | 未到達 | 5 | `168:1xjh4yzlv7q` `168:105cozcm8x0` `169:146nr7q0ewi` `169:1mxp8d4htgx` `170:2fjf606lej` |
| REST 一覧とヘッダ | 未検出 | 16 | `244:1xohe0p94mp` `246:125fe5mdr5w` `247:1kv399rs31f` `248:1rr4836dcek` `249:1l1dw0uai0p` `249:17wp2h5ux20` `259:14vn3sukskj` `259:1gmte5yeu3l` `259:1z07vql2ij6` `259:1r9asnwx30z` `260:1yqgd3h6vcf` `262:1phk2p217yn` `262:dpms16kgry` `262:1f9c0z7kx65` `262:jpf1beatd` `262:98x1rb5rmy` |
| REST 一覧とヘッダ | 未到達 | 8 | `262:1c0jopx7cwf` `265:i9lb447uth` `265:pgkmbzu20r` `265:1lsz2wvf0wy` `271:fqyct06s8n` `272:1u4qrtoyrgq` `275:1o8hpq2w9lp` `281:7n57uy0s7a` |
| GraphQL 送受信とエラー | 未検出 | 22 | `304:83cbj3qlaa` `309:1jgr2sowzl4` `309:9fwd8vgxik` `309:191ed0ros4u` `309:235r25w71jk` `310:14bowqrika4` `312:iq5dozzh5v` `312:92dpww3mu1` `312:1ydlaljq4yt` `312:ymiuh5i5pn` `312:19eqgmrye2r` `321:1ymhmgsx4z0` `322:1e4mrt7x5uq` `325:2e2c1orr5ul` `327:1xxc1kcn0l7` `327:1y0a4lptt6u` `329:d02je6rn0u` `329:1ds1t1mhf94` `334:1s6apx99hg` `334:1ypcs1dv5mu` `334:ypkm1a417` `342:f4sq83e31c` |
| GraphQL 送受信とエラー | 未到達 | 4 | `312:zg8i6r6hjx` `315:29o8q50m7um` `315:1vtww530vfi` `315:qk8teht06m` |
| ブランチ消失時の PR 検索 | 未検出 | 17 | `357:1jmmodwr4mw` `357:82c9pdmhv3` `360:rrzr1m9vny` `363:5c0tti204e` `363:e1iq0qtil6` `363:19g6njxlv5s` `366:19vqst0g42e` `366:svz7afw1kp` `366:13ubq38c88l` `374:2ahpnsc1c2g` `380:ggrg2jr58o` `384:rsz24ltg8r` `393:1qp77st6egi` `393:1as7dwvg0rg` `393:135jnucg60f` `393:28hnrivxd3l` `401:2fj4bo786fy` |
| ブランチ消失時の PR 検索 | 未到達 | 11 | `357:nvs5i3r6al` `358:1f82vekyao6` `360:253vlccj432` `361:kxspktql5v` `363:25liwu25w0g` `364:4yc6vr7bd2` `366:1rqntcwhivq` `367:2b2w5fg5zoq` `384:a56s464tlc` `387:2b63dk0y3ig` `411:48tdoe59oc` |
| PR の検証と返却項目 | 未検出 | 18 | `429:mc2r3gy8v1` `429:tvequouupm` `432:pk89a38h1p` `435:4t9jmqehj0` `435:1og32glev8r` `435:2aw09fg2s7d` `438:22d3pk0gy6v` `441:a5op2s62bo` `441:93n880wvbk` `441:1f053j044xb` `452:1qrqbp9tk1i` `452:18bqfkhw2v6` `463:1k7fx01glyy` `463:1yv6u5judqt` `463:v10h9q7t41` `464:su3heh2i0m` `464:2f7k3k8u4b5` `464:6dhvk0k0h9` |
| PR の検証と返却項目 | 未到達 | 16 | `429:1sh7afvsp8n` `430:15ztsgbk5d0` `432:1ijatqkor7u` `433:finnapqvgz` `435:s71xybuwyx` `436:1kzajkx45je` `438:upy19uw9cp` `439:1k2y630l9e7` `441:20uet2j6exk` `442:cg1ix0k1bl` `449:1ux994nh6eb` `453:1zgl94bcrv8` `453:1i8elwftna9` `453:1g9jj87ql78` `467:177mgy2rka6` `474:tw00lvcleq` |
| PR 作成・422 の回収 | 未検出 | 26 | `547:8zryr9qw9g` `548:1b6x0aqg4zs` `549:173cun4g1y1` `550:ey0t7jpb3x` `551:92wmsq1l0t` `552:dnjbd12hzf` `553:2cb7ixg16i` `554:1qj4n20s5a0` `558:4afz69t7i2` `560:109a8k59535` `560:2a5gg0ndm73` `565:1qr6luw6fjb` `565:12fxaa6xtwh` `565:1s8tfymqtwr` `565:nuv9avru9v` `566:2g0hbyaddr8` `582:o5m5rg5vls` `582:uctqkr7lfk` `582:vus2d085sv` `585:1or6bwwyiqf` `585:1ovt62b8cyd` `585:1ak2hgw3mmd` `585:k1t9em3i0w` `585:m6afo4usjj` `585:zbwqin8xsk` `604:wix6bpkxoo` |
| PR 作成・422 の回収 | 未到達 | 7 | `585:1nyy3gjmtoo` `588:28nlhr4x24k` `588:12iah89e0wj` `588:2ale1acsldq` `594:1fpbtfe597p` `595:17uricdbq4e` `599:1w0xs3sne2` |

#### `src/ship/shipper.ts`

| 対象 | 状態 | 件数 | 行番号と key |
| --- | --- | ---: | --- |
| 識別情報と改行 | 未検出 | 41 | `34:bgu85e15t1` `34:144zzweq67c` `35:yh1gy6dsi0` `35:20ka6w5q3ow` `35:1p74fqkkf6a` `36:1te3n6mmffq` `36:dtrmjtfm9p` `36:1t876y5mbpx` `37:iuhhkit48h` `37:8xewzvm68l` `73:1jllip5hy3c` `73:rgyclcxfqh` `73:zl9x9k5cil` `77:1anlyhx7uhp` `77:t2xc5t4iec` `77:1j3whjv5jg2` `77:4tt5huwahi` `77:1x77k2ht0h5` `77:wiukkskckn` `77:8pd9s8jpwg` `77:bv976y886l` `77:hge6d9welm` `77:1fkykexzfm3` `77:o9dx1pawsr` `77:zf0gwfdwjv` `77:14ozqvt32z0` `78:2eps1s8twf6` `78:7zzvrlsxow` `84:6ryxze2ced` `90:zhql4o90o2` `95:3a4b7awjwu` `95:1xf2ol6w66y` `95:qpw3qyx2t5` `95:20nu6tyjcbu` `95:14q2vy7xk6e` `95:plpmirve5t` `95:1hjoc3fyg1t` `96:1sq5kkqt5kl` `96:8fyhjezlyc` `96:1d0q9d65w8d` `96:mmhp5cqvvu` |
| 識別情報と改行 | 未到達 | 5 | `91:4rn1o5401z` `91:1zm4h909ccy` `91:djmdz07uyz` `91:2efu7acxcj4` `91:1ylz60769l2` |
| URL の構文と認証情報 | 未検出 | 28 | `115:b1g2e179tt` `115:wazmaf8s22` `115:18w0yjhv0ht` `115:m539n1q3a2` `115:c53eby7wvo` `115:2d0i65mvalw` `116:191ud9kup04` `118:15xa6oltak2` `119:1h9mgcgm79p` `122:e9afcpyz1c` `125:1dlg5mlfrzq` `125:1a3zp0wucbd` `125:72kjrb04qn` `136:293iat8kgwv` `136:28249j72dwv` `136:2e7ruwuprzg` `136:ypg6f5dfpe` `136:1991k73e7oq` `136:1fg38c4uav0` `136:184sv3gej1g` `137:1c00rc2x5kz` `138:vpjcu47d2s` `139:1ls267aea0t` `140:2sybmvlmc6` `141:dzsk5pvlsx` `158:o27qhu3gif` `161:a88n8ojevp` `167:wkbhwnvv4i` |
| URL の構文と認証情報 | 未到達 | 4 | `126:7q9uguqe56` `127:1pu906dpdby` `133:1ao9ay8zos8` `170:cx07716kls` |
| Git 起動・認証の後始末 | 未検出 | 17 | `198:pnhi8l7lff` `206:7b0883csam` `208:1aesjd05ssm` `209:1mta2bjk5qm` `212:1jvlam4bytf` `212:10tb8m8pr01` `213:1hdfujqj0ba` `230:mu66kgbz16` `231:19zy996gwc3` `234:ac6udye289` `235:1u9mt4mh1m8` `239:ljapk4j3ef` `241:f40hnkgzs8` `248:1sqwyqgtw3z` `257:1crlyyj6vsx` `257:f8wu8k7013` `261:1gy2o13bldl` |
| Git 起動・認証の後始末 | 未到達 | 4 | `207:202oaqaqzgh` `209:2a1vomi0mbt` `214:28v37dwn56w` `252:rbmofj1bj5` |
| notes のパスとツリー構築 | 未検出 | 22 | `273:221umu7u4v1` `275:ft8or0cme9` `283:fzktonl2m` `283:10tf22q97up` `283:2a5d62dj5ey` `289:1hjvcycuzdy` `289:1i6625wxmub` `290:5gb9zo9gqj` `293:1afsnpz85kh` `300:s2vpa3sbfq` `300:1edqeoy6wo` `302:13xj2iplfta` `302:eki985w8my` `308:atxsql5xlj` `308:g4wd8mersz` `309:18ww7wy6oon` `310:2cju41z8g75` `312:2ez5o16jc4k` `312:c9lamvl1tm` `312:23bk8wodx26` `343:13w2tekamog` `352:63fo9lwpm6` |
| notes のパスとツリー構築 | 未到達 | 12 | `283:2f5gvdvb2j4` `283:13zzyvcnbvl` `283:of2scevwz4` `311:1ui9bm63yud` `311:c8httwvi5l` `311:1c8b8gs7x8j` `311:1b11uvkgbft` `331:232ejxk9lsm` `333:1157vqnf4xh` `343:1kroml7i269` `344:1o7ilwhbd8v` `352:ik7515mh1p` |
| 生コミットとノートの読取 | 未検出 | 30 | `367:1cxr2gcs001` `370:232bf5zbimb` `370:btop4mif3a` `370:2b9x9gw4gmy` `375:29eb4pua9ag` `375:1k363t1cnk0` `382:1c9ecuovj21` `387:4bzh4a8wu9` `389:t1rgm1yixm` `389:2bve39nih2d` `390:usieysgjx1` `392:2315kvb3575` `410:1ht66qrnwpc` `410:1s5vtdx18zn` `412:mznj4vjkue` `415:b9koii3bct` `416:kf5484hcwy` `416:8pt87fasir` `416:1vx3mynivbj` `416:y9mec4jqr2` `416:19ug346lz90` `416:msbmgox8lc` `416:1ki876ec9ia` `418:1e1f5g18vnz` `418:1kjhts1dvgw` `418:14cyl0m2su3` `418:nt7owjypf` `420:1vxresyo28q` `420:1tfh0ngdcn6` `420:ym9rfjmcmh` |
| 生コミットとノートの読取 | 未到達 | 1 | `421:8p067nx4tw` |
| 刻印の照合 | 未検出 | 7 | `445:1kjfhj1qfzo` `450:td9ju873r4` `461:2c68kdavq0w` `462:1v5jwpkrdg4` `463:8se6mb2tvh` `467:2edctnhulbj` `482:pnm57g0z7o` |
| 刻印の照合 | 未到達 | 2 | `445:1sd68nlewa1` `459:w0m2tnstwx` |
| 出荷設定とトークン取得 | 未検出 | 30 | `495:i4rzs54aj0` `507:10po4e5mju4` `520:2zqxdmei9b` `527:awe0x1o0un` `527:1sezpy8ykho` `528:1qzvax3z2ae` `535:z40yvby14o` `539:2dmn0blo0pk` `539:oe2rntqjhn` `539:196fqa0xltu` `539:61eokwkzo6` `540:1qngm1xe50f` `540:1d28evhv2h5` `541:1vui37x64ma` `541:2cgmk76mjni` `550:21swgry77m9` `556:61kkbgmwhd` `591:3rzcp6ndto` `593:2dvoesvqagm` `600:h8v5g6kgiv` `600:2drwhb8wpfl` `600:wf2h4gd7dq` `600:sm4nbd9qjq` `611:1ey4269nbq5` `620:2dbx4ygr809` `625:4shp67mqqh` `631:1928i4u0no1` `638:h3l7uzkp60` `638:7o2gxzjrph` `638:10n0cs33pzu` |
| 出荷設定とトークン取得 | 未到達 | 13 | `507:dqn84iee8z` `520:a6y5mgt1q0` `521:1o5it30zh5n` `523:ogeelmzlgu` `524:2aloyf3cpwn` `529:je3oaow82q` `531:1uj6jpub6ml` `542:1a37arwlg9l` `544:1doe76yoby6` `561:2bj47frql3w` `562:hkofd8wiks` `566:7mo09cqohj` `567:2g9yhbdf10q` |
| fetch と一時 ref | 未検出 | 7 | `661:112avr9dba4` `662:22w6076vyhl` `662:1lawqu2bgmp` `662:hud1zied6o` `662:1zzhh7ld9bj` `668:1ndw9ujsykb` `674:11yame525le` |
| fetch と一時 ref | 未到達 | 1 | `681:g6ryg0wzgb` |
| notes の競合処理 | 未検出 | 20 | `700:1n8vdgqthzq` `700:1i0tj6qn8ln` `705:wjmsyacswl` `711:1b8dwim1dk3` `713:vpm30spagb` `713:e7gq22je0a` `713:2dwondgg4tl` `713:wbgq81awf7` `714:28jn07bvymj` `722:258bzhjc4do` `722:xrqk3qxsvz` `723:25c3gv92isc` `723:292g48h6ld` `724:1lvungrc2z` `724:1gvk9p9vh24` `724:28bkqetgh7i` `735:105bqqqctw5` `738:1pup25wk87r` `750:gi8k6y5kz2` `750:fqzeuhhxak` |
| notes の競合処理 | 未到達 | 5 | `705:2f2zdcjnhu4` `707:1lvd6topoin` `716:u8zlii5qds` `718:11cjqbdw4sa` `758:csvb2nv805` |
| マージ済み PR の回収 | 未検出 | 10 | `774:1zabinlqixv` `775:og834nci56` `775:1avju5j2fxh` `775:2b5caijeoe9` `812:qol26npxl7` `824:1ltt11gu4ml` `848:2f5379zrmn6` `848:221ahc1hrh3` `851:10u9xj1hjt2` `852:fwlcn7f90z` |
| マージ済み PR の回収 | 未到達 | 3 | `775:lzg5p3klw1` `812:h5u9ig9xk2` `851:26bmu4w3aoy` |
| 親の探索 | 未検出 | 9 | `891:d431ji658q` `897:7krt1y3cvm` `897:2fi068bxt18` `898:1z5sja16sf5` `908:2eeyq67xcay` `908:a941f7ndf3` `908:pya9huxnxm` `908:5mjab3y7xu` `910:28wkixdpqt7` |
| 親の探索 | 未到達 | 2 | `891:84ledrgrle` `893:g9qimzbsbk` |
| 既存ブランチとローカル ref の回収 | 未検出 | 14 | `918:2gex2tolmlv` `955:6p1wahzi90` `959:ogtiollz38` `959:12px33unoz1` `960:2f61sri5pu` `960:26jq5jtyq9a` `961:1dfdrq6lnne` `961:cjke66g46y` `968:442q0dt6cu` `971:aqy6sdmi1x` `971:1n2lc2qwscq` `971:p4pcjhvn08` `994:2dinn2448ae` `1027:e9t7neify6` |
| 既存ブランチとローカル ref の回収 | 未到達 | 29 | `920:21ixohffhvt` `959:2eqek2nvejz` `960:r9gjylko5z` `961:1srdvqjl2n5` `972:1387iv686uw` `974:21gamkmjwo7` `974:3g45uhu9sp` `974:1wx159l84th` `974:xhla6yrp5z` `974:avvynvcd3i` `983:5dwmoh0y` `983:228momf6gcj` `1011:28tei9m4bf3` `1015:sd6ynx2knk` `1015:23u394n40cs` `1015:8tvyey0k73` `1016:2c5ymx9krsx` `1016:2eus4ajidzu` `1016:2d87obhh0ty` `1017:1252k3c22pf` `1017:1oyf90uye6j` `1017:22kul55jrgr` `1022:2fprglpup80` `1046:1v5wqv92h5y` `1073:p196i6mmbt` `1073:1aeetfakadu` `1076:21v5si5vrbo` `1077:hy94z9wtf9` `1077:2fcz2eplmfx` |
| push 競合・PR の返却項目 | 未検出 | 10 | `1096:dgym0qhotk` `1096:14mnlcwjq6o` `1143:gjux7m6z89` `1143:mgcx6py1so` `1143:12il1gpunwl` `1143:2fo3v6g347x` `1144:kftqjivqck` `1144:i1uq5qazvg` `1144:mmb3dh19ge` `1144:devhmqziv8` |
| push 競合・PR の返却項目 | 未到達 | 2 | `1098:49he65yng1` `1098:13qr9qze7v1` |

</details>

## 2 往復目（確認のみ・2026-12-22）：APPROVED

Claude Opus 5.6 Low（監査スレッド `7141af42`）、対象 `0afabf6..3e04f72`（3 往復目不要）。

- **判定**：**APPROVED**（Blocking 0、安全指摘の残りなし、新たな退行・安全欠陥なし、指定 4 テストファイル 77/77 PASS）。
- **1 往復目再現実験の再確認**：A（enqueue 直前 head 差し替え → `conflict`・投入 0 件・`expectedHeadOid` 送信確認）、B（未レビュー＋revert 混入 → `conflict`）、B2（`main` force 書き換え後 → `conflict`）、C（別ホスト/別 owner/別 repo/`..`/末尾 `/`/別ポート/大文字ホスト 7 種すべて拒否・API 0 件）、H（残存記録からの再開始 → 成功）を全件解消確認。`EnqueuePullRequestInput.expectedHeadOid` が GitHub GraphQL の `GitObjectID` であること、および B1・B2 修正を外した際のテスト失敗（1 件 / 4 件）も確認。
- **N4 の残り 4 件（Non-Blocking・テストのみ、本番防御は正常）**：以下の 4 ガードを個別に外しても現行 51/51 テストは通過する（N4 は 12 項目中 8 項目を閉鎖、4 項目残り）：
  1. `src/ship/shipper.ts`：`http.followRedirects=false` → `true`
  2. `src/ship/shipper.ts`：`protocol.allow=never` → `always`
  3. `src/ship/shipper.ts`：token ファイル `chmodSync(tokenFile, 0o600)` → `0o644`
  4. `src/ship/github-app.ts`：秘密鍵の所有 UID 照合削除
  - 本番コードの防御は正しく実装されており、多重防御（0700 ディレクトリ内配置・URL 検証等）も効いているため 3 往復目は不要とし、今後のテスト補強候補として台帳に記録する。


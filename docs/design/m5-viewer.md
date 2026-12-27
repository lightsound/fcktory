# M5 設計・実装記録：実行を見る画面（`fcktory ui`）＋マルチビュー投影

## 1. 構成と原則

- **ヘッドレス正本**：SQLite 追記型イベントログ（`control/factory.db`）と純粋関数 `reduceRun` が唯一の正本。画面専用の状態は DB に持たない。
- **依存の分離**：`fcktory` 本体の本番依存（6 パッケージ）は増やさず、UI 依存（Solid 2.0・`@dschz/solid-flow`・`@dagrejs/dagre`・`@ui-sdk/solid`）はすべて `packages/ui/` に閉じ込める。
- **閲覧専用の境界**：`src/stream/viewer.ts` は `ReadSql` のみを使用し、`POST /runs/:id/cancel` および `POST /gates/:gateId/answer` を公開しない（404）。DB 未作成時はファイルを作成せず待機する。
- **リアルタイム検知**：`PRAGMA data_version` を 500ms ごとに監視して別プロセスの追記を `Bells` に伝え、W3C SSE（`event: message` + 名前つき `event: beat`）で配信する。
- **単一オーナー認証**（`src/stream/session.ts`）：`/login#<一度きりの合言葉>`（10 分有効・単回使用）→ `POST /login`（Host 許可リスト 421 / Origin 検証 403）→ `HttpOnly; SameSite=Strict` cookie（ポート別名 `fck_view_<port>`、`--public-host` 時は `Secure` 付与）。セッションは SHA-256 ハッシュと期限だけを `0600` で保存し、`fcktory ui --logout-all` で全破棄できる。
  - **記録のフォルダ（`ui-sessions/`、`0700`）だけが正本**。1 ログイン 1 ファイルで、名前がハッシュ、中身が期限。読んで書き戻す操作が無いので、鍵（lock）なしで、別プロセスの同時ログインや `--logout-all` と上書きし合わない。判定のたびに読むので、ほかのサーバーでの取り消しもすぐ効く。フォルダやファイルが symlink なら、ログインしていないものとして扱い、その先には触れない。期限切れと 32 件を超えた分は、次のログインのときに消す。書けなかったログインは 500 になり、リンクは使用済みにならない。
  - 開いたままの SSE も、流す前と定期の確認（poll と beat の間隔の短い方）でログインを見直し、切れていれば終わる。取り消した後に書かれた記録は届かない。
  - `/login` の本文は 4 KB まで（超えたら 413）。未ログインの `/` は、401 のまま案内だけを返す。
- **DB の置き換えと障害**：要求と poll のたびにファイルの dev・ino・作成時刻を見て、変わっていれば古い接続を閉じて開き直し、開いている SSE は終わらせて画面につなぎ直させる。ファイルが無い間は `ready: false`、有るのに読めないときは 503（`db_unreadable`）で、画面は「記録を読めません。つなぎ直しています」と出して前の一覧を残す。
- **どの DB の記録か**：SSE は最初に `event: db`（データは dev・ino・作成時刻のハッシュ。同じファイルなら、サーバーを起動し直しても同じ）を送る。DB がまだ無ければ beat だけを送り、できた時に、記録より先に送る。つなぎ直しに `db=<世代>` が付いていて今と違えば、`after`・`Last-Event-ID` を捨てて最初から送る。画面は、世代が変わったら持っている履歴を捨てて作り直す（その実行が新しい DB に無ければ、開く実行を選び直す）。終わった実行は接続を閉じているので、開き直すまで前の履歴のまま。
- **外へ出すデータ**：JSON と SSE は、出口 1 か所で `accountId` を消し、秘密の値の決まり（`redactStrings`）に当たる文字を「…」にする。メールアドレスは伏せない（見るのは本人だけ）。静的ファイルは、symlink をたどった先が配るフォルダの中にある普通のファイルだけを返す。
- **しないと決めたこと**：SSE の本数に上限は付けない（つなげるのはログインした本人だけ）。`/api/meta` と `/runs` は、本人に DB の場所を返す。

## 2. 同期する 3 画面（1 本の SSE ＋ 1 本のシークバー）

| タブ | 役割 | 実装 |
|---|---|---|
| **① 生 SSE** | W3C SSE の生フレーム（`id` / `event` / JSON）をテキストノードのみでリアルタイム表示 | `packages/ui/src/views/RawSseView.tsx` |
| **② ワークフロー図（M5 第 1 段階）** | 任意の `GraphIR` を `@dagrejs/dagre` + `@dschz/solid-flow` で自動配置。通過 `×N`・戻り破線・ループ周回・ノード詳細・カメラ跳び防止と自動追従復帰 | `packages/ui/src/views/FlowView.tsx` |
| **③ ゲーム工場（M6 画面部分）** | 座標レス `StationMapping`（`packages/ui/src/model/station.ts`）で部屋・ワーカー・コンベア荷物・返却シューター・パトランプ・コスト熱量・効果音（初期ミュート）を投影 | `packages/ui/src/views/GameFactoryView.tsx` |

- **言うのは記録にあることだけ**：「差し戻した」は戻る辺か次の周の記録（承認の工程では人の答え）があるとき、「確認へ進んだ」は `onExhausted` の辺が記録されたとき（その周がエンジンの上限に届いていれば「上限」、周が残っていれば停滞なので「同じ問題が続いた」、周の記録や辺の印が無ければ理由は言わない）、「成果」は最後に書かれた木が始めの木と違うとき、「PR」は `ship.completed`（`shipped`）があるとき。どれも無い不合格は「通らなかった」、破棄は「破棄した」と出し、3 画面とも同じ状態を使う（`packages/ui/src/model/core.ts` の `stepStateOf`）。
- **`?run=<id>`**：一覧（最新 50 件）に無い実行は `/runs/:id/snapshot` で確かめて開く。無ければ始まるのを待つ。この実行を見ている間は、新しい実行へ自動で切り替えない。
- **つなぎ直し**（`packages/ui/src/model/live.ts`）：接続に世代の番号を付け、古い再試行や問い合わせは捨てる。ログイン切れと未対応の形式で止めた後は、タブを戻してもつなぎ直さない。
- **生 SSE に出すのは最新の記録 1,000 件まで**。heartbeat は別枠で 100 件まで、届いた位置に出し、記録を押し出さない。早戻し中は、その時点より後に届いたものを出さない。省いた件数を先頭に出す。

## 3. スマホ閲覧（M5 第 2 段階）

- `--public-host` に渡せるのはホスト名だけ（`https://` やポート番号は付けない。大文字は小文字にそろえる）。違えば待ち受ける前に断る。QR コードにできない長さなら、リンクだけを出して動き続ける。
- `fcktory ui --public-host <tailscale-host>` を指定すると、Host 許可リストと `Origin` 検証に `https://<tailscale-host>` を追加し、`Secure` cookie を有効化、端末にログイン URL と UTF-8 QR コード（`src/stream/qr.ts`）を表示する。
- 実際の `tailscale serve` の有効化は端末外からの入口を開く操作のため、自動実行せずユーザーが明示的に行う。

## 4. 起動手順

```bash
# UI の検査とビルド（初回・変更時）。npm ci は package-lock.json の版だけを入れる
(cd packages/ui && npm ci && npm run check && npm test && npm run build)

# 閲覧専用サーバー起動（既定は ~/.fcktory/state/control/factory.db）
fcktory ui --state-dir ~/.fcktory/state --port 4570
```

`npm run check` は型・lint・整形をまとめて見る（`vp check`。決まりは `packages/ui/vite.config.ts` に、本体と同じものを書いてある）。本体の `pnpm run check` は `packages/ui` の整形だけを見て、型と lint は見ない。依存を別に入れるので、`packages/ui/node_modules` の無い作業フォルダでは型を確かめられないため。

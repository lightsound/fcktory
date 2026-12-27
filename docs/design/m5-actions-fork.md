# M5 第 3 段階 設計：操作分離と途中ステップからの `fork` 再実行

`m5-viewer-plan.md` 第 3 段階で保留していた 3 点の設計判断を定める。

## 1. 承認・中止の入口は閲覧サーバーと分離する

- `fcktory ui`（`src/stream/viewer.ts`）は引き続き `ReadSql` のみとし、書き込み権限・出荷権限・承認権限を一切持たせない。
- ブラウザから承認・中止を行うときは、制御プレーン側（`fcktory run --listen` または専用の操作コマンド経由）へ明示的に接続し、既存の `Idempotency-Key` と `StaleCard`（`sourceTreeSha` / `policyDigest` 一致確認）をそのまま通す。
- 承認後の実行再開は、`fcktory do answer` / `fcktory do resume` の既存経路を呼ぶことで、待機中にプロセスが終了していた Run も安全に再開できる。

## 2. 途中 `seq` からの別配役 `fork` 再実行

- 親 Run のイベントログは不変のまま保ち、新しい `runId` に `parentRunId` と `forkSeq` を記録して別 Run として起動する。
- チェックポイント抽出は純粋関数 `planForkFromEvents`（`src/replay/fork.ts`）で行う：
  1. `seq <= forkSeq` の範囲で最新の `exec.sealed.treeSha` を取得する（未封印なら `run.created.env.baseTreeSha`）。
  2. `forkSeq` 時点で最後にキューされた `(targetNodeId, targetScope)` を再開点とする。
  3. 親の `graph`・`policy`・`policyDigest` を引き継ぎ、指定された役割だけ `castOverrides` で差し替える（独立審査の制約は既存の `doctor` で再検証する）。
- 実装の次段：`fcktory fork <runId> --at <seq> --override <role=vendor:model>` CLI を足し、`planForkFromEvents` の結果から新規 Run を起動する（承認や出荷は通常 Run と同じゲートを通す）。

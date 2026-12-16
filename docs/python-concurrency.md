# Python 同時実行数の検討

- 日付: 2026-12-15
- 現行: ProcessManager の pool 上限 python=3（固定値）

## 実測（Node + ローカル Pyodide 314.0.8、この VM）

- wasm ヒープ初期値: 30MB / インスタンス
- 50MB 確保後: 74.8MB（ヒープは縮まない）
- Worker を6個まで順に増やした場合のプロセス RSS 増分:
  1個目 +121MB、2個目以降は各 +10〜25MB 程度
  （wasm コードページ等が共有されるため。ブラウザでもコードキャッシュ共有が見込めるが、ヒープはインスタンスごとに独立）
- ロード時間はこの VM（共有CPU）では 7〜20秒と大きく、実機の代表値ではない。
  ただし「起動が重い」こと自体は構造的で、同時実行数を増やすほど
  起動コストの償却（warm pool）が効く。

## ボトルネックの整理

1. **メモリ**: 軽いスクリプトなら 1インスタンス数十MB級で、3→6 は
   +100〜150MB 程度。ただし numpy 等の重い import やユーザーデータで
   1インスタンス数百MBになり得る。IDE 全体で既に約1.2GB使う環境
   （browser-ide 実測）では、固定上限の引き上げは危険。
2. **CPU**: CPU バウンドな並行は `hardwareConcurrency` を超えても速くならない。
   効くのは I/O 待ち・sleep・対話待ちの並行。
3. **起動時間**: 毎回 loadPyodide すると同時実行のたびに数秒級のコスト。
   warm pool（事前起動＋再利用）が前提になる。再利用時は
   グローバル・import 済みモジュールのリセットが完全でないため、
   「使い捨て」と「セッション固定（REPL/Jupyter）」を分ける。
4. **ヒープ肥大**: wasm ヒープは縮まないため、再利用インスタンスは
   使用量閾値でリサイクル（破棄して作り直し）する。

## 提案（2026-12-15 実装済み）

- 上限を固定値から動的予算へ:
  `python上限 = clamp(2, 6, hardwareConcurrency)` を基本とし、
  `navigator.deviceMemory`（取得できる場合）と実測ヒープ合計で
  メモリ予算（例: Python 全体で 512MB）を超えたら新規起動をキューへ回す。
- warm pool: アイドル時に最大2個まで事前起動を保持し、
  対話実行を優先、バッチは後回しの優先度付きキューにする。
- リサイクル条件: ヒープ 256MB 超、または再利用回数上限で破棄。
- セッション固定（REPL/Jupyter）は pool と別枠で数え、
  アイドル停止（既定10分）で解放する。

## 採らない案

- 1つの Pyodide 内での複数プロセス同居（サブインタプリタ/スレッド）:
  分離と安定性が不足し、同時実行の意味論（kill・fd・cwd）が作れない。
- wasm メモリスナップショットによる複製: 初期化短縮の可能性はあるが、
  JS 参照の整合が難しく、warm pool で大半を代替できる。

## 実装

- `computePythonLimit()`: `clamp(2, 6, hardwareConcurrency)`、
  `deviceMemory` 2GB以下で3、4GB以下で4に制限。
- `PoolLimiter`: 優先度付きキュー（interactive > batch）と
  メモリ予算（python 既定512MB、推定64MB/プロセス）で admission control。
- `ProcessManager`: warm pool（既定 python:2、`prewarm()` で事前起動、
  終了後に自動補充）、ヒープ256MB超・再利用20回でリサイクル、
  アイドル10分で停止、`session:true` はプールへ戻さない。
- Python Worker: prewarm で Pyodide 事前ロード、実行ごとに FS セッション
  差し替え（委譲プロキシでマウントは1回）、グローバルは新規 dict、
  baseline 外の追加モジュールは sys.modules から除去、exit で heapBytes 報告。
  baseline に含まれるモジュール（json 等、Pyodide が内部で import するもの）は残る。
- 検証: `npm test` 26/26（動的上限・優先度・予算・warm再利用・
  リサイクル・session のテスト追加）。実 Pyodide（Node、ローカル資産）で
  prewarm→2回実行し、グローバルリセット・FS セッション差し替え・
  ホスト可視を確認。ブラウザ Worker での warm pool は未検証。

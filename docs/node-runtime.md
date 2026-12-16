# Node 互換ランタイム

- 日付: 2026-12-15
- 実装: `src/runtimes/node.js`（fs / モジュールシステム / child_process /
  worker_threads / ランタイム組み立て）、`src/workers/node.worker.js`
- テスト: `test/node.test.js`

本物の Node.js ではなく、共有 VFS（SyncFsClient / AsyncFsClient）の上に
作った互換層。スナップショットは持たず、require も fs も実ファイルを読む。

## require 解決

対応:

- 相対パス・絶対パス、拡張子省略（`.js` → `.json`）、ディレクトリの
  `index.js` / `package.json` の `main`
- `package.json` の `exports`: 文字列 / 配列 / 条件オブジェクト、
  サブパス（`./sub`）、パターン（`./features/*.js`、`./features/*` の
  `*` 置換。capture はスラッシュを含んでよく、空 capture は不一致。
  完全一致が最優先で、パターンは prefix が最も長いものが勝つ）、
  条件付きパターン、null による封鎖
  （`ERR_PACKAGE_PATH_NOT_EXPORTED`。より緩いパターンや上位
  `node_modules` へはフォールバックしない）、自パッケージ名での
  self-reference。条件オブジェクトはキーの挿入順に評価し、条件集合は
  `node` / `require` / `default`（`types` / `import` 等は不一致として
  飛ばす。一致した条件の値が null なら封鎖で確定し、入れ子の条件が
  全て不一致の場合だけ次の条件へ進む）。配列ターゲットは null / 無効 /
  条件不一致の要素だけを飛ばし、実在しないファイルでは次の要素へ
  フォールバックしない。パッケージ外（`../`）や `node_modules`
  セグメントを含むターゲット、capture の `..` は明示エラー
  （`ERR_INVALID_PACKAGE_TARGET` / `ERR_INVALID_MODULE_SPECIFIER`）
- `package.json` の `imports`（`#specifier`）: 最寄りの
  `package.json` の `imports` フィールドで解決する。パターン・条件・
  null 封鎖は `exports` と同じで、未定義は
  `ERR_PACKAGE_IMPORT_NOT_DEFINED`。ターゲットは `./` 相対か外部
  パッケージの bare specifier のみで、`../`・絶対パス・`node:` は
  `ERR_INVALID_PACKAGE_TARGET`、bare の builtin 名は
  `ERR_INVALID_URL_SCHEME`
- `node_modules` の上方探索（スコープ付きパッケージ含む）。
  `exports` があるパッケージの封鎖・ターゲット不存在はそこで確定し、
  上位へは進まない。`exports` が無く解決できない場合は上位探索を続ける
- シンボリックリンクの実パス解決（下記 realpath）。解決結果を realpath
  してからキャッシュするので、リンク経由（symlink された
  `node_modules` パッケージ含む）と実パス経由で同一モジュールになり、
  `__filename` / `__dirname` / `require.resolve` も実パスを返す。
  エントリファイルも実在すれば実パスに正規化する
- 循環参照（評価前にキャッシュへ入れる Node と同じ意味論）、
  `require.cache`、`require.resolve`
- `.json`（キャッシュされ同一オブジェクトを返す）

Node との差異（既存の緩さを維持）:

- `exports` / `imports` のターゲットでも拡張子省略（`.js` / `.json`）と
  ディレクトリ `index` を許容する（Node は完全一致のみ）
- `--preserve-symlinks` 相当は無く、常に実パス側で解決する

未対応（明示エラー）:

- `.node` ネイティブアドオン: `ERR_NOT_SUPPORTED`
- ESM（`.mjs`、`"type": "module"` 配下の `.js`）: `ERR_REQUIRE_ESM`
- 末尾スラッシュのフォルダマッピング（`./features/` 形式。
  Node でも削除済みのため `ERR_PACKAGE_PATH_NOT_EXPORTED`）
- require したモジュール内の top-level await（エントリのみ AsyncFunction）

## fs.realpath

`fs.realpathSync` / `fs.realpath`（callback）/ `fs.promises.realpath`
（いずれも `.native` は同一実装、`{encoding: 'buffer'}` 対応）。
VFS に realpath 操作が無いため、既存の `lstat` / `readlink` で
1 成分ずつ辿る成分走査で実装した（`realpathSyncWith` / `realpathWith`
として export）。

- 相対リンクはリンクのあるディレクトリ基準、絶対リンクはルート基準。
  チェーン・ディレクトリ途中・末尾のリンクをすべて解決する
- `..` は symlink 展開後の位置から戻る（VFS core のパス解決と同じ。
  ホスト glibc `realpath` の字句的な `..` とは異なる場合がある）
- symlink 展開 40 回超で `ELOOP`（core と同じ上限）、不存在・壊れた
  リンクは `ENOENT`、ファイルの下の名前成分は `ENOTDIR`。
  エラーには `path` / `syscall: 'realpath'` を付ける
- callback 版に合わせて `fs.lstat` / `fs.readlink` の callback 形も追加

builtin: `fs`（+ `fs/promises`）、`path`、`events`、`util`、`os`、
`child_process`、`worker_threads`、`buffer`、`process`、`timers`、
`assert`（いずれも最小形、`node:` プレフィックス可）。

## child_process / worker_threads

ホスト（ProcessManager）へゲストから直接届く経路が無いため、
**manager.js を変更しない形**として、ゲスト Worker が nested Worker を
起動し、親ゲストが FS プロキシになる方式を採った:

- 子の同期チャネル（SAB）は親が `serveSyncChannel` で受け、
  親の `fsAsync.callRaw` へ中継する（`serveFsProxy`）
- 子の非同期ポートも同様に中継する
- 子が書いたファイルは共有 FS なので親・ホストから即見える

対応:

- `spawn('node', [script, ...args])`、`spawn('node', ['-e', code])`、
  `execFile`、`exec`（空白分割のみ、シェル機能なし）、`fork`（IPC 付き）
- stdout / stderr の `data` イベント、`exit` / `close` / `error`、
  stdin 書き込み、`kill()`
- 未知コマンドは `ENOENT` の error イベント + close(127)
- `worker_threads.Worker`（ファイル / `eval: true`）、`workerData`、
  `parentPort` の双方向メッセージ、`terminate()`、`isMainThread`
- エントリ完了後も子・worker・タイマーが残っていればプロセスは終了しない
- IPC（`parentPort` / `process.on('message')`）は実 Node と同じ意味論:
  リスナー登録前に届いたメッセージはバッファされ、`message` リスナーが
  ある間はプロセスを延命する（リスナーが無ければ fork 子は終了できる）。
  `process.stdin` の `data` リスナーも EOF まで延命する。
  `clearTimeout` / `clearImmediate` したタイマーは延命しない。
  （2026-12-15 修正: 延命・バッファが無く、親が起動直後に送った
  worker への ping が配送前に子が終了して失われ、統合テストが
  ハングしていた）

制限:

- **同期版（`execFileSync` / `spawnSync` / `execSync`）は未対応**
  （`ERR_NOT_SUPPORTED`）。親スレッドをブロックすると FS プロキシ処理が
  止まり、子の FS アクセスとデッドロックするため。
- 子は親の FS セッションを共有する。ACL grants もハンドル名前空間も
  共有され、子が親のハンドルを閉じることも原理的には可能。
  セッション分離にはホスト委譲（下記）が必要。
- 親が長い同期処理でブロックしている間、子の FS アクセスは待たされる。
- `node` 以外のコマンド（python / clang / ELF 等への委譲）は未対応。
  他ランタイムの子起動にはホスト委譲が要る。
- シグナル、stdio の fd 共有・パイプ継承、detached、uid/gid は未対応。
- 子の watch イベントは中継しない。

### ホスト委譲への移行案（manager.js 変更が必要な場合）

将来、子に独立セッションと他ランタイム起動を与えるなら:

1. `ProcessManager.spawn` の init メッセージに `hostPort`（MessagePort）を
   追加し、ゲストからの `{type:'spawn', spec}` 要求を受けて
   `this.spawn(spec)` を実行、stdout/stderr/exit をポートへ流す。
2. ゲスト側 `spawnHost` を「nested Worker 起動」から
   「hostPort へ要求」に差し替える（`createChildProcess` /
   `createWorkerThreads` の注入点はそのまま使える）。
3. これで子の ACL 分離、pool 上限の適用、`python` / `clang` 等の
   他ランタイム子起動、同期版のデッドロック回避が可能になる。

現時点では manager.js 並行作業中のため未実施。node 側は注入点
（`spawnHost`）まで実装済みで、差し替えは worker 側のみで済む。

## http / net 等

`http` / `https` / `net` / `tls` / `dgram` / `dns` / `http2` は
require 時に `ERR_NOT_SUPPORTED` を投げる。ブラウザに生 TCP/UDP
ソケットが無く、サーバ待ち受けも任意接続も実装できないため。
HTTP クライアントが必要な場合は `fetch` を直接使うこと
（CORS の範囲内）。WebSocket はブラウザ標準のものが使えるが、
Node の `ws` 互換層は未実装。

## 検証

- `test/node.test.js` 14件 pass（IPC バッファ・延命、clearTimeout、
  stdin 延命の回帰テスト含む）:
  - モジュール解決の単体（相対・index・json・cache・循環参照・
    node_modules 上方探索・main/exports・.node/ESM/http の明示エラー）
  - exports パターン / 条件（挿入順・types/import スキップ・入れ子）/
    null 封鎖（上位 node_modules へフォールバックしない）/ 配列 /
    空 capture / capture の `..` / 無効ターゲット、imports
    （パターン・条件・null・bare ターゲット・入れ子 package scope）と
    self-reference の単体
  - `fs.realpathSync` / callback / `fs.promises.realpath` の単体
    （相対・絶対・チェーンリンク、`link/../x`、ELOOP、ENOENT、
    ENOTDIR、buffer encoding）と、実 VFS に対する
    `fs.promises.realpath`、symlink 経由 require のキャッシュ共有・
    `__filename` 実パス化
  - 統合（実 VFS + worker_threads 内ランタイム + nested 子）:
    `require('greet')`、exports パターン / null 封鎖 / imports、
    symlink された node_modules のキャッシュ共有と
    `realpathSync` / `promises.realpath` / callback realpath の
    ELOOP・ENOENT、`execFile('node', ['child.js'])` の stdout と
    子が書いたファイルの親・ホスト可視、`fork` + IPC、未知コマンド
    ENOENT、同期版の明示エラー、`worker_threads.Worker` の
    workerData / parentPort 往復と書き込み可視
- exports / imports / realpath の意味論（条件の挿入順、一致条件の
  null 封鎖、配列の不存在フォールバック無し、空 capture 不一致、
  フォルダマッピング削除、imports ターゲットの `../` / `node:` 無効、
  エラーコード）は、ホストの実 Node（v24.22.1）で一時パッケージを
  作って実測し、それに合わせた
- headless Chromium（COOP/COEP、crossOriginIsolated）で
  nested Worker 起動＋SAB 同期チャネル中継のパターン自体が動くことを
  実測した（Blob Worker での最小形）。

未検証:

- ブラウザで実際の `node.worker.js` から nested 起動する経路
  （モジュール Worker の nested 起動、import.meta.url 解決）
- Safari / Firefox での nested Worker
- 大きい node_modules（実パッケージ）での解決性能・互換性

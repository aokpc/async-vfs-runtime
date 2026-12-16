# FS バックエンド拡張（OPFS / WebAccess / overlay / チャンク化保存）

- 日付: 2026-12-15

## 構成

```
AsyncVFS core ── mount(prefix, provider) ── WebAccessProvider（/mnt 実フォルダ）
              │                            └ OverlayProvider（rootfs 下層＋上層）
              └ backend（レコード保存）
                   └ ChunkedBackend ── meta: OpfsBackend | IndexedDbBackend | MemoryBackend
                                     └ chunks: OPFS chunkStore | IndexedDbChunkStore | MemoryChunkStore
```

core へはマウント委譲を追加した（`mount` / `unmount` / `listMounts`）。
マウント配下の stat/readdir/open/読み書き/mkdir/unlink/rename 等は
provider へ委譲し、ACL・watch 中継は core が行う。マウントを跨ぐ
rename/link は EXDEV。provider interface は core.js の `mount()` の
コメント参照。

## 1. OPFS バックエンド（backend-opfs.js）

- デーモン Worker が sync access handle を所有し、LRU（最大32）で
  多重化する。配置は `<OPFS>/async-vfs-runtime/{records,chunks}/`。
- sync handle が無い環境（メインスレッド等）は
  createWritable/getFile の非同期経路へフォールバックする。
- OPFS 自体が無い環境では `OpfsBackend.open()` が null を返し、
  デーモンは IndexedDB → メモリの順に明示フォールバックする
  （ready メッセージの `backend` フィールドで通知）。
- sync handle は排他ロックのため、別タブのデーモンが所有していると
  起動時プローブで検出し IndexedDB へ落とす（クラッシュしない）。
  ただし複数タブで同一 FS を共有する仕組み自体は未実装で、
  フォールバック側は別実体になる点に注意。
- OPFS が空で IndexedDB に既存データがあれば初回起動時に移行する。

検証: モックハンドル単体テスト＋ headless Chrome 実 Worker で
書き込み・部分書き換え・再オープン復元・sync handle 有効を確認。
デーモン Worker 自体もブラウザで `backend: "opfs"` で起動し、
overlay マウントまで確認した。

## 2. /mnt WebAccess（backend-webaccess.js）

- File System Access API の DirectoryHandle をマウントする
  （Chromium 系のみ）。デーモンへは
  `{type:'mount-webaccess', path:'/mnt/<name>', handle, pollMs}` で渡す。
- 権限: ピッカーと requestPermission はユーザージェスチャが要るため
  メインスレッド側の責務。デーモンは queryPermission で確認し、
  未許可なら EACCES（ホストが再取得する）。再訪時のハンドル永続化
  （IndexedDB へ保存）と再許可 UI はホスト側未実装。
- 外部変更検出: 既定3秒ポーリングで (path,size,mtime) を比較し
  watch へ create/change/delete を流す。FileSystemObserver は未使用。
- 制限: symlink/hardlink/chmod/utimes は API に無く EPERM。
  書き込みは createWritable({keepExistingData:true}) の位置書きで
  close 時に確定するため、開いている間の他プロセス可視性は
  core 本体の write-through 保証より弱い。排他 create も厳密ではない。
  ino はパス単位の合成値で、外部 rename では同一性が保たれない。

検証: モックハンドルで読み書き・mkdir・rename・削除・EACCES・
外部変更ポーリングを確認。実ピッカー・実フォルダ・権限再取得は未検証。

## 3. rootfs overlay（backend-overlay.js）

- 下層: tar（ustar/GNU longname/pax path）展開または静的ツリー。
  デーモンへは `{type:'mount-overlay', path, tarBytes|tree, upperDbName}`。
  上層は IndexedDB（チャンク化）へ永続化する。
- copy-on-write: 下層ファイルへの書き込み/chmod/utimes で上層へ
  コピーアップ。削除は whiteout（`.wh.<name>`）。readdir は
  下層＋上層をマージし whiteout を隠す。rename は対象ツリーを
  上層へ実体化してから上層内で rename し、元に whiteout を置く。
- 用途想定: ELF/clang の sysroot を `/usr` 等へ下層マウントし、
  生成物だけ上層へ書く。ただし現行 clang/ELF アダプタ側の
  マウント前提（preopen '/'、sysroot /usr）との結線は未実施。
- 制限: opaque ディレクトリ（`.wh..wh..opq`）未対応。
  下層の hardlink はデータコピーとして展開する。
  上層に whiteout 等が残るディレクトリの rmdir は上層実体を残す。

検証: 静的ツリーと tar の両方で、下層読み取り・symlink 解決・
上書きの非破壊・whiteout 削除と同名再作成・readdir マージ・
ファイル/ディレクトリ rename・rmdir をテスト済み。

## 4. チャンク化保存（backend-chunked.js）

- 既定チャンク 256KiB。threshold（既定=chunkSize）未満はインライン保存。
- core は従来どおりレコード全体を put するが、ChunkedBackend が
  前回チャンクと比較し、変更チャンクだけを書く。メタレコードには
  `{chunked:{size, chunkSize, count}}` を残す。
- 互換方針: 旧形式（data インライン）はそのまま読め、次回 put で
  チャンク形式へ移行する。IndexedDB のメタ DB は従来のまま
  （バージョン上げなし）、チャンクは別 DB
  `async-vfs-runtime-chunks`。書き込み順序は「チャンク→メタ」、
  削除は「メタ→チャンク」で、途中クラッシュ時は孤児チャンクが
  残るだけ。`gc()`（デーモンへ `{type:'gc'}`）で回収できる。
- 到達点と限界: 保存はチャンク化・差分書き込みになったが、
  メモリ上の inode.data は依然として全体保持で、load 時も全チャンクを
  結合する。遅延読み込み（必要なチャンクだけ読む）には core の
  pread/pwrite を非同期ページング化する必要があり未実装。
  差分判定のため前回チャンク実体もメモリに保持する
  （ハッシュ化すれば減らせるが衝突回避を優先した）。

検証: 分割保存・復元、1バイト書き換えで1チャンクだけ書くこと、
縮小時の掃除とインライン化、旧形式の読み取りと移行、孤児 GC。

## 残課題

- 複数タブ/複数デーモンでの同一 FS 共有（現状は後発が IndexedDB へ
  フォールバックし実体が分かれる）
- WebAccess のハンドル永続化・再許可 UI・実フォルダ検証
- overlay 上層の whiteout 掃除と opaque ディレクトリ
- チャンク遅延読み込み（core のページング化）と差分判定のハッシュ化
- clang/ELF アダプタと overlay sysroot の結線

## 追記（2026-12-15 深夜）: マルチタブ・WebAccess・sysroot

### マルチタブ FS 共有

実測（headless Chrome、同一 origin 2ページ）:

- 各タブが自分のデーモンを持つ従来方式では共有できない。タブ1が
  OPFS sync handle を所有している間、タブ2のデーモンは
  `backend: "opfs"` で起動するが、タブ1の書き込みは
  `ENOENT` で見えなかった。原因は、sync handle 開放中の
  `getFile()` が旧スナップショットを返すため（レコードファイル
  自体は存在し、親ディレクトリの children が古い）。
- `OpfsBackend` は sync handle のロック
  （`NoModificationAllowedError`）時に非同期読みへ落とし
  （`lockedByOtherTab`）、書き込みは自タブ内 pending へ分離する
  ようにした。これでクラッシュせず、起動時点のスナップショット
  読みと自タブ書き込みは成立する（モックテスト済み）が、
  リアルタイム共有にはならない。
- リアルタイム共有は `src/vfs/multi-tab.js`（`MultiTabFsHost`）＋
  `src/vfs/multi-tab-shared.js`（SharedWorker）で実装した。
  SharedWorker がリーダータブを1つ選び、リーダーだけがデーモン
  Worker を起動する。フォロワーの attach（MessagePort）は
  SharedWorker 経由でリーダーへ転送され、同一 FS 実体に接続
  される。実測: タブ2（follower）がタブ1のファイルを読み、
  タブ2の書き込みをタブ1が読めた。
- 制限: SAB 同期チャネルの attach 転送は未対応（MessagePort のみ。
  ゲスト Worker の同期 FS はリーダータブ内でのみ直接接続）。
  リーダータブが閉じた場合の再選出は未実装。
  BroadcastChannel 経由の SAB 受け渡しは実測で届かなかった。

### WebAccess 実ピッカー・権限再付与

- `saveDirectoryHandle` / `loadDirectoryHandle`（IndexedDB への
  ハンドル永続化）と `ensureHandlePermission`（prompt 時の
  requestPermission）を `backend-webaccess.js` に追加した。
- 実測（headless Chrome、OPFS ディレクトリハンドルを実フォルダ
  代替として）: 保存→復元→権限 `granted`→provider 経由の
  読み書き往復が成立した。
- `showDirectoryPicker` 自体は headless では
  `AbortError: The user aborted a request` になり、実ピッカーの
  UI 操作と実フォルダ選択は実機・手動確認が必須。権限が
  `prompt` に戻る再訪シナリオも実機必須（モックで
  prompt→granted の遷移はテスト済み）。

### clang sysroot seeding 高速化（overlay lower layer）

実測（Node、実 sysroot 2,345ファイル・tar 29.6MB）:

- overlay mount（parseTar＋mount）: **約1.7秒**。stdio.h 読み取り、
  200ファイル読み取り約0.12秒。
- 従来 seeding（writeFile 並列8、メモリ backend）: 約13.8秒。
  ブラウザ OPFS 経由では 284 秒だった（browser-verification.md）。
- overlay はファイルごとの永続化書き込みが無く、下層は tar
  バイト列のまま参照するため桁違いに速い。デーモンの
  `mount-overlay`（tarBytes）経路は既にあるため、verify/demo の
  seeding を overlay mount へ置換するのが統合点（demo 側は
  本作業の担当外のため未置換）。

## 追記（2026-12-16）: 再選出・overlay 置換・WebAccess ヘルパー

### マルチタブ リーダー再選出

- Web Locks（`navigator.locks`、ロック名 `async-vfs-leader`）で
  リーダーを選出するよう変更した。リーダータブが閉じるとロックが
  自動解放され、待機中フォロワーの1つが取得してデーモンを
  起動し直す。SharedWorker は `claim-leader` で転送先を差し替える。
- `attachPort` はホスト内中継（relay）を挟む。再選出時は中継先を
  新デーモンへ張り替えるため、既存の `AsyncFsClient` はそのまま
  使い続けられる。遷移中に未応答だった要求は EIO で失敗させ
  （書き込み二重実行回避のため再送しない）、遷移中に送られた
  要求はキューして新デーモン接続後に流す。
- Web Locks が無い環境では SharedWorker の register 順＋
  heartbeat 途絶（5秒）検出で選出するフォールバックがある
  （タブ凍結・throttling で誤検出の可能性あり。未実測）。
- 実測（headless Chrome、`test/multi-tab.test.js`）: 2ページで
  leader/follower 共有読み書き、リーダーページを閉じて約1.4秒で
  フォロワーが昇格（backend は opfs のまま）、既存クライアントで
  データ引き継ぎと新規書き込み、新規タブのフォロワー参加を確認。
  Playwright Firefox 159 でも同じ流れを確認（昇格約2.6秒）。
- 制限: SAB 同期チャネルの attach 転送は引き続き未対応。

### clang sysroot overlay 置換（demo/verify）

- `src/demo/verify.js` の sysroot 投入を、デーモンの
  `mount-overlay`（tar を lower layer）へ置換した。
  daemonWorker が無い経路では従来 seeding へ落とす。
- あわせて投入済み判定パスを修正した。従来は存在しない
  `/usr/include/stdio.h` を見ていたため毎回再投入していた
  （実体は `/usr/include/wasm32-wasip1/stdio.h`）。
- 実測（headless Chrome、実 tar 29.6MB ローカル配信）:
  tar 取得約3.7秒、overlay mount 約3.2秒、stdio.h 読み取り
  約11ms、`/usr/include` 241エントリ、upper 書き込み往復を確認。
  従来 seeding はブラウザ OPFS 経由で 284 秒だった。

### WebAccess ピッカー/復元ヘルパー

- `pickAndSaveDirectoryHandle(key, {picker})`: 実ピッカーで選び
  IndexedDB へ保存。キャンセル（AbortError）は null。
- `restoreDirectoryHandle(key, {request})`: 保存済みハンドル復元＋
  権限確認。`request:false` でジェスチャ外の状態確認のみ、
  ジェスチャ内で再許可要求、という再訪 UI の流れに対応。
- 実測（headless Chrome、`test/webaccess-browser.test.js`）:
  `showDirectoryPicker` は存在するがジェスチャ無し呼び出しは
  `SecurityError`。OPFS ハンドルをピッカー代替として
  保存→復元（isSameEntry 一致、permission granted）→
  `mount-webaccess` → 読み書き往復を確認。
- 実機必須のまま: 実ピッカー UI でのフォルダ選択、再訪時に
  `prompt` へ戻るシナリオの実挙動（モックでは遷移をテスト済み）。

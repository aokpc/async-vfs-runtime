# Python (Pyodide) アダプタ

`src/runtimes/python.js` は、同期FSクライアント `fsSync`（同一非同期FS基盤の
同期ファサード）を、Emscripten FS のカスタムファイルシステム型として
Pyodide へマウントするアダプタである。

```js
import { loadPyodide } from 'pyodide'; // 取得経路は呼び出し側の責務
import { probePyodideFs, mountPyodideFs } from './src/runtimes/python.js';

const pyodide = await loadPyodide({ indexURL });
console.log(probePyodideFs(pyodide)); // 登録可否・利用可能 filesystems
mountPyodideFs(pyodide, fsSync, [{ path: '/home' }, { path: '/tmp' }]);
// 以後 Python の open('/home/...') は fsSync へ届く
```

- `createEmscriptenFsType(FS, fsSync, options?)`: FS 型オブジェクト
  （`mount` / `createNode` / `node_ops` / `stream_ops`）を作る。
  `FS.mount(type, { root }, mountpoint)` の `root` は backend 上の対応パスで、
  省略時は mountpoint そのもの（ゲスト `/home/x` → backend `/home/x`）。
  `options` は mmap 用の wasm ヒープ経路で、`{module}`（Emscripten Module）
  か `{mmapAlloc, heapU8, mmapFree?}` を受ける。省略時は mmap が
  ENODEV になる。型オブジェクトの `canMmap` で可否が分かる。
- `mountPyodideFs(pyodide, fsSync, mounts, options?)`:
  `pyodide.FS.filesystems[options.name ?? 'AVFS']` へ登録し、各 mount を張る。
  マウント先ディレクトリは `FS.mkdirTree` で用意する。
  mmap 用ヒープ経路は省略時に `pyodide._module` を自動で渡し、
  戻り値 `{type, mounted, canMmap}` で可否を返す。
- `probePyodideFs(pyodide)`: `{available, version, filesystems, canRegister,
  hasMount, hasCreateNode, hasErrnoError, canMmap, reason?}` を返す。
  登録可否は一時プロパティの付け外しで実測する。`canMmap` は
  `pyodide._module` の `_emscripten_builtin_memalign` + `HEAPU8` の有無。
- `unmountPyodideFs(pyodide, path)`: `FS.unmount` の薄い包み。

前提インターフェース（引数で受け取る。import はしない）は
`src/runtimes/python.js` 冒頭のコメントに明記した。`utimes` の引数は
`(path, atimeMs, mtimeMs)`（ミリ秒数値）と仮定している。

## 実物で確認できた事実

ローカル資産 `~/workspace/browser-ide-qa-assets/pyodide/`（Pyodide 314.0.8、
Python 3.14.2）を Node 上で `loadPyodide` し、`pyodide.FS` の実物と
`pyodide.asm.mjs` の grep で確認した。

- `pyodide.FS.filesystems` には `MEMFS / IDBFS / NODEFS / WORKERFS /
  PROXYFS / NATIVEFS_ASYNC` があり、**任意のプロパティ追加でカスタム型を
  登録できる**（`probePyodideFs` の `canRegister: true` を実測）。
- FS 型の形は `{mount(mount), createNode(parent,name,mode,dev), node_ops,
  stream_ops}`。`FS.mount(type, opts, mountpoint)` は
  `mount = {type, opts, mountpoint, mounts: []}` を作り、`type.mount(mount)` の
  戻り値（ルートノード）に `node.mount = mount` を付け、
  マウント先ノードの `mounted` へつなぐ。
- ノードは `FS.createNode(parent, name, mode, rdev)` で作り、
  `node.node_ops` / `node.stream_ops` を差し込む（MEMFS / NODEFS / PROXYFS 共通）。
  `FSNode` は `parent / mount / id / name / mode / rdev / atime / mtime / ctime` を持つ。
- `FS.lookupNode(parent, name)` は名前テーブル（`FS.nameTable`）でノードを
  キャッシュし、**再検証しない**。キャッシュに無い場合だけ
  `parent.node_ops.lookup(parent, name)` を呼ぶ。
  このため本アダプタは、種別で ops を分けず統一し（NODEFS 方式）、
  `getattr` で毎回 `fsSync.lstat` を引いて mode・サイズ・時刻を更新する。
- `FS.open` が `O_CREAT (64)` / `O_EXCL (128)` / `O_TRUNC (512)` /
  `O_NOFOLLOW (131072)` を処理し（作成は `node_ops.mknod`、truncate は
  `setattr` の size 経由）、`stream_ops.open(stream)` に渡る `stream.flags`
  からはそれらが除去済み。アクセスモードは下位2ビット
  （0=読、1=書、2=読書）、`O_APPEND` は 1024。
- stream は `FS.createStream({node, path, flags, seekable, position,
  stream_ops, ...})` で作られ、`flags` / `position` は `stream.shared` に
  置かれる。`FS.dupStream` は `shared` を共有した複製を作り
  `stream_ops.dup(stream)` を呼ぶ。NODEFS と同じく
  `shared.refcount` で backend handle の寿命を管理するのが正しい形。
- 読み書きは `stream_ops.read/write(stream, buffer, offset, length, position)`
  で位置が明示される。`FS.read` / `FS.write` が `stream.position` を進める。
  append 時は `FS.write` が先に `llseek(stream, 0, 2)` する。
- `getdents64` は `FS.readdir(stream.path)` の結果を stream にキャッシュし、
  各名前を `FS.lookupNode` で引いて種別を決める。`readdir` は
  `['.', '..', ...名前]` を返すのが MEMFS の形。
- エラーは `throw new FS.ErrnoError(errno番号)`。番号は wasi-libc の値で、
  `pyodide.asm.mjs` の `ERRNO_CODES` から抽出した
  （例: `ENOENT=44, EACCES=2, EEXIST=20, EINVAL=28, EISDIR=31,
  ENOTDIR=54, ENOTEMPTY=55, ELOOP=32, ENOSYS=52, EPERM=63`）。
  Python 側の例外 `errno` もこの番号のまま現れる（実測: 存在しない
  ファイルで `FileNotFoundError` の errno は 44）。
- `FS.syncfs` は `mount.type.syncfs` がある型だけを呼ぶ。本アダプタは
  write-through のため `syncfs` を実装しない（呼ばれても素通りする）。
- `fd_sync` は `stream.stream_ops?.fsync?.(stream)` を呼ぶ。

### mmap の経路（実物で確認）

- `FS.mmap(stream, length, position, prot, flags)` が可否を判定する:
  `PROT_WRITE (2)` かつ `MAP_PRIVATE (2)` でなく stream が `O_RDWR` で
  なければ `EACCES (2)`、`O_WRONLY` stream は常に `EACCES`、
  `stream_ops.mmap` が無ければ `ENODEV (43)`、長さ 0 は `EINVAL (28)`。
  通れば `stream_ops.mmap(stream, length, position, prot, flags)` を呼び、
  `{ptr, allocated}` を期待する。`__mmap_js` が `allocated` と `ptr` を
  C 側へ返す。
- 確保の実体は `mmapAlloc(size)`: 65536 単位へ切り上げ、
  `_emscripten_builtin_memalign(65536, size)` で確保してゼロ埋めする。
  NODEFS の `stream_ops.mmap` はこれで確保し `HEAP8` へ読み込んで
  `{ptr, allocated: true}` を返す。MEMFS も内容がヒープ外にある通常は
  同じコピー方式（`allocated: true`）になる。
- 書き戻しは `SYSCALLS.doMsync(addr, stream, len, flags, offset)`:
  `MAP_PRIVATE` なら何もせず、`HEAPU8.slice(addr, addr+len)` を
  `FS.msync(stream, buffer, offset, len, flags)` →
  `stream_ops.msync` へ渡す。`__munmap_js` は `PROT_WRITE` のときだけ
  `doMsync` するので、flush しなくても close で書き戻り、
  private / 読み取り専用では書き戻らない。`allocated: true` の領域は
  munmap 側が解放する（同じアドレスが再利用されることを実測）。
- ヒープへの到達経路: `pyodide.FS` 単体には `HEAPU8` も確保関数も無く、
  グローバル `Module` も無い。一方 `pyodide._module` には
  `HEAPU8 / HEAP8 / _malloc / _free / _emscripten_builtin_memalign /
  _emscripten_builtin_free` があり、`_module.FS === pyodide.FS`。
  確保・書き込み・解放が実際に動くことを実測した。本アダプタは
  `mmapAlloc` と同じ `_emscripten_builtin_memalign` 経路を使う
  （`_malloc` した領域を munmap 側の解放と組み合わせる互換性は
  未確認のため使わない）。
- `HEAPU8` はメモリ成長のたびに Module 上で差し替わる
  （`updateMemoryViews`）。そのため本アダプタはビューをキャッシュせず、
  確保後・コピーのたびに `module.HEAPU8` を取り直す。
- Python 側の定数は `MAP_SHARED=1 / MAP_PRIVATE=2 / PROT_READ=1 /
  PROT_WRITE=2 / PAGESIZE=ALLOCATIONGRANULARITY=65536`（実測）。

## 実測した動作（Node + ローカル Pyodide + モック fsSync）

当初の検証スクリプトは残していない（mmap 分は `test/python.test.js` に
テストとして残した）。モックは Map ベースの簡易 fsSync 実装である。

- `probePyodideFs`: `version: '314.0.8'`、filesystems 一覧、
  `canRegister: true` を確認。
- `/home` と `/tmp` をマウントし、Python から次がすべてモックへ届いた。
  - `os.makedirs`、`open` 書き込み／読み戻し／追記、`os.listdir`、
    `os.stat`（サイズ）、`os.path.isdir`、seek / tell、位置指定書き込み
  - `os.rename`、`os.symlink` / `os.readlink` / リンク経由の読み取り、
    `os.path.islink`、`os.unlink`
  - 102400 バイトのバイナリ書き込み・ランダムアクセス読み取り・
    `os.truncate`
  - 存在しないファイルで `FileNotFoundError`（errno 44）
  - マウント先モジュールの `import`（`sys.path` に置いた `.py` が読める）
  - `os.scandir`、`os.walk`、`open(..., 'x')` の排他作成
    （`FileExistsError`、errno 20）
  - `os.chmod`（mode 反映）、`os.utime`（mtime 反映）
  - `os.dup`（位置共有を確認: 続きから読める）、`os.fsync`
  - 空でないディレクトリの `os.rmdir` で errno 55（ENOTEMPTY）
  - `os.statvfs`（f_bsize 4096）
- 外部変更の可視性: モックへ直接書いた新規ファイル・ディレクトリが、
  Python の `open` / `os.listdir` からそのまま見えた
  （lookup キャッシュに無いものは backend を引くため）。

### mmap の実測（Node + ローカル Pyodide + モック fsSync、`test/python.test.js`）

コピーベース擬似 mmap（確保してファイル内容をコピー、`msync` / `munmap`
で `pwrite` 書き戻し）で次を確認した。モックは Map ベースの簡易 fsSync。

- `MAP_SHARED` + `PROT_READ|PROT_WRITE`: スライス読み書き、seek / read /
  write / tell、`find` が動く。`flush()` で close 前に backend へ反映され、
  flush 無しの `close()` でも書き戻る。
- `MAP_PRIVATE` と `ACCESS_COPY`: 書いて `flush()` + `close()` しても
  backend に反映されない。
- `ACCESS_READ`（`O_RDONLY`）: 読めるが書き込みは `TypeError`、
  `flush()` / `close()` は成功しファイルは変わらない。
- `PROT_WRITE` + `MAP_SHARED` を `O_RDONLY` で開く、`O_WRONLY` で開く
  場合はどちらも `PermissionError`（errno 2）。
- `offset=PAGESIZE` の部分マップ（70000 バイト中 100 バイト）:
  正しい位置が読め、`flush()` の書き戻し位置も正しい。
- 空ファイルの長さ 0、ファイルサイズを超える長さは Python 層が
  `ValueError` で弾く（syscall まで来ない）。
- 65536 バイトの mmap / close を 50 回繰り返しても壊れず、
  毎回の書き込みが反映される（確保・解放の対応）。
- 匿名 mmap（`mmap.mmap(-1, n)`）はアダプタを通らず C 側で動く。
- スタブ単体テストで確認: EOF を超える長さはゼロ埋め、確保失敗は
  `ENOMEM (48)`、コピー失敗時は確保分を解放、確保時のメモリ成長で
  差し替わった `HEAPU8` へ書く、短い `pwrite` の繰り返し、
  `MAP_PRIVATE` の `msync` 直接呼び出しでも書き戻さない、
  ヒープ経路が無ければ `ENODEV (43)`。

## 未確認・制約

- **mmap はコピー意味論**（MEMFS / NODEFS と同じ）。マップ後に他経路で
  ファイルを書き換えてもマップには見えず（読み取りコヒーレンス無し。
  ヒープ直接アクセスのため差し替えの機会が無い）、逆にマップへの
  書き込みは `flush()` / `close()` までファイルに見えない。
  ただし書き戻しは 2026-12-16 に差分方式へ改善した: mmap 時点の
  スナップショットと比較し、変更ランだけを `pwrite` するため、
  自プロセスが触っていないバイトへの外部変更は close の書き戻しで
  消えなくなった（実 Pyodide で実測しテストに固定）。同一バイトへの
  競合は後勝ち（flush/close した側）。真の共有メモリ的
  コヒーレンスは無い。
- **mmap の `resize` は未対応**。`m.resize()` は `OSError` になる
  （MEMFS でも errno 48 で同じく失敗することを実測）。`flush(offset, size)`
  の offset はページ境界でないと `EINVAL`（Emscripten / musl 側の制約、
  MEMFS で実測）。`PROT_EXEC` のマップは未実測。
- mmap には `pyodide._module` 経由のヒープ経路が要る。
  `createEmscriptenFsType` を FS と fsSync だけで直接使う場合は
  `options.module` 等の指定が無ければ `ENODEV` のままになる。
  ブラウザ Worker 内で `_module` が同じ形で届くかは未確認（下記）。
- **ブラウザ Worker 内での動作は未確認**。実測は Node 上のみ。
  SAB 同期 RPC の `fsSync` 実物（親が実装中）との組み合わせ、
  cross-origin isolation 下での `Atomics.wait` ブロッキングは未検証。
- **ノードキャッシュの鮮度**: 他プロセスがファイルを削除・種別変更した
  場合、キャッシュ済みノード自体は残る。`getattr` と `open` は backend を
  引くためエラー／新状態になるが、`FS.lookupNode` を使う内部経路
  （getdents の種別判定等）は古い mode を見る可能性がある。
  watch による無効化は本アダプタの範囲外。
- **開いたまま unlink されたファイルの fstat** は backend handle 経由
  （`stream_ops.getattr` → `fsSync.fstat`）で引くため、backend が
  inode 保持を実装していれば正しく動くはずだが、モックでは未検証。
- `link`（ハードリンク）は fsSync にあるが、Emscripten FS 側に
  node_ops の入口が無い（`FS.link` 相当は rename 用の内部処理のみ）ため
  Python の `os.link` からは届かない見込み。未実測。
- `allocate`（posix_fallocate 相当）は `stream_ops.allocate` として
  実装したが、Pyodide の syscall 層が呼ぶかは未確認。
- ディレクトリの `open` では backend handle を開かない
  （`fsSync.open` がディレクトリを受け付けるか未規定のため）。
  `os.open(dir, O_RDONLY)` + `os.listdir(fd)` のような fd 経由の
  一覧取得が動くかは未実測。
- `stat.mode` は権限のみ・種別込みの両方を受け付ける実装にした。
  `utimes` の引数形（ミリ秒数値）は仮定であり、親の実装と要すり合わせ。
- site-packages をマウント対象に含める場合の pip（micropip）動作、
  ctypes の `.so` 読み込み（動的リンクが FS 経由で読む経路）は未検証。

## threading シム（Pyodide 協調実行、2026-12-16）

pthread 有効ビルドは動的リンク（numpy/opencv wheel、ctypes side
module）を失うため不採用。代わりに JSPI stack switching による
協調スレッドを実装した（`src/display/python-shim/_avfs_threading.py`
本体、`threading.py` / `_thread.py` / `queue.py` 薄皮）。

### 方式判断の実測根拠（Pyodide 314.0.8、Node 24）

- `pyodide.ffi.run_sync(awaitable)` が `runPythonAsync` の
  promising スタック上で同期コードを中断・再開できる
  （`can_run_sync()` は promising スタック内でのみ True）。
- 中断中に別スタックで Python を再入実行しても壊れず、
  2 スタックが sleep で交互進行する。contextvars はスタックごとに
  保持される（`current_thread` / `threading.local` の基盤）。
- JS から Python callable を `callWithOptions({promising: true})`
  で開始できる。よって「1 スレッド = 1 promising スタック」とし、
  ブロッキング点（sleep / lock / join / Event.wait / Condition.wait
  等）で JS Promise へ `run_sync` して切り替える真の協調スレッドが
  可能。ジェネレータ型 target 限定の代替方式は不要だった。
- `threading` は Pyodide 起動時点で baseline に入っており、
  sys.path 先頭に置くだけでは差し替わらない。Worker が実行ごとに
  `sys.modules['threading']` をシムへ差し替え、baseline モジュール
  （`concurrent.futures._base` / `logging` / `asyncio.*` / `zipfile`
  / `subprocess`）が掴んだ本物 threading 参照もシムへ張り替える。
  張り替えないと `Future.result()` が本物 Condition で待って
  協調スレッドと噛み合わず timeout する（実測）。
- `_thread` は builtin が sys.path より優先されるため、Worker が
  明示ロードして `sys.modules['_thread']` へ差し込む。
- stdlib `queue.SimpleQueue` は C 実装（`_queue`）で本物ロックに
  ブロックし Worker 全体が止まる（ThreadPoolExecutor でハング実測）。
  `queue.py` シムが stdlib queue を読み込んだ上で SimpleQueue だけ
  協調版に差し替える。Queue 等は Python 実装でそのまま使える。

### 実装範囲

- `Thread`（target/args/kwargs/name/daemon、start/join(timeout)/
  is_alive/ident/native_id、run 上書き・サブクラス、Timer）、
  `Lock` / `RLock`（FIFO 公平、blocking/timeout、with 文、
  `_release_save`/`_acquire_restore`/`_at_fork_reinit`）、
  `Event`、`Condition`（wait/notify/notify_all/wait_for）、
  `Semaphore` / `BoundedSemaphore`、`Barrier`（BrokenBarrierError）、
  `local`、`current_thread` / `main_thread` / `active_count` /
  `enumerate` / `get_ident` / `stack_size`、`excepthook` +
  `ExceptHookArgs`、`_register_atexit` / `_dangling` / `_active`。
- `time.sleep` の協調化: `import threading` 時に差し替え、
  promising スタック外では元の sleep に戻す。sleep(0) は yield。
- 非 daemon スレッドは main 終了後も Worker が完了まで待つ
  （`_register_atexit` 分も先に実行。ThreadPoolExecutor の
  `_python_exit` がこれで動く）。daemon スレッドは実行終了時に
  abort 例外で畳み、次 run（warm 再利用）へ漏らさない。
- 表示シムとの共存: GUI ループの `poll_events`（Atomics.wait で
  Worker 全体を止める）は他スレッドが居る場合上限 5ms に切り、
  poll 後に 1 回譲る。tk mainloop 中に ticker スレッドが進むことを
  実測。cv2 waitKey / PySide6 exec も同じ poll 経路で恩恵を受ける。
- QThread 接続（2026-12-16 実装済み）: PySide6 シム QtCore の
  QThread が本シムの Thread 上で run()/exec ループを回し、
  Signal の AutoConnection は受信側帰属スレッドへ queued 配送
  する（GUI 更新は GUI スレッドで処理）。moveToThread と
  QTimer 帰属も対応。詳細と制限は docs/wayland.md の
  PySide6 節 QThread 項。JSPI 無し環境では QThread.start /
  wait も RuntimeError になる。

### 検証（`test/python-threading.test.js`、実 Pyodide + 実 Worker）

2 スレッド交互進行（A0 B0 A1 B1 …）、Lock 競合 counter=200 と
timeout、RLock 再入、Event/Condition/Semaphore/Barrier、local 分離、
サブクラス、Timer、excepthook、queue.Queue producer/consumer、
`_thread.start_new_thread`、logging、ThreadPoolExecutor
（submit×4 → result）、join timeout、非 daemon の main 後完了待ち、
warm 再利用時の状態分離と daemon 破棄、tk mainloop 中のスレッド進行。
既存 python / python-display / python-numpy-cv2 テストも通過。

### 残制限

- プリエンプション無し。CPU バウンドなスレッドは yield 点
  （sleep / ブロッキング API）まで他スレッドを止める。numpy 等の
  C 拡張内の長時間処理も同様に切り替わらない。
- JSPI が無い環境（Safari 等、`can_run_sync()` が False）では
  `Thread.start` とブロッキング操作が RuntimeError になる
  （非ブロッキング操作は動く）。ブラウザ実機での JSPI 有無は未確認
  （Node 24 / Chrome 系は対応見込み）。
- C 実装のブロッキングプリミティブ（本物 `_thread` ロックを掴んだ
  baseline 内部、C 拡張内のロック）は協調化できない。ブロックすると
  Worker 全体が止まる。
- main が例外終了した場合は非 daemon スレッドの join を待たずに
  abort する（実 Python は待つ）。
- `threading.local` サブクラスの `__init__` は生成スレッドでのみ
  呼ばれる。`settrace` / `setprofile` は保存のみで適用されない。
- GUI ループ中のスレッド進行速度は poll 上限と描画周期に律速される
  （高負荷時は tick 周期が大きく伸びる実測あり）。

## tkinter 本家/シム切替（2026-12-17）

`import tkinter` は既定で現行シム（日本語グリフ内蔵）を使う。
本家 Tcl/Tk 9.0（`_tkinter` side module + XWayland シム中継）は
`options.tkinter='native'` か `env.AVFS_TKINTER=native` の明示
指定で有効化し、資産約 5MB はその実行時にのみ遅延取得する。
既定をシムにするのは、本家が X コアフォントのみで日本語表示が
後退するため。配線詳細は `docs/wayland.md`「本家 tkinter」節。

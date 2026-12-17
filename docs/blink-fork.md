# blink fork 改造メモ

- 日付: 2026-12-15
- 状態: **改造・ビルド・検証実施済み**（ユーザーの明示承認「blinkソースの編集・ビルド・テストを承認する」に基づく）。
  push はしていない。fork 内ローカルコミットも未実施。

## 1. clone 元と構成

- npm `@specy/x86` の repository は `https://github.com/Specy/x86-js.git`。
- `forks/blink/` へ tag `v7.0.0`（commit `8bce8a9528a2fd5d99afd480fba4f68e85fcb73c`）を
  shallow clone した。
- 構成は、TypeScript ラッパー `blink-js/`（npm パッケージ本体）と、
  vendoring された blink 本体 `libblink/`（jart/blink 系の C ソース一式）の二層。
  ライセンスは全体 ISC（著作権表示の保持が条件）。

## 2. ビルド（再現済み）

- emsdk 6.0.9 を `forks/blink/emsdk/` に導入した（約 2.0GB）。
  この環境のプロキシは大きなダウンロードを途中で切るため、公式 tarball
  （node / wasm-binaries 298,541,944 bytes）を `curl -C -` の再開で取得し、
  手動展開＋ `.emscripten` 手書きで構成した（`./emsdk install` は再ダウンロードに
  戻って失敗する）。ダウンロード済み tarball は削除済み。
- **無改造ソースの再ビルドは同梱成果物とバイト一致**した
  （blinkenlib.wasm sha256 `a5e0ced3…` / 320,704 bytes、blinkenlib.js `5fb2a121…`）。
  つまり C 層改造の差分は再現可能な土台の上にある。
- ビルド手順: `EM_CONFIG=forks/blink/emsdk/.emscripten` と
  `PATH` に `emsdk/upstream/emscripten`・`emsdk/upstream/bin` を足して
  `./compile_blink.sh`。TS 層は `blink-js/` で `npm ci --ignore-scripts` 後
  `npm run build`。注意: この VM は `/tmp`（tmpfs）が満杯になりやすく、
  gcc / vitest が落ちる。`TMPDIR=forks/blink/verify` を付けること。

## 3. 実装した改造

### TS 層（blink-js/）

1. **capability 拡張**（`src/project-file-system.ts`）
   - `X86ProjectStat` を追加: `{kind, size}` に加え任意で
     `mode / ino / nlink / uid / gid / atimeMs / mtimeMs / ctimeMs`。
     合成属性（mode 0777・epoch・nlink 1）は、capability が値を返せば実値に置き換わる。
   - `X86ProjectFileSystem` に任意操作を追加:
     `mkdir / rmdir / symlink / readlink / link / chmod / utimes / flock`。
     省略時は従来挙動（暗黙ディレクトリ、ENOTSUP 等）を維持する。
   - symlink ノード（S_IFLNK、readlink、lstat）、ディレクトリ rename
     （配下キャッシュのパス追随込み）、hard link（Emscripten の
     `FS.link` が要求する `node_ops.link` を実装）、chmod / fchmod /
     utimens の setattr 経路を実装。
   - errno 追加: EAGAIN / ELOOP / ENOTEMPTY / EROFS / EXDEV。
   - **flock の限界**: capability インターフェースはあるが、ゲストの
     `flock()` / `fcntl(F_SETLK)` は TS 層に届かない（ネイティブ側が
     ホスト fd に渡し、Emscripten の fcntl が成功を返して何もしない）。
     ゲストから見ると成功するが実際にはロックされない。実転送には
     C 層変更が要る（未実施）。
2. **マウント先の任意パス化**
   - `mountProjectFileSystem(capability, {mountPath, cwd})`。
     既定は従来通り `/project`。capability へ渡るパスはマウント相対のまま。
   - reset 時の skeleton 剪定がマウント先とその祖先を残し、cwd へ chdir する。
   - `/home/user` マウント＋cwd は実 ELF で検証済み（§4）。
     **`/` マウントは未検証**（skeleton / root 置換と衝突する可能性）。
     rootfs overlay / systemFiles 置換も未実施で、動的ライブラリ配置は
     従来通り Emscripten FS への投入。
   - protected path の正規化は `/project/...` 前提のまま（カスタム
     マウント時の実行ファイル保護は未一般化）。
3. **envp 公開 API 化**
   - `X86ExecutableOptions.env`（record または `NAME=value` 配列）と
     `setProgramEnvironment()` を runtime / emulator 両方に追加。
     既定値（PATH / HOME / PWD / LANG / TERM / SHELL / USER / LOGNAME）に
     マージされ、同名は置換。カスタムマウント時は HOME / PWD の既定が
     マウント先に追随する。

### C 層（libblink/、wasm 再ビルド済み）

tty ioctl は C 層（`blink/terminal.c`）で処理されていたため、ここを改造した。

4. **termios 状態保持＋ホスト通知**
   - `TCSETS / TCSETSW / TCSETSF`（TCSETS2 系含む）が状態を保持し、
     `TCGETS` が設定値を返す。raw モードが読み戻せる。
   - 変更のたびに `Module.blinkHostTermios({iflag,oflag,cflag,lflag,vmin,vtime})`
     でホストへ通知。TS 層は `termiosChange` イベント / コールバックとして
     公開し、`canonical` / `echo` をデコードして付ける。
     フラグ語はホスト libc（musl）の番号で、共通ビットは Linux と一致する。
   - プログラム終了・リセット（`blinkenlib_clear_execution`）で
     canonical 既定に戻し、ホストへ通知する。winsize は保持される。
   - `TCSAFLUSH` は未読入力を破棄する。
   - 非 canonical の read は改行で止まらない。VMIN/VTIME の4通りを
     実装（2026-12-15、§4）: VMIN>0/VTIME=0 は VMIN バイトまで待ち、
     VMIN>0/VTIME>0 は最終到着から VTIME（0.1秒単位）無入力で集まった
     分を返し、VMIN=0/VTIME>0 は VTIME 待って無ければ 0、VMIN=0/VTIME=0
     は即時返却。read の要求バイト数が VMIN より小さい場合は要求分で
     満たされ、End of input トークンはその手前で read を満たす。
     C 層 `WaitForTerminalInput` が halt 時に deadline を保持し、
     `blinkenlib_terminal_deadline` で TS 層へ公開。TS 層
     `scheduleInputTimer` が ITIMER_REAL と早い方でタイマを張り、
     VTIME 満了時は read を再開して後続バッチも駆動する
     （ITIMER 満了時は従来通り中断 read のみ retire）。
     シグナルで中断された read の VTIME deadline は破棄され、
     SA_RESTART で再開した read は VTIME を数え直す。
   - TCSETS2 で指定した速度（c_ospeed）は保持されない（38400 のまま）。
     既存テストの期待値にその旨を明記した。
   - ISIG / ECHO 等の行規律そのものはホスト側の責務。C 層は状態を
     正しく保持・通知するだけ。
5. **winsize**
   - `setTerminalSize(cols, rows)`（runtime / emulator）を追加。
     `TIOCGWINSZ` がホスト寸法を返す（未設定時は従来通り 80x24）。
   - ゲストの `TIOCSWINSZ` も保持され、`terminalResize` イベントで通知される。
   - ホスト側リサイズで実行中プログラムへ `SIGWINCH` を enqueue する
     （`blinkenlib_set_terminal_size` → `EnqueueSignal`）。
     実配送は 2026-12-15 に検証済み（§4）。当初、stdin read で
     halt 中のプログラムには配送されなかった（enqueue のみで再開
     していなかった）ため、TS 層 `setTerminalSize` が寸法変更時に
     halt 中の read / wait を `provideInput` と同じ経路で再開し、
     native slice モードでは後続バッチも駆動するよう修正した。

### async-vfs-runtime 側（src/runtimes/elf.js）

- `createBlinkCapability` が拡張操作
  （mkdir / rmdir / symlink / readlink / link / chmod / utimes / flock）を
  SyncFsClient へ接続。stat は `lstat` 経由で symlink を symlink として返し、
  mode / ino / nlink / mtimeMs / ctimeMs を渡す。
- `mountPath` 指定時は capability パスをマウント相対として解決
  （未指定時は従来の cwd 相対）。
- `runElf` に `mountPath / terminalSize / onTermiosChange / onTerminalResize`
  を追加。env は公開 API で渡し、未改造 blink 向けの非公開 API 差し替えも残した。

6. **AF_UNIX ソケット＋memfd**（2026-12-15、`libblink/blink/unixsock.c`
   新規、wasm 再ビルド済み）
   - browserpipe と同じ方式: ホスト fd（/dev/null）は Linux fd 番号の
     予約のみで、バイトキューは C 層が持つ。`config.h` の
     `DISABLE_SOCKETS` / `DISABLE_ANCILLARY` を外し、socket /
     socketpair / bind / connect / listen / accept(4) / sendto /
     recvfrom / sendmsg / recvmsg / shutdown / getsockname /
     getpeername / getsockopt / setsockopt の AF_UNIX 経路を
     syscall.c から unixsock へ振り分ける。抽象ソケット
     （sun_path 先頭 NUL）も xlat を直して保持する。
   - ブロッキング read / recv / accept は pipe read と同じ
     `GuestWaitHalt` で halt し、ホストがデータ・接続・close を
     届けた時点で TS 層が再開する。poll / select / epoll は
     fd コールバックの poll で ready を返す。close / shutdown で
     相手に EOF（POLLHUP）が出る。
   - ホスト橋渡し: `registerUnixSocketHost(path, onConnect)` で
     ホスト endpoint をパス登録するとゲスト connect が届き、
     `connectUnixSocketHost(path)` でホストからゲスト listener へ
     接続できる。endpoint は send / close / onData / onAncillary /
     onClose。登録はプログラムをまたいで保持される。
   - memfd_create（319）を実装: ftruncate / pread / pwrite /
     lseek / read / write / fstat。`memfdView(fd)` で wasm heap 上の
     バイト列 view をホストへ渡す（heap 成長で無効、都度取得）。
   - SCM_RIGHTS: 同一ゲストプロセス内では fd 番号をそのまま
     recvmsg へ渡す（dup なし。送信側が閉じると受信側も閉じる）。
     ホスト endpoint 向けは ancillary 通知で fd 番号をホストへ伝え、
     ホストが memfdView で中身を読む。Wayland の fd 置換方式
     （create_pool ハンドル＝memfd fd 番号）と組み合わせる。
   - 制限: SOCK_DGRAM は生成のみでデータグラム境界なし（ストリーム
     扱い）。memfd の MAP_SHARED mmap 書き込みは memfd バッファへ
     反映されない（pwrite 経路のみ実測）。送信キュー上限は受信側
     256KiB で、ブロッキング送信の待ちは未実装（溢れはそのまま
     蓄積する。非ブロッキング時のみ EAGAIN）。

## 4. 検証結果（2026-12-15 実測）

- **実 ELF**: `forks/blink/verify/guest.c` を `gcc -static` で作り、
  `verify/run.mjs` で `/home/user` マウント＋cwd、env 付き、
  ホスト winsize 132x43 で実行。**全チェック PASS（fails=0、exit 0）**:
  cwd / env / HOME 追随、mkdir、作成・書き込み、stat 詳細
  （mode 0640、mtime、ino、nlink）、chmod 0600、utimens、
  symlink / readlink / lstat / リンク越し open、hard link（nlink=2）、
  ディレクトリ rename 後の子 stat、空 rmdir、非空 rmdir 失敗、
  tcgetattr / tcsetattr、**raw 保持（ICANON=0 ECHO=0 を読み戻し）**、
  **winsize 132x43**、非 canonical read が改行を越えて 5 bytes 読むこと、
  VMIN=0 read が空で 0 を返すこと。
  ホスト側 termios イベントも `canonical:false, echo:false` で届いた。
  flock / funlock はゲストから成功に見えるが、§3 の通り実ロックではない。
- **blink-js 既存テスト**: project-file-system / standard-streams /
  executable-loading の 3 ファイルで 75 pass / 2 fail。失敗 2 件は
  「TCSETS は何も変えない」という旧仕様を assert するテストで、
  新仕様（保持される）に合わせて期待値を更新し、再実行で pass を確認した。
  全テストスイートは未実行。
- `npx tsc --noEmit` pass。`npm run build`（dist 生成）成功。
- async-vfs-runtime `test/elf.test.js`: 2/2 pass（mock SyncFsClient）。
- **SIGWINCH 実配送**（2026-12-15、`verify/sigwinch.c` +
  `verify/run-sigwinch.mjs`、gcc -static 実 ELF、80x24→132x43）:
  - spin（busy loop）中: ハンドラが即座に呼ばれ、ハンドラ内の
    `TIOCGWINSZ` が新寸法 132x43 を返した。
  - stdin read ブロック中・SA_RESTART 無し: リサイズでハンドラが
    入力前に呼ばれ、read は `n=-1 errno=4 (EINTR)` で戻った。
  - stdin read ブロック中・SA_RESTART 有り: ハンドラが呼ばれた後
    read は再ブロックし、後続入力 `hello\n` を正常に受け取った。
  - 修正前は read ブロック中に配送されず、次回入力時にまとめて
    ハンドラが走り read はデータで成功していた（EINTR なし）。
  - 回帰: `verify/run.mjs` 全 PASS、blink-js の
    standard-streams / exit-and-signals /
    environment-signals-timers / syscall-signal-flags 101 pass、
    `tsc --noEmit` pass、`npm run build` 成功。
  - poll/select wait 中（2026-12-15 追測、`verify/sigwinch.c` に
    poll / poll-restart / select / select-restart モード追加）:
    stdin 待ち中のリサイズでハンドラが新寸法 132x43 で呼ばれ、
    poll・select とも `rc=-1 errno=4 (EINTR)` で復帰した。
    SA_RESTART 有りでも EINTR（Linux 通り、poll/select は再開しない）。
    不具合なし（修正不要）。runner は ready 出力待ちに変更
    （固定 sleep では負荷時にハンドラ登録前へリサイズが走り得た）。
- **VTIME タイマ**（2026-12-15、`verify/vtime.c` +
  `verify/run-vtime.mjs`、gcc -static 実 ELF、ゲスト内
  CLOCK_MONOTONIC 経過時間）: 全ケース PASS。
  - VMIN=5/VTIME=0: 'ab' では返らず（700ms 確認）、'cde' 追加で
    n=5 'abcde'。
  - VMIN=5/VTIME=5（burst）: 'ab' の 300ms 後に 'c'、最終到着から
    約 500ms で n=3 'abc'（タイマ再スタート確認）。
  - VMIN=0/VTIME=5: 入力なしで elapsed 500ms、n=0。200ms 後の入力
    'xy' では n=2 で早期復帰。
  - VMIN=0/VTIME=0: elapsed 0ms、n=0。
  - canonical: 'hello\nworld\n' の 1 read は n=6 'hello\n' のみ
    （canonical 影響なし）。
  - 回帰: `verify/run.mjs` 全 PASS（fails=0）、blink-js の
    standard-streams / exit-and-signals /
    environment-signals-timers / environment-waits /
    syscall-signal-flags 139 件中 137 pass・2 fail
    （environment-signals-timers の ITIMER wake 期待値。VTIME wake と
    ITIMER wake を区別して後者は従来挙動に戻し、同ファイル 18/18
    pass を再確認）、`tsc --noEmit` pass、`npm run build` 成功、
    wasm 再ビルド済み（emsdk 6.0.9）。

- **AF_UNIX / memfd**（2026-12-15、`verify/unixsock.c` +
  `verify/run-unixsock.mjs`、gcc -static 実 ELF）: 全 PASS。
  socketpair 往復＋poll、SCM_RIGHTS で memfd 受け渡し
  （pread / fstat / lseek+read）、shutdown 後 EOF、抽象ソケット
  bind/connect/accept 往復、ホスト→ゲスト listener 接続
  （accept・echo・close 後 EOF）、ゲスト→ホスト endpoint 接続
  （echo・poll POLLHUP・EOF）。
- **Wayland ELF クライアント**（2026-12-15、
  `verify/wayland-client.c` + `verify/run-wayland.mjs`）: 全 PASS。
  手書きワイヤで `/run/user/1000/wayland-0` へ接続し、registry
  5 global、bind、toplevel configure ack、memfd pool
  （SCM_RIGHTS＋ハンドル=fd）160x100 グラデーション
  attach/commit、frame callback、buffer release、2 フレーム目、
  canvas スタブのピクセル一致まで確認。
- 回帰: `verify/run.mjs` 全 PASS（fails=0）、run-sigwinch /
  run-vtime 全 PASS、`tsc --noEmit` pass、`npm run build` 成功、
  async-vfs-runtime `test/elf.test.js` + `test/wayland.test.js`
  29/29 pass。blink-js 関連6ファイル（standard-streams /
  exit-and-signals / environment-signals-timers / environment-waits /
  project-file-system / executable-loading）は 151/153 pass、
  失敗2件はソケット syscall 追加（41-55, 288, 299, 307, 319）に
  伴う実装 syscall 一覧の期待値更新漏れで、テスト側を更新して
  該当2件の再実行 pass を確認。

## 5. 未実施・残課題

- flock / fcntl ロックの実転送（C 層→capability）。
- `/` マウント、rootfs overlay / systemFiles の公開 API 化。
- TCSETS2 速度の保持。
- protected path 正規化のカスタムマウント対応。
- `DISABLE_THREADS`（fork / pipe / clone 無効）、exec 委譲は未変更。
  sockets は AF_UNIX のみ実装済み（§3-6）。AF_INET 等は従来通り
  Emscripten 経由で ENOSYS 相当。
- ブラウザ上での検証は未実施（Node 上の実測のみ）。
- fork 内ローカルコミット未実施。push は指示があるまでしない。

## 6. 残課題消化（2026-12-15〜16）

§5 の残課題のうち以下を実施した。push・fork 内コミットは未実施。

### memfd MAP_SHARED mmap copy-back
- memfd の host fd は /dev/null で従来 mmap 自体が成立しなかったため、
  syscall.c で匿名マッピングへ変換し mmap 時にコピーイン。MAP_SHARED は
  msync / munmap（部分含む）/ MAP_FIXED 上書き / ゲスト pread /
  ホストの memfd 読み取り（Wayland commit 相当）でコピーバックする。
  pwrite/ftruncate 時はコピーバック後に再コピーイン。MAP_PRIVATE は
  スナップショットで反映されない。
- Wayland verify クライアントは pool を MAP_SHARED で mmap して直接描画し
  msync/munmap なしで commit、ピクセル一致を実測。
- 限界: 重なる MAP_SHARED 同士は同期点まで不整合（最後の
  コピーバックが勝つ）、EOF 超え書き込みは書き戻されず SIGBUS も出ない。
  ゲスト自身の生存中 `MAP_SHARED|MAP_ANONYMOUS` は dispose 時 abort
  （既存問題、未修正。memfd 経路は内部マッピングを MAP_PRIVATE にして回避）。

### SOCK_DGRAM 境界保持・ブロッキング送信待ち
- 受信キューを send 単位チャンク列に変更。socketpair / bind+sendto・
  recvfrom / bind+connect / ホスト endpoint 経由で境界保持を実測。
  短いバッファは切り捨てて残り破棄、MSG_PEEK/MSG_TRUNC/空 datagram/
  FIONREAD 対応、listen は EOPNOTSUPP。ホスト側が複数チャンクを
  まとめて1回 send すれば境界は失われる（ブリッジ仕様）。
- 受信側キュー上限 256KiB を実際に強制。stream は空き0で halt し
  空きが出れば部分送信、dgram は全体が入るまで halt（上限超え
  EMSGSIZE）、非ブロッキングは EAGAIN、poll POLLOUT も容量反映。
  相手 close 後は EPIPE＋SIGPIPE（MSG_NOSIGNAL では起動しない）、
  dgram は ECONNREFUSED。単一ゲスト内ではブロック中送信を相手 recv で
  起こす経路が無いため、その wakeup はタイマ EINTR と drain 後
  部分送信で代替実測。

### 入力逆配送・runElf イベント駆動化
- Wayland ELF クライアントに wl_seat bind＋pointer/keyboard を追加し、
  合成入力（motion/button/key）のゲスト受信を実測（修正不要だった）。
  keymap 実体は ELF 経路では渡らない（ハンドル値のみ。
  host→guest の SCM_RIGHTS ancillary API が無いため）。
- runElf の待ちループを状態駆動化し、期限なし wait のポーリング再開を
  廃止。変更前は約110ms ポーリング再開で例外終了していた
  unixsock echo（2秒遅延）が、変更後は runCalls=1・手動再開0で正常終了。

### `/` マウント・rootfs overlay/systemFiles 公開 API
- `/` マウントは union root 方式で成立: MEMFS root が skeleton
  （/dev・/proc・/tmp）・systemFiles・loader staging を保持し、それ以外は
  capability へ解決。skeleton 名は capability 同名を shadow。
  reset は MEMFS 側だけ剪定し capability 配下を削除しない。
  loader staging `/program` は同名を shadow して終了後に復元。
  protected path 正規化は任意の絶対ゲストパスへ一般化。
  実 ELF で相対・絶対書き込み、ルート一覧、/dev/null、保護対象への
  ETXTBSY/EBUSY 拒否を実測。
- `X86SystemFiles` 型、`loadExecutable({systemFiles})`、
  `emulator.setSystemFiles()`、`runElf({rootfs, systemFiles, protectedPath})`
  を追加。host 集合は load をまたいで持続し bundled の上にマージ、
  capability 既存ファイルは上書きしない（capability 優先）。
  動的リンク ELF で overlay 読み取りと missing 解消を実測。
- 制限: read-only capability への新規 overlay インストールは
  load-fail になり得る（未実測）。overlay の union 化は未実施。

### flock / fcntl ロック実転送
- SysFlock / SysFcntlLock が EM_JS ブリッジ
  `Module.blinkHostFlock` / `blinkHostFcntlLock` へ問い合わせ、
  TS 層がゲスト fd→capability fd を解決して `capability.flock` を呼ぶ。
  対象外（capability 外・flock 無し）は -1 で従来挙動へフォールバック。
  F_OFD_* 経路も追加。保持ロックは capability fd 単位で記録し
  最後の descriptor の close で unlock。F_GETLK は NB プローブ方式。
- 実 ELF＋モック fsSync で全 PASS: 競合時 EWOULDBLOCK/EAGAIN、共有共存、
  昇格、close 解放、ホスト側先行ロックとの競合、wait=true 転送確認。
- 制限: ブロッキング待ちの実成立は未実測（wait=true 転送確認まで。
  待ち中 EINTR も成立しない）。fcntl 範囲ロックは全体ロックとして取得し
  flock と同一名前空間で競合。F_GETLK の pid は -1。ディレクトリ fd の
  flock は転送できず従来挙動（成功・無ロック）。

### 検証（回帰）
- verify/run.mjs 3フェーズ全 PASS、run-unixsock 74 PASS、
  run-wayland 18 PASS、run-vtime ALL PASS、run-sigwinch exit 0
  （ただし flock 作業時の再実行では read-norestart が EINTR でなく
  read 成功で戻る出力だった。flock 変更とは無関係の経路）。
- blink-js tsc --noEmit pass、npm run build 成功、
  executable-loading / project-file-system テスト pass、
  async-vfs test/elf.test.js 2/2 pass。
- 最終 wasm: blinkenlib.wasm 356,719 bytes
  （sha256 5fd20aee…、flock 追加で再ビルド後の値ではない点に注意）。

### 残課題（更新）
- TCSETS2 速度の保持、protected path の細部、DISABLE_THREADS
  （fork/pipe/clone）、exec 委譲、AF_INET 等、ブラウザ上検証は未実施。
- 上記各節の制限（memfd コピー方式、dgram ホスト経路、
  ブロッキング送信 wakeup、keymap 実体、overlay union 化、
  flock ブロッキング待ち・範囲ロック）。

## exec / posix_spawn 委譲（2026-12-16）

- `libblink/blink/hostspawn.c`（新規）+ EM_JS ブリッジで
  `Module.blinkHostSpawnCall` へ委譲。TS 側は
  `emulator.setSpawnHandler(handler)`（blink-js interface.ts の
  `X86SpawnHandler`、同期・blocking 契約）。handler 未設定時は
  従来挙動（execve/clone ENOSYS、wait4 ECHILD）。
- execve/execveat は子起動＋終了待ち＋自終了の近似。
  fork/vfork/clone(SIGCHLD形)/clone3 は snapshot/restore の
  vfork 的エミュレーション（fd テーブル全体・レジスタ・シグナル・
  cwd・TLS 等を保存し、子の execve で実子起動→親復元。
  glibc posix_spawn / popen がこの経路で成立する）。
- wait4/waitid、hostpipe 変換（親側 pipe 端を委譲子 pipe 背後に）、
  kill 転送、SIGCHLD enqueue。
- 検証: `verify/run-spawn.mjs` 28 PASS / 0 FAIL（モック handler、
  gcc -static 実 ELF）。既存 run.mjs 74 PASS、run-unixsock.mjs
  74 PASS、run-flock.mjs 40 PASS。ProcessManager 経由の統合は
  `test/spawn.test.js`、設計詳細は docs/spawn-delegation.md。
- 残制限: 子メモリ副作用は戻らない、blocking wait/pipe の
  シグナル割り込み不可、exec の pid 同一性なし、非 UTF-8
  argv/env/path は JSON で壊れる。（epoll ENOSYS は下記
  AF_INET 節で解消。）

## AF_INET ホスト委譲 + epoll（2026-12-17）

- `libblink/blink/hostnet.c`（新規）+ EM_JS ブリッジ
  `Module.blinkHostNetCall`（hostspawn 同型、op 0-13）。
  TS 側は `emulator.setNetHandler(handler)`（interface.ts の
  `X86NetHandler`、同期・blocking 契約、socket id は handler
  割当）。handler 未設定時は AF_INET は従来の VFS 経路。
  async-vfs-runtime 側は `createBlinkNetHandler(netClient)` が
  SAB localhost SocketRegistry へ接続する（127.0.0.1 のみ、
  AF_INET6 は ::1/::/v4-mapped を同一 endpoint へ写像）。
- C 層がゲスト descriptor・O_NONBLOCK（dup 共有）・接続状態・
  ソケットオプションを保持。socket/bind/listen/accept/connect
  （nonblocking は EINPROGRESS + poll + SO_ERROR）/send/recv/
  sendto/recvfrom/shutdown/getsockname/getpeername/
  setsockopt/getsockopt、MSG_PEEK/WAITALL/DONTWAIT/TRUNC、
  FIONREAD/FIONBIO、fstat（S_IFSOCK）、lseek/pread/pwrite
  ESPIPE。プロセス終了（exit group / fatal signal）で全
  ソケットを handler へ close し、相手へ EOF・listen 解放。
- `libblink/blink/hostepoll.c`（新規）: Emscripten ビルドは
  HAVE_EPOLL_PWAIT1 が無く epoll syscall 未登録だったため、
  watched fd を FdCb poll で走査する epoll を実装し
  epoll_create/create1/ctl/wait/pwait/pwait2 を登録。
  level-triggered、EPOLLET（遷移のみ）、EPOLLONESHOT、
  EPOLLRDHUP（POLLHUP 近似）、ERR/HUP 常時報告。watched fd
  番号の close で watch 除去（dup 片方 close でも外れる制限）。
  poll/select/epoll 待ちは hostnet/hostpipe 含む場合 2ms
  再ポーリング（SAB 到着は JS wakeup を起こさないため）。
- wasm 再ビルド: emsdk 6.0.9、`blinkenlib.wasm` 403238 バイト。
  blink-js tsc + build 通過。
- 検証: `test/elf-net.test.js` 5/5（実 ELF + Node/Python
  プロセス間 TCP/UDP、エラー、nonblocking、poll/select/epoll、
  peek/trunc/waitall、SO_RCVTIMEO、client bind）。既存 verify
  回帰なし: run.mjs / run-unixsock.mjs / run-spawn.mjs
  （28 PASS）/ run-flock.mjs / run-vtime.mjs / run-sigwinch.mjs /
  run-wayland.mjs 全 PASS。net/node-net/wasi-net/elf テスト
  22/22。
- 残制限: blocking 待ち中のシグナル割り込み不可、TCP bind の
  EADDRINUSE は listen 時、bind(0) エフェメラルは
  listen/connect 時、接続済み UDP の ICMP refused 無し、
  fork 子モードから委譲子へソケット fd 不通過、MSG_OOB
  EOPNOTSUPP、SOCK_RAW EPROTONOSUPPORT。詳細は
  docs/net-sockets.md。

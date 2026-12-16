# 対話 stdin とパイプライン同時実行

- 日付: 2026-12-15

## stdin SAB リングバッファ（src/vfs/protocol.js）

- `createStdinChannel(capacity = 64KiB)` が SAB を作る。ヘッダ
  `Int32[4] = [writePos, readPos, writerClosed, readerClosed]`＋データ領域。
  pos は単調増加カウンタ、実位置は `pos % capacity`。
- ゲスト側 `StdinReader.read(n)` はブロッキング（`Atomics.wait`）。
  データが来るか、writerClosed でバッファが空（EOF）になるまで待つ。
  `readAvailable(n)` はノンブロッキング、`available` / `eof` で状態判定。
  `close()` は readerClosed を立てる（fd 0 を閉じた）。
- ホスト側 `StdinWriter.write(bytes)` はノンブロッキングで入った分だけ
  返す（メインスレッドは `Atomics.wait` できない）。満杯・readerClosed・
  close 後は 0。`close()` が EOF 通知。`onDrain(cb)` は readPos が
  進んだら呼ぶ（`Atomics.waitAsync`、無ければポーリング）。
- 溢れ方針: **ドロップしない**。ProcessManager が JS キューに保持し、
  ゲストが読んで空いたら流し込む。キューには上限（高水位マーク）と
  drain 通知がある（後述）。

## ProcessManager

- `spawn(spec)` はプロセスごとに stdin チャネルを発行し init で
  `stdinSab` を渡す。
  - `spec.stdinData`: 起動時に流して EOF（従来互換）。
  - `spec.stdinPipe: true`: 対話 stdin を開いたままにし、
    ハンドルの `writeStdin(data)` / `closeStdin()` で操作する。
  - どちらも無ければ即 EOF（従来の空 stdin と同じ）。
  - `writeStdin` は readerClosed なら `false` を返す（EPIPE 相当の通知）。
  - stdin バックプレッシャ: JS キュー上限
    `spec.stdinQueueLimitBytes`（既定 1MiB、`Infinity` で無制限＝従来）。
    上限は高水位マークで、`writeStdin` はデータを受け付けた上で
    キューが上限以上なら `false` を返す（Node stream と同じ意味論。
    既存呼び出し互換のため false でもドロップしない。false を無視して
    書き続ければキューは伸びる）。キューが上限未満に戻ると drain を
    通知する: `spec.onStdinDrain(info)` /
    `handle.onStdinDrain(cb)`（解除関数を返す）/
    `handle.waitStdinDrain()`（解除で `true`、終了・readerClosed で
    `false`）。`info = {queuedBytes, limitBytes, closed}`、通知は非同期。
    `handle.stdinQueuedBytes` / `stdinBufferedBytes`（キュー＋リング）/
    `stdinBackpressured` / `stdinQueueLimitBytes` で状態を読める。
    不正な上限値（負数・NaN）は spawn 前に `RangeError`。
  - java ランタイムへは従来の `stdin` / `stdin-close` メッセージも
    併送する（java worker がリングバッファ未接続のため。接続後は
    `legacyStdinMessages: false` で止める）。
- `pipeline(specs, options)`: 全段を同時起動し、前段 stdout を
  後段 stdin へ流す（キャプチャ逐次実行ではない）。
  - スロットは `PoolLimiter.acquireAll` で一括確保する。段数分の
    同時実行が保証されるまで起動しない（上流がパイプ詰まりで止まり
    下流がスロット待ちになるデッドロックの回避）。
  - 段が終了したら次段の stdin を閉じる（EOF 伝播。滞留分を
    流し切ってから閉じる）。
  - 下流が先に終了し上流がさらに書こうとしたら上流を kill する
    （SIGPIPE 相当、終了コード 137。`options.sigpipe: false` で
    無効化でき、その場合書き込みはドロップされる）。
  - バックプレッシャ: 下流キューが上限（下流 spec の
    `stdinQueueLimitBytes`、無ければ `options.stdinQueueLimitBytes`、
    既定 1MiB）に達したら後続チャンクはリンク側 pending に保留し、
    下流 drain で再開する。pending も上限を超える場合は
    `options.stdinOverflow` で処理する:
    - `'kill'`（既定）: 上流を kill（137）。保留分は流し切ってから
      EOF。超過チャンク以降は捨てる。
    - `'drop'`: 超過分を捨て上流は継続（`sigpipe: false` 時の既定）。
    - `'buffer'`: 従来どおり無制限に溜める（無損失）。
    worker へ stdout 停止を伝える経路が無いため、無損失・有界・
    上流継続は三立しない。滞留の上限は概ね
    リング容量＋下流キュー（上限＋1チャンク）＋pending（上限＋1チャンク）。
  - 終了コードは最終段。`options.pipefail: true` なら最初の非 0。
  - 戻り値 `{pids, stages, links, exit: Promise<{code, codes}>, kill()}`。
    `kill()` は全段を kill する。`links[i]` は
    `{pendingBytes, blocked, overflowed}` の読み取り専用ビュー。
- ジョブ管理の最小形:
  - `spawn` の戻り値の `exit` を待たなければバックグラウンド実行。
  - `list()`: 実行中＋終了済み未回収ジョブの一覧 `{pid, runtime, state}`。
  - `wait(pid)`: 終了を待ってジョブを回収する。未知の pid は `null`。
    回収されない終了ジョブは 128 件まで保持し、古いものから捨てる。
  - `kill(pid)`: pid 指定 kill。対象が無ければ `false`。
  - シェル本体（`&` / `jobs` / `fg` / `bg` の構文）は作らない。

## バイナリ stdout

- worker が `{type: 'stdout', data}` の `data` に `Uint8Array` /
  `ArrayBuffer` / TypedArray・DataView を入れて送ると、ProcessManager は
  文字列化せず `Uint8Array`（所有コピー、view の byteOffset 尊重）に
  正規化する。pipeline ではそのまま次段 stdin へバイト列で流れる。
- 受け取り側: `spec.onStdout` にはテキストは文字列（従来互換）、
  バイナリは `Uint8Array` が渡る。`spec.onStdoutBytes` を指定すると
  全出力がバイト列で渡る（テキストは UTF-8 エンコードされ、
  `onStdout` は呼ばれない）。`spec.stdoutBinary: true` でも
  `onStdout` へ常に `Uint8Array` が渡る。stderr も同様
  （`onStderrBytes`、バイナリ素通し）。
- **worker 側は未対応（担当外ファイルのため未変更）**: 現状の worker は
  すべて stdout をテキスト化してから送るため、実ランタイムのバイナリ
  出力は manager に届く前に壊れる。対応には次が要る:
  - `src/workers/guest.js` `guest.stdout.write` / `guest.stderr.write`:
    非文字列は `TextDecoder` でなく `Uint8Array` のまま postMessage。
  - `src/workers/node.worker.js` stdout/stderr: 同上。
  - `src/workers/python.worker.js`: `String(t)` 化。Pyodide の
    stdout write は文字列前提のため、バイト列経路
    （`sys.stdout.buffer` 相当）の別途設計が要る。
  - `src/workers/java.worker.js`: 行単位テキスト（print 前提）。
  manager 層と pipeline の素通しはフェイク Worker テストで実測済みだが、
  実ランタイム経由のバイナリ往復は未実測。

## ゲスト側の接続

- `src/workers/guest.js`: `msg.stdinSab` があれば `StdinReader` を
  `guest.stdin`（`read` / `readAvailable` / `available` / `eof` / `close`）
  として渡す。無ければ従来の stdinData 固定バイト列。
- WASI（src/runtimes/wasi.js）: fd 0 の `fd_read` はブロッキング read に
  直結。`fd_close(0)` で readerClosed。`poll_oneoff` の stdin fd_read
  購読は `available > 0 || eof` で ready 判定し、どちらも無くタイマーも
  無ければ到着までブロックする。`nbytes` は `available`。
- Node（src/runtimes/node.js、src/workers/node.worker.js）:
  `fs.readFileSync(0)`（EOF まで）、`fs.readSync(0, ...)`、
  `process.stdin`（`readSync` / `readAllSync` / `on('data'|'end')` は
  5ms ポーリング、`isTTY: false`）。child_process / worker_threads の子も
  node.worker が stdin チャネルを発行するので同じ経路で読める
  （並行作業の node runtime 改修に合わせて接続）。
- ELF / clang worker は `guest.stdin` をそのまま渡しているので、
  アダプタ側が `read` を呼べば対話 stdin になる（elf の
  `toStdinReader` は同期 read を await する形で互換）。
- **python worker**: init の `msg.stdinSab` から `StdinReader` を作り、
  実行ごとに `pyodide.setStdin({read})` でブロッキング read へつなぐ
  （2026-12-15 接続済み）。warm pool 再利用時は currentGuest 経由で
  reader が差し替わる。実 Pyodide で input() の対話待ち・
  sys.stdin.read() の分割書き込み＋EOF・即時 EOF の EOFError を実測。

## 検証（test/stdin-pipeline.test.js、14/14 pass）

- リングバッファ単体: 部分書き込み・ラップ・EOF・readerClosed。
- worker_threads ゲストのブロッキング read が書き込みを待つこと。
- 実 Node Worker（worker_threads シム）: `readFileSync(0)` が EOF まで
  ブロックし、対話書き込みを受け取ること。
- 2 段パイプライン: 5000 行（リング容量 64KiB 超）を流し、
  デッドロックせず全量届くこと。pipefail、SIGPIPE 相当 kill。
- jobs: list / wait / kill。
- 実 WASI wasm（clang `--target=wasm32 -nostdlib` で自作した cat）:
  EOF 前にエコーが返る（対話的）こと、EOF で正常終了すること。
- バイナリ stdout（フェイク Worker）: `onStdoutBytes` 全バイト列化、
  `onStdout` テキスト互換＋バイナリ素通し（byteOffset 付き view 含む）、
  pipeline で全バイト値 0–255 を含む 768 バイトが文字列化されず往復。
- stdin バックプレッシャ: 上限到達で `writeStdin` が `false`、
  drain コールバック／`waitStdinDrain()` 通知、読み進めると無損失で
  全量届くこと。pipeline overflow の kill/drop/buffer 各モードで
  滞留が有界（buffer は無制限・無損失）であること。

## 未実装・残課題

- シグナル配送（SIGINT/SIGTERM 等）。kill は Worker 終了のみ。
- tty raw モードは blink 側作業（termios）。stdin はパイプ意味論のみで
  `isatty` は false 相当。
- worker 側の stdout テキスト化（上記「バイナリ stdout」節）。
  manager/pipeline 層は対応済みだが実ランタイム経由は未実測。
- worker への stdout フロー制御（停止/再開通知）が無いため、pipeline の
  有界滞留は overflow 時の kill/drop と引き換えになる。

## Python tty / raw モード（2026-12-15）

- `spec.stdinIsTty: true` で Python の stdin/stdout/stderr が tty になる
  （`isatty()` True）。`spec.terminalSize {cols, rows}` と
  `handle.resizeTerminal(cols, rows)` で寸法を渡し、
  `os.get_terminal_size` / `shutil.get_terminal_size` がそれを返す。
- Pyodide の setStdin が作る tty ops には ioctl_tcgets/tcsets が無く
  Emscripten がダミー（全ゼロ・80x24）を返すため、stream.tty.ops に
  実状態を返す ops を差し込む。Python termios だけでなく
  fcntl.ioctl(TIOCGWINSZ) や C 拡張の tcgetattr まで実値になる。
  `tty.setraw` / `tcsetattr` のたびに
  `spec.onTermiosChange({canonical, echo, isig, lflag, iflag, oflag})`
  が呼ばれる（blink fork の termiosChange と同形）。ホスト側は
  canonical/echo に応じてキー即時送信・エコー・行編集を切り替える。
- 非 tty では従来どおり tcgetattr は ENOTTY。
- 実 Pyodide で実測: isatty、寸法132x43、setraw で canonical/echo
  False 通知、1バイト read、tcsetattr 復元で True 通知。
- 制限: SIGWINCH 配送なし（寸法は次回 get_terminal_size / ioctl で反映）。
  ISIG の信号生成はホスト側の責務（Ctrl+C バイトを送るか kill するか）。

## C/WASI termios 拡張（2026-12-15）

WASI preview1 に termios/ioctl が無く wasi-libc sysroot にも
termios.h が無いため、`avfs_tty` 拡張 import とゲスト側スタブで補う。

- ホスト: `createWasiImports({tty: {isTty, cols, rows, onTermiosChange}})`
  が `ttyImports` を返し、wasi worker が `avfs_tty` モジュールとして
  渡す。`spec.stdinIsTty` / `spec.terminalSize` /
  `handle.resizeTerminal` / `spec.onTermiosChange` は Python/ELF と共通。
- ゲスト: `src/guest/termios.h` を include パスに置き
  `src/guest/termios.c` を一緒にリンクする。tcgetattr/tcsetattr/
  cfmakeraw/cfsetispeed 等と ioctl（TCGETS/TCSETS/TIOCGWINSZ/
  TIOCSWINSZ）を実装。struct termios レイアウトはヘッダとホストで一致。
- 非 tty では isatty が 0 になり tcgetattr は ENOTTY(59)。
  tty オプション未指定時は従来挙動（stdio は character device）。
- 実測: ホスト clang でスタブ込みコンパイルし、isatty・初期termios・
  winsize 132x43・cfmakeraw→tcsetattr で canonical/echo False 通知・
  1バイト read・復元通知、非 tty で ENOTTY を確認。
- 制限: 無改造バイナリは対象外（再コンパイル＋スタブリンクが必要）。
  SIGWINCH 配送なし。

## VTIME タイマ（2026-12-15）

非canonicalモードの VMIN/VTIME 4通りの意味論を
`StdinReader.readTimed(length, {vmin, vtimeMs})` として実装し、
Python（setStdin read）と C/WASI（fd_read）の両方で
termios 状態の cc[VMIN]/cc[VTIME] を反映するようにした。
canonicalモードは従来どおり。

実測（SABリング単体）: VMIN=0/VTIME=500ms は空で約500ms待って返却、
VMIN=0/VTIME=0 は即時、VMIN=5/VTIME=300ms は2バイトで止まると
部分返却、VMIN=3/VTIME=0 は3バイト集まるまで待機。
ELF/blink 側は fork 内で別途実施中。

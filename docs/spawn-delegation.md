# exec / posix_spawn 委譲（ProcessManager）

- 日付: 2026-12-16

fork 自体は実装しない。C/WASI は wasm の実行状態を複製できず原理的に
不可、blink は `DISABLE_THREADS` 解除が大規模なため対象外。代わりに
子プロセス起動を ProcessManager へ委譲し、fork+exec / posix_spawn
パターンを成立させる。

## 共通経路（src/process/spawn.js、src/process/manager.js）

- 親ゲストは同期実行でブロックしているため、委譲は FS と同じ SAB
  同期 RPC（`createSyncChannel` + `syncCall`）で行う。要求は
  `spawn` / `wait` / `kill` の3種。
- ProcessManager は wasi / elf / node / python のプロセスへ既定で
  委譲チャネルを発行する（`spec.spawn: false` で無効）。init の
  `spawnSab` / `spawnPipes` からゲスト側 `SpawnClient` を作る
  （`src/workers/guest.js` の `guest.spawnClient`）。
- 親子間 pipe は stdin 用 SAB リングの流用。リングは起動時に
  12本×32KiB をまとめて発行し、pipe を close するまで再利用されない
  （close し忘れは fd リークと同様にいずれ EAGAIN）。
  - 子 stdin: 親が `PipeWriter` で書き、manager が子へポンプ。
    親が閉じると子の stdin が EOF。子が先に終了すると読み側が
    閉じ、親の書き込みは EPIPE。
  - 子 stdout/stderr: manager がリングへ書き、親が `PipeReader` で
    読む。親が読まない間は manager 側キューに滞留する（上限なし）。
- stdio 指定: `inherit` / `pipe` / `null` / `{mode:'file', path, append}`。
  - inherit stdout/stderr は親の出力先（`onStdout` 等）へ流れる。
  - inherit stdin は exec 時のみ親の stdin リングを引き継ぐ
    （親は wait でブロックしているため競合しない。子終了でリングは
    閉じる）。非 exec の inherit stdin は EOF。
  - file は manager が VFS へ直接読み書きする（stdout は書き込み
    チェーンで逐次反映、wait 完了時点で flush 済み）。
- 実行ファイル解決と形式判定は起動前に manager が行い、ENOENT /
  ENOEXEC を同期的に返す（posix_spawn のエラー報告と同じ意味論）。
  - `/` を含まない名前は PATH 検索（`searchPath: false` で無効。
    execve / posix_spawn は検索なし、posix_spawnp / execvp は検索あり）。
  - 形式判定（`detectExecutable`）: ELF→elf（blink）、wasm→wasi、
    `.js/.mjs/.cjs`→node、`.py`→python、shebang は node / python のみ
    （sh 等は ENOEXEC）。node 子の `process.argv` は
    `['node', 解決パス, ...argv.slice(1)]`。
  - 子実行ファイルの読み取りは manager の `fsAsync` / `readFile`
    オプション、無ければ親の grants で daemon へ attach した
    AsyncFsClient で行う。`fsAsync` を渡す場合はそのセッション権限で
    読むため、親ゲストの grants より広くなり得る点に注意。
- 委譲子は pool limiter を通らない（親がスロット保持のまま wait
  するため、通すとデッドロックし得る）。代わりに同時実行総数
  `maxDelegatedChildren`（既定32）と深さ上限8で抑える。超過は EAGAIN。
- wait: pid 指定 / -1（任意の子）、WNOHANG 対応。回収済み・子なしは
  ECHILD。プロセスグループ wait は EINVAL。
- kill: signal 0（存在確認）と 1/2/6/9/15 を Worker 終了として
  実施し、wait status にシグナルを残す。その他は EINVAL。
  SIGSTOP/SIGCONT 等の停止・再開は無い。
- 親が終了すると委譲子は kill される（孤児化しない）。バックグラウンド
  子を残して親だけ終了するパターンは成立しない。
- 子の cwd / env / grants は親から引き継ぎ、spawn ごとに上書き可能。
  `options.elfModuleUrl` も引き継ぐ。

## C/WASI（avfs_spawn 拡張 + src/guest/spawn.{h,c}）

termios / Wayland 拡張と同じく、再コンパイル＋スタブリンクが前提。
無改造 wasm バイナリは対象外。

- ホスト: `createWasiImports({spawn: SpawnClient, pid})` が
  `spawnImports` を返し、wasi worker が `avfs_spawn` モジュールとして
  渡す。要求は JSON、結果は `[pid, stdinFd, stdoutFd, stderrFd]`。
  pipe fd は通常の WASI fd として read/write/close/poll_oneoff が
  使える（nonblock 対応、poll は pipe の ready 判定込み）。
- ゲスト: `src/guest/spawn.h`（+ `src/guest/sys/wait.h`）と
  `src/guest/spawn.c` をリンクする。
  - `posix_spawn` / `posix_spawnp`: file action は addopen
    （fd 0/1/2 のみ）/ addclose（0/1/2）/ adddup2（pipe 端を
    0/1/2 へ）/ addchdir に対応。attr flags は無視。
  - `pipe` / `pipe2`: 仮 fd（10000番台）を返し、spawn 接続時に
    実 pipe fd が `fd_renumber` で仮 fd 番号へ移る。接続されなかった
    仮 fd は読み書きできない。
  - `waitpid` / `wait` / `kill` / `getpid`。
  - `execve` / `execv` / `execvp` / `execl` / `execlp`: 子起動＋
    終了待ち＋自終了の近似。pid 同一性は無く、親の fd は子実行中も
    開いたまま（CLOEXEC 相当の後始末は無い）。spawn 失敗時は
    errno を返して戻る。
  - `system` / `popen` / `pclose`: シェルを介さない単純な空白分割
    のみ（クォート・パイプ・リダイレクト未対応）。

## ELF/blink（forks/blink）

無改造の静的 ELF がそのまま使える（スタブ不要）。`runElf({spawnClient})`
が emulator の `setSpawnHandler` へ配線する（`createBlinkSpawnHandler`、
src/runtimes/elf.js）。handler 未設定時は従来挙動（execve/clone は
ENOSYS、wait4 は ECHILD）。

- **execve / execveat（通常）**: 子起動＋終了待ち＋自終了の近似。
  pid 同一性は無く、signal 死は 128+signal の exit になる。
  spawn 失敗は -1+errno で戻る。
- **fork / vfork / clone(SIGCHLD形) / clone3**: snapshot/restore による
  vfork 的エミュレーション。レジスタ・xmm/fpu・シグナル状態・cwd・
  fd テーブル全体（dup 保存）・TLS・red zone・共有スタック上位
  （fork のみ）を保存して fake pid（10000〜）で子モードに入り、
  子の execve で実子を起動して親を復元する。子が exec せず exit
  した場合は終了コードを記録して親を復元する。子モード中の
  fork 再帰は EAGAIN。
  - glibc posix_spawn はこの経路で成立する（file action は子モードで
    実行され、fd 0/1/2 の分類から stdio 指定に変換される。
    spawn 失敗時は glibc の error pipe 経路で errno が返る）。
  - 子のメモリ書き込みは戻らない（heap/グローバル/mmap の変更は
    残る）。fd 番号は snapshot dup の分だけ実 fork より大きくなる。
    ディレクトリ stream 位置は復元されない。stdio 以外の fd は
    ホスト子へ渡らない。
- **wait4 / waitid**: fake pid / -1 / pgid 近似、WNOHANG / WNOWAIT、
  rusage ゼロ、waitid siginfo。終了観測時に SIGCHLD を enqueue
  （pause で SIGCHLD のみ待つゲストは起きない）。
- **hostpipe**: 親側 pipe 端を委譲子 pipe 背後の fd に変換。
  read/write/poll/FIONREAD/close/dup/nonblock 対応。poll/select は
  hostpipe を含むと再 poll（busy-wait 2ms）になる。epoll は
  blink ビルド自体が未対応で ENOSYS。
- **kill**: 委譲子へ転送、signal 0、-1 は全委譲子。getppid/getpgid/
  getsid/setsid/setpgid は fake 子向けにローカル回答（転送なし）。
- 非 UTF-8 の argv/env/path は JSON 経由で壊れる。closed/cloexec の
  stdio と逆向き pipe stdio は /dev/null 化。ファイル stdio の
  offset は共有されない（append のみ転送）。

## 検証（test/spawn.test.js）

- 実 WASI（ホスト clang + spawn.c）: posix_spawn で Node 子を起動し
  stdin/stdout pipe 往復＋終了コード7、popen で WASI 子（終了コード3）、
  system で Node 子、存在しないコマンドで ENOENT、WNOHANG、
  kill(9) 後の wait が signal 9、子なし wait で ECHILD。
- 実 WASI execve 近似: 子（Node）の出力が親の stdout に流れ、
  親プロセスの終了コードが子の7になる。
- 実 ELF（gcc -static + blink dist）: posix_spawn + pipe file action で
  ELF 子の stdout を親が読み、waitpid 終了コード5、ENOENT。
  execve 近似で親終了コードが子の5になる。
- blink 単体検証 `forks/blink/verify/run-spawn.mjs`（モック handler）:
  28 PASS / 0 FAIL（execve、posix_spawn/p、popen 相当、双方向 cat、
  fork+exec、fork+_exit、kill、WNOHANG、waitid、SIGCHLD、file
  redirect、clone3、handler 無し従来挙動）。
  既存 verify/run.mjs 74 PASS、run-unixsock.mjs 74 PASS、
  run-flock.mjs 40 PASS。
- 既存テスト: process / wasi / elf / stdin-pipeline が回帰なし。

## 残制限

- fork 後、子が exec せず並行処理を続けるパターンは不可。
  C/WASI に fork は無く、blink は vfork 的エミュレーション
  （子は exec か exit まで親メモリ上で走り、メモリ副作用が残る）。
- シグナル配送は kill（Worker 終了）のみ。SIGCHLD ハンドラは
  waitpid 戻りでしか観測できない。blocking read / wait 中の
  シグナル割り込みは無い。
- 親終了で子も kill される。セッション・プロセスグループ・
  制御端末の概念は無い。
- Python 子の `sys.argv` は未接続（python worker が argv を
  使っていない）。Node ゲストからの委譲（child_process の
  ProcessManager 経由化）は未実施で、従来の nested Worker 方式のまま。
- 子 stdout を親が読まない場合、manager 側キューが無制限に溜まる。

# ELF / clang アダプタ調査メモ

- 対象: `src/runtimes/elf.js`（blink ベース `@specy/x86`）、`src/runtimes/clang.js`（YoWASP）
- 日付: 2026-12-15
- 根拠: browser-ide の参考実装（`src/workers/elf.worker.ts`、`src/workers/clang.worker.ts`、`src/core/toolchain.ts`）のコード読みのみ。**実 CDN 取得・実機実行による実測はしていない。** 分からないことは「未確認」と明記する。

## 1. ELF（@specy/x86 / blink）

### 1.1 参考実装から分かる API 形

- 資産: `https://cdn.jsdelivr.net/npm/@specy/x86@7.0.0/dist/index.mjs` を入口に、相対チャンク（`disassembler-*.mjs`、`elf.mjs`、`wasm/blinkenlib.js`、`wasm/nasm.mjs`）と wasm 資産、`assets/linux/` 配下の glibc 一式（ld-linux / libc / libm / libstdc++ / libgcc_s 等）を遅延取得する構成。
- `createX86Emulator({ callbacks: { stdout, stderr, inputRequest, unimplementedSyscall } })` でエミュレータを作る。
- `loadExecutable(bytes, { argv0, arguments })` が `{ pie, needed, missing }` を返す。動的リンクの不足ライブラリはここで分かる。
- `mountProjectFileSystem(capability)` で FS を差し込む。capability の形は次の通りで、全て同期コールバックである。

  ```text
  performInstruction(serial, operation)
  open(path, {access, create, exclusive, truncate, append}) -> fd
  close(fd) / pread(fd, position, length) / pwrite(fd, position, bytes)
  truncate(path, length) / ftruncate(fd, length)
  stat(path) -> {kind, size} | undefined
  fstat(fd) -> {kind, size}
  list(path) -> [{name, kind}]
  rename(from, to) / remove(path)
  ```

- 実行は `run(limit)` を命令数スライス（参考実装は 2000万命令）で区切って繰り返す。`stopReason.kind` が `limit` / `wait`（sleep 等、`getWaitRequest` + `resumeWait`）/ `input`（入力待ち、`provideInput` で応答、EOF は `END_OF_INPUT` シンボル）/ `signal` / `load-fail` 等を取る。無制限に回すと blink 側の監視で長時間 CPU を使うプログラムが SIGXCPU で殺される、というのが参考実装の知見。
- マウントは `loadExecutable` の後・実行前でないと外れる。後始末は `clearExecution()` してから `mountProjectFileSystem(null)` する順序が必要。

### 1.2 マウント境界の制約（本設計の最大の未解決点）

- 参考実装では capability はゲスト `/project` へのマウントとして扱われ、ゲスト初期 cwd は `/project`。capability へ渡るパスはマウント相対であり、**ゲストが `/project` の外へ出るパス（`../` 等）は blink 側でマウント外として処理され、capability へ届かない**。そのため参考実装の遅延FSも、収集ルート内の除外ディレクトリにしか効かなかった。
- つまり現行の公開 API のままでは、ゲストが `/home/user/workspace/a.txt` のような実パスで open することはできない。本プロジェクトの `createBlinkCapability(fsSync, { root, cwd })` は「ゲスト絶対パスを root 配下へ写す」解決を実装してあるが、blink が実際に渡してくるパスがマウント相対である限り、見える範囲はマウント配下に限られる。root / cwd の指定は、その範囲内での写像を決めるものになる。
- rootfs（dpkg/apt で入れた `/usr/bin` 等）は capability 経由ではなく、`emulator.runtime.systemFiles`（Map）へ全体投入する形で配置されている。これは公開 API ではなく、バージョン固定前提の内部構造への依存。symlink は実体コピーとして展開し、multiarch ライブラリは複数パスへ複製する等の吸収が参考実装側に入っている。同一FS基盤の overlay（下層 rootfs＋上層書き込み）として扱うには、この投入方式の置き換えが要る。
- 環境変数も公開 API が無く、開始時に呼ばれるネイティブ関数 `blinkenlibSetProgramArguments` を包んで envp を差し替える方式になっている（非公開 API 前提）。
- capability に無い操作: `mkdir` 相当（空ディレクトリ作成は参考実装でも暗黙保持のみ）、`symlink` / `readlink`、`chmod` / `utimes`、`stat` の mode / mtime / nlink / ino、flock。ゲスト側でこれらがどう振る舞うか（blink 内蔵 FS 側で処理されるのか、失敗するのか）は**未確認**。
- ゲスト内 fork / exec / スレッドが blink 側でどう処理され、capability の fd が fork 先と共有されるかは**未確認**。exec 先が wasm / スクリプト等の非 ELF だった場合にホストへ委譲する口は、参考実装の範囲では見当たらない。

### 1.3 未確認事項と確認方法

1. capability へ渡るパスの正確な形（マウント相対か、絶対か、先頭 `/` の有無、cwd 変更時の追随）。→ 実資産で `open` / `list` の引数を記録するプローブ実行。
2. 複数マウント・任意パス capability の可否（`mountProjectFileSystem` 以外の口があるか）。→ 資産の型定義 / README / dist 内の export 一覧の確認。
3. `mkdir` / symlink / chmod 等の syscall が capability の無い状態でどうなるか。→ 該当操作を行う ELF でのプローブ。
4. fork した子プロセスからの capability 呼び出しと fd 共有。→ fork する ELF でのプローブ。
5. エミュレータを複数同時生成した場合のメモリ・競合（同時実行の前提）。→ 2インスタンス同時実行のプローブ。

## 2. clang（YoWASP）

### 2.1 参考実装から分かる API 形

- 資産: `https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/gen/bundle.js` が入口で、`import.meta.url` 相対に wasm 資産を取得する。sysroot は同パッケージの `gen/llvm-resources.tar`。初回約23MB、以後キャッシュ、というのが参考実装の記録。
- 公開 API は commands 形式のみ確認できている。

  ```text
  commands[name](args, filesTree, { stdout, stderr, decodeASCII, fetchProgress })
    -> Promise<出力ツリー>
  コンパイルエラー時は { code, files } を持つ Exit 例外
  ```

  入力も出力もネストしたツリーオブジェクト（葉は Uint8Array）で、実行中の FS アクセスを差し込む口は無い。`clang` / `clang++` / `wasm-ld` がこの形で使われている。
- sysroot は wasi-libc のみで emscripten 用ヘッダ・ライブラリは無い。`clang -shared`（Emscripten 互換サイドモジュール生成）は参考実装が2段階実行（`-target wasm32-unknown-emscripten -fPIC -c` → `wasm-ld --shared`）へ変換して実現している。つまりドライバの通常動作に必要な資源は bundle 内に揃っているが、それは commands API 経由でしか使えていない。
- 出力ツリーは全体を表すとは限らないため、参考実装でも「manifest にあって出力に無いファイルの削除」は反映していない。本プロジェクトの `runClangTree` も同じ扱いにしてある。

### 2.2 直接 WASI 実行の可否（未確認）

`runClangWasi` は「clang/lld の wasm バイナリを取り出して WASI 実行する」入口として書いてあるが、次は全て**未確認**である。

1. bundle.js / llvm-resources.tar の中身として、個別の clang.wasm / lld.wasm と sysroot ファイル群を取り出せる形になっているか。commands API が内部で WASI 実行しているのか、別の実行方式かも含め未確認。
2. clang ドライバが cc1 / lld 等の子プロセスをどう起動するか。wasm 内で完結する（同一モジュール内の関数呼び出し等）のか、ホスト側の spawn 委譲が要るのか。WASI にはプロセス生成が無いため、ここが直接実行の成否を分ける可能性が高い。
3. リソースパス（sysroot の場所、ドライバが探す実行ファイルパス、argv[0] の意味）の期待値。WASI preopen の見せ方（`/` に sysroot とワークスペースをどう重ねるか）が決まらないと include 探索が通らない。
4. wasm の import 形（`wasi_snapshot_preview1` のみか、`env` 等の追加 import があるか）、memory の export 有無、スレッド（SharedArrayBuffer）要否。
5. `-shared` の2段階変換が直接実行でも維持できるか。

確認方法は、資産を取得して中身の一覧と bundle.js の構造を読むこと、および取り出せた wasm を最小 WASI import で instantiate して `_start` の挙動（引数・終了コード・stderr）を見るプローブである。本メモ作成時点では実施していない。

### 2.3 当面の位置付け

- `runClangTree`（manifest 方式）が当面の実経路。cwd 配下収集＋差分書き戻しのため、同時コンパイルは別 Worker で可能だが、include 探索範囲は収集範囲内に限られ、コンパイル中のソース変更は検出できない（manifest に version は記録してあるので、将来の検出追加は可能）。
- `runClangWasi` は入口の骨格のみ。wasmBytes の入手方法が確定するまでは使えない。

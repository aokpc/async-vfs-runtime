# async-vfs-runtime

ブラウザ上で Node.js / C / Python / Linux ELF / Java を、**同一の非同期FS基盤**の上で
**同時実行**するための新規プロジェクト。browser-ide（staticode）とは独立で、
設計は [docs/DESIGN.md](docs/DESIGN.md) を参照。
staticode（browser-ide）への統合ステップは
[docs/staticode-integration.md](docs/staticode-integration.md) を参照。

## shell（GitHub Pages）

最小shellを https://aokpc.github.io/async-vfs-runtime/ で公開している
（`index.html`＋`src/shell/main.js`、旧デモは `demo.html`）。
組み込み（ls/cat/echo/cd等）と `node -e` / `node <file.js>` /
`python -c` / `python <file.py>`、`java <file.java>` / `java Hello.java` /
`java-gui`、`clang main.c -o main.wasm` / `wasi main.wasm`、
`elf <file.elf>` / `elf hello.elf` が実行でき、ファイルはOPFS
（不可時はIndexedDB）へ永続化される。PythonはCDNからPyodideを取得し、
Java/clang/ELF資産は `assets/` に同梱する（合計約179MB、単一ファイルは
100MB未満）。GitHub PagesはCOOP/COEPヘッダを設定できないため、
`coi-serviceworker.js`（code-static方式）がService Workerでヘッダを
後付けしてcross-origin isolationを成立させる。

shell画面にはWaylandコンポジタcanvasのオーバーレイがあり、右上の
「Wayland」ボタン、`wayland` コマンド、オーバーレイの閉じるボタンで
CSS `display` により表示切替できる。Python cv2/tk/PySide6/pygame、C/WASI、
Java GUI（XWayland経由）等が新規windowを開くと自動表示し、手動で
閉じた後は既存windowのcommitだけでは再表示せず、新規windowで再表示
する。非表示中はcanvas描画を止めるが、commit受付・バッファrelease・
frame callbackは進める。`wayland-demo` で確認用windowを開ける。

## 構成

```text
メインスレッド（UI / ProcessManager / AsyncFsClient）
        │ MessagePort
VFS デーモン Worker（AsyncVFS: inode / handle / lock / watch / ACL / mount）
        │ SAB 同期RPC（プロセス専用）＋ MessagePort
ゲスト Worker × N（1プロセス＝1 Worker）
  node / wasi(C実行) / python(Pyodide) / elf(blink fork) /
  clang(YoWASP抽出) / java(OpenJDK Zero)
```

- 書き込みは write syscall ごとの write-through。スナップショット収集・
  終了時書き戻しは存在しないため、別プロセス・エディタから即座に見える。
- 同期ゲスト（C / Python / ELF / Java / Node `*Sync`）は自分の Worker で
  `Atomics.wait` し、デーモン内部は非同期 I/O のまま進む。
  Node の callback / promises API は真に非同期（MessagePort）。
- 同時実行数の上限は実行系ごとの pool（node 8 / wasi 8 / elf 4 /
  python 動的（コア数・端末メモリで2〜6、メモリ予算512MB）/ clang 2、設定可能）だけで決まる。
  Python は warm pool（既定2個事前起動・再利用、ヒープ256MB超でリサイクル）を持つ。
  詳細は [docs/python-concurrency.md](docs/python-concurrency.md)。
- 対話 stdin は SAB リングバッファ、パイプラインは全段同時起動。
  詳細は [docs/stdin-pipeline.md](docs/stdin-pipeline.md)。
- exec / posix_spawn は ProcessManager へ委譲され、子は別 Worker で
  実行される（fork 自体は無し）。詳細は
  [docs/spawn-delegation.md](docs/spawn-delegation.md)。

## 使い方

```sh
npm test          # Node 上のテスト（clang 長時間テスト含むと数分級）
npm run serve     # COOP/COEP 付きで http://localhost:8321/ を配信
```

デモページで Node プロセス2つを同時起動し、同一ファイルへ append できる。
検証ページ（`?verify=python,clang,elf`）とランナー `scripts/verify-browser.mjs`
でブラウザ実測ができる。結果は [docs/browser-verification.md](docs/browser-verification.md)。

## 実装状態（2026-12-15 時点、`npm test` 66/66 pass）

| 部分 | 状態 | 検証 |
|---|---|---|
| AsyncVFS コア（inode/handle/append原子的/rename/unlink-open/flock/watch/ACL/mount/永続化） | 実装済み | `test/core.test.js` |
| SAB 同期クライアント / 非同期クライアント / デーモン | 実装済み | `test/clients.test.js`（ゲスト Worker 2つ同時 append） |
| バックエンド（OPFS / IndexedDB / チャンク化保存 / WebAccess / rootfs overlay） | 実装済み | `test/backends.test.js`＋headless Chrome 実 Worker で OPFS 実測。詳細は [docs/backends.md](docs/backends.md) |
| ProcessManager（pool・優先度・メモリ予算・warm pool・pipeline・jobs） | 実装済み | `test/process.test.js`、`test/stdin-pipeline.test.js`、ブラウザデモ E2E |
| exec / posix_spawn 委譲（C/WASI スタブ・ELF/blink・pipe/wait/kill） | 実装済み | `test/spawn.test.js`（実 WASI・実 ELF から Node/WASI/ELF 子を起動）。詳細は [docs/spawn-delegation.md](docs/spawn-delegation.md) |
| Node.js 互換層（fs / require解決 / child_process / worker_threads） | 実装済み（サブセット） | `test/node.test.js`。詳細は [docs/node-runtime.md](docs/node-runtime.md) |
| C/WASI 実行（preview1 import 実装） | 実装済み | `test/wasi.test.js`＋実 wasm で共有FSへ書けることを実測 |
| clang（YoWASP llvm.core.wasm 抽出・直接 WASI 実行、ドライバ引数互換層） | 実装済み | 共有FS上で C/C++ コンパイル＋WASI 実行、-shared を Pyodide ctypes で読めることを実測。ブラウザ Worker 内でも成立。詳細は [docs/clang-fork.md](docs/clang-fork.md) |
| Python（Pyodide カスタム Emscripten FS、warm pool） | 実装済み | ローカル Pyodide 314.0.8＋ブラウザ実CDNで実測（warm 再利用、同時 append）。詳細は [docs/python-adapter.md](docs/python-adapter.md) |
| Linux ELF（blink fork: capability拡張・任意マウント・envp・termios） | 実装済み | 実 ELF で全チェック PASS（stat詳細/symlink/hard link/raw保持/winsize）。詳細は [docs/blink-fork.md](docs/blink-fork.md) |
| Java（OpenJDK 21 Zero/Emscripten、emscripten-forge） | 実装済み | headless Chrome で実測: 共有 VFS 上の `.java` コンパイル＋実行、javac、class 実行。詳細は [docs/java-openjdk.md](docs/java-openjdk.md) |

## 未実装・既知の制約

- LLVM 自前ビルド（x86-64 ターゲット追加）は調査のみで未実行。
  変更点・規模は [docs/clang-build.md](docs/clang-build.md)。現行 clang は
  wasm32-wasi ターゲットのみ、C++ 例外は不可（libc++abi が例外なしビルド）。
- Python: mmap 未対応（ENODEV）。Emscripten ノードキャッシュの鮮度問題。
- ELF: flock がゲストから TS 層に届かず実ロックされない。fork/pipe・
  sockets・exec 委譲は未変更（DISABLE_THREADS）。SIGWINCH 実配送未検証。
- Java: 1プロセス 464MB 級・起動が重い（JRE 展開）。1インスタンス1実行で
  warm 再利用不可。stdin・jar 実行・AWT/Swing 未検証。
- Node: http/net 等は明示エラー（生ソケットが無い）。子は親の FS
  セッションを共有する。exports パターン・realpath 解決は未対応。
- FS: 複数タブで同一 FS 共有は未実装。WebAccess 実ピッカー未検証。
  チャンク化は保存のみで、メモリ上の inode.data は全体保持。
  sysroot 投入（2,345ファイル）が遅い。
- シグナル配送、シェル本体は無い。Safari/Firefox・実機は未検証。

## ディレクトリ

```text
src/vfs/       core / daemon / clients / protocol / backend-*
src/process/   manager（pool・spawn・pipeline・jobs）
src/runtimes/  node / wasi / python / elf / clang / java アダプタ
src/workers/   デーモン＋各ゲスト Worker の入口
src/demo/      デモ・検証ページ
src/shell/     GitHub Pages用最小shell＋Wayland overlay
assets/        Java / clang / ELF 同梱資産
forks/         blink / clang / openjdk（改造・資産・プローブ）
test/          node --test
docs/          設計書・アダプタ調査メモ
```

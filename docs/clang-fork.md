# clang 改造メモ（YoWASP 資産の抽出プローブと fork 方針）

- 日付: 2026-12-15
- 対象資産: `@yowasp/clang 22.0.0-git20695-13`
  （ローカル `~/workspace/clang-wasm-min/node_modules/@yowasp/clang`）
- fork 先: `forks/clang/`（github.com/YoWASP/clang を clone 済み、
  submodule llvm-src / wasi-sdk-src / wasi-libc-src は未取得）

## 1. 抽出プローブ結果（実測）

### 1.1 資産の中身

| ファイル | サイズ | 実体 |
|---|---|---|
| `gen/llvm.core.wasm` | 74,467,624 B | **素の preview1 モジュール**。import は `wasi_snapshot_preview1` 29関数のみ、export は `memory` と `_start` |
| `gen/llvm.core2.wasm` | 37,626 B | preview2 アダプタ（wasi-libc adapter）。`wasi:cli/*` 等を import し、preview1 関数を export |
| `gen/llvm.core3.wasm` / `core4.wasm` | 5,458 / 787 B | jco transpile の trampoline |
| `gen/llvm-resources.tar` | 29,634,560 B | sysroot（`include/` 2293、`lib/` 35、`share/` 138 エントリ） |
| `gen/bundle.js` | 253,926 B | jco transpile 結果＋@yowasp/runtime。resources は `usr` へマウントされる |

つまり component model 形式なのは配布形態（jco で component 化→transpile）
だけで、中核の `llvm.core.wasm` 自体は通常の WASI preview1 バイナリである。
jco 等のランタイムは不要で、自前 WASI 実装（`src/runtimes/wasi.js`）で
直接 instantiate できる。

### 1.2 直接実行の実測

共有FS（AsyncVFS + SyncFsClient、Node worker_threads 上）で実行した。

- `clang --version` → code 0、`clang version 22.1.6 ... Target: wasm32-unknown-wasip1`（約1.5秒、メモリ約18MB）
- `wasm-ld --version` → code 0、`LLD 22.1.6`
- `llvm --help` → multicall ドライバ。argv[0] で clang / clang++ / wasm-ld /
  ld.lld / llvm-ar 相当（ar/ranlib/nm/objcopy/readobj/size/strip 等）に
  振り分けられる単一バイナリ
- **ドライバ本体は失敗する**: `clang /home/user/main.c -o main.wasm` →
  `clang: error: unable to execute command: WASI does not support spawning subprocesses`。
  cc1 を子プロセス起動しようとするため。YoWASP commands API が動くのは
  ランタイム側が2段階実行を肩代わりしているからである
- **-cc1 → wasm-ld の2段階は成功する**: sysroot を FS の `/usr` へ置き
  （`DEFAULT_SYSROOT=/usr`、`CLANG_RESOURCE_DIR=/usr` でビルドされている）、
  `/tmp` を用意した上で
  - `clang -cc1 -triple wasm32-unknown-wasip1 -emit-obj -resource-dir /usr -isysroot /usr -internal-isystem /usr/include -internal-isystem /usr/include/wasm32-wasip1 -o /tmp/main.o -x c /home/user/main.c` → code 0（約2.1秒）
  - `wasm-ld -L/usr/lib/wasm32-wasip1 -L/usr/lib/wasm32-unknown-wasip1 /usr/lib/wasm32-wasip1/crt1-command.o /tmp/main.o -lc -o /home/user/main.wasm` → code 0（約2.2秒）
  - 出力 `main.wasm` 17,802 B が共有FS上に書け、ホストから読めた
- 相対パス引数は preopen 基準になる。preopen `'/'` の場合 wasi-libc の
  初期 cwd は `'/'` なので、ソース・出力は絶対パスで渡す必要がある
  （相対 `main.c` は `/main.c` を探して ENOENT になった）
- `/tmp` が無いと `unable to make temporary file` で失敗する

再現: `forks/clang/probe/compile-probe.mjs`
（sysroot 展開が前提。手順はファイル冒頭コメント）。
統合テスト: `test/clang.test.js`（資産が無い環境では skip）。

### 1.3 アダプタへの反映

`src/runtimes/clang.js` に反映済み。

- `runClangWasi`: `preopenPath` オプション追加（既定 `'/'`）、
  `TMPDIR=/tmp` を既定 env に
- `compileWasi`: ドライバ代替として -cc1 → wasm-ld の2段階を
  共有FS上で実行する最小実装（C/C++、追加引数可）

これで「ツリー収集＋書き戻し」なしに、共有FS上のソースを直接
コンパイルできる。include 探索も FS 上の実パスで行われるため、
収集範囲の制限とコンパイル中変更の不可視問題は消える。

## 2. 残る制限（抽出だけでは解決しないもの）

1. **ドライバの子プロセス起動**: ホスト側ドライバ引数互換層
   `compile()` で代替済み（§5）。fork して LLVM 側で cc1/lld を
   in-process 実行に変えるのが本筋なのは変わらないが、対応範囲外の
   引数は明示エラーになるため実用上の不足は限定的
2. **x86-64 ターゲット無し**: `LLVM_TARGETS_TO_BUILD=WebAssembly` のみ。
   ELF 生成はできない
3. **sysroot は wasi のみ**: emscripten / musl / glibc sysroot は無い。
   `-shared`（Emscripten 互換サイドモジュール）は従来通り2段階変換
4. **資産サイズ**: core.wasm 74MB＋resources 30MB。instantiate ごとに
   約1〜2秒。同時コンパイルは Worker ごとにこの常駐が要る
5. **C++ 例外**: sysroot の libc++abi は例外なしビルド
   （`__cxa_throw` / `__cxa_allocate_exception` 無し、llvm-nm 実測）。
   例外を使う C++ はリンクできない。RTTI・iostream・STL は動作する（§5）

## 3. fork 改造方針（forks/clang）

clone 済み（HEAD `944dd7c`）。ビルドは `build.sh` 一本で、
wasi-sdk 29 を取得し、tblgen（ホスト）→ llvm-driver（wasm）→
compiler-rt → wasi-libc → libcxx の順にビルドする。
LLVM フルビルドは重いため未実行。改造点と実現方法:

| 改造 | 方法 | 工数感 |
|---|---|---|
| ドライバ in-process 化 | LLVM 側で clang ドライバのジョブ実行を cc1/lld の関数呼び出しへ差し替え（YoWASP llvm-project fork へのパッチ）。または当面ホスト側ドライバ互換層で代替 | 大（LLVM パッチ）/ 中（ホスト代替） |
| x86-64 ターゲット有効化 | `LLVM_TARGETS_TO_BUILD="WebAssembly;X86"`。生成 ELF のリンクには GNU ld 相当が別途要る（lld の ELF ドライバ ld.lld は multicall に含まれる） | 小（設定）＋サイズ増 |
| 複数 sysroot | wasi-libc 以外（musl 等）を別 prefix でビルドし resources へ同梱。ドライバの `--sysroot` 切替と組み合わせる | 中 |
| FS 直接アクセス | 抽出方式で既に達成。fork 不要 | 済 |
| サイズ削減 | assertions 無効化（現行 `LLVM_ENABLE_ASSERTIONS=ON`）、不要ツール除外の追加 | 小 |

判断: 当面は抽出方式（fork なし）で進め、ドライバ互換の不足が
実用上問題になった時点で in-process 化パッチに着手するのが
費用対効果が良い。x86-64 有効化は、ELF 実行（blink）側と
組み合わせる価値が出た時点でビルドを回す。

## 4. 未確認事項

- ブラウザ Worker 内での instantiate 時間・メモリ
  （Node 実測のみ。74MB 資産の取得・キャッシュ戦略は別途）
- 同時コンパイル時のメモリ総量（Worker ごとに約18MB＋作業分）
- C++ 例外対応の libc++abi 再ビルド（fork ビルド時）

## 5. ドライバ引数互換層・C++・-shared（2026-12-15 実測）

`src/runtimes/clang.js` の `compile()` が clang ドライバ引数を解釈し
-cc1 → wasm-ld へ変換する。対応範囲は関数の doc コメント参照。
未対応引数と wasm32-wasi 以外の `--target` は明示エラー
（`stage: 'args'`）。

cc1 引数形式はドライバと異なるものがあり、実測で確認した変換:

| ドライバ | cc1 | 備考 |
|---|---|---|
| `-g` | `-debug-info-kind=constructor -dwarf-version=5` | `-g` 自体は未知引数 |
| `-fPIC` / `-fpic` | `-pic-level 2` / `1` | `-fPIC` 自体は未知引数 |
| `-fexceptions` | `-fexceptions -fcxx-exceptions -mllvm -wasm-enable-eh -mllvm -wasm-enable-sjlj` | `-fwasm-exceptions` は未知引数。`-exception-model=wasm` も未知 |
| `-fno-exceptions` | （無し） | cc1 既定が例外オフ。`-fno-exceptions` 自体は未知引数 |
| `-frtti` | （無し） | RTTI 既定オン。`-frtti` 自体は未知引数。`-fno-rtti` は可 |
| `-fno-strict-aliasing` | `-relaxed-aliasing` | 両形式とも cc1 では未知引数 |
| `-msimd128` 等 | `-target-feature +simd128` | |
| `-I/-isystem/-iquote/-idirafter/-D/-U/-O/-std=/-W/-include/-pthread` | そのまま | 実測で受付確認 |

C++ 経路の要点（実測）:

- include 順は `c++/v1` → `wasm32-wasip1` → `include`。
  c++/v1 を後ろに置くと libc++ wrapper ヘッダ（cerrno 等）が壊れる
- リンクには `libclang_rt.builtins.a` が必須
  （`__multi3` 未定義で失敗する）
- iostream / vector / string / 仮想関数 / dynamic_cast（RTTI）が
  動作し、WASI 実行で出力と終了コードを確認
- 例外は不可（§2-5）。`throw` は cc1 既定（例外オフ）で
  コンパイルエラー、`-fexceptions` でもリンク時に
  `__cxa_throw` 未定義になる

-shared（Emscripten side module、実測）:

- 手順: `-triple wasm32-unknown-emscripten -pic-level 2` で cc1、
  `wasm-ld --shared --experimental-pic --no-entry --allow-undefined
  --whole-archive --export-all --no-gc-sections` でリンク
- 生成物（615B）を実 Pyodide 314.0.8 の `ctypes.CDLL` で読み、
  `add(20, 22) == 42`、`answer() == 42` を確認
  （`forks/clang/probe/pyodide-ctypes-probe.mjs`）

検証: `test/clang.test.js`（共有FS上でドライバ形式 C/C++ コンパイル
＋WASI 実行、-shared 生成、エラー系）。高速プローブは
`forks/clang/probe/hostfs-probe.mjs`（実FSバックエンド、
`DRIVER=1` / `FLAGS=1` / `NM=1` モード）。

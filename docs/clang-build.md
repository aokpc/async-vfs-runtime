# LLVM 自前ビルド（x86-64 ターゲット追加）調査・実行記録

- 日付: 2026-12-15（調査）、2026-12-15 夜（実行開始）
- 対象: `forks/clang/`（YoWASP/clang、HEAD `944dd7c`、LLVM 22.1.0 系）
- 状態: **承認済み・実行中（未完走）。** §7 に実測記録。
  ビルドは systemd ユニット `clang-x86-build` で継続中。
  監視: `tail forks/clang/.build-logs/build-x86b.log` /
  `systemctl status clang-x86-build`。
  VM 再起動で止まった場合は `forks/clang/run-build.sh` を再実行
  （ninja/ccache の増分再開）。

## 1. ビルド手順の実態（build.sh / CI から確認）

- **emsdk は不要**。ツールチェーンは wasi-sdk 29
  （`wasi-sdk-29.0-x86_64-linux.tar.gz` を GitHub Releases から取得）で、
  LLVM 自体を `wasm32-wasip1` 向けにクロスビルドする。
  Emscripten は一切登場しない。
- submodule: `llvm-src`（YoWASP/llvm-project）、`wasi-libc-src`
  （WebAssembly/wasi-libc）。`wasi-sdk-src` は .gitmodules にあるが
  現行 build.sh は使わない。いずれも未取得。
- CI（`.github/workflows/package.yml`）: ubuntu-latest、
  依存は flex / bison / ccache（ccache 上限 10GB）、
  `MAKEFLAGS=-j$(nproc) ./build.sh`。submodule は非再帰取得＋
  llvm-src のタグ fetch。
- build.sh の段階:
  1. wasi-sdk 取得、Toolchain-WASI.cmake 生成
     （`-mcpu=lime1`、mman エミュレーション、max-memory 4GB、
     stack 8MB、**LTO 有効**、strip）
  2. ホスト向け tblgen ビルド（llvm-tblgen / clang-tblgen、MinSizeRel）
  3. wasm 向け llvm-driver ビルド（clang;lld、MinSizeRel、
     `LLVM_ENABLE_ASSERTIONS=ON`、threads OFF、static、
     `DEFAULT_SYSROOT=/usr`、`CLANG_RESOURCE_DIR=/usr`、
     不要ツールはほぼ全て OFF、ar/cxxfilt/dwarfdump/nm/objcopy/
     objdump/readobj/size/symbolizer/driver のみ ON）
  4. clang-resource-headers を wasi-prefix/usr へ手動配置
  5. compiler-rt（builtins、baremetal）→ wasi-libc → libcxx/libcxxabi
     （例外 OFF、threads ON、musl 前提フラグ）

## 2. x86-64（X86）ターゲット追加の変更点

最小差分は設定2箇所:

| 箇所 | 現行 | 変更後 |
|---|---|---|
| tblgen ビルドの `LLVM_TARGETS_TO_BUILD` | `WebAssembly` | `WebAssembly;X86` |
| llvm-driver ビルドの `LLVM_TARGETS_TO_BUILD` | `WebAssembly` | `WebAssembly;X86` |

- tblgen 側にも X86 が要る（X86 の TableGen 生成物を
  クロスビルド側が使うため）。
- lld の ELF ドライバ（ld.lld）は既に multicall に含まれている
  （抽出プローブで確認済み。docs/clang-fork.md）。
  X86 バックエンドが入れば `ld.lld` で x86-64 ELF をリンクできる見込み。
  argv[0] 名（`ld.lld` / `x86_64-linux-gnu-ld` 等）の振り分けは要実測。
- ドライバの子プロセス問題は残るため、実行形態は現行抽出方式と同じ
  2段階: `clang -cc1 -triple x86_64-linux-musl -emit-obj ...` →
  `ld.lld --static crt1.o crti.o main.o -lc ... -o a.out`。
  ドライバ互換層（ホスト側）が triple 切替を担う。
- サイズ削減として `LLVM_ENABLE_ASSERTIONS=OFF` も候補
  （現行 ON。assert 文と文字列が消え、数MB〜1割程度の削減見込み。
  ただし上流構成からの乖離になるため、まず現行再現を優先）。

## 3. x86-64 sysroot の要否

ELF を「出す」だけなら sysroot 不要だが、blink で「動かす」には
libc が要る。選択肢:

1. **freestanding（最小）**: `-ffreestanding -nostdlib`、
   自前 `_start`＋write/exit システムコール、compiler-rt builtins
   （x86_64 向けを別途ビルド）。hello world の実証には十分だが
   通常の C プログラムは書けない。
2. **musl static sysroot（推奨）**: musl を x86_64 向けにビルドし
   `/usr/x86_64-linux-musl/{include,lib}` として resources へ同梱。
   静的リンク ELF は blink でそのまま動く（既存 hello.elf も
   静的リンク、785KB）。ヘッダ＋libc.a で数MB級の追加。
   cc1 には `-isysroot` / `-internal-isystem` で明示指定する
   （wasi sysroot が `/usr` 直下を占めているため分離が必要）。
3. **glibc**: 動的ローダ・バージョンシンボル・サイズの面で不向き。
   採らない。
4. C++ まで要る場合は libcxx/libcxxabi の x86_64 ビルドも追加
   （例外・unwind の扱いが wasi 版と異なるため別途検証）。

blink 接続: 生成 ELF は共有FS上に置き、既存の ELF 実行経路
（capability 経由）でそのまま起動する。コンパイルも実行も
同一FS上なので、ツリー収集は不要。静的 musl バイナリは
rootfs への依存も小さい。

## 4. この環境での再現可能性（実測）

| 項目 | 実測値 |
|---|---|
| CPU | 4 vCPU（共有1.5コア級） |
| メモリ | 総量 7.8GB、空き available 約1.2GB（他作業と共用） |
| ディスク | 138GB 空き（十分） |
| cmake / make / gcc / clang / python3 | あり（cmake 3.28.3、gcc 13.3） |
| ninja / ccache / flex / bison / emcc | **なし** |

- flex / bison / ccache は CI 依存。導入手段（apt 可否）が未確認。
  ccache 無しでもビルド自体は可能（build.sh は
  `LLVM_CCACHE_BUILD=ON` 前提なので OFF への変更が要る）。
  ninja 無しは make で代替可能だが並列効率は落ちる。
- 規模見積もり（未実測）: llvm-src submodule 数GB、
  ビルドディレクトリ 10〜30GB、ccache 上限 10GB（CI 設定）。
  ディスクは足りる。
- 時間見積もり（未実測）: CI（ubuntu-latest 4コア）で
  フルビルドが回る構成だが、この VM は共有CPU＋メモリ逼迫のため
  数時間級。最終 LTO リンクがメモリの山で、6GB 級の上限に
  触れる可能性がある。`-j2` 程度に抑え、他作業と競合させない
  運用が前提。
- 資産サイズ見積もり（未実測）: 現行 core.wasm 74MB に対し、
  X86 バックエンド＋ELF lld で +20〜40MB 程度、合計 95〜115MB 級。
  assertions OFF で一部相殺。resources は musl sysroot 追加で
  30MB → 35MB 前後。

## 5. 抽出方式（現行）との使い分け

| | 抽出方式（現行） | 自前ビルド（X86 追加） |
|---|---|---|
| ターゲット | wasm32 のみ | wasm32＋x86-64 ELF |
| 資産 | 74MB＋30MB | 約100MB＋35MB（見積もり） |
| 保守 | 上流資産をそのまま使用 | LLVM バージョン追随・ビルド再現が自前負担 |
| 用途 | 通常の C/C++→wasm コンパイル | ELF 生成が要る場合のみ |

判断: x86-64 ELF をブラウザ内で生成する要件が確定するまでは
抽出方式が本線。自前ビルドは「ELF 生成」専用の追加資産として
分離し、通常経路の資産を膨らませないのがよい。

## 6. 次の手順（承認後）

1. flex / bison / ccache の導入可否確認（または ccache OFF 化）
2. submodule 取得（llvm-src / wasi-libc-src）
3. 現行構成（WebAssembly のみ）の再現ビルドで到達点・時間・
   メモリを実測
4. `LLVM_TARGETS_TO_BUILD="WebAssembly;X86"` で再ビルドし、
   資産サイズ差分を実測
5. freestanding hello を x86-64 ELF 化し blink で実行、
   次いで musl sysroot 同梱

## 7. 実行記録（2026-12-15 夜、実測）

承認（「clangソースの編集・submodule取得・ツールチェーン導入・
ビルド・テストを承認する」）を受けて実行した。時刻は UTC。

### 取得・導入

| 項目 | 実測 |
|---|---|
| flex/bison/ccache/ninja (apt) | 導入可。apt update＋install で約10分。ただし VM 再起動で apt 導入物は消えるため、後述の通り ninja/ccache は `forks/clang/tools/` の単体バイナリに切替 |
| submodule (depth 1) | 12:37→12:51（14分）。llvm-src 2.3GB（pack 約460MB）、wasi-libc-src 16MB |
| wasi-sdk 29 | tar.gz 114MB、展開後 388MB。clang 21.1.4-wasi-sdk |
| cmake | **システム cmake 3.28.3 では失敗**。`Platform/WASI` が無く `Unable to determine platform`（HandleLLVMOptions）。cmake 3.31.6 公式バイナリを `forks/clang/tools/` へ導入して解決 |
| swapfile | `swapon` は Operation not permitted。追加 swap 不可 |

### 再現ビルド（WebAssembly のみ）

- tblgen（ホスト、gcc、ninja -j2、333ステップ）: 約15分で完走。
- llvm-driver（wasm、2747ステップ）: 385ステップ時点で
  ランタイム再起動により強制終了。進捗率から完走は
  競合なしで約2〜3時間、競合下ではそれ以上と実測。
- 判断: 再現完走と X86 再ビルドを両方行うのは非現実的なため、
  途中状態から直接 X86 構成へ切り替えた（ccache・増分を活用）。
  したがって「現行構成の再現完走・資産サイズ実測」は未実施。
  比較基準は上流資産 74MB（抽出プローブ実測）を使う。

### X86 ビルド（実行中）

- 差分は調査通り2箇所: `build.sh` の両
  `LLVM_TARGETS_TO_BUILD` を `"WebAssembly;X86"` に変更
  （原文は `build.sh.orig`）。
- tblgen 再ビルドは ccache ヒットで約2分。
- llvm-driver 総ステップ 2854（WebAssembly のみ比 +107）。
  2026-12-15 15:22 UTC 時点で 769/2854（27%）まで進んだ後、
  ランタイム再起動で停止。systemd ユニット
  `clang-x86-build`（`run-build.sh`、ninja -j3）で再開し継続中。
- 進捗速度の実測: 競合が少ない時 約15ステップ/分、
  他作業（vite build / Chromium 等）と競合すると
  約2〜4ステップ/分まで低下。残り約2085ステップのため
  2026-12-15 15:44 UTC 時点で残り 49/2085 まで進行（再開後22分で49ステップ、約2.2ステップ/分）。この速度では残り約15時間、競合が無くなれば約2.5時間（見積もり）。
- メモリ: available は 0.5〜2.3GB で変動。-j3 でも
  コンパイル段階の OOM は未発生。最終 LTO リンクの
  メモリピークは未到達のため未実測（最大の山）。
- ディスク: llvm-build 約170MB（途中）、.ccache 約124MB（途中）。

### musl static sysroot（先行実施・完了）

- musl 1.2.5 をホスト gcc でビルド
  （`CC=gcc ./configure --target=x86_64-linux-musl --disable-shared`、
  `make AR=ar RANLIB=ranlib`）。
- 配置先 `forks/clang/musl-sysroot/usr/x86_64-linux-musl/`
  （include＋lib、合計 3.8MB、libc.a 2.7MB）。
- 生成 ELF の blink 実行確認は llvm-driver 完走後に実施する。

### 残課題

1. llvm-driver 完走（LTO リンクのメモリが最大の関門）。
   OOM の場合は `-flto=thin` 化または assertions OFF を検討。
2. compiler-rt / wasi-libc / libcxx 段階
   （flex/bison が必要な場合は tools/ へ単体導入）。
3. 生成 wasm で freestanding hello → x86-64 ELF → blink 実行、
   次いで musl sysroot で printf プログラム。
4. 資産サイズ実測と `src/runtimes/clang.js` への x86-64 経路追加。
---
## 中断決定（2026-12-16）
最終リンク（full LTO）がVMメモリ約8GBで2回OOM kill。ユーザー決定によりビルドを中断し、x86-64出力をなくす。clangはwasm32出力のみ、ELFは既存バイナリ実行のみ。コンパイル済みオブジェクトは保持し、再開時はリンクから継続可能。

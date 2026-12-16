# 同梱資産

GitHub PagesでJava/clang/ELFを実行するための資産。合計約179MBで、
単一ファイルはGitHubの100MB制限未満。

- `java/openjdk21-wasm/`: emscripten-forge openjdk21 21.0.10の
  prelinked runtime（`openjdk21.js` / `.wasm` / `-jre.json` /
  `-jre.data.gz`）。ライセンスは `java/licenses/`。
  `java/AwtProbe.java` はGUIデモ、`java/Hello.java` はshell用サンプル。
- `clang/`: YoWASP clang 22.0.0-git20695-13の `llvm.core.wasm` と
  sysroot `llvm-resources.tar`。取得元情報は `YOWASP-README.md` と
  `package.json`。
- `elf/dist/`: blink fork（@specy/x86系）のdist一式（source mapと
  型宣言を除く）。ライセンスは `elf/LICENSE.md` とdist内各ライセンス。
  `elf/hello.elf` と `elf/fs-test.elf`（`fs-test.c` をgcc -staticで生成）
  はshell/検証用サンプル。

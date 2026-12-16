# ブラウザ実測検証（Python warm pool / clang 74MB / ELF）

- 日付: 2026-12-15
- 環境: headless Chromium（Playwright headless shell）、COOP/COEP 配信、
  `crossOriginIsolated: true`、`hardwareConcurrency: 4`。
  実CDN到達は中継プロキシ 127.0.0.1:18080 経由＋証明書エラー無視
  （QA限定。`~/workspace/browser-ide/scripts/qa-browser.mjs`）。
  localhost 配信は `--proxy-bypass-list=127.0.0.1,localhost` が必要だった。
- 検証ページ: `index.html` の検証ボタン、または
  `?verify=python,clang,elf`（`src/demo/verify.js`）。
  ランナー: `scripts/verify-browser.mjs`
  （`--run=` / `--pyodide=cdn|local` / `--clang=cdn|local`）。
  local は同一バージョン資産のローカル置換（`/__assets__/` 配信）。
- 注意: この VM は共有CPU（1.5）で、並行作業の影響で時間のばらつきが
  大きい。絶対値より桁と成否を見ること。実機の代表値ではない。
- メモリ: メインスレッドの `performance.memory` のみ取得できた
  （`measureUserAgentSpecificMemory` は COI でも値が返らなかった）。
  Worker 側は Python の heapBytes 報告のみ。

## Python（Pyodide 314.0.8、warm pool 2個）

### 実CDN（`https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs`）

| 項目 | 結果 | 時間 |
|---|---|---|
| prewarm（2 Worker 並行ロード） | PASS、idleWarm=2、limit=4 | 186.0s |
| run1（warm 使用、共有FSへ書き込み） | PASS、heap 30MB | 0.69s |
| run2（warm 再利用、グローバルリセット、ホスト可視） | PASS（`x exists: False`、`py-two.txt` をホストが読めた）、heap 30MB | 0.41s |
| 同時2プロセス append（各20行＋sleep 0.05×20） | PASS、40行・混線なし | wall 4.28s（各 3.98s / 4.28s） |

### ローカル置換（同一バージョン資産をローカル配信）

| 項目 | 結果 | 時間 |
|---|---|---|
| prewarm | PASS | 23.2〜71.6s（実行ごとに大きく変動） |
| run1 / run2 | PASS、heap 30MB | 0.27〜0.94s / 0.21〜0.59s |
| 同時2プロセス append（ファイル無しから） | **FAIL（再現性あり）** | wall 2.18s、20行のみ |
| 同時2プロセス append（事前作成あり） | PASS、40行・混線なし | wall 1.99s（各 1.99s、真に並行） |

### 不具合: 同時 `open('a')` の作成競合

ファイルが無い状態で2プロセスが同時に `open(path, 'a')` すると、
片方が `FileExistsError: [Errno 20] File exists` で落ちる
（ローカル置換で3回再現。実CDNの1回はタイミングで通った）。
事前に空ファイルを作っておけば同時 append は正常（40行、混線なし）。
Emscripten FS アダプタ（`src/runtimes/python.js`）の create 経路が
「存在したら開く」に倒れていないのが原因と見られる。

**修正済み（2026-12-15）**: `node_ops.mknod` のファイル作成で EEXIST が
返り、既存が通常ファイルなら成功として扱う（O_CREAT の意味論）。
mknod には O_EXCL の有無が渡らないため、競合窓内での `open('x')` は
EEXIST にならず開いてしまう（lookup で見えている既存への `open('x')` は
FS.open 側で EEXIST）。ブラウザ再検証（ローカル置換）で
create-race / precreated とも PASS（各40行・混線なし）。

## clang（YoWASP `@yowasp/clang@22.0.0-git20695-13`、実CDN）

| 項目 | 結果 | 時間 |
|---|---|---|
| `llvm.core.wasm` 取得（74,467,624 B） | PASS | 9.8〜12.4s |
| `WebAssembly.compile`（メインスレッド） | PASS | 2.1〜2.5s |
| sysroot tar 取得（29,634,560 B） | PASS | 3.1s |
| sysroot を共有FS `/usr` へ投入（2,345ファイル、122ディレクトリ、並行度8） | PASS（ただし下記） | **284.2s**、リトライ258回 |
| Worker 内 `clang --version`（instantiate＋実行） | PASS、22.1.6 | 2.58s（spawn 0.33s） |
| cc1（`#include <stdio.h>`、共有FS上） | PASS | 10.6s |
| wasm-ld | PASS、出力 17,802 B（Node 実測と一致） | 4.0s |

メインスレッド JS ヒープは wasmBytes＋tar 保持で約104MB。

### 不具合・注意

- **sysroot 投入が極端に遅い**: 2,345ファイルで284秒（平均121ms/ファイル、
  並行度8）。並行 `writeFile` の一部が `FsError`（code `"7"`、メッセージも
  `"7"`）で失敗し、リトライで通った（258回）。リトライ無しの初回は
  例外で全体が落ちた。IndexedDB バックエンドの同一ディレクトリ更新競合
  （DOMException の legacy code 7 = ConstraintError 系）が疑わしい。
  エラーコードが errno 文字列でなく数値文字列になる点も含め要調査。

**原因特定・修正済み（2026-12-15）**: code `"7"` は OPFS バックエンドの
`NoModificationAllowedError`（DOMException legacy code 7 =
NO_MODIFICATION_ALLOWED_ERR）。同一ディレクトリへの並行作成で親 inode の
persist が競合し、同一 OPFS ファイルへの `createSyncAccessHandle` 同時
呼び出しが失敗していた。core の persist を ino 単位で直列化し
（レコード確定は呼び出し時点、実行順は呼び出し順）、ChunkedBackend も
ino 単位で直列化。バックエンド例外は core で EIO へ正規化し、数値 code を
漏らさない。並行100ファイル書き込みの再現テスト追加。投入速度
（284秒）自体は未改善。
- `wasmBytes` は spawn ごとに structured clone で Worker へコピーされる
  （74MB）。instantiate も実行ごとにやり直しで、Node 実測
  （--version 1.5s / cc1 2.1s / ld 2.2s）より遅い。
  `compileWasi` 相当の2段階は Worker 内で成立する。
- ローカル置換モード（`--clang=local`）は未実行。投入コストが支配的で
  取得経路の差は小さいと判断した。

## ELF（blink / `@specy/x86@7.0.0` モジュールは実CDN、ELF 資産はローカル）

| 項目 | 結果 | 時間 |
|---|---|---|
| `hello.elf`（静的リンク、785,336 B） | PASS、`elf-hello-42`、code 0 | 2.92s（モジュール取得込み） |
| `fs-test.elf`（`scripts/verify-assets/fs-test.c` を gcc -static で生成） | PASS、code 0 | 0.55s |

共有FSアクセスの実測（spawn cwd は `/home/user/workspace`）:

- 相対 `elf-in.txt` と `/project/elf-in.txt` は同じファイルを読めた
  （ホストが `/home/user/workspace/elf-in.txt` に書いた内容）。
  つまり `/project` マウントは spawn cwd へ写っている。
- 相対 `elf-out.txt` と `/project/elf-out.txt` の書き込みは
  ホストの `/home/user/workspace/elf-out.txt` に見えた
  （後勝ちで `from-elf-project`）。
- 絶対パス `/home/user/workspace/elf-out.txt` は読めも書けもしない
  （マウント外。未改造 blink の制限通り）。

### 不具合

- `src/workers/elf.worker.js` の既定モジュール URL
  `https://cdn.jsdelivr.net/npm/@specy/x86/dist/index.js` は **404**。
  正しくは `dist/index.mjs`（検証では `options.elfModuleUrl` で明示した）。
  **修正済み（2026-12-15）**: 既定 URL を `dist/index.mjs` へ変更。

## 未検証

- Safari / Firefox、実機（Mac 等）での時間・メモリ
- Python 実CDNでの「事前作成あり」同時 append（ローカル置換では PASS）
- clang ローカル置換モード、C++ 経路、`-shared` 変換
- ELF 動的リンク＋rootfs、対話 stdin、termios
- Worker 個別のメモリ（Python heapBytes 以外）

## Safari / Firefox 検証範囲（2026-12-15 深夜）

この VM で確認できる範囲を実測した。

- 利用可能なブラウザは headless Chromium のみ
  （`~/.cache/ms-playwright` に chromium_headless_shell のみ。
  Firefox / WebKit バイナリ無し）。したがって Safari / Firefox
  実機検証はこの VM では不可。
- headless Chrome 実測の機能検出: crossOriginIsolated、SAB、
  Atomics.wait、OPFS、showDirectoryPicker、IndexedDB、
  Web Locks、BroadcastChannel、SharedWorker（マルチタブ共有で
  実使用）はいずれも利用可能だった。
- Safari / Firefox で未検証の前提条件（実機確認が必要）:
  - COOP/COEP 下の SAB＋Worker 内 Atomics.wait
  - OPFS sync access handle（Worker 内）
  - SharedWorker（マルチタブ共有の前提。Safari は対応が
    バージョン依存）
  - File System Access API（showDirectoryPicker）は Chromium 系
    のみで、Safari / Firefox では WebAccess マウント自体が
    使えない見込み
  - nested Worker（Node child_process / Java pthread）

## Safari / Firefox 検証範囲（2026-12-16 追記）

Playwright 1.65.1 で firefox / webkit ブラウザの取得を試した
（中継プロキシ経由でダウンロード成功、firefox-1572 / webkit-2388）。

- **Firefox 159.0 は起動・実測できた**（COOP/COEP 配信ページ）:
  crossOriginIsolated、SAB、Worker 内 Atomics.wait
  （200ms タイムアウトで `timed-out`）、SharedWorker、Web Locks、
  IndexedDB、OPFS（Worker 内 sync access handle で読み書き往復）
  がすべて利用可能。`showDirectoryPicker` は無し
  （WebAccess マウントは使えない見込み通り）。
  マルチタブ共有＋リーダー再選出も Firefox で実測できた
  （leader/follower 共有、リーダー閉鎖後約2.6秒で昇格、
  backend opfs、データ引き継ぎ）。
- **WebKit は起動できなかった**: ダウンロード自体は成功したが、
  システムライブラリ（libgstreamer-1.0、libgtk-4、
  libwebkitgtk-6.0 等）が無く MiniBrowser が起動しない。
  apt は distro のリストが無く、`apt-get update` はプロキシ経由で
  100秒以内に完了しなかったため依存導入できなかった。
  したがって Safari 相当の実測はこの VM では引き続き不可。
  実機 Safari での COI/SAB/Atomics.wait/OPFS sync handle/
  SharedWorker 確認が残る。

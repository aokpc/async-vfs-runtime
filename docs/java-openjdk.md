# Java (OpenJDK 21 Zero / Emscripten)

ユーザーの決定（2026-12-15「openjdkで進める」）により、Java 実行は
CheerpJ / TeaVM ではなく OpenJDK Zero の Emscripten ビルドで進める。
候補2つを比較し、**emscripten-forge の openjdk21 prelinked runtime** を
採用して実測プローブまで完了した。

## 候補比較

| | javabox (bmarti44/javabox) | emscripten-forge openjdk21（採用） |
|---|---|---|
| 実体 | OpenJDK 21.0.10 Zero、個人プロジェクト、MIT＋OpenJDK GPLv2 | OpenJDK 21.0.10 Zero＋AWT/X11、GPL-2.0+Classpath例外他 |
| 資産 | 約76MB（うち freedoom1.wad 28.8MB、ct.sym 10.7MB） | 約66.5MB（wasm 7.5MB＋jre.data.gz 58.5MB＋js） |
| 実行モデル | 常駐 CompileServer。stdin プロトコルで単一クラスを in-memory コンパイル＋実行。プログラム引数なし | 本物の java ランチャ意味論。`callMain(argv)` で `-jar`/`-cp`/`.java` source-file/`-m` 対応、終了コードあり |
| javac | CLI なし（`javax.tools` は同梱） | `jdk.compiler` 全モジュール同梱。`-m jdk.compiler/com.sun.tools.javac.Main` 可（実測） |
| 環境変数 | 渡せない（`-D` のみ） | `Module.javaEnv` で渡せる（実測は DISPLAY/HOME のみ） |
| 再実行 | 同一 JVM で繰り返し実行が前提（warm pool 向き） | `EXIT_RUNTIME=1` で1インスタンス1実行。Worker ごと作り直し |
| FS 介入 | `Module.FS` 公開、preRun マウント可（静的確認） | `Module.FS`/`callMain` 公開、preRun マウントは NODEFS 実績パターン（実測で AVFS 接続成功） |
| 保守 | 小規模個人 repo、リリースなし、デモサイト直下配布 | 4x チャネルのみ（emscripten 4系）、単独 maintainer、21.0.10 build1 は 2026-11-03 |

採用理由: ProcessManager の「1プロセス＝1 Worker、argv・終了コード・
共有 FS」モデルに合うのは emscripten-forge 側。javabox は再利用性で
勝るが、単一クラス・引数なし・ファイル配置を CompileServer 任せにする
制約が IDE の実行モデルと合わない。javabox の clone と資産は
`forks/openjdk/javabox/` に残してある（将来の warm JVM 方式の材料）。

## 実装

- `src/runtimes/java.js`: `loadJavaRuntime({scriptUrl, fsSync, mounts, cwd,
  env, print, printErr, maxHeap, ...})`。`openjdk21-web.js` は使わず
  `createOpenJDK21Module` を直接呼ぶ（web.js は FS フックを公開せず
  1ページ1VM固定）。module Worker 内では古典スクリプトを `Function` で
  評価して factory を取り出す。pthread worker は
  `mainScriptUrlOrBlob` から古典 Worker として起動され自ら再入する。
  preRun で `createEmscriptenFsType`（`src/runtimes/python.js` の汎用部品）
  を `/home` `/tmp` `/mnt` へマウントし、`FS.chdir(cwd)` する。
  実行時は `-Xmx256m`（既定、変更可）と `-Duser.dir=<cwd>` を前置する。
- `src/workers/java.worker.js`: 既存 Worker 規約（prewarm/init/exit＋
  heapBytes＋reusable）。EXIT_RUNTIME のため `reusable:false`。
  prewarm は資産4点の事前取得のみ（HTTP キャッシュ温め）。
  `code` 指定時は `<cwd>/<className>.java` へ書いて source-file mode で実行。
  stdin はリングバッファ export 経由（実測済み、下記）。
- 資産取得: `forks/openjdk/emscripten-forge/fetch.sh`
  （conda チャネル直接 URL、sha256 照合、micromamba 不要）。
  展開先は `forks/openjdk/emscripten-forge/assets/openjdk21/share/openjdk21-wasm/`。
  配信時はこのディレクトリをそのまま静的配信し、
  `options.javaScriptUrl` で `openjdk21.js` を指す。
  COOP `same-origin` + COEP `require-corp` 必須（SAB）。
- 詳細調査メモ: `forks/openjdk/emscripten-forge/NOTES.md`。

スレッド構成の要点: Emscripten の syscall は pthread からモジュールの
main thread へ proxy されるため、カスタム FS 型のコールバックは
Java Worker 本体スレッドで実行される。そこで `Atomics.wait` が使える
ため SAB SyncFsClient がそのまま使える（ページ main thread では不可）。

## 実測（2026-12-15、headless Chrome、COI 有効）

検証: `forks/openjdk/probe/qa.mjs`（COOP/COEP 配信＋
`browser-ide/scripts/qa-browser.mjs` の `launchQaBrowser()`。
資産はローカル配信のみなのでプロキシは無効化した）。
ProcessManager 経由で Java Worker を3回 spawn し、全て exit 0。

1. source-file mode: 共有 VFS 上の `Hello.java` をコンパイル＋実行。
   Java が `input.txt`（ホストが書いた）を読み、`from-java.txt` を書き、
   ホスト側 AsyncFsClient で `written-by-java:from-host` を読み戻せた。
   `user.dir=/home/user/workspace`、相対パス解決も正しい。
2. javac: `-m jdk.compiler/com.sun.tools.javac.Main -d .../classes Hello.java`
   で `Hello.class` が共有 VFS へ書き出された（ホストから一覧確認）。
3. class 実行: `-cp .../classes Hello` が同じ出力を出した。

数値（この VM は共有 CPU 1.5 で他作業と競合中。実機の代表値ではない）:

- 所要: source 89秒 / javac 92秒 / class 28秒。
  起動ごとに JRE 58.5MB 取得＋67MB MEMFS 展開が入る。
- wasm ヒープ: 464MB（`-Xmx256m` 時）。上限なしでは 700MB まで膨らんだ。
  INITIAL_MEMORY 256MiB＋JRE 展開分が下限を押し上げる。

ユニットテスト: `test/java.test.js`（フェイク factory で配線確認、3件）。

## jar 実行 / apktool 実測（2026-12-15、headless Chrome、COI 有効）

検証: `forks/openjdk/probe/qa-jar.mjs`（jar.html / jar-main.js）と
`qa-build.mjs`（build.html / build-main.js）。jar/APK を共有 VFS へ
書き込み、ProcessManager 経由で `java -jar` を実行した。

- apktool: 公式 GitHub リリース v3.0.3 の `apktool_3.0.3.jar`
  （15,478,013B、sha256
  `dbf930b076c6b9be08d57c449cacefc3bdd6b71ebd59b3066fc0e1f5b14f9423`、
  `forks/openjdk/probe/` に配置）。同梱ネイティブ aapt2
  （prebuilt/linux・macosx・windows）を含む 1,141 エントリ。
- テスト APK `mini.apk`（28,963B）: split APK から binary
  AndroidManifest.xml＋resources.arsc のみを抜き出した最小構成。
  ホスト Java 21 でも decode 成功を確認済み（基準動作）。
- 自作 `hello.jar`（1,682B、ecj でコンパイル）:
  `-jar hello.jar a b` が exit 0（11.4秒）、
  `hello from jar, args=a,b` を出力し、書いた `from-jar.txt` を
  ホスト側で読み戻せた。
- `apktool --version`: exit 0（11.3秒）、`3.0.3` を出力。
  「Apktool no longer supports 32-bit platforms」警告が出る
  （wasm32 のため）が動作する。
- `apktool d -f --no-res mini.apk`: exit 0（13.4秒）。
  出力ディレクトリ（AndroidManifest.xml / apktool.yml / original /
  resources.arsc）がホスト側から見えた。
- `apktool d -f mini.apk`（リソース decode あり）: exit 0 だが
  **285秒**。framework（`/home/user/.local/share/apktool/framework/1.apk`）
  の展開・読み込みとリソース decode が支配的と見られる。
  decode 済み AndroidManifest.xml（package=`jp.naver.line.android`、
  split=`config.xxhdpi`）と res/ をホスト側で確認。
- `apktool b`（--no-res decode 結果から再構築）: exit 0（26.2秒）、
  `rebuilt.apk` 28,995B をホスト側で確認。この経路は raw
  resources のコピーのみで aapt2 を起動しない。
- wasm ヒープは全実行 463,994,880B（約464MB）で一定。
  起動込みの所要は軽い jar で約11秒（VM 共有 CPU・競合下の値）。

未検証: リソース再コンパイルを伴う build（aapt2 ネイティブ実行が
必要で、現構成では実行できない見込み）、dex/smali を含む実 APK の
decode（mini.apk は dex 無し）、署名、実機での所要時間。

## 未検証・残課題

- 実機での起動時間・メモリ。INITIAL_MEMORY 縮小と `-Xmx` 調整の余地。
- JRE 展開の回避: `Module.javaFS=false`＋`/java` を共有 VFS へ事前配置して
  マウントすれば毎回の 58MB 取得・展開を避けられる見込みだが未実測。
  共有 VFS に JDK イメージを置く容量・初回配置コストとの比較が要る。
- System.exit の終了コード伝播、例外時の stderr。
  stdin は実測済み: `_jvm_stdin_write(ptr, len)` 形式で流す必要があり
  （従来のバイト単位呼び出しは誤り）、runtime 起動前に届いた入力の
  キューも要る。修正後、stdinData（2行＋EOF）と stdinPipe
  （対話2行＋EOF）とも exit 0 で読み取り確認
  （`forks/openjdk/probe/stdin.html`）。
- MappedByteBuffer（mmap は ENODEV になる見込み）、
  マルチファイルプロジェクト。jar 実行は apktool 3.0.3 で実測済み
  （上記）。ただしリソース再コンパイル build は aapt2 ネイティブ
  実行が必要で未検証・実行不可の見込み。
- AWT/Swing（DISPLAY='' で headless 化している。X11 経路は未検証）。
- 同時実行数: 1プロセス 464MB 級のため pool は小さく（1〜2）するのが前提。
  ProcessManager 側の既定値への java 追加は未実施（担当範囲外）。
- Safari 等他ブラウザ（nested pthread worker、wasm 例外、WASM_BIGINT 前提）。
- fork ビルド（emsdk＋OpenJDK 再ビルド）は現時点で不要。
  必要になるのは JRE イメージ削減（ct.sym 10.7MB 除去、モジュール選別）や
  INITIAL_MEMORY 削減を本気でやる場合で、その際は emscripten-forge の
  レシピ（パッチ5本＋再リンク用静的アーカイブ同梱）が土台になる。

## GUI 統合（2026-12-15）

demo ページ（`index.html` / `src/demo/java-gui.js`）に Java GUI
起動口を追加し、Wayland コンポジタとの統合2方式を実測した。
詳細は docs/wayland.md「Java GUI 統合経路」。

- overlay: x11 root をコンポジタ canvas に重ね、window canvas のみ
  入力を受け、他は透過。AWT/Swing 表示とボタンクリック実測済み。
- copy: window canvas をコンポジタ内部 surface へ 100ms 周期コピーし、
  入力を合成イベントで逆配送。ピクセル一致・クリック・キー入力
  （JTextField へ `hi`＋Enter）・タイトル取得
  （`data-x11-wasm-icon-name`）・装飾 close →
  `requestWindowClose` → WindowEvent 配送まで実測済み。
- Worker 内 `DISPLAY=:0`: `headless=false` で Frame/JFrame visible
  まで到達するが、backend resources に window は無く pixmap のみ
  （OffscreenCanvas、ピクセル読み取り可）。ウィンドウ表示は no-op で
  内容は保持されない。
- 起動時間: 資産取得は約17秒まで、支配的なのは JVM 起動＋
  source-file コンパイル＋AWT 初期化（Zero 実行、競合下で数分級）。

## 残制限消化（2026-12-16）

検証: `forks/openjdk/probe/qa-restart.mjs` / `qa-jre-vfs.mjs` /
`qa-copy-resize.mjs`（headless Chrome、COI 有効、VM 競合下の値）。

### 1ページ1JVM制約の緩和

`openjdk21-web.js` を経由せず `createOpenJDK21Module` factory を
直接呼べば、同一ページで JVM を複数回生成・終了できる（実測）。
headless source-file 2回（各 total 約41.5秒）、GUI 2回
（別 root 要素、92.7秒 / 51.4秒）とも exit 0。
demo の `startJavaGui` も factory 直接呼び出しに切り替え、
終了後は再起動可能にした（実行中の強制終了は不可、pthread 群を
安全に止める口が無いため再起動は終了後のみ）。
iframe/Worker 分離は不要だった。Worker 内 GUI は従来通り
ウィンドウ内容が保持されないため、GUI は main thread 前提のまま。

### 起動高速化

- 資産prefetch: `prefetchJavaAssets()`（runtimes/java.js）と
  demo 側 `prefetchJavaGuiAssets()` を追加。warm pool prewarm は
  4資産（js/wasm/jre.json/jre.data.gz）の事前取得で HTTP キャッシュを
  温める。demo 実測: prefetch 完了 3.9秒、factory（JRE 展開込み）
  8.8秒、GUI READY 147.5秒（競合下、支配項は JVM 起動＋
  source コンパイル＋AWT 初期化）。
- 事前コンパイル済み jar: headless jar は main 13.1秒
  （total 25.6秒）で、source-file の main 32.2秒より約19秒短い。
  factory（資産取得＋JRE 展開）は 9〜12秒級で共通。
- JRE 展開回避（`Module.javaFS=false`＋共有 VFS の `/java`）:
  `loadJavaRuntime` に `javaFS` オプションと timings
  （factoryScriptMs/moduleMs）を追加し、worker 経由で渡せるようにした。
  ただし実測では起動が成立しなかった。JRE 事前配置の内訳:
  fetch 約2.1〜2.8秒、gunzip 約3.3〜7.0秒、OPFS への 67MB
  （95ファイル）書き込み 154〜225秒。overlay tar マウントなら
  fetch＋マウント約4.3〜4.7秒で済むが、どちらの方式でも
  `javaFS:false` で JVM を spawn すると数秒で renderer が
  クラッシュした（seed 無しではクラッシュせずエラー終了）。
  原因は未特定（共有 VFS 経由の lib/modules 読み取り経路か
  メモリ圧迫か切り分け未了）。現時点では JRE 展開回避は
  未成立で、通常経路（毎回展開）が前提。

### copy 方式のポーリング/差分検出

固定 100ms ポーリングを適応化した: 変化あり 33ms、変化なしで
倍々に伸ばして上限 500ms。前回ピクセルと同一なら present を
起こさない差分検出付き。実測: 静止 10秒で sync 18回・
present 0回・間隔 500ms に到達。`state.copyStats`
（syncs/presents/diffSkips）で観測可能。

### リサイズ伝達

コンポジタ側の最大化/全画面/復元を Java ウィンドウへ伝える。
backend の `configureWindowManager(xid, 0, 0, w, h, CW_WIDTH|CW_HEIGHT)`
経由で ConfigureNotify が配送される（`resizeJavaWindow()`）。
実測: Swing surface 最大化 → Java canvas 240x120 → 800x426 追従、
復元 → 240x120 へ戻ることを確認。内部 surface はドラッグ
リサイズ対象外のため、任意寸法は最大化/全画面と
`resizeJavaWindow()` 明示呼び出しのみ。

## 残制限解消（2026-12-16）

検証: `forks/openjdk/probe/qa-jre-diag.mjs`（jre-diag.html）、
`qa-drag-kill.mjs`（headless Chrome、COI 有効、VM 競合下の値）。

### JRE 展開回避の成立

原因は2つ重なっていた。

1. tar 内ディレクトリの mode が 644（実行権なし）だと JVM が
   `Failed setting boot class path` で終了する。755 が必須。
2. `_emscripten_builtin_memalign` が Module へ export されておらず
   （実測 undefined）、共有 VFS 上ファイルの mmap が ENODEV になって
   いた。JVM は lib/modules の jimage mmap 失敗で renderer ごと
   クラッシュする（open＋fstat 直後、決定的に再現）。

対策: `loadJavaRuntime` が `_malloc`＋手動 64KiB アラインで mmap
確保経路を供給するようにした（`options.mmap`、既定 true）。
あわせて JRE tar 生成（`forks/openjdk/probe/make-jre-tar.mjs`、
dir mode 755）、overlay マウントと spawn options のヘルパ
（`mountJreOverlay` / `javaVfsJreOptions`、runtimes/java.js）を追加。
FS 操作集計トレース（`options.fsTrace`）も切り分け用に残した。

実測（overlay マウント約7〜9秒、tar 65MB）: javaFS:false で
source-file 実行が exit 0、2回連続成功。module 生成（JRE 展開なし）
2.4〜2.8秒（通常経路は展開込み 14.4秒）。ただし実行全体は
75〜112秒で通常経路（60秒）より遅い。jimage の mmap コピー
（50MB）とクラス読み込みの pread が SAB 同期 RPC 経由になるためで、
競合下の値とはいえ展開回避の利得は現状 module 生成分のみ。
ヒープは 464MB で通常経路と同等。OPFS 事前配置方式も同じ mmap
原因だったと見られるが、配置コスト（154〜225秒）が大きいため
overlay 方式を正とする。

### 実行中 JVM の強制終了

- Worker 経路: ProcessManager の kill（Worker terminate）で
  強制終了できることを実測。sleep 中の JVM を kill → exit 137、
  その後の再 spawn も exit 0。kill API は既存の handle.kill()。
- ページ内 GUI 経路: 強制終了は不可を実測で確定。Module へ
  PThread / _exit / abort のいずれも export されておらず
  （全て undefined）、到達可能なのは x11 backend の
  requestWindowClose（協調終了）のみ。`killJavaGui()`
  （src/demo/java-gui.js、state.kill でも呼べる）として実装し、
  全ウィンドウへ close 要求を送る。実測では AWT DISPOSED /
  SWING WINDOW_CLOSING まで進んだが、アプリが終了処理をしない
  場合は JVM は止まらない（10秒後も exited=false）。
  確実に止める必要がある場合は Worker 経路を使うこと。

### ドラッグリサイズ伝達

コンポジタの内部 surface はドラッグリサイズ対象外だったが、
`surface.onResizeRequest(width, height, dragging)` がある場合のみ
対象にする最小変更を compositor.js に入れた。Java copy 統合は
pendingResize 経由で configureWindowManager へ伝える。
実測: Swing surface 240x120 の右下端を実マウスで
(+120,+70) ドラッグ → surface / Java canvas とも 360x190 に追従。
wayland テスト 35/35 pass（回帰なし）。

## XWayland シム経由の試作（2026-12-16）

Java AWT/Swing を overlay/copy ではなく XWayland シム経由で
コンポジタへ通す試作が成立した。検証:
`forks/openjdk/probe/qa-xwayland-java.mjs`
（xwayland.html / xwayland-main.js、headless Chrome）。

### 内部 API の実態

- X プロトコルのバイト列は露出していない。wasm 内 Xlib
  （x11.wasm）が JS バックエンドへ意味的呼び出し
  （createWindow / putImage / drawText / setWindowTitle 等、
  必須メソッド約70）を行う構造で、`X11WasmBridge.call` が仲介する。
- バックエンド差し替え点が公開されている:
  `Module.x11WasmCreateBackend(module)`（または
  `Module.x11WasmBackend`）を渡すと DOM バックエンドの代わりに
  使われる。入力は `module._X11WasmQueuePointerEvent` /
  `_X11WasmQueueKeyEventFields` / `_X11WasmQueueTextEventFields` /
  `_X11WasmQueueWindowProtocol` 等で wasm へ戻す。
- ソケット経路は無い。XOpenDisplay は同一プロセス内 x11.wasm へ
  直接接続し（x11-display-share.c の単一 Display 前提）、
  DISPLAY は接続先切替に使われない。Emscripten ソケット層を
  フックしても AWT は接続を試みない。

### 試作実装

`src/display/java-xwayland-backend.js`（probeから移管）:
意味的呼び出しを受け、ウィンドウ管理（create/map/configure/
title/protocols/close）は X プロトコルを組み立ててシムへ送り、
描画は OffscreenCanvas へ適用して flush 時に damage 領域を
PutImage で送る。入力はシムの X イベントを Queue* 呼び出しへ
逆変換する（通常文字は DOM バックエンド同様テキストイベント）。
`src/demo/java-gui.js` の `startJavaGui({xwayland:{compositor}})`
で有効化。既存 overlay/copy は変更なし。

### 実測

- AWT Frame / Swing JFrame がコンポジタ surface として表示
  （AWT 赤地ピクセル一致、GUI READY 約22〜65秒、競合下）。
- 実マウスクリックで JButton の ActionListener 発火。
- JTextField へ `hi`＋Enter: KEY PRESSED/TYPED と
  FIELD ACTION text=hi を確認。
- シム経由 close（WM_DELETE_WINDOW ClientMessage）→
  SWING WINDOW_CLOSING / DISPOSED を確認。
- X エラー 0。既存テスト java/wayland/xwayland 57件 pass。

### 残制限

- 描画は意味的呼び出しをローカル canvas で再現してから
  PutImage するため、転送は damage 単位でも全ピクセル経由。
  draw 系の再現は最小（矩形/線/弧/多角形/テキスト/putImage/
  copyArea/copyPlane/clip 矩形）。グラブ・セレクション・
  カーソル・クリップボード・IME は受理のみで未転送。
- タイトルは setWindowTitle にクラス名等が後から上書きされる
  ため、icon-name を WM_NAME にも使う回避を入れているが、
  surface タイトルがクラス名になる場合がある。
- ルート寸法は init 時の 1024x768 前提で、コンポジタ寸法と
  不一致（ウィンドウ位置は X 座標のまま）。
- ページ main thread 実行と強制終了不可は従来通り。
- 本採用する場合はバックエンドを src/display 配下へ移し、
  copy 方式との置換判断が要る（現状は probe 配置の試作）。

## XWayland 本採用と copy 方式修正（2026-12-16）

- バックエンドを `src/display/java-xwayland-backend.js` へ移管し
  本採用経路とした。`startJavaGui({xwayland:{compositor}})` が既定経路、
  overlay/copy はフォールバックとして残す。probe 側
  `forks/openjdk/probe/xwayland-backend.js` は再 export のみ。
- タイトル: icon-name（実タイトル）受信後はクラス名の
  setWindowTitle で WM_NAME を上書きしない。クラス名らしい
  （ドット区切り）タイトルは WM_NAME へ出さない。表示中 surface の
  タイトルが実タイトルになることを実測。
- ルート寸法: wasm 側 init の 1024x768 ではなくコンポジタ寸法
  （800x450）をルート寸法として返す。
- copy 方式キー配送修正: 宛先 xid を FocusProxy から
  backend.focusedWindow へ変更し、キー配送前に Java textarea へ
  DOM フォーカスを戻す（実クリックで display canvas へフォーカスが
  移り input context が外れるのが単一 Swing ウィンドウ不達の主因）。
  単一 Swing ウィンドウで JTextField へ `hi` 入力し HANDLER key
  2回を確認（qa-java-fix-latency.mjs Phase A）。
- 応答速度: XWayland 経由クリック→surface 反映は中央値約26ms
  （n=12、競合の軽い実行。競合下では中央値79〜357msまで変動）。
  copy 方式中央値約290ms（ポーリング待ち支配）との差は
  ポーリング待ちの有無そのもの。
- 残制限: 描画再現は最小（グラブ・セレクション・カーソル・
  クリップボード・IME 未転送）、ページ main thread 実行と
  強制終了不可は従来通り。

## Java GUI Worker化（2026-12-17）

- Worker 内で XWayland バックエンドを動かし、生成した X プロトコル
  バイト列を MessagePort で main thread の XWayland シムへ中継する
  形にした。描画再現の OffscreenCanvas は Worker でも使えるため、
  バックエンド本体はそのまま動く（`createXWaylandBackend` の
  `{width, height, send}` トランスポート形態＋`onServerBytes`）。
  main 側は `attachJavaDisplayPort(port, compositor, {shim})` で接続し、
  入力イベントはシム→ポート→Worker 内 `module._X11WasmQueue*` へ
  逆配送される。
- 起動経路: ProcessManager `spawn({runtime:'java', display:{port}})`
  → init の `displayPort` → java.worker → `loadJavaRuntime({display})`
  が `x11WasmCreateBackend` を注入し `DISPLAY=:0` にする。
  demo は `startJavaGuiWorker`（既定、`?java=page` で従来ページ実行）。
- これで GUI でも Worker 実行になり、kill（Worker terminate）で
  強制終了できる。kill 時はシム接続を閉じて surface を破棄する
  （`XConnection.close()`）。任意の .java ファイルを共有 VFS 上の
  パスで GUI 起動できる。
- 実測（headless Chrome、`forks/openjdk/probe/qa-java-worker.mjs`）:
  AWT Frame/Swing JFrame 表示（赤ピクセル一致）、実クリックで
  JButton 発火、JTextField へ `hi`＋Enter、kill→exit 137＋
  Java surface 消滅、再起動して再表示。全項目 pass。
- 残制限: 描画再現は最小（グラブ・セレクション・カーソル・
  クリップボード・IME 未転送）。ページ実行（overlay/copy）は
  フォールバックとして残るが、そちらは強制終了不可のまま。

## JButton 文字の豆腐化修正（2026-12-17）

- 症状: Swing JButton("Click") の文字が単色の帯（豆腐化）になる。
- 原因: Swing の文字描画は drawText ではなく、グリフマスク
  pixmap（1bpp putImage）を stipple とした FillStippled
  （fillStyle=2）の矩形塗りで来る。XWayland バックエンドが
  setDrawStyle の fillStyle/stipple/tile/tsOrigin を捨てて単色塗り
  していたため、文字領域全体が塗り潰されていた。あわせて
  putImage の 1bpp 展開未対応、clip 矩形（{x,y,width,height}
  配列）の形式誤りと未適用、clipMask 未対応、copyPlane の
  plane/transparentZero 未対応もあった。
- 修正: DOM バックエンド相当に、FillTiled/FillStippled/
  FillOpaqueStippled のパターン塗り（tsOrigin 反映）、1bpp
  putImage/getImage、clip/clipMask 適用、copyPlane ビット判定、
  フォント名の引用を実装した。
- 実測: headless Chrome で Swing JButton "Click me" が読める
  ことをスクリーンショット確認。公開 URL の
  `java-gui examples/java/Gui.java` でも確認済み。

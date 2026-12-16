# staticode（browser-ide）への統合ステップ

> **状態: 統合ステップ確定版（2026-12-16）**
> 2026-12-15 23:49「全てのタスクが終わったらstaticodeへの統合ステップを書く」
> の実行。全タスク完了（LLVM x86-64ビルドは2026-12-16にユーザー決定で
> 中断・x86出力なし）を受け、既存の採用方針文書
> `~/workspace/browser-ide/docs/async-vfs-adoption.md`（2026-12-15）を土台に、
> 現時点の実装完了状態を踏まえて具体化したもの。矛盾する場合は本文書を正とする。
> 統合実装の開始はユーザーの明示指示による。

## 0. 前提条件と順序

統合は以下の順序の**後**に開始する（staticode側で記録済みの順序）。

1. staticode現行版は `code-static.pages.dev`。`aokpc.github.io/code-static/`
   は旧版として、Google Drive連携とバグ修正の完了後に更新停止（凍結）する
2. Google Drive連携（drive.file＋Picker）とバグチェック/修正を先に終える
3. その後に本統合（新実行基盤導入）を開始する

統合側の前提:

- **canvas表示はVSCodeのタブ（webview相当）として組み込む**
  （2026-12-15 23:50決定）。コンポジタcanvasはエディタタブとして開き、
  実行プロセスの表示はそのタブに束縛する。Java GUIはXWayland経由を既定とし、
  overlay/copy方式はフォールバックとしてタブ内DOM配置で扱う（第6段階）
- **x86-64出力なし**（2026-12-16決定、docs/clang-build.md末尾）。
  clangはwasm32出力のみ、ELFは既存バイナリ実行のみ。
  統合ステップにx86-64コンパイル経路を含めない。
  「gcc main.c → a.out（ELF）→ blink実行」経路は作らない
- 取り込み方式は採用方針文書の推奨通り **(b) IDEリポジトリへ移管統合**、
  実施順序は **(c) 部分採用**（段階ごとに出荷・切り戻し）。
  移管後はasync-vfs-runtime側を凍結し二重保守しない
- **OPFS移行を統合に含める**（2026-12-16決定「opfs移行も含める」）。
  browser-ide側DESIGN.mdのOPFS化凍結（2026-12-15、既存ワークスペースは
  移行しない前提）は、本統合の範囲で解除する。統合開始時に
  browser-ide側の凍結節を本決定へ合わせて更新する（本文書はその根拠）。
  バックエンド実体は第1段階まで現行IndexedDB、第1.5段階でOPFSへ移行する。
  async-vfs-runtime側のOPFSバックエンド（デーモンWorker所有の
  sync access handle、LRU最大32、OPFS→IndexedDB→memoryフォールバック、
  他タブロック検出）を使う。**IndexedDBからの移行はしない**
  （2026-12-16決定）。既存ワークスペースは移行せず、新版はOPFSで
  新規開始とする。旧データは旧版（`aokpc.github.io/code-static/`）側に
  そのまま残り、必要なら旧版で開くかzipエクスポート/インポート・
  git cloneし直しで手動持ち込みする。async-vfs側に実装済みの
  初回IndexedDB移行機構は統合では使わない（無効化する）
- **SAB未対応は切り捨て、旧版で対応**（2026-12-16決定）。
  新実行基盤（統合後のstaticode現行版）はSAB（SharedArrayBuffer）対応環境を
  必須とし、SAB未対応環境向けの互換モード（現行スナップショット方式
  フォールバック）は新版に残さない。SAB未対応環境は旧版
  （`aokpc.github.io/code-static/`、凍結版）で対応する。
  新版でSAB未対応を検出したら旧版への案内通知を出す
  （既存の起動時オリジン案内と同系統）
- ワークスペースデータ移行は行わない。新版のワークスペースは
  OPFS上の新規実体として開始し、旧IndexedDBストア
  （`browser-ide-home`）は削除も変換もせず旧版側に残す。
  コマンドID・設定キーは維持するが、データ実体は新旧で別になる旨を
  起動時案内とREADMEへ明記する
- OPFSとSABは独立した前提とする。OPFS sync access handleは
  Dedicated Worker限定だが、本基盤ではデーモンWorkerが所有するため
  新版前提（SAB必須）の中で成立する。OPFS自体が無い・実作成テストに
  失敗する環境（Safariプライベート等、API有無だけでは判定できない）では、
  新版のままIndexedDBバックエンドへフォールバックして継続する。
  旧版案内の対象はSAB未対応環境のみで、OPFS不可は旧版案内の理由にしない

## 1. 現時点の実装完了状態（採用方針文書からの差分）

採用方針文書（2026-12-15）時点で「未検証・未実装」だった項目の多くが
2026-12-15〜16に完了した。統合対象は以下を前提とする。

| 領域 | 現状 |
|---|---|
| AsyncVFSコア・デーモン・SAB/非同期クライアント | 完了。マルチタブ共有（SharedWorker＋Web Locksリーダー再選出、昇格約1.4〜2.6秒）も実装済み |
| バックエンド | OPFS（sync handle LRU・フォールバック連鎖・初回移行機構。統合では移行機構を使わない）/ IndexedDB / チャンク化 / WebAccess（ハンドル永続化・権限復元）/ overlay（tar下層＋COW、白抜き削除）完了。sysroot投入はoverlayマウント約3.2秒で置換済み |
| ProcessManager | pool・優先度・メモリ予算・Python warm pool・pipeline全段同時起動・jobs・stdin SABリング・バイナリstdout・stdinキュー上限/drain完了 |
| exec/posix_spawn委譲 | 完了（docs/spawn-delegation.md）。C/WASIスタブ、ELFはvfork的エミュレーションでglibc posix_spawn/popen成立。fork後継続パターンは不可 |
| Node互換層 | require解決（exportsパターン・imports・realpath含む）、child_process/worker_threads完了。http/netは明示エラー |
| C/WASI | preview1自前実装、termios拡張（avfs_tty）、Waylandクライアントスタブ＋EGL最小、spawnスタブ完了。再コンパイル＋スタブリンク前提 |
| clang | YoWASP直接WASI実行、ドライバ引数互換、`-shared`→Pyodide ctypes実測済み。wasm32のみ、C++例外不可 |
| Python | カスタムFS、warm pool（常駐RSS約+130〜150MB/2個）、対話stdin、tty/raw、VTIME、copy方式mmap（差分書き戻し）、threading協調実行シム（JSPI、ThreadPoolExecutor動作）、cv2/tk/PySide6/QML表示シム、opencv_imshow分離完了 |
| ELF/blink fork | capability拡張、任意マウント、`/`rootfs overlay、termios/winsize、SIGWINCH、VTIME、AF_UNIX＋memfd＋SCM_RIGHTS相当、flock実転送、spawn委譲完了。fork/pipe/clone本体・AF_INETは未対応 |
| Java | OpenJDK 21 Zero。jar/apktool実測、stdin、AWT/Swing GUI（XWayland経由既定、overlay/copyはフォールバック）、同一ページ複数回生成、prefetch＋jar経路高速化、JRE-on-VFS成立（ただし実行全体は通常経路より遅い）、Worker経路kill、ドラッグリサイズ伝達完了。ページ内GUI強制終了は不可 |
| 表示基盤 | Waylandコンポジタ核（装飾・最大化/全画面/最小化・タスクバー・アニメーション・複数出力・alpha・カーソル・keymap・touch）＋XWaylandシム（実Xlib/XCB/tkinter/GTK3クライアント実測、XKB・XRender・MIT-SHM・XInput2・SHAPE・DAMAGE等）完了。GLX広告はDRI3 fd受け渡し未対応のため不可 |
| ブラウザ検証 | Chrome/Firefox 159実測（COI・SAB・SharedWorker・Web Locks・OPFS）。Safari実機・WebAccess実ピッカーは未検証 |

残る主な制限（統合後も残る）: fork後継続、AF_INET、GL描画
（シェーダ/頂点）、C++例外、Safari実機、Javaページ内強制終了、
Pythonプリエンプションなし・JSPI無し環境でthreading/QThread不可。

## 2. 置換範囲と共存範囲

### 置換する（staticode現行 → 新基盤）

| staticode現行 | 置換先 | 段階 |
|---|---|---|
| ZenFSメインスレッド所有＋collectTreeスナップショット＋終了時書き戻し | VFSデーモンWorker所有＋write-through。初期はZenFS中継型 | 1→7 |
| IndexedDBバックエンド（`browser-ide-home`） | OPFSバックエンド（デーモンWorker所有sync handle）。既存データは移行せず新規開始、旧ストアは旧版側に残す | 1.5 |
| SAB遅延FS（パス単位・全体読み書き） | SAB同期RPCプロトコルへ吸収 | 1 |
| withToolLock直列化＋ToolWorker | ProcessManager＋pool＋メモリ予算admission control | 2 |
| Node memfsスナップショット実行 | Node互換層（共有FS直接） | 1 |
| WASIスナップショット実行 | WASIアダプタ（共有FS直接） | 1 |
| blink `@specy/x86`（/project固定・スナップショット） | blink fork（任意マウント・rootfs overlay・spawn委譲） | 2 |
| Pyodide MEMFSスナップショット＋site-packages全体同期 | カスタムEmscripten FS＋warm pool | 3 |
| YoWASP clang bundle経由実行＋sysroot投入 | 直接WASI実行＋sysroot overlayマウント | 4 |
| パイプライン逐次キャプチャ | 全段同時起動＋backpressure | 2 |
| `/mnt`ポーリング（メインスレッド） | デーモン内WebAccessバックエンド | 7 |

### 共存させる（当面現行経路を維持）

- **Arduino**: avr-gcc-wasm実行・内蔵エミュレータ（avr8js）・
  diagram.jsonエディタ・WebSerial書き込みは現行経路を維持。
  FS所有権移行（第7段階）時にAsyncFsClient接続を判断する。
  エミュレータ表示は現行タブのまま、Waylandタブとは別
- **clangd / Pyright等のLSP**: FS利用者として第7段階でAsync化。
  それまでは現行の読み取り経路
- **git（isomorphic-git）・プレビュー（SW）・共同編集（yjs-webrtc）**:
  同上、第7段階でAsync化
- **シェル言語・UI・内蔵拡張の骨格**: 作り直さない。接続先差し替えのみ
- **SAB未対応環境**: 新版では対応しない（2026-12-16決定）。
  旧版（`aokpc.github.io/code-static/`、凍結版）で対応し、新版では
  SAB未対応検出時に旧版への案内通知を出す。現行スナップショット方式は
  新版に互換モードとして残さない
- **OPFS不可環境**: 新版のままIndexedDBバックエンドで継続する
  （OPFS→IndexedDB→memoryのフォールバック連鎖は実装済み）。
  判定は実作成テスト方式とし、失敗したらIndexedDBへ倒す。
  OPFS不可を理由に旧版へ案内しない（旧版案内はSAB未対応のみ）

## 3. 段階ごとの統合ステップ

各段階は単独で検証・出荷でき、切替フラグで旧方式へ切り戻せる形にする。
新旧併存は「実行系ごとに新旧どちらか一方」（FSの正を二重にしない）。
バックエンド実体は第1段階まで現行IndexedDBストア、第1.5段階で
OPFS上の新規実体へ切り替える（旧ストアは旧版側に残し、移行しない）。
第1.5段階以降の全段階はOPFS実体を指す。
新規設定は最小限（実行系ごとのpool上限、移行期の新旧切替フラグ）。
切替フラグは段階完了後に既定を新方式へ寄せ、最終段階で撤去を判断する。

### 第0段階: 移管準備と不確実性の除去

- **対象モジュール**: 移管対象の棚卸し（src/vfs、src/process、src/runtimes、
  src/workers、src/display、src/guest、forks/blink差分）。
  Java（forks/openjdk）とLLVM自前ビルド資産は移管対象外として分離
  （Java採用は第6段階の判断事項、x86-64は不採用確定）
- **staticode側の接続点**: なし（準備のみ）。TypeScript化方針、
  テスト移管方法（既存テスト群をIDEのtypecheck/build/QA手順へ乗せる）、
  資産配布先（blink fork wasm、clang資産）の決定
- **置換/共存**: 変更なし
- **検証**: Safari実機でSAB同期RPC・デーモンWorker・JSPI有無を確認。
  OPFS実作成テスト（ファイル作成・sync handle取得・quota表示）も
  実機確認し、OPFS不可環境のIndexedDBフォールバック判定を確定する。
  WebAccess実ピッカーを実機確認。移管対象/対象外一覧と
  切替フラグ設計を文書化
- **資産・遅延ロード**: blink fork wasm（約351KB）とclang資産
  （core.wasm 74MB級）の配信方式を決定。原則は現行
  `src/core/toolchain.ts` のCDN遅延取得＋SHA-256照合＋SWキャッシュに統一。
  distへ大きな資産を同梱しない
- **SAB未対応時**: 対象外（旧版案内）。Safari実機確認はSAB対応可否の
  判定材料として行い、対応していれば新版対象、していなければ旧版案内とする。
  旧版案内通知の文面・検出方法をここで確定する
- **ロールバック**: 実装前であり不要

### 第1段階: FS基盤（中継型デーモン）＋Node/WASI

- **対象モジュール**: src/vfs/（core、protocol、daemon、clients、
  backend-indexeddb、backend-overlay）、src/runtimes/node.js・wasi.js、
  対応Worker入口。TypeScript化してIDEの `src/vfs/` `src/process/` 等へ移管
- **staticode側の接続点**: `src/core/vfs.ts`（ZenFS）の背後にデーモンを立て、
  バックエンド実体は現行IndexedDB `browser-ide-home` のまま中継型で開始。
  シェル（`src/shell/tools.ts`）のnode/wasi実行経路と
  `src/workers/node-*.ts`・fs-sync・node-lazy-fsを差し替え。
  SAB遅延FSは本プロトコルへ吸収して撤去
- **置換/共存**: Node/WASIは置換。エディタ・git・LSP・プレビューは
  現行ZenFS経路のまま共存（中継型なので同一ストアを見ている）
- **検証**: FS適合テスト、2プロセス同時append、範囲外アクセス、
  append/rename/flock/watch、大きいファイルのストリーミング、
  node_modules require性能比較、既存ワークスペースがそのまま見えること、
  headless Chrome実CDN回帰（qa-browser.mjs、localhostはproxy:''）
- **資産・遅延ロード**: デーモンWorkerとNode/WASIアダプタは初回実行時に
  起動（常駐コストはデーモンのみ）。追加ダウンロードは小さい
- **SAB未対応時**: 対象外（旧版案内）。新版内にフォールバック経路は残さない
- **ロールバック**: フラグで旧Node/WASI経路へ戻せる。データ形式は
  変えていないためワークスペースはそのまま

### 第1.5段階: OPFS移行（新規開始）

- **対象モジュール**: src/vfs/backend-opfs.js（デーモンWorker所有
  sync access handle、LRU最大32、他タブロック検出）、
  backend-chunked.js（OPFSチャンクストア）。async-vfs側の
  初回IndexedDB移行機構は無効化する（移行しない決定のため）
- **staticode側の接続点**: デーモンのバックエンド実体を
  IndexedDB `browser-ide-home` からOPFSへ切り替える。
  `/home` 全体（ワークスペース、rootfs、site-packages、
  node_modules等）をOPFS実体とし、VSCodeユーザーデータ・
  拡張機能記録・gitトークン等は現行どおりIndexedDB側に残す。
  `navigator.storage.persist()` 要求と `estimate()` 表示、
  クォータ不足時のエラー表示を接続する。recovery.htmlの
  対象ストア一覧へOPFSを追加する
- **置換/共存**: バックエンド実体のみ置換。**既存ワークスペースは
  移行しない**（2026-12-16決定）。新版はOPFSで新規開始し、
  旧IndexedDBストアは削除も変換もせず旧版
  （`aokpc.github.io/code-static/`）側に残る。旧データが必要な場合は
  旧版で開くか、zipエクスポート/インポート・git cloneし直しで
  手動持ち込みする旨を起動時案内へ明記する。
  `/mnt` 実フォルダはOPFS移行の対象外（現行マウントのまま、
  第7段階でデーモン内WebAccess化）
- **検証**: OPFS新規ワークスペースでエディタ保存・実行系読み書き・
  再訪復元、sync handle排他ロック下のエディタ保存競合
  （短時間リトライ・解放要求）、OPFS実作成テスト失敗時の
  IndexedDBフォールバック、他タブのデーモン所有検出、
  クォータ表示と不足時エラー、旧版で旧ストアがそのまま開けること
- **資産・遅延ロード**: 追加ダウンロードなし。OPFS配置は
  `<OPFS>/async-vfs-runtime/{records,chunks}/` 相当を
  staticode用名前空間へ読み替える
- **SAB未対応時**: 対象外（旧版案内）。OPFS不可環境は新版のまま
  IndexedDBバックエンドで継続し、旧版案内はしない
  （SAB必須とOPFSは独立前提）
- **ロールバック**: フラグでIndexedDBバックエンドへ戻せる。
  ただしOPFS側で作った新規ワークスペースは自動では戻らない旨を
  明示する。旧ストア自体は無変更のため、旧版での利用は常に可能

### 第2段階: ProcessManagerと同時実行＋ELF

- **対象モジュール**: src/process/（manager、spawn）、src/runtimes/elf.js、
  forks/blink差分と再ビルド済みwasm、src/guest/spawn・termiosスタブ
- **staticode側の接続点**: withToolLockとToolWorkerをProcessManager＋poolへ
  置換。シェルのパイプライン/jobs/バックグラウンド実行をプロセス意味論へ
  接続。`src/workers/elf.worker.ts` をblink forkアダプタへ差し替え、
  rootfsはoverlayマウント化（実行ごとの全体収集廃止）。
  apt/dpkg（`src/deb/`）はoverlay上層への書き込みとして接続
- **置換/共存**: 実行制御とELFは置換。Arduino実行は現行経路のまま共存
  （pool外）。Python/clangはこの時点では旧経路だが、ProcessManagerの
  pool管理下へ先に入れるか実行系ごとに判断（FSの正が二重にならないこと）
- **検証**: 複数ターミナルで同一実行系の同時実行、`yes | head`型早期終了、
  親子ファイル受け渡し、httpサーバ＋別ターミナル並行、nano/less TUI、
  apt/dpkg・sl/man回帰、exec/posix_spawn委譲（実ELF・実WASI）、
  メモリ実測でpool上限既定値を決定
- **資産・遅延ロード**: blink fork wasm約351KBはELF初回実行時に遅延取得。
  rootfsはoverlay下層として遅延読み（全体収集・投入なし）。
  ISC著作権表示保持とfork差分・再ビルド手順をリポジトリに残す
- **SAB未対応時**: 対象外（旧版案内）
- **ロールバック**: 実行系ごとにフラグで旧経路へ。パイプライン/jobsは
  逐次実行へ戻る

### 第3段階: PythonとJupyter

- **対象モジュール**: src/runtimes/python.js、python Worker、
  src/display/python-shim/（表示シムは第6段階で有効化するが設置機構はここ）、
  threading/queueシム、opencv_imshow
- **staticode側の接続点**: `src/jupyter/` のカーネルをセッション固定の
  Pythonプロセスへ接続。pip/micropipのsite-packagesを共有FS上へ直接配置し
  全体同期を廃止。対話stdin・ttyをターミナルへ接続
- **置換/共存**: Python実行は置換。Pyodide資産取得は現行CDN遅延取得のまま。
  numpy/opencv wheelも現行方式（表示はopencv_imshow経由、第6段階）
- **検証**: Jupyter回帰一式（セル実行・変数保持・matplotlib・input()）、
  pip install直後に別プロセスからimport、ctypes `.so` 読み込み
  （第4段階の `-shared` と対）、warm再利用時のグローバルリセット、
  threading/ThreadPoolExecutor、同時Python実行で変数が混ざらないこと
- **資産・遅延ロード**: Pyodide約12MBは初回Python実行時に取得。
  warm pool（既定2個）は設定で無効化可能にし、常駐RSS約+130〜150MBを
  READMEへ明記。メモリ予算512MBでadmission control
- **SAB未対応時**: 対象外（旧版案内）。なおJSPI無し環境はSAB対応環境内でも
  threading/QThreadのブロッキング操作がRuntimeErrorになる制限として残る
- **ロールバック**: フラグで旧Python Worker経路へ

### 第4段階: clang直接実行

- **対象モジュール**: src/runtimes/clang.js（ドライバ引数互換層）、
  clang Worker、src/guest/ スタブ群（termios・wayland-client・egl・spawn）
- **staticode側の接続点**: `src/workers/clang.worker.ts` を直接WASI実行へ
  差し替え。sysrootはoverlay読み取り専用マウント（投入284秒問題は解消済み、
  マウント約3.2秒）。`-shared` 生成とwasm-ld露出を維持し、
  ctypesサンプル（sample-workspace/ctypes-example）を回帰対象にする。
  Arduino向けclangd連携は現行のまま
- **置換/共存**: clang実行は置換。avr-gcc（Arduino）は現行経路を維持。
  **x86-64出力は含めない**（wasm32のみ。ELF生成経路は作らない）
- **検証**: C/C++コンパイル＋WASI実行、`-shared`→ctypes、
  同時コンパイル、コンパイル中のソース編集検出、
  初回ダウンロード量とSWキャッシュ動作
- **資産・遅延ロード**: core.wasm 74MB級＋sysrootはコンパイル初回時に
  遅延取得。現行bundle経由（初回約23MB圧縮）と取得単位が変わるため、
  圧縮後サイズ・オフライン再訪を実測しREADMEの初回ダウンロード表を更新。
  C++例外不可（libc++abi例外なしビルド）を制約として明記
- **SAB未対応時**: 対象外（旧版案内）
- **ロールバック**: フラグで旧YoWASP bundle経路へ

### 第5段階: 表示タブ（Waylandコンポジタ＋XWaylandシム）

- **対象モジュール**: src/display/（compositor、protocol、wire、transport、
  client、xwayland-shim）、src/guest/wayland-client・eglスタブ、
  Python表示シム（cv2/tk/PySide6/QML）
- **canvas設計（決定 2026-12-16）**: 表示タブは常駐させず、
  **Waylandへの操作を検知してcanvasタブを立ち上げる**。
  **canvasタブが閉じられたらレンダリング処理をしない**。
  その後**新規windowが開かれたら再びcanvasタブを立ち上げる**。
  タブ開閉は表示の有無だけを切り替え、クライアント接続・プロセス自体は
  止めない
- **staticode側の接続点**: **コンポジタcanvasをエディタタブ（webview相当）
  として開く**。タブは全プロセス・全ウィンドウで共有する単一タブとし、
  複数プロセスは同一タブ内の複数ウィンドウ（コンポジタの
  装飾・タスクバーで管理）とする。ライフサイクルは以下:
  - **立ち上げ検知**: Waylandクライアントの接続だけでは開かず、
    ウィンドウ生成（xdg_toplevel/popupのmap・初回commit、
    XWayland経由ではトップレベルウィンドウのMapWindow）を検知して開く。
    Java XWayland経由（第6段階）も同じ検知対象で、AWT/Swingウィンドウ
    生成がシムへ届いた時点で立ち上げる。既にタブが開いていれば
    新規ウィンドウをそのタブへ追加して前面化する
  - **タブを閉じた場合**: コンポジタのレンダリング（canvasへの描画・
    present）を止める。クライアント接続とプロセスは継続し、
    タブ閉鎖を理由にxdg_toplevel close / WM_DELETE_WINDOWは送らない
    （ウィンドウ装飾の閉じるボタンによるclose要求とは区別する）。
    閉じている間の扱いは以下:
    - commitは受け付け、damageは蓄積のみ。バッファは即releaseし、
      クライアントをバッファ待ちで止めない。再表示時は保持済み
      snapshot＋蓄積damageから再描画する
    - frame callbackは描画完了を待たず即時完了通知する。
      vsync待ちでクライアントの描画ループを固めないためで、
      閉じている間は描画周期の律速が無くなることを明記する
    - 入力（マウス/キー/タッチ/ホイール）は配送先が無いため送らない。
      フォーカスはleave扱いとし、再表示時に前面ウィンドウへ戻す
    - wl_outputのenter/leaveは維持し、出力が消えた扱いにはしない
      （最小化相当。クライアントに再レイアウトを強いない）
  - **再立ち上げ**: タブを閉じている間に新規windowが開かれたら、
    canvasタブを再び立ち上げ、既存ウィンドウも含めて再描画し、
    新規ウィンドウを前面化する。既存ウィンドウのcommitや
    damageだけでは再立ち上げしない（閉じた意図を尊重する）。
    プロセス終了でタブ内ウィンドウを除去し、ウィンドウが
    無くなってもタブは自動で閉じない（閉じるのはユーザーの操作）
  - タブ内の入力（マウス/キー/タッチ/ホイール）はコンポジタへ配送。
    VSCode側キーバインドとの競合（Ctrl+W等）はタブフォーカス時の
    扱いを明記
  - Arduinoエミュレータタブ・プレビュータブとは別タブ種別として共存
- **置換/共存**: 新規追加（置換対象なし）。Python表示シムは第3段階の
  設置機構を使い、表示チャネル付き実行時のみ有効化。
  ELFはAF_UNIX経由Wayland接続、C/WASIはavfs_display拡張、
  PythonはSABブリッジ、と接続経路は実行系ごとに既存実装を使う
- **検証**: Wayland/X11両ウィンドウのタブ内表示・移動・リサイズ・
  最大化・最小化・タスクバー復帰、cv2.imshow/tk/PySide6/QML表示、
  ELF Waylandクライアント、日本語グリフ（常用漢字2335字）表示に加え、
  canvas設計のライフサイクルを検証する:
  ウィンドウ生成でタブが立ち上がる、接続のみでは立ち上がらない、
  タブを閉じてもプロセス・接続が継続しレンダリングだけ止まる
  （frame callback即時完了でクライアントが固まらない）、
  閉じている間の既存ウィンドウcommitでは再立ち上げしない、
  新規windowで再立ち上げし既存ウィンドウも再描画される、
  複数プロセスのウィンドウが単一タブを共有する
- **資産・遅延ロード**: コンポジタ＋XWaylandシムは表示初回使用時
  （最初のウィンドウ生成検知時）に動的import（Waylandのみ使用時に
  XWaylandシム約3300行を読み込まない分割もこの段階で実施）。
  Python表示シムは表示実行時のみ設置
- **SAB未対応時**: 対象外（旧版案内）。非SABバッファのコピー経路は
  SAB対応環境内での通常経路（Java copy方式等）として残る
- **ロールバック**: 表示タブ機能フラグで無効化。プロセス実行自体は
  表示なしで継続可能（表示チャネル無しではconnect NULL等の既存挙動）

### 第6段階: Java（任意・判断後）

- **前提判断**: 採用可否をこの段階の開始前に決める。
  資産約66.5MB、1プロセス464MB級、GPL-2.0＋Classpath例外の表記・
  ソース入手性確認が必須。見送る場合は本段階を丸ごと省略できる
  （他段階はJavaに依存しない）
- **対象モジュール**: src/runtimes/java.js、java Worker、java-gui統合
- **staticode側の接続点**: headless実行（javac/class/jar）は通常プロセス
  としてProcessManagerへ。GUI（AWT/Swing）は**表示タブ内DOM配置**として
  組み込む:
  - XWayland方式（既定、2026-12-16本採用）: x11-wasmバックエンドを
    差し替え（src/display/java-xwayland-backend.js）、Xプロトコルで
    シム経由コンポジタへ接続。ポーリング遅延なし（クリック→反映
    中央値約26ms、競合下では変動。copy方式中央値約290ms）、
    重なり順・タスクバー・フォーカスが統一される
  - copy方式（フォールバック）: Javaウィンドウcanvasを適応ポーリング＋
    差分検出でコンポジタ内部surfaceへコピーし、入力を合成イベントで
    逆配送。単一Swingウィンドウのキー配送はFocusProxy xid問題と
    textareaフォーカス喪失を修正済み（2026-12-16）
  - overlay方式（フォールバック）: x11-wasm rootを表示タブのcanvas
    領域へ重ねる。Javaは常に最前面、フォーカスは別系統
- **置換/共存**: 新規追加。Worker経路はkill可能、ページ内GUI経路は
  協調終了のみ（強制終了不可）を制約として明記
- **検証**: source-file/jar実行、stdin、AWT/Swing表示・クリック・キー・
  close伝達、同一ページ複数回生成、prefetch＋jar経路の起動時間、
  メモリ常駐量
- **資産・遅延ロード**: JRE 58.5MBはJava初回実行時に遅延取得＋prefetch。
  JRE-on-VFS（overlayマウント）は成立済みだが実行全体は通常経路より
  遅いため既定にしない
- **SAB未対応時**: 対象外（旧版案内）
- **ロールバック**: 内蔵拡張の無効化で撤去可能。他段階へ影響なし

### 第7段階: 所有権移行と後片付け

- **対象モジュール**: デーモン所有マウント、backend-webaccess、
  backend-opfs（第1.5段階で採用済み）、multi-tab共有
- **staticode側の接続点**: マウント所有をデーモンへ移し、エディタ・
  シェル・git・LSP・プレビュー・共同編集をAsyncFsClient化。
  `/mnt`ポーリングをデーモン内へ。watch統一でライブリロード・
  外部変更検出を置換。Arduino接続判断もここ。
  `collectTree`/`writeBackTree`/遅延FSを撤去する。互換モード自体を
  残さない前提（2026-12-16決定）のため、スナップショット方式は新版から
  完全撤去し、collect系設定も撤去する（SAB未対応環境は旧版で対応）。
  recovery.htmlの対象ストア一覧を更新。
  検証用フック `window.__browserIde` の削除判断と合わせて行う
- **置換/共存**: FS所有権の最終移行。マルチタブ共有
  （SharedWorker＋Web Locks再選出）を有効化し、複数タブで同一FSを見る
- **検証**: 全実行系・git・プレビュー・共同編集・LSPの総合回帰、
  Safari実機、メモリ常駐量再測定、複数タブ同時編集・リーダー再選出
- **資産・遅延ロード**: デーモン常駐が前提になるため、起動時コストと
  idle時Worker停止（現行10分既定）との整合を実測
- **SAB未対応時**: 対象外（旧版案内）。新版に互換モードは残らない
- **ロールバック**: 原則切り戻し不可（所有権移行のため）。
  実施前にデータ形式が旧方式でも読めることを確認し、
  読めない変更は入れない

### 任意項目（判断後に別途）

- **GLX広告**: DRI3 fd受け渡し（transport ancillary相当）＋Present
  提示経路が前提。現状は広告すると実GTK/Mesaが落ちるため広告しない
- **x86-64コンパイル経路**: 不採用確定（2026-12-16）。
  再開する場合はリンクOOM対策（thin LTO等）から別途承認制

## 4. 資産サイズと遅延ロード方針（全体）

- distへ大きな資産を同梱しない。ツールチェーンはCDN遅延取得＋
  SWキャッシュ＋SHA-256照合の現行方式に統一し、初回ダウンロード増は
  採用実行系ごとにREADMEへ明記する
- 遅延ロード単位: デーモン/ProcessManager核は小さいため起動時可。
  実行系アダプタ・Workerは初回実行時、clang 74MB級・Java 66.5MB・
  Pyodide 12MB級は各初回使用時、表示基盤は表示初回使用時に動的import。
  demo静的import相当の分割（表示・実行系のコード分割）を移管時に実施
- warm poolはPythonのみ既定2個（設定で変更・無効化可能）。
  Javaはwarm再利用不可（1インスタンス1実行、prefetchのみ）
- メモリ予算: IDE全体約1.2GB級が前提。pool上限と予算は第2段階の
  実測で既定値を決め、超過時はキューへ回す

## 5. リスクと未検証項目

- **Safari/実機**: SAB同期RPC、デーモンWorker常駐、JSPI、
  warm poolメモリ、require-corp下の資産取得は未検証。第0段階で実機確認し、
  SAB対応していれば新版対象、していなければ旧版案内とする判定材料にする
- **メモリ**: pool上限・warm pool・Java単体464MB級の合算管理
- **OPFS**: sync handle排他ロックとエディタ保存・プレビュー・LSP
  読み取りの競合、オリジン単位クォータ共有とeviction
  （zipエクスポート等のバックアップ手段が必須）、
  Safariプライベート等での実作成失敗（API有無では判定不可）。
  既存データは移行しないため、新版初回起動時にワークスペースが
  空になることへの案内が必須
- **upstream追随**: blink fork差分維持、YoWASP/Pyodide更新時の
  アダプタ互換再検証。fork差分を最小化し再ビルド手順を自動化する
- **意味論の差**: WebAccessのrename/symlink/mode/時刻、
  Emscriptenノードキャッシュ鮮度、fork後継続不可、AF_INETなし等は
  errno/明示エラーで正直に返しREADME制約へ明記する
- **移管時の品質**: 取り込み元は素JS。TS化で型が付く範囲と、
  テスト移管漏れによる回帰見逃しに注意する
- **ライセンス**: blink ISC表示保持、clang YoWASP表記更新、
  Java採用時はGPL-2.0＋Classpath例外の表記・ソース入手性確認

## 6. 判断が必要な事項

| # | 事項 | 選択肢 | 推奨 |
|---|---|---|---|
| 1 | 開始時期 | Drive連携＋バグ修正後（前提条件） | 前提条件通り。その前に第0段階の棚卸しだけ先行するかは別途 |
| 2 | OPFSバックエンド | 凍結維持 / 凍結解除して採用 | **決定済み: 統合に含める。IndexedDBからの移行はせずOPFSで新規開始、旧データは旧版側に残す**（2026-12-16、第1.5段階） |
| 3 | SAB不可環境 | 互換モードを残す / 切り捨てる | **決定済み: 切り捨て、旧版で対応**（2026-12-16） |
| 4 | Java採用 | 採用 / 見送り | 需要とメモリ・ライセンス確認後に判断（第6段階） |
| 5 | 表示タブの束縛単位・開閉 | 同一タブ内複数ウィンドウ / プロセスごとタブ、常駐 / 検知で立ち上げ | **決定済み: 単一タブを全ウィンドウで共有。Wayland操作（ウィンドウ生成）検知で立ち上げ、タブを閉じたらレンダリング停止（接続・プロセスは継続）、新規windowで再立ち上げ**（2026-12-16、第5段階） |
| 6 | Java GUI方式 | XWayland既定 / copy既定 / overlay既定 | XWayland既定（2026-12-16決定、copy/overlayはフォールバック） |
| 7 | blink fork資産の配信 | CDN遅延取得 / Pages同梱 | CDN遅延取得＋SHA照合に統一 |
| 8 | pool上限の既定値 | 取り込み元の既定 / IDE実測で再決定 | IDE実測で再決定（第2段階） |
| 9 | `.git`/`~/.local` ACL既定 | 現行維持 / 緩和 | 現行維持（デーモンACLで一元化） |
| 10 | 検証用フック削除 | 第7段階で削除 / それ以前 | 第7段階完了時に削除 |

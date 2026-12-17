# Wayland コンポジタ核＋XWayland 的シム（第一段階）

canvas 要素へ出力し、ELF / C / Java / Python (tk, qt, cv2.imshow) が
動作する表示基盤の土台。方針は「Wayland 核＋XWayland 的シム」
（2026-12-15 ユーザー決定）。今回は核とシムの最小到達範囲までで、
各ランタイムへの実接続は未実施。

## 構成

`src/display/` 配下:

| ファイル | 役割 |
|---|---|
| `wire.js` | Wayland ワイヤプロトコルのコーデック（全引数型） |
| `protocol.js` | 実装プロトコルのリクエスト/イベント定義 |
| `compositor.js` | 輸送層非依存のコンポジタ核（合成・入力配送） |
| `transport.js` | MessagePort / SAB リングの輸送層 |
| `client.js` | ワイヤプロトコルを直接話す JS クライアント（テスト/demo/参照実装） |
| `xwayland-shim.js` | X11 最小サブセット → Wayland surface 変換 |

demo: `index.html` の canvas（800x450）＋「Wayland デモ」ボタン
（`?wayland=1` で自動開始）。Wayland クライアント（グラデーション＋
動く矩形、frame callback 駆動）と X11 クライアント（シム経由）の
2ウィンドウを合成し、クリック/キーをログに出す。

## ワイヤプロトコルと fd 置換

メッセージ形式（object id / opcode / size、引数の
int/uint/fixed/string/array/object/new_id）は本物の Wayland と同一。
差異は fd のみ:

- 本物: fd は SCM_RIGHTS の ancillary data で運ばれ、ストリームには
  現れない
- 本実装: 「共有バッファ登録ハンドル」u32 をストリーム内に置く。
  ハンドルの実体（ArrayBuffer / SharedArrayBuffer）は輸送層の
  制御経路で事前登録する
  - MessagePort: `{type:'register-buffer', handle, buffer}` メッセージ
  - SAB リング: チャネル生成時に `{handle, sab}` で両端へ渡す
  - ループバック（同一スレッド）: `registerBuffer(handle, buffer)` 直接呼び出し

`wl_keyboard.keymap` の fd も同じ置換で、format 1（xkb_v1）/
ハンドル 0x80000001（`protocol.js` の `KEYMAP_HANDLE`）/ 実バイト長を
送る。keymap 実体は最小限の xkb 文字列（keycodes は evdev+8、
英数字・記号・修飾・矢印・F1-F12 の symbols、types/compatibility/
modifier_map 付き）で、`protocol.js` の `buildKeymap()` が生成する。
サーバ→クライアントの共有バッファ登録は
`connection.onServerBuffer(handle, buffer)` 経由で、輸送層ごとに
次の経路で実体が届く（2026-12-15 実装・実測）:

- ループバック（client.js）: 直接登録。クライアントは
  `client.keymap` として文字列を受け取れる
- MessagePort: `{type:'register-buffer', handle, buffer}` 制御
  メッセージを keymap イベントより先に同一ポートへ流す（FIFO 順序保証）。
  クライアント側端点は `onBuffer` で受け、`WaylandClient.keymap` に入る
- SAB リング: 動的な SAB 受け渡し経路が無いため、
  `createSabChannel` が生成時に keymap 用予約バッファ
  （`serverBuffers`、既定 64KiB、`serverBuffers: []` で無効化）を
  両端へ渡す。コンポジタ側は予約 SAB へ keymap 実体を書いてから
  イベントをリングへ流し、クライアント側端点は `onBuffer` で
  予約 SAB のビューを再生する。予約が無いチャネルでは実体は渡らない

## 輸送層

コンポジタ核は `send(bytes)` と `receive(bytes)` /
`registerBuffer(handle, buffer)` の口だけを持つ。

- **MessagePort**（`attachMessagePort` / `messagePortClientEndpoint`）:
  非同期クライアント用。同一ページ・Worker どちらでも可。
- **SAB リング**（`createSabChannel` / `attachSabChannel` /
  `sabClientEndpoint`）: 同期クライアント用。双方向 256KiB リングで、
  クライアント側は `Atomics.wait` のブロッキング読み書きができる
  （Worker 内前提）。将来の C/WASI・ELF 接続口。
  コンポジタ側ポンプは `Atomics.waitAsync`（無ければポーリング）。

## プロトコル対応表

| インターフェース | 版 | 実装範囲 |
|---|---|---|
| wl_display | 1 | sync→wl_callback.done、get_registry、error / delete_id イベント |
| wl_registry | 1 | global 通知（基本4件＋wl_output×output数）、bind（generic new_id） |
| wl_callback | 1 | done |
| wl_compositor | 4 | create_surface / create_region（region は無効化のみ） |
| wl_surface | 4 | attach / damage / damage_buffer / frame / commit / destroy、enter/leave イベント（wl_output 対応付け、map/unmap・後付け bind 時に送出）。opaque/input region・transform・scale は受理のみ |
| wl_shm | 1 | format イベント（ARGB8888 / XRGB8888）、create_pool |
| wl_shm_pool | 1 | create_buffer / resize / destroy |
| wl_buffer | 1 | release イベント、destroy |
| xdg_wm_base | 2 | get_xdg_surface、ping/pong、create_positioner（受理のみ） |
| xdg_surface | 2 | get_toplevel / get_popup、ack_configure、configure イベント |
| xdg_toplevel | 2 | set_title / set_app_id、set_min/max_size、move / resize リクエスト（ドラッグ開始）、configure イベント（初期 0x0 = クライアント任意、リサイズ/最大化/全画面/復元時は新寸法＋states）、close イベント（`compositor.closeSurface()` と装飾の閉じるボタン）、set/unset_maximized・set/unset_fullscreen・set_minimized（実挙動、下記） |
| xdg_popup | 2 | configure イベント、destroy（grab/reposition 未実装） |
| wl_seat | 5 | capabilities（pointer+keyboard+touch）、name、get_pointer / get_keyboard / get_touch |
| wl_pointer | 5 | enter / leave / motion / button / axis / frame イベント、set_cursor（クライアント指定カーソル surface をホットスポット付きで合成、null で非表示、未指定時は既定の矢印カーソル） |
| wl_keyboard | 5 | keymap（xkb 実体、共有バッファ経由）/ enter / leave / key / modifiers / repeat_info |
| wl_touch | 5 | down / motion / up / frame / cancel イベント（canvas touch から配送、down で前面化＋キーボードフォーカス） |
| wl_output | 4 | geometry / mode / scale / name / description / done。output ごとに global 1つ（複数 output 対応、下記） |

合成: toplevel surface をスタック順（後方が前面、クリックで前面化）に
canvas 2D へ描画。配置はカスケード（16px + 28px ずつずらす）。
surface content の半透明ピクセルは、下地を getImageData で読み戻して
straight alpha の source-over 合成をする（2026-12-15 対応。カーソルと
同方式。getImageData が無い ctx では上書きに落とす。XRGB8888 は
不透明として扱う）。
バッファ保持は2経路（2026-12-15 ゼロコピー化）:

- **SAB 共有バッファ**: commit 時にコピーせず参照を保持し
  （`surface.bufferRef`）、描画時に damage 範囲だけ BGRA→RGBA 変換
  する。変換済み damage 範囲は再描画用スナップショットへ取り込み、
  present 後に `wl_buffer.release` する（2026-12-15 単一バッファ
  対応。露出時の再描画はスナップショットから行うため、release 後の
  クライアント書き換えは表示に漏れない）。スナップショット初回だけ
  全面変換し、以後は damage 範囲のみ更新する。
  `new Compositor({sabRelease: 'deferred'})` で従来の遅延 release
  （次の commit で置き換わるまで保持、ダブルバッファ前提）に戻せる。
  canvas putImageData が RGBA を要求する以上、描画時の変換自体は
  残る（commit 時コピーと全面変換が消え、damage 範囲のみになる）
- **SAB でないバッファ**（MessagePort 登録のコピー、ループバックの
  通常 ArrayBuffer）: 登録時点でコピーが渡っており参照保持しても
  クライアントの書き換えは見えないため、従来どおり commit 時に
  RGBA へ変換コピーして即 release する

初期 configure を ack する前の commit は map しない（ack 後に map する）。

装飾: toplevel にはサーバ側タイトルバー（高さ 24px、タイトル文字列、
右上に最小化/最大化・復元/閉じるボタン、フォーカス色分け）と枠線を
描く（`new Compositor({decorations: false})` で無効化可）。
surface.x/y は content 左上。タイトルバードラッグで移動、枠端
（左/右/下 6px）ドラッグでリサイズし、リサイズ中は
xdg_toplevel configure（新寸法、states=[resizing, activated]）を
送ってクライアントの ack＋再描画で実寸が追従する。min/max size を
尊重する。内部 surface（XWayland シム）は移動/close のみ
（リサイズ通知先が無いため）。xdg_toplevel.move/resize リクエスト
でもドラッグを開始できる。

最大化/全画面/最小化（2026-12-15 実装）: set_maximized /
装飾の最大化ボタン / タイトルバーダブルクリックで、content を
canvas 幅×（高さ−タイトルバー）に広げ configure
（states=[maximized, activated]）を送る。set_fullscreen は装飾なしで
canvas 全面（states=[fullscreen, activated]）。unset_* では最大化/
全画面前の位置・寸法を configure で通知して復元する（復元寸法は
遷移前の content 寸法を保持）。最大化/全画面中は移動・リサイズ
ドラッグを受け付けない。set_minimized / 最小化ボタンで unmap し
入力配送を止める。xdg には unset_minimized が無いため復元はホスト
API `compositor.restoreSurface(surface)`（`setMinimized(surface,
false)` でも可）で、復元時に寸法・states を再通知する。最小化中の
commit は map しない。内部 surface は位置変更と最小化の非表示のみ
（寸法はシム所有のため最大化しても content は広がらない）。

タスクバー（2026-12-15 実装、全ウィンドウ一覧化 2026-12-16）:
toplevel がある間、canvas 下端に高さ 32px のタスクバーを描き、全
toplevel の項目（タイトル/appId ラベル）を toplevel 化順で並べる。
アクティブ（キーボードフォーカスを持ち最小化中でない）項目は明るい
背景＋下端アクセント、最小化中は暗い表示。項目クリックは切替で、
最小化中は復元、アクティブなら最小化、それ以外は前面化＋フォーカス。
タスクバー領域への入力はクライアントへ配送しない。API は
`taskbarSurfaces()` / `minimizedSurfaces()` / `taskbarRect()` /
`taskbarItems()`（項目は `active` / `minimized` 付き）。
`new Compositor({taskbar: false})` で無効化できる。最大化寸法は
タスクバー分を差し引かない（オーバーレイ）。

遷移アニメーション（2026-12-15 実装）:
`new Compositor({animations: true, animationDuration: 180})` で有効化
（既定は無効）。最大化/全画面/復元/最小化/最小化復元の遷移を、
content を矩形補間（ease-out、最小化は fade 付き）でスケール描画
する。遷移中にクライアントが再描画（commit、内部 surface の pixels
書き換え、寸法変更含む）したら最新 content で補間を続ける実 content
追従付き（2026-12-16）。detach 等で content が無い間は直前の
スナップショットを使う。実寸・位置・configure は従来どおり
即時に確定し、アニメーションは見た目のみ。ブラウザでは
requestAnimationFrame、無ければ setTimeout 16ms で進み、
`advanceAnimations(now)` で手動進行もできる（テスト用）。

複数 output（2026-12-15 実装）:
`new Compositor({outputs: [{x, y, width, height, scale, refresh,
name, description, make, model}, ...]})` で定義する（未指定は canvas
全面の1つ）。wl_output global が output ごとに通知され、bind 時に
その output の geometry（位置・物理寸法は 96dpi 換算 mm）/mode
（寸法・refresh）/scale/name/description/done を送る。
wl_surface enter/leave は surface フレームと各 output 矩形の交差で
送り分け、移動・リサイズ・map 変化で更新する。最大化は surface
中心を含む output の寸法、全画面は set_fullscreen の output 引数
（無指定は中心の output）の寸法になる。JS クライアントは
`client.globalsList` と `client.bind('wl_output', globalName)` で
個別 output を bind できる。

再描画: damage/damage_buffer 矩形、移動・前面化・map 変化・
タイトル変更・カーソル移動を dirty 矩形として集め、交差部分だけを
再描画する（背景・装飾・content の部分 putImageData）。damage が
無い commit は全面扱い。カーソル移動だけの再描画では frame
callback を発火しない。

入力: canvas のマウス/キー/タッチイベントを最前面 surface へ
wl_pointer / wl_keyboard / wl_touch イベントとして配送。座標は
surface ローカルへ変換。ボタンは evdev コード（BTN_LEFT 0x110 等）、
キーは KeyboardEvent.code → evdev の対応表（英数字・記号・修飾・
矢印・F1-F12）。キーボードフォーカスはポインタフォーカスに追従。
モディファイアは xkb ビット（shift/ctrl/alt/super）のみ追跡。
カーソルはコンポジタ側で描くため canvas のネイティブカーソルは
隠す。クライアント指定カーソルは下地を getImageData で読み戻し
straight alpha の source-over 合成をしてから書き戻す
（2026-12-15 半透明対応。getImageData が無い ctx では上書きに落とす。
wl_shm 本来は premultiplied alpha だが、本実装の surface 合成と
同じく straight alpha として扱う）。

## XWayland 的シムの到達範囲

X11 プロトコルを解釈し、トップレベルウィンドウを内部 Wayland
surface として合成する。子ウィンドウは親の backing へ再合成する。
到達範囲は実測済み（後述）:

- 接続セットアップ（リトル/ビッグエンディアン、認証なし）。
  root 0x20、TrueColor visual、depth 24、画面サイズはコンポジタ寸法
- ウィンドウツリー: CreateWindow / DestroyWindow（子含む）/
  MapWindow / UnmapWindow / MapSubwindows / UnmapSubwindows /
  ReparentWindow / ConfigureWindow（移動・リサイズ・sibling/
  stack-mode）/ CirculateWindow。子ウィンドウ合成はクリッピング・
  スタック順（後勝ち）・Map/Unmap 反映付き
- ChangeWindowAttributes: event-mask / do-not-propagate-mask /
  override-redirect / background-pixel（他は受理のみ）。
  CreateWindow の value-list も同様に解釈
- 入力イベント変換: canvas 入力 → ButtonPress/Release（evdev
  BTN_* → X ボタン番号、ホイールはボタン 4/5）、MotionNotify、
  KeyPress/Release（keycode = evdev+8）、Enter/LeaveNotify
  （祖先チェーン）、FocusIn/Out、Expose、ConfigureNotify、
  Map/Unmap/Destroy/Reparent/CreateNotify、PropertyNotify。
  イベントマスク尊重・親への伝播・do-not-propagate 対応。
  GrabPointer/GrabKeyboard 中はグラブ先へ配送。
  閉じる要求は WM_PROTOCOLS に WM_DELETE_WINDOW があれば
  ClientMessage、無ければ破棄。SendEvent は synthetic ビット付きで
  配送（PointerWindow/InputFocus 宛含む）。
  注: Map 時の MapNotify/Expose は既存互換のためマスク無しでも送る
- 描画: PutImage（ZPixmap depth24/32）、GetImage、CopyArea /
  CopyPlane、PolyFillRectangle / PolyRectangle / PolyLine /
  PolySegment / PolyPoint / PolyArc / PolyFillArc / FillPoly、
  ClearArea。GC は foreground/background/function（GXxor 対応）/
  clip rectangles を解釈。CreatePixmap / FreePixmap
- XRender: QueryExtension('RENDER') で名乗り（major opcode
  128）、QueryVersion（0.11）、QueryPictFormats（ARGB32/RGB24/
  A8/A1、root visual は RGB24 に対応付け）、CreatePicture /
  ChangePicture / SetPictureClipRectangles / FreePicture、
  Composite（Porter-Duff 全演算、mask アルファ、repeat Normal）、
  FillRectangles、CreateSolidFill、QueryFilters（空）、
  SetPictureFilter（受理のみ）、Trapezoids / Triangles / TriStrip /
  TriFan（4x4 スーパーサンプリングのカバレッジマスク）、Glyphs
  （CreateGlyphSet / ReferenceGlyphSet / AddGlyphs / FreeGlyphs /
  CompositeGlyphs8/16/32）、Gradient（CreateLinearGradient /
  CreateRadialGradient / CreateConicalGradient、picture として
  Composite 等に使える）。SetPictureTransform は受理のみ（実変換なし）
- 照会系: InternAtom / GetAtomName、ChangeProperty（append/prepend、
  WM_NAME → title）/ GetProperty（offset/length/type 不一致/
  delete 対応）/ DeleteProperty / ListProperties、QueryTree、
  GetGeometry、GetWindowAttributes、QueryPointer（child・座標・
  state 実値）、TranslateCoordinates、WarpPointer、
  Get/SetInputFocus、Grab 系一式、GetKeyboardMapping
  （主要キーの keysym）、GetModifierMapping / GetPointerMapping /
  QueryKeymap / GetKeyboardControl、フォント照会最小
  （OpenFont/ListFonts 'fixed'/QueryFont/QueryTextExtents）、
  カラー照会最小（AllocColor/AllocNamedColor/QueryColors/
  LookupColor）、ListExtensions（RENDER / MIT-SHM / XInputExtension）
- MIT-SHM（major opcode 130）: QueryVersion（1.2、sharedPixmaps
  True）、Attach / Detach、PutImage / GetImage、CreatePixmap
  （スナップショット取り込み）、ShmCompletion イベント。shmid は
  System V ID の代わりに共有バッファ登録ハンドルとして解釈する
  （`connect(send, {buffers: [{handle, buffer}]})` または
  `conn.registerBuffer(handle, buffer)`。Wayland 核の
  registerBuffer 方式と同型）。未登録ハンドルは BadValue
- XInput2 最小（major opcode 131）: XIQueryVersion（2.3）、
  XISelectEvents / XIGetSelectedEvents、XIQueryDevice（マスタ
  ポインタ/キーボード＋XTEST スレーブ、Button/Valuator/Key
  クラス）、XISetFocus / XIGetFocus、XIQueryPointer。入力は
  GenericEvent 形式の XI_KeyPress/ButtonPress/Motion/Enter/Leave/
  FocusIn/Out として、選択したウィンドウへ配送する
- フォント: 内蔵 8x13 ビットマップ（ASCII 32-126、DejaVu Sans Mono
  から生成）で PolyText8/16・ImageText8/16 を実描画（ImageText は
  GC background でセルを塗る）。QueryFont/ListFonts/QueryTextExtents
  のメトリクス（幅 8・ascent 10・descent 3）と整合。範囲外コードは
  '?' で描く
- セレクション転送: Set/GetSelectionOwner、ConvertSelection は
  SelectionRequest を所有者接続へ配送し、所有者の ChangeProperty
  （requestor の property へ）+ SendEvent(SelectionNotify) で転送
  する ICCCM 方式。atom・プロパティ・所有権は接続間で共有され、
  接続をまたぐ転送も可能。TARGETS / UTF8_STRING / STRING の可否は
  所有者の応答次第。所有者なしは SelectionNotify で None
- 未知リクエストには X11 エラー（BadRequest）を返し
  `shim.unsupported` に記録

未到達（未実装）: XInput2 のグラブ/デバイスプロパティ/階層変更/
Raw イベント、AddGlyphsFromPicture、SetPictureTransform の実変換、
PutImage の XYBitmap/XYPixmap、入力グラブの owner-events 細部、
MIT-SHM の AttachFd/CreateSegment（fd 受け渡し前提）。実クライアント
（Qt/GTK/Tk/AWT）が実際に要求する範囲は未実測で、上記はワイヤを
直接話すテストクライアントでの到達範囲である。

## 各ランタイムへの接続経路と前提（未実施）

| 対象 | 経路 | 前提・ブロッカー |
|---|---|---|
| C/WASI | libwayland を wasm32-wasip1 向けにビルドし、輸送層を SAB リングへ差し替え。wl_shm の memfd は共有バッファ登録ハンドルへ置換 | libwayland の fd 受け渡し部分のパッチ。WASI preview1 にソケットが無いため輸送層差し替えは必須 |
| ELF/blink | AF_UNIX 経由でコンポジタへ接続（2026-12-15 実装・実測済み、下記）。x86-64 の libwayland/Qt/GTK バイナリ接続は次段 | memfd の MAP_SHARED 書き込み反映（現状 pwrite 経路）、解釈実行速度で GUI が実用になるか未測 |
| Python Qt | 公式 PySide6 wasm wheel は存在しない（下記実測）。互換シムか自前ビルド | shiboken/PySide6 の wasm 自前ビルドは数週間級の前例あり |
| Python tk | tkinter は X11 前提。Tk 本体の wasm ビルド＋Xlib をシムへ接続するか、tkinter 互換シムをコンポジタ API 上に実装 | Tcl/Tk の Pyodide 向けビルドが存在しない（要自前ビルド） |
| Python cv2.imshow | imshow/waitKey の互換シムが最薄。OpenCV 本体は highgui 無しビルド＋シム | OpenCV の wasm ビルド入手/自前ビルドが前提 |
| Java AWT/Swing | emscripten-forge 同梱 x11.wasm が DOM canvas へ直接描画（実測済み、下記）。コンポジタ統合は root 要素の配置か window canvas の取り込み | GUI はページ main thread 前提（Worker 内では DOM 不可）。現行 Worker 経路は headless のみ |

## 検証（2026-12-15 実測）

- Node テスト `test/wayland.test.js` 9/9 pass:
  wire roundtrip（全引数型）、registry→bind→toplevel→描画→commit→
  canvas スタブのピクセル確認、frame callback、buffer release と
  ダブルバッファ再利用、pointer/keyboard 入力配送、複数 toplevel の
  スタックと最前面への入力、ping/pong、SAB リング経由クライアント、
  X11 handshake→CreateWindow→WM_NAME→Map→PutImage→合成ピクセル、
  InternAtom / QueryExtension / 未知リクエストのエラー
- headless Chrome（scripts/serve.mjs、COOP/COEP、crossOriginIsolated
  true）で `?wayland=1` demo を実測: Wayland ウィンドウ
  （320x200 グラデーション）と X11 ウィンドウ（200x140 青地＋白帯）が
  合成され、ピクセル読み取りが期待値と一致。canvas クリックと
  キー入力が wl_pointer / wl_keyboard イベントとして配送され
  ログに出ることも確認
- 装飾/移動/リサイズ/close/damage/カーソル/keymap/touch/
  enter・leave の追加分（2026-12-15 実測）: Node テスト
  `test/wayland.test.js` は既存9件＋新規9件の 18/18 pass
  （enter/leave、closeSurface と閉じるボタン、タイトルバー描画、
  タイトルバードラッグ移動、右下端ドラッグ→configure
  states=[resizing, activated]→ack→再描画追従、damage 部分
  putImageData、set_cursor 合成と hide、keymap 文字列の受信、
  touch down/motion/up）。headless Chrome demo でも実マウスで
  移動（+50,+30 が surface 座標に一致）、右端ドラッグリサイズ
  （configure 168→200px、クライアント再描画で実寸 200px）、
  閉じるボタン（close イベント受信→destroy で surface 数 3→2）を
  確認し、ページエラー無し。touch の実機確認は未実施
  （Node テストの合成イベントのみ）
- Node テスト `test/xwayland.test.js` 4/4 pass（X11 シム拡張分）:
  入力イベント変換（子への ButtonPress、Motion/Key の親伝播、
  マスク外イベントの不配送、LeaveNotify）、子ウィンドウ合成
  （重なり後勝ち、Unmap、はみ出しクリッピング、ConfigureNotify）、
  XRender（QueryVersion/PictFormats、FillRectangles Src、
  Composite Over の半透明合成ピクセル）、照会系（QueryTree、
  ListProperties/GetProperty、Set/GetInputFocus、QueryPointer child）、
  GrabPointer 中の配送先、SendEvent synthetic 配送、
  WM_DELETE_WINDOW ClientMessage
- Node テスト `test/xwayland.test.js` 追加 5 件（計 9/9 pass、
  2026-12-15 実測）: MIT-SHM（Attach→PutImage ピクセル一致＋
  ShmCompletion、GetImage 読み戻し、Detach 後無効）、XInput2
  （QueryVersion 2.3、QueryDevice 4 デバイス、SelectEvents→
  XI_Motion/ButtonPress/KeyPress の GenericEvent 配送）、
  フォント（PolyText8 'Hi' のグリフピクセル、ImageText8 背景、
  QueryFont メトリクス）、セレクション（接続またぎで TARGETS と
  UTF8_STRING 'こんにちは' の転送、所有者なし None）、XRender
  （Trapezoids/Triangles の内側ピクセル、LinearGradient 左赤→右青、
  Glyphs 配置）。`test/wayland.test.js` 27/27 pass も確認

- 最大化/全画面/最小化・ゼロコピー・カーソル半透明・keymap 輸送の
  追加分（2026-12-15 実測）: Node テスト `test/wayland.test.js` は
  既存18件＋新規9件の 27/27 pass（set_maximized→全面化と unset
  復元、装飾ボタンとダブルクリック、全画面の装飾なしと復元、
  最小化の非表示・入力停止・restoreSurface 復元、SAB バッファの
  参照保持と置き換わり時 release・detach 時 release、非 SAB の
  即 release、カーソル赤50% over 青の alpha 合成ピクセル、
  MessagePort / SAB 予約バッファ経由の keymap 実体受信）。
  headless Chrome でも実マウスで最大化ボタンをクリックし、
  200x120→800x426（canvas 800x450、タイトルバー分を除く）へ
  configure 追従して中央ピクセルが content 色になること、復元
  ボタンで元の位置・寸法に戻り外側が背景色に戻ることを確認した
  （SAB 共有バッファ経路のクライアントで実施）
- タスクバー/アニメーション/複数 output/半透明合成/単一バッファ
  release の追加分（2026-12-15 実測）: Node テスト
  `test/wayland.test.js` は計 33/33 pass（タスクバー表示と
  クリック復元、taskbar:false、アニメーション中間描画と fade・
  手動進行・無効時即時、複数 output の global/geometry/mode/name・
  移動による enter/leave 付け替え・属する output での最大化、
  半透明 surface の alpha 合成、SAB present 後 release と
  スナップショット再描画・deferred 方式）。headless Chrome でも
  実測し、半透明重なりピクセル (128,0,127)、最小化アニメーション
  進行中状態、タスクバー項目ラベルと実クリック座標での復元を
  確認した（ページエラー無し）
- タスクバー全ウィンドウ一覧化＋アニメーション実 content 追従
  （2026-12-16 実測）: Node テスト `test/wayland.test.js` 計 35/35
  pass（全 toplevel 一覧・作成順・アクティブ表示、クリックで
  前面化/最小化/復元切替、遷移中 commit の最新 content 描画と
  寸法変更追従）。headless Chrome demo でもタスクバーに
  Wayland/X11 両ウィンドウが並び、実クリックでアクティブ化→
  再クリックで最小化を確認した（ページエラー無し）

## 残課題

- ゼロコピーは SAB 経路のみ（理由は合成の節）。描画時の
  BGRA→RGBA 変換は putImageData の制約で残る。半透明合成は
  getImageData が無い ctx では上書きになる
- X11 シム: XInput2 グラブ/プロパティ、AddGlyphsFromPicture、
  SetPictureTransform 実変換、実クライアントでの到達確認
- 各ランタイム接続（上表の前提が揃ったものから）
- Safari / Firefox / 実機での確認

## C/WASI クライアント接続（2026-12-15）

libwayland 本体の移植ではなく、`src/guest/termios.{h,c}` と同じ方式の
ゲスト側スタブで接続した。

- ゲスト: `src/guest/wayland-client.h` を include パスに置き
  `src/guest/wayland-client.c` を一緒にリンクする。wayland-client 風の
  最小 API（wl_display_connect / get_registry / registry bind /
  compositor create_surface / xdg-shell toplevel / seat pointer・
  keyboard listener / frame callback / dispatch・roundtrip）で、
  スタブがワイヤプロトコルを組み立てる。
- ホスト: `createWasiImports({display: {endpoint, buffers}})` が
  `displayImports`（avfs_display 拡張: available / send / recv /
  shm_alloc / shm_sync / shm_free）を返す。wasi worker が
  `spec.display = {channel, buffers}`（ProcessManager 経由、
  init の displayChannel / displayBuffers）から SAB リング端点を
  作って配線する。display 無しでは wl_display_connect が NULL。
- wl_shm pool: fd+mmap の代替として `avfs_shm_create_pool(shm, size,
  &data)` が描画先ポインタを返す。実体はコンポジタへ事前登録した
  共有バッファ（buffers）から割り当て、ピクセルは
  wl_surface_commit() 時点でホストが共有バッファへコピー同期する。
  registerBuffer コールバックを渡せば不足分を動的確保して同期登録
  できる（worker 経由の経路では事前登録が前提）。
- 輸送層の最小追加: `SabRingReader.readTimeout` と
  `sabClientEndpoint.receiveTimeout`（dispatch のブロッキング読み用）。

検証（test/wayland-c.test.js、ホスト clang + sysroot でスタブ込み
コンパイル、ProcessManager 経由で wasi worker 実行、コンポジタ核は
Node 上 canvas スタブ）: registry global 受信と bind、xdg configure
ack、64x48 描画（左赤・右緑）の canvas ピクセル一致、frame callback
受信、pointer motion/button と keyboard key の入力受信、display 無し
で NULL、の2テスト pass。

その後の残課題対応（2026-12-15）:

- wl_proxy 汎用 API: wl_proxy_create / marshal_flags / marshal /
  add_listener / get_version / get_id / get_interface /
  set・get_user_data / set_queue / destroy。インターフェース定義
  （wl_message テーブル）は protocol.js の全19インターフェース分を
  スタブに持ち、生成コード風クライアントが書ける。未知の
  インターフェース・opcode は NULL + errno=ENOTSUP の明示エラー。
  汎用 listener はシグネチャに従って引数を復号して呼ぶ
  （wasm32 では全引数 32bit、個数別に呼び分けて trap 回避）。
- wl_event_queue: wl_display_create_queue / wl_proxy_set_queue /
  dispatch_queue / dispatch_queue_pending。イベントは読み取り時に
  各プロキシのキューへ振り分け、既定キューと分離される
  （roundtrip は既定キューのみ進む）。
- 任意サイズ shm pool: アリーナ方式。createDisplayArena() の
  SAB を slot（64KiB）単位のビューとしてコンポジタへ事前登録し
  （transport.js の attachSabChannel が登録）、worker 側 wasi.js が
  first-fit で切り出す。動的登録メッセージ無しで順序保証が成立し、
  事前登録バッファの範囲制限は解消。spec.display.channel.arena
  経由で worker へ渡る。registerBuffer コールバック経路も併存。
- prepare_read / poll 連携: wl_display_prepare_read（既定キューに
  未配送があれば -1）/ read_events / cancel_read を実装。fd は
  無いので wl_display_get_fd は -1、poll の代替として
  avfs_display_poll(timeout_ms)（avfs_display.poll import、
  SAB リングの waitReadable）を用意した。

検証（test/wayland-c.test.js に追加、計3テスト pass）: registry を
専用キュー＋汎用 listener で受け、roundtrip では global が配送
されず dispatch_queue で配送されること、marshal_flags での bind と
create_surface、未知インターフェース・opcode の ENOTSUP、
事前登録バッファ無し・arena のみで 300x200 と 123x45 の pool を
確保して描画ピクセル一致、prepare_read + avfs_display_poll +
read_events パターンで button 入力を受信すること。関連テスト
（wayland / wasi / process / stdin-pipeline）49件も pass。

その後の残課題対応（2026-12-16）:

- EGL / wl_egl_window 最小スタブ（src/guest/egl.{h,c}、
  wayland-egl.h、gl.h）: eglGetDisplay / Initialize（wl_shm を
  専用キューで bind）/ ChooseConfig / CreateWindowSurface /
  CreateContext / MakeCurrent / SwapBuffers / SwapInterval /
  QueryString / GetError / GetProcAddress 等。描画先は wl_shm pool
  ダブルバッファで、SwapBuffers が attach + damage + commit し、
  swap_interval > 0 では frame callback で present 完了を待つ。
  wl_egl_window_resize 追従（次 swap でバッファ作り直し）。
  GL 描画は glClearColor / glClear / glViewport / glReadPixels のみ。
- commit 時コピーのゼロコピー化: shared imported memory
  （-matomics -mbulk-memory -Wl,--import-memory,--shared-memory,
  --no-check-features）でリンクしたゲストでは、arena に
  memory（WebAssembly.Memory）と memoryOffset を設定すると pool
  データがゲストアドレス空間の arena 領域へ直接置かれ、
  shm_sync はコピーせず省略される（avfs_shm_pool_is_zero_copy /
  avfs_display_shm_stats で確認可能）。wasi worker が
  env.memory として渡す。通常リンクのゲストは従来どおり
  commit 時コピー。
- arena 拡張: channel.arenas に複数 arena を事前登録でき
  （createDisplayArenaSet）、単一 arena 上限を超える pool や
  枯渇時の追加確保に対応する。動的登録は registerBuffer
  コールバック経路（in-process）のみ。

検証（test/wayland-c.test.js 追加、計6テスト pass）: EGL 経路で
glClear 赤→SwapBuffers→緑→リサイズ 32x24 青のピクセル一致と
glReadPixels、複数 arena（256KiB + 2MiB）で 1MiB pool 確保と
描画、shared imported memory で zero-copy 1・stats copies=0・
描画ピクセル一致。関連テスト（wayland / wasi / process /
stdin-pipeline）63件も pass。

libwayland 本体移植との差分・残課題:

- GL 描画自体は glClear のみ（シェーダ・頂点描画なし）。
  wl_proxy_create で作ったプロキシはサーバ側に実体が無い
  （libwayland と同じ前提）。
- ゼロコピーは shared imported memory リンク＋arena の
  memory/memoryOffset 設定が前提。arena 領域はゲストヒープと
  重ならない位置に置く必要がある（ヒープ成長で侵食し得る）。
  arena 拡張は事前登録した複数 arena の範囲までで、worker
  経由の動的追加登録は無い。
- 無改造の libwayland 利用プログラム（Qt/GTK の wasm ビルド等）は
  対象外。ソース互換は最小 API＋汎用 API＋EGL 最小の範囲のみ。

## Java AWT/Swing と Qt(PySide6) 実測調査（2026-12-15）

検証: `forks/openjdk/probe/qa-awt.mjs`（awt.html / AwtProbe.java、
headless Chrome、COI 有効、openjdk21-web.js 経由）。

### Java AWT/Swing

emscripten-forge openjdk21 は GUI ビルドで、AWT の X11 ネイティブ層は
x11-wasm（依存 x11-wasm 0.1.1）に接続されている。x11.wasm は X
ウィンドウごとに DOM canvas を root 要素（既定 `#x11-wasm-root`、
`OpenJDK21.run({root})` で指定可）内へ作り、入力用 textarea も置く。
つまり表示経路は既に存在し、Wayland コンポジタも X11 シムも不要。

- headless（`DISPLAY=''`、現行 Worker 経路と同じ条件）:
  `GraphicsEnvironment.isHeadless()=true`。BufferedImage＋Graphics2D
  描画は正常（fillRect/drawString、getRGB で赤/緑ピクセル確認、
  getRGB 配列取得、ImageIO PNG 書き出し 295B）。
  Frame/JFrame は `HeadlessException: No X11 DISPLAY variable was set,
  or no headful library support was found`。
- GUI（`DISPLAY=:0`、ページ main thread、root 要素あり）:
  `isHeadless()=false`。AWT Frame（Canvas paint で赤地＋緑矩形）が
  240x160 の window canvas にピクセル一致で描画され、Swing JFrame
  （JButton）も描画された。canvas 上のクリックが JButton へ配送され
  ActionListener が発火した（`BUTTON CLICKED`）。
  起動から GUI READY まで約87秒（VM 共有 CPU・競合下、source-file
  コンパイル込み）。
- 制約: x11.wasm は DOM 前提のため GUI Java はページ main thread で
  動かす必要がある。現行の ProcessManager Worker 経路
  （`src/runtimes/java.js` は `DISPLAY:''` 固定）では headless のみ。
  Worker 内で `DISPLAY=:0` にしても DOM が無く描画できない見込み
  （未実測）。
- コンポジタ統合の選択肢: (a) x11 root 要素をコンポジタ canvas と
  同じ領域に重ねて配置する（統合は見た目のみ、入力・スタックは別系統）、
  (b) x11.wasm の window canvas を定期的にコンポジタ surface へ
  コピーし、入力を逆配送する（要 x11.wasm の window 対応付け API
  調査）、(c) headless BufferedImage 描画＋ピクセル配列転送シム
  （getRGB 配列取得は実測済み。Frame/JFrame を使う既存コードは
  動かない）。
- 推奨: まず (a) で GUI Java を表示可能にし、統合が必要になったら
  (b) を調査する。(c) は描画のみの用途向け。

### Qt / PySide6 wasm

公式の PySide6 wasm wheel は存在しない（2026-12-15 時点）。

- PyPI PySide6 / PySide6-Essentials 6.12.1 の wheel プラットフォームは
  macosx / manylinux / win のみで wasm なし。
- ローカル Pyodide 314.0.8 の pyodide-lock.json（357 パッケージ）に
  qt/pyside/shiboken 系は無く、`loadPackage('PySide6')` は
  `No known package with name 'PySide6'`、import も
  ModuleNotFoundError（実測）。
- Qt 公式の対応状況: PYSIDE-962（Qt for Python on WebAssembly）は
  未解決で、Qt 側は「support libraries のビルド方法が見えないため
  backburner」とメーリングリストで表明している。Qt for WebAssembly
  自体（C++）は公式サポートで、QWidget は canvas 直接描画する。
- 第三者前例: FreeCAD の wasm 移植が shiboken6/PySide6 を静的リンクで
  自前ビルドし QtCore/QtGui/QtWidgets の動作を報告しているが、
  「数週間級のサブプロジェクト」とされており、単一モジュール
  196MB 級の構成。入手可能な配布物ではない。
- 代替: (a) C++ Qt for WebAssembly を別ランタイムとして導入
  （Qt wasm キットの取得が必要で大容量ダウンロード。今回は未実施）、
  (b) PySide6 互換シム（QWidget/QPushButton 等のサブセット）を
  コンポジタ API 上に実装（tk シムと同型）、
  (c) shiboken/PySide6 の wasm 自前ビルド（前例はあるが重い）。
- 推奨: Python Qt は (b) 互換シム。C++ Qt アプリを動かす要件が出たら
  (a) を別途検討する。

## Python cv2.imshow / tkinter シム（2026-12-15）

本物の OpenCV / Tcl-Tk の wasm ビルドではなく、互換シムを
コンポジタ核の上に実装した（`src/display/python-shim/`）。

構成:

- `bridge.js`: Python Worker 内で動く同期 Wayland クライアント。
  SAB リング輸送層の上でワイヤプロトコルを話し、入力待ちは
  `Atomics.wait` でブロックする（waitKey / mainloop 中でも入力可）。
  wl_shm pool はチャネル生成時に登録された単一共有バッファ
  （`poolSab`）を全ウィンドウで切り分ける（ダブルバッファ、
  フリーリスト付きアロケータ）。configure ack・ping/pong・
  buffer release はブリッジ内で処理し、Python へは
  createWindow / drawWindow(BGRA) / resizeWindow / setTitle /
  destroyWindow / pollEvents(JSON) だけを出す。
- `_avfs_display.py`: ブリッジの Python ラッパ＋ evdev キーコード
  → keysym/文字の対応表（コンポジタが keymap を送らないため）。
- `cv2.py`: imshow / waitKey / waitKeyEx / namedWindow /
  destroyWindow / destroyAllWindows / setMouseCallback /
  resizeWindow / setWindowTitle / getWindowProperty と定数。
  トラックバー（createTrackbar / getTrackbarPos / setTrackbarPos /
  setTrackbarMax、画像下部にバー描画、クリック/ドラッグで値変更＋
  callback）と WINDOW_NORMAL のウィンドウリサイズ追従
  （xdg configure で表示寸法が変わると画像を最近傍スケールし、
  マウス座標は画像座標へ戻す）も実装。
  入力は numpy 配列（shape/dtype/tobytes、uint8 以外はクリップ変換）
  でも bytes / bytearray / array('B') + `shape=(h,w[,c])` でも可。
  チャネル順は BGR / BGRA / グレースケール。画像処理関数は無い。
- `tkinter.py`: Tk / Toplevel / Canvas / Button / Label / Entry /
  Frame / Checkbutton / Radiobutton / Scale / Text / Listbox、
  pack / grid / place、mainloop / update / after / bind
  （<Button-1> / <Key> / <KeyPress-x> / <Motion> 等）/
  protocol(WM_DELETE_WINDOW)、StringVar。自前ラスタライズ
  （矩形・楕円・線・多角形・5x7 ビットマップフォント ASCII＋
  内蔵日本語グリフ 2335 字（かな・記号 199 字＋常用漢字表
  2010 年告示 2136 字全体、12x16、未収録は豆腐枠、全角英数は
  半角へ正規化）。生成は `gen_jp_glyphs.py`: Unihan の
  kJoyoKanji=2010 で字種を確定し、Noto Sans CJK JP Regular を
  Pillow で 14px ラスタライズ→12x16 セルへ2値化、zlib＋base64
  で tkinter.py に埋め込み（base64 約 52KB、tkinter.py 全体
  約 165KB。Noto Sans CJK は OFL 1.1））。
  ttk 最小（Button/Label/Entry/Frame/Checkbutton/Radiobutton/
  Combobox/Style/Scrollbar）、メニュー（Menu、メニューバー＋
  多段サブメニュー、add_command/cascade/separator/checkbutton、
  ホバー展開・右端フリップ）、
  PhotoImage 最小（PPM/PGM/PNG デコード、zoom/subsample、
  Canvas.create_image / Label(image=)）も実装。
  Scrollbar（orient/command/set/get、矢印・溝・つまみドラッグ）と
  Canvas（scrollregion、描画オフセット＋clip、canvasx/canvasy）/
  Text（行・文字オフセット、see）/ Listbox（行オフセット、
  クリック選択、see/activate）の xview/yview 連携、
  ホイール（axis イベント）配送も実装。
  Toplevel / 複数 Tk ルートは独立 surface として同時表示でき、
  イベントループは全ルート共有（最後のルートが閉じると戻る）。
  xdg configure でルート寸法へ追従する。

配線: ホストが pool SAB を登録した SAB チャネルを作って
コンポジタへ `attachSabChannel` し、python init メッセージに
`display: {c2s, s2c, poolSab, poolHandle}` を入れる。
python.worker はシム 3 ファイルを MEMFS `/avfs-shims` へ置いて
sys.path に足し、ブリッジを `builtins.__avfs_display_bridge__`
に差し込む（実行ごとに差し替え・終了時に切断、warm pool 対応）。
表示チャネルが無い実行では `import cv2` / `import tkinter` は
従来通り失敗する。シム取得は worker 相対 URL の fetch
（Node テスト用に `options.shimSources` で差し替え可）。

検証（2026-12-15 実測、`test/python-display.test.js`）:
Node worker_threads 上で実 python.worker.js + 実 Pyodide
（ローカル資産）+ 実 VFS デーモン + コンポジタ（canvas スタブ）を
接続し、imshow（BGR bytes+shape）のピクセル一致（青/赤の
チャネル順含む）、waitKey の 'q' 受信（113）とタイムアウト -1、
グレースケール imshow、tk Canvas の矩形/楕円ピクセル、
Button クリックで command 実行、Entry の insert/get を確認。
ブラウザ（headless Chrome）確認は下記の通り実施済み。

numpy / opencv 実物（2026-12-15 実測、
`test/python-numpy-cv2.test.js`）: Pyodide 314.0.8 の
pyodide-lock に numpy 2.4.6 と opencv-python 4.11.0.86 の
公式 wheel があり、CDN（cdn.jsdelivr.net/pyodide/v314.0.8/full/）
から取得してローカル資産へ保存した（sha256 は lock と一致。
numpy 2.9MB、opencv 10.7MB）。`loadPackage('numpy')` で読み込み、
実 numpy 配列（64x48 BGR、青/赤＋緑矩形）をシム imshow で表示し
ピクセル一致、waitKey 'q'（113）、グレースケール＋
waitKey タイムアウト -1 を確認。実 opencv も
`loadPackage('opencv-python')` で読み込め、
rectangle/circle/putText で描画した配列をシム imshow で表示し
ピクセル一致と waitKey を確認した。ただし実 cv2 の highgui
imshow 自体は未実装ビルドで、呼ぶと
「The function is not implemented. Rebuild the library with
Windows, GTK+ 2.x or Cocoa support」エラーになる（実測）。
つまり画像処理は実 OpenCV、表示はシム、という分担が成立する。
シム cv2.py が sys.path 先頭にあるため実 cv2 を import するには
シムを外す必要がある（テストでは importlib でシムを別名読み込みし、
sys.path から外して実 cv2 を読んだ）。

追加検証（2026-12-15）: cv2 トラックバー（クリックで
pos 10→50 超へ移動、callback 経由の値確認）、tk 日本語ラベル
（グリフ黒ピクセル計数）、ttk Entry/Button、PhotoImage PNG
（4x2 デコード＋zoom 配置）、メニュー（File→Quit クリックで
command 実行）を python-display.test.js で実測。
headless Chrome 実ブラウザ（test/python-browser.test.js、
実 canvas へコンポジタ attach、COOP/COEP、ローカル Pyodide 資産）:
cv2.imshow 赤画像と tk 日本語ラベル＋赤矩形を描画し、
canvas getImageData で赤/黒ピクセル計数、waitKey タイムアウト、
正常終了を確認（1/1 pass）。

追加検証（2026-12-16）: tk3 フェーズで常用漢字グリフ
（「鬱」含むラベル、収録 2335 字）、Scrollbar→Canvas yview
連携（つまみ下部クリックで yview 移動、Scrollbar.get と一致）、
Listbox/Text の yview_moveto(0.5)、Toplevel の独立 surface と
ボタンクリック、多段サブメニュー（File→Recent→Deep→Run）を
python-display.test.js で実測（pass、約32秒）。

残課題: 本物 OpenCV（画像処理）・Tcl/Tk との差分は上記の通り。
日本語グリフは常用漢字＋かな・記号の 2335 字（人名用漢字・
旧字体等は豆腐）、メニューのキーボード操作、grab のモーダル
拘束は未対応。axis（ホイール）の value スケールはブラウザ
deltaY 前提の換算（ceil(|v|/40) units）で、実機ノッチ量が
想定と違えば調整が要る。

## Python pygame-ce 配線（2026-12-17）

Pyodide 314.0.8 の pyodide-lock に pygame-ce 2.5.7
（SDL 2.32.10、wheel 1.5MB、sha256 は lock と一致）の公式
wheel がある。ただし SDL ビデオドライバは emscripten のみで
dummy/offscreen は無く（実測 `dummy not available`）、
Worker 内では DOM（screen/document）不在のため SDL ビデオ
初期化が fatal error になる。メインスレッドでは
`pyodide.canvas.setCanvas2D` + OffscreenCanvas でも Worker
では使えない。一方 Surface / draw / sprite / font /
transform / time はビデオ初期化なしで Worker 内で動作する
（実測）。

配線は `src/display/python-shim/pygame.py` ラッパ:
表示チャネル付き実行でのみ sys.path 先頭へ設置し、
`import pygame` で実 pygame-ce を読み込んでから
display / event / key / mouse の入出力面だけを差し替える。
`display.set_mode` は実 Surface + Wayland ウィンドウ
（ブリッジ経由、表示タブ自動起動に乗る）、
`display.flip/update` は BGRA バイト列を commit して
入力を取り込む。`event.get/poll/wait` はブリッジ入力を
pygame Event へ変換（KEYDOWN/UP・MOUSEMOTION・
MOUSEBUTTONDOWN/UP・MOUSEWHEEL・QUIT・WINDOWCLOSE・
VIDEORESIZE 等）、`key.get_pressed` / `mouse.get_pos` 等は
取り込んだ状態を返す。描画・スプライト・フォントは実物の
まま。worker はコードが pygame に触れる場合に
`loadPackage('pygame-ce')` を先行取得する（import 時の
同期ロード不可のため）。表示チャネルが無い実行では
ラッパを設置せず実 pygame-ce がそのまま import される
（Surface のみの利用可）。

検証（2026-12-17、`test/python-pygame.test.js`）:
headless Chrome 実 canvas で set_mode（320x240）、
draw.rect、sprite Group.draw、font.render、flip の
赤/緑/青ピクセル、実マウスクリックと KeyA 入力の
MOUSEBUTTONDOWN/KEYDOWN（key=97、unicode='a'、
get_pressed/get_pos 反映）、closeSurface からの QUIT で
正常終了を確認（1/1 pass）。python-browser 回帰も pass。

制限:
- mixer は Worker に AudioContext が無く初期化できない
  （`No audio context available` 実測）。音声は未対応。
  `pygame.init()` は display/font 成功・mixer/joystick
  失敗として (2, 2) を返す
- `Surface.convert()/convert_alpha()` は display 未初期化
  のためエラー（Surface 型は不変で差し替え不可）。
  代替は `copy()` / SRCALPHA Surface の直接利用
- OpenGL（OPENGL フラグ）、fullscreen、grab、IME は未対応
- 日本語フォントは同梱なし（font.Font(None) は内蔵
  フォントで英数字のみ）。日本語はフォントファイル指定が要る

## Python PySide6 互換シム（2026-12-15）

公式 PySide6 wasm wheel が無いため（上記実測）、互換シムを
`src/display/python-shim/PySide6/`（`__init__.py` / `QtCore.py` /
`QtGui.py` / `QtWidgets.py`）に実装した。tk/cv2 シムと同じ
JS ブリッジ（`_avfs_display`、SAB リング待ち）と tkinter シムの
`_Raster` / 5x7 ビットマップフォントを再利用する。

- QtWidgets: QApplication（exec/processEvents/quit）、QWidget
  （show/hide/close/resize/move/setGeometry/setWindowTitle/
  setLayout/update、paintEvent/mousePressEvent 等の上書き）、
  QLabel（setText/text/setAlignment）、QPushButton
  （clicked/pressed/released シグナル、押下表示）、QLineEdit
  （setText/text/placeholder、クリックでフォーカス、キー編集、
  textChanged/returnPressed）、QVBoxLayout/QHBoxLayout
  （addWidget/addLayout/addStretch、spacing/margins、stretch 配分、
  setFixedSize 尊重）、QCheckBox/QRadioButton（toggled）、
  QComboBox（クリックで項目循環）、QSlider（ドラッグ）、
  QProgressBar、QSpinBox、QTextEdit、QGroupBox、
  QDialog（exec/accept/reject）、QMessageBox
  （information/warning/critical/question、標準ボタン）、
  QSizePolicy（Fixed/Minimum/Maximum/Preferred/Expanding/
  MinimumExpanding/Ignored をレイアウト余白配分の重みに反映）、
  スタイルシート最小（クラス名/*/#objectName セレクタ、
  background-color/color。QWidget/QApplication 両対応）
- QtCore: Qt 定数最小（Alignment/Orientation/MouseButton/
  KeyboardModifier/Key 主要部）、Signal（クラス属性宣言、
  connect/disconnect/emit、スロットの引数省略可）、QObject、
  QTimer（start/stop/setInterval/setSingleShot/singleShot、
  timeout シグナル）、QPoint/QSize/QRect/QEvent
- QtGui: QColor（RGB/色名/#rrggbb）、QPen/QBrush/QFont（受理中心）、
  QPainter（fillRect/drawRect/drawLine/drawEllipse/drawText、
  setPen/setBrush。paintEvent 内での使用前提）、
  QPaintEvent/QMouseEvent/QKeyEvent
- イベントループは `poll_events` の SAB 待ちで、次タイマ発火までの
  タイムアウトで起きて QTimer を発火する。ウィンドウが無く
  タイマも無ければ exec は 0 で戻る。閉じる要求（xdg close）で
  ウィンドウを閉じる

検証（test/python-pyside.test.js、Node worker_threads 上の実
python.worker.js＋実 Pyodide、コンポジタは canvas スタブ）:
QLabel/QPainter カスタム QWidget/QLineEdit/QPushButton×2 を
QVBox+QHBox レイアウトで表示し、QPainter の赤 fillRect と
青 drawRect のピクセル、QTimer（300ms 間隔×2）と singleShot、
QLineEdit へのクリック＋キー入力 "hi"＋Enter（returnPressed）、
Increment ボタンクリックで clicked 発火（entry 内容込み）、
Quit ボタンで exec が 0 終了、を確認（1/1 pass、約50秒。
VM 共有 CPU・競合下）。

未実施・本物との差分:

- python.worker.js への配線は実施済み（設置リストに
  PySide6 4ファイル＋opencv_imshow.py を含む）。
  配線後の python-display / python-pyside / python-numpy-cv2 /
  python-browser の4テスト再実行で全て pass を確認
  （2026-12-15、負荷下のため待機上限を延長）
- モデル/ビュー最小（QAbstractItemModel/QModelIndex は QtCore、
  QStandardItemModel/QStandardItem/QAction は QtGui、
  QListView/QTableView は QtWidgets。クリック選択・
  clicked/activated/currentChanged、モデル変更で再描画）、
  メニュー（QMenuBar/QMenu/QAction、サブメニュー、
  QMainWindow の menuBar/centralWidget/statusBar）、
  sizePolicy の最小/最大サイズ制約（setMinimumSize/
  setMaximumSize 等、QBoxLayout 配分でクランプ）を実装
- QML 最小サブセット（QtQml.py、約2000行）: QQmlApplicationEngine
  の loadData/load、Window/ApplicationWindow/Rectangle/Text/
  Button/TextField/CheckBox/ComboBox/Slider/Column/Row/
  MouseArea/ListView/TableView 等の宣言、id・property・
  バインディング再評価・anchors・シグナルハンドラと
  JavaScript 式/文の最小サブセットを QWidget ツリーへ変換。
  states/transitions/アニメーション、Loader/Repeater/delegate
  実体化、Keys、Canvas、シェーダ、qrc:、別ファイル .qml の
  import 解決は非対応（警告を warnings() に積む）。
  QtQuick.py は QQuickItem/QQuickWindow/QQuickView の最小。
  QtQml.py / QtQuick.py も python.worker.js のシム設置リストに
  追加済み（2026-12-16）
- 追加検証（2026-12-16、python-pyside.test.js qt2 フェーズ）:
  QStandardItemModel（rows/data）、QListView/QTableView の
  セルクリック（clicked の row/column/data）、QMenuBar→
  QMenu→QAction とサブメニュー（File→Recent→Deep）、
  sizePolicy 最大幅クランプ（Expanding でも 120px）、QML
  Window+Rectangle+Text+Button（loadData、バインディング
  "count=" + count、onClicked でカウンタ更新と console.log）
  を実 Pyodide で実測（pass、約61秒）。QML ウィンドウが
  前面で重なると下のウィンドウへクリックが届かないため、
  テストでは raiseSurface で前面化してからクリックする
- スクロール（QAbstractSlider / QScrollBar /
  QAbstractScrollArea / QScrollArea、2026-12-16）:
  setWidget/widget/takeWidget、setWidgetResizable（True は
  ビューポート寸法へ合わせつつ内容の最小サイズ未満に縮まない。
  レイアウト付き内容の最小は QBoxLayout の floor が葉の
  minimumSizeHint を含まず過小なためレイアウト hint を使う）、
  水平/垂直バー（value/minimum/maximum/pageStep/singleStep、
  valueChanged/sliderMoved/sliderPressed/sliderReleased/
  rangeChanged/actionTriggered、矢印・溝ページ送り・つまみ
  ドラッグ。内蔵バーは singleStep=20、pageStep=ビューポート
  寸法）、setHorizontal/VerticalScrollBarPolicy
  （ScrollBarAsNeeded/AlwaysOn/AlwaysOff、QtCore の Qt 定数）、
  ensureVisible/ensureWidgetVisible、viewport()、
  ホイール配送（QWheelEvent を QtGui に追加。対象から親へ
  辿り accept で止まる。QScrollArea が端で ignore すると
  外側へ譲る。QListView/QTableView/QSlider もホイール対応）、
  矢印/Page/Home/End キー。内容はビューポートでクリップ＋
  オフセット描画し、イベント座標も変換する。setWidget で
  前任の子は削除されず切り離して隠す（実 Qt は削除）
- タブ（QTabBar / QTabWidget、2026-12-16）:
  addTab/insertTab/removeTab、setCurrentIndex/currentIndex/
  currentWidget/setCurrentWidget、count、tabText/setTabText、
  setTabEnabled、currentChanged/tabCloseRequested
  （setTabsClosable。閉じるボタンは要求のみでタブは消えない）、
  setTabPosition（North/South/East/West 全対応）、
  タブクリック/ホイール/矢印キー切り替え、非表示ページの
  描画・入力・キー配送遮断、sizeHint は最大ページ基準。
  タブ溢れ時はタブ幅を縮小（最小 36px）し、スクロール
  ボタンやドラッグ移動（setMovable は受理のみ）、
  アイコンは無い
- 追加検証（2026-12-16、python-pyside.test.js qt3 フェーズ）:
  QTabWidget（One/Two ページ、表示中ボタンのみ反応、
  タブクリック切り替え、閉じる要求で count 不変）と
  QScrollArea（ラベル 20 行＋深部ボタン、widgetResizable、
  vmax/pageStep=ビューポート高/バー表示ポリシー、ホイール
  delta 100 で value=60、つまみドラッグ、最下部まで送って
  深部ボタンクリック、つまみピクセル）を実 Pyodide で実測
  （pass、約78秒。qt/qt2 フェーズ含む）
- QThread（2026-12-16、threading 協調実行シムへの接続）:
  QtCore に QThread（run 上書き / 既定 run の exec イベント
  ループ、start/wait(timeout ms)/isRunning/isFinished、
  quit/exit、started/finished、sleep/msleep/usleep、
  currentThread/currentThreadId/idealThreadCount、
  setPriority/setStackSize は受理のみ）。Signal は接続タイプ
  （Qt.AutoConnection/DirectConnection/QueuedConnection/
  BlockingQueuedConnection/UniqueConnection）対応で、Auto は
  受信側帰属スレッドが emit スレッドと同じなら direct、違えば
  queued（受信スレッドのキューへ投函し、そのイベントループで
  処理。GUI 側は QApplication._pump/processEvents が処理）。
  受信側帰属は QObject の bound method ならその thread()、
  lambda/関数は connect したスレッド（実 Qt の context 無し
  functor は送信側スレッド実行だが、GUI 更新用途に合わせた
  意図的な差分）。QObject.thread()/moveToThread（親ありは
  不可、push のみ、子も移動）と QTimer のスレッド帰属
  （帰属スレッドのループでのみ発火）も実装。制限:
  JSPI 無し環境では start/wait 等が RuntimeError（threading
  シムと同じ）、プリエンプション無し（CPU バウンドな run は
  yield 点まで他スレッドを止める）、terminate は強制終了
  できず exec ループ終了＋isInterruptionRequested フラグのみ
  （run 上書き側がポーリングして戻る）、スレッドは daemon
  開始（完了保証は wait すること）、GUI から wait 中は queued
  配送が処理されない、イベントループの無いスレッド宛 queued
  は処理されない。追加検証（qt4 フェーズ）: Direct/Queued
  明示接続、ワーカースレッド計算の progress/result/finished
  が queued で GUI スレッド処理されラベル更新、
  moveToThread＋started→QTimer（帰属スレッドで tick×3）→
  done が GUI 処理、複数スレッド同時実行と wait timeout、
  requestInterruption で終了、を実 Pyodide で実測
  （pass、約96秒。qt〜qt3 フェーズ含む。競合下）
- プロパティ/メタオブジェクトは無い。
  スタイルシートは色系プロパティのみ（border/font 等は
  未反映）、QComboBox はドロップダウン無しでクリック循環
- QPainter は paintEvent 内のみ有効（QPixmap/QImage への描画なし）。
  フォントは tkinter シムと同じビットマップ（日本語グリフ含む）
- レイアウトは Box のみ（Grid/Form/Stacked なし）
- 最大化/最小化、モーダル、ドラッグ&ドロップ、クリップボードは無い

## XWayland シム実クライアント実測（2026-12-15）

`scripts/x11-tcp-bridge.mjs` でシムを TCP（6000+display）公開し、
ホストの実クライアントを `DISPLAY=127.0.0.1:99` で接続して実測した。
ブリッジはフレームバッファ付き canvas スタブでピクセル読み取り、
リクエスト集計、QueryExtension 名の記録、合成入力（motion/button/key）
を持つ。クライアントソースは `forks/x11-probe/`。

ホスト環境: xclock/xeyes/xterm/gtk-demo/qtdiag/java は無し。
tkinter 8.6、libgtk-3（ヘッダ無し、最小宣言で直接リンク）、
Xlib/XCB ヘッダと gcc、Xvfb（基準動作確認用）あり。
Qt ライブラリと host Java は無く、Qt/AWT 実クライアントは未実測。

| クライアント | 到達点 |
|---|---|
| Xlib 自作 C | 接続・Map・Expose・PolyFillRectangle（赤/緑各8000px）・PolyText（白139px）・ButtonPress・KeyPress（keysym 'a'）まで成功、エラー0。要求拡張は BIG-REQUESTS / XKEYBOARD の照会のみ |
| XCB 自作 C | 接続・Map・Expose・PolyFillRectangle（青8000px）・Button/Key まで成功、エラー0。拡張照会なし |
| tkinter 8.6 | Label/Canvas 描画（赤/緑矩形、文字）、クリック・キー（'a'）配送、正常終了。要求拡張: BIG-REQUESTS / XKEYBOARD / RENDER。未対応は PutImage XYPixmap depth1 のみ（動作に影響なし） |
| GTK3（実 libgtk-3/GDK/Cairo） | gtk_init・ウィンドウ表示・Cairo 描画（Adwaita 背景とグラデーション）・ボタンクリックで clicked 発火・正常終了。要求拡張: BIG-REQUESTS / XKEYBOARD / RANDR / GLX / XInputExtension / Generic Event Extension / XFIXES / Composite / DAMAGE / SHAPE / SYNC / RENDER / MIT-SHM（未実装のものは present=0 で返し、GTK はフォールバックした）。MIT-SHM Attach は実 shmid が未登録ハンドルで BadValue になり、Cairo は PutImage へフォールバック。`Xlib: ignoring invalid extension event 128` 警告あり（動作継続） |

実測で見つけて修正した不具合（xwayland-shim.js のみ）:

1. 描画後の再合成で surface の damage を立てていなかったため、
   初回描画後の PolyFillRectangle 等が canvas へ反映されなかった
   （touch() で damageRects=null を設定）。
2. GetKeyboardMapping の first-keycode を byte1（未使用）から
   読んでいたため keysym がずれていた（'a' が 'u' になった。
   byte4 から読むよう修正）。
3. XInput minor=1（XGetExtensionVersion）に BadRequest を返すと
   実 GTK/libXi が初期化で segfault した。版数 2.3 を返すよう実装。
4. XInput minor=42（XIDefineCursor、GTK がボタン押下時に要求）に
   BadRequest を返すと GDK の X エラーハンドラで致命的になった。
   42/43/45 を受理のみとし、minor=59（XIGetProperty）は
   プロパティ無しで応答するよう実装。

残ブロッカー: Qt（xcb プラグイン）と AWT はホストに実物が無く未実測。
MIT-SHM の実 shmid 経路（System V 共有メモリ）はブリッジ経由では
成立せず PutImage フォールバックが前提。RANDR/GLX/XFIXES/Composite/
DAMAGE/SHAPE/SYNC は present=0 のまま（GTK は動作したが、
これらを必須とするクライアントは未確認）。イベント128警告の
発生源は未特定。

## Java GUI 統合経路（2026-12-15）

demo ページに Java GUI 起動口を追加した（`index.html` の
「Java GUI (AWT/Swing)」ボタン、または `?java=1`。実装は
`src/demo/java-gui.js`）。検証は
`forks/openjdk/probe/qa-java-gui-demo.mjs`（headless Chrome、COI 有効、
`?wayland=1&java=1` で Wayland デモと同時起動）。

### (a) overlay 方式（実装・実測済み）

コンポジタ canvas と同じ領域（800x450）に `#x11-wasm-root` を絶対配置で
重ねる。root 自体は `pointer-events:none`、window canvas のみ
`pointer-events:auto` にすることで、Java ウィンドウ外のクリックは
コンポジタ canvas へ透過する。

x11.wasm の DOM 構造（実測）: root 直下に root window canvas（800x450）と
入力用 textarea、ウィンドウごとに div（`left/top/width/height` と
background-color 付き）があり、その中に複数 canvas（背景層＋内容層、
Frame は3枚、JFrame は2枚）が重なる。非表示の 16x16 div もある。

実測: AWT Frame（240x160、赤地ピクセル一致）と Swing JFrame
（240x120、x=260）が Wayland ウィンドウの上に表示され、JFrame の
ボタン実クリックで `BUTTON CLICKED` が発火した。重なり順は DOM 順で
Java が常に前面（コンポジタ側で Java ウィンドウを背面化・移動は不可）。
フォーカスも別系統（Java 側は textarea 経由）。

### (b) copy 方式（最小実装・実測済み）

「Java をコンポジタへコピー統合」ボタンで、x11 root を不可視化
（opacity 0、レイアウト維持）し、表示中ウィンドウ div の最後の canvas
（内容層）を 100ms 周期でコンポジタ内部 surface
（`createInternalSurface`）へコピーする。位置は canvas の
`getBoundingClientRect` と root の差分（canvas は親 div 配下のため
`offsetLeft` では取れない）。入力逆配送は surface の `inputHandler`
から合成 Pointer/Mouse イベントを送る。配送先は canvas 自体ではなく
親 div（実測: canvas 宛は無反応、親 div 宛で発火）。キーは evdev→key/code/keyCode 対応表で合成 KeyboardEvent を
textarea 宛に送る。平文キーは x11.wasm が keydown で処理せず
textarea 値の input イベントから取り込む方式のため、合成では
backend の `flushInputText(key, xid)` を直接呼ぶ（実測で判明）。

実測（2026-12-15〜16、headless Chrome、複数回）:
- ウィンドウ div 単位で最後の canvas のみに絞る修正後、Java surface は
  AWT/Swing の2枚だけになり、AWT surface ピクセル赤（255,0,0）一致、
  コンポジタ canvas 上の Swing ボタン実クリックで `BUTTON CLICKED`。
  copy mode では x11 canvas/textarea の pointer-events を切る必要が
  ある（切らないと不可視 overlay がクリックを吸う。実測で判明）。
- タイトル取得: `data-x11-wasm-title` 属性は peer クラス名
  （`sun-awt-X11-XCanvasPeer` / `FocusProxy`）で、実ウィンドウ
  タイトルは `data-x11-wasm-icon-name` 属性に入る。これを surface
  title へ反映し「AWT probe」「Swing probe」表示を確認。
- キー逆配送: JTextField クリック後にコンポジタ canvas へ
  `hi`＋Enter を実キー入力し、`KEY PRESSED/TYPED` と
  `FIELD ACTION text=hi` を確認。
- close 伝達: 装飾の閉じるボタン実クリック →
  `surface.onCloseRequest` → module の
  `x11WasmBackend.requestWindowClose(xid)`（result=1）→
  `SWING WINDOW_CLOSING` / `SWING DISPOSED` が発火し、surface が
  除去されて再コピーされないことを確認。module は
  `OpenJDK21.run()` の戻り値 promise から捕捉する。
- リサイズは Java 側へ伝わらない（内部 surface の制約）、
  100ms ポーリングのため描画遅延と全ピクセルコピーコストがある。

### Worker 内 DISPLAY=:0（実測）

`forks/openjdk/probe/worker-display.html` で、Worker 内で
`createOpenJDK21Module` に `javaEnv: {DISPLAY: ':0'}` を渡して
AwtProbe gui を実行した。結果は予想に反し、`headless=false`、
Frame/JFrame とも `visible=true`、`GUI READY` まで到達した。
描画先を実測した（backend resources ダンプ）: backend 自体は存在するが
`document`/`rootElement`/`inputElement` は無く、resources には
window が1つも無く pixmap のみ（7件）で、その canvas は
OffscreenCanvas でピクセル読み取りもできた。つまりウィンドウ作成・
表示は no-op（init が document 無しで 0 を返す）で、pixmap 描画だけ
OffscreenCanvas に残る。ウィンドウ内容は保持されないため、
Worker GUI → コンポジタ転送の経路は現状開けない。
現行 Worker 経路（`DISPLAY:''`）を `:0` に変えても表示は得られず、
GUI 表示には main thread の overlay/copy 方式が要る、という結論は変わらない。

### 起動時間の内訳（VM 共有 CPU・並行作業競合下）

demo 実測では GUI READY まで約297秒、Worker 実測では約163秒。
資産取得は速く、jre.data.gz（58.5MB）は約7.2秒で取得完了し、
全資産が約17秒までに揃う。支配的なのはその後の JVM 起動＋
source-file コンパイル（AwtProbe.java）＋AWT/Swing 初期化で、
Zero インタプリタ実行のため競合下では数分級になる。以前の単独実測
約87秒との差は並行作業の競合が主因と見られる。
短縮余地: (1) 事前コンパイル済み class/jar 配布で source-file
コンパイルを除く、(2) 資産の HTTP キャッシュ温め（prefetch）、
(3) JRE 展開回避（javaFS=false＋共有 VFS 配置、未実測）。
いずれも JVM 起動自体の Zero 実行コストは残る。

### 残課題

- copy 方式: ポーリング間隔と差分検出、リサイズの Java 側伝達。
  （キー逆配送・タイトル取得・close 伝達は実測済み、上記。）
- overlay 方式: Java ウィンドウと Wayland ウィンドウの重なり順・
  フォーカスの統一は原理的に不可（別系統）。統一が要る場合は copy 方式。
- Worker 内 GUI はウィンドウ内容が保持されないため転送不可
  （実測済み、上記）。開くには x11.wasm 側の Worker 対応が要る。
- 1ページ1JVM制約（openjdk21-web.js）のため、demo では Java GUI は
  1回だけ起動できる。再起動はページ再読込が要る。


## ELF/blink 接続（2026-12-15 実装・実測）

blink fork に AF_UNIX ストリームソケットと memfd を実装し、
手書きワイヤの最小 ELF クライアントでコンポジタへ接続・描画まで
実測した。詳細は docs/blink-fork.md §3-6 / §4。

- 経路: ゲスト `connect("/run/user/1000/wayland-0")` →
  ホスト登録 endpoint（`registerUnixSocketHost`）→
  `src/runtimes/elf.js` の `waylandUnixSocketHost` が
  `compositor.connect` へ橋渡し。`runElf` の `unixSocketHosts`
  オプションでも渡せる。
- fd 置換: `wl_shm.create_pool` のハンドルはゲスト memfd の fd 番号。
  ゲストは同じ sendmsg で SCM_RIGHTS により memfd を渡し、ホストは
  ancillary 通知を受けて `memfdView(fd)`（wasm heap 上の view）を
  `connection.registerBuffer(fd, view)` する。view は heap 成長で
  無効になるためデータ受信のたびに登録し直す。
- 実測（`forks/blink/verify/wayland-client.c` +
  `run-wayland.mjs`、gcc -static 実 ELF）: registry 5 global、
  bind（wl_compositor/wl_shm/xdg_wm_base）、toplevel configure ack、
  memfd pool 160x100 グラデーション attach/commit、frame callback、
  buffer release、2 フレーム目 commit、canvas スタブのピクセル一致
  （frame2 の b=255 グラデーション）まで全 PASS。
- 制限: memfd への描画は pwrite 経路で実測。MAP_SHARED mmap で
  描いて commit する libwayland 方式は、mmap 書き込みが memfd
  バッファへ反映されないため未対応（msync/munmap 時の copy-back が
  次段）。SCM_RIGHTS は同一ゲストプロセス内では fd 番号をそのまま
  渡す（dup なし。送信側 close で受信側も閉じる）。

## XWayland シム残課題消化（2026-12-15）

- XInput2: XIGrabDevice/Ungrab（グラブ先へ配送、ownerEvents 尊重）、
  XIPassiveGrabDevice/Ungrab、XIAllowEvents、デバイスプロパティ
  （XIListProperties/ChangeProperty/DeleteProperty/GetProperty、
  Property イベント配送）、XIChangeHierarchy（Hierarchy イベント配送）、
  Raw イベント（RawMotion/RawButtonPress/Release/RawKeyPress/Release を
  root 選択者へ GenericEvent 配送）、XIGetClientPointer/WarpPointer。
  XI イベントサイズを mods/group 込みの実寸（device 92B / enter 84B）へ修正
- SetPictureTransform: 逆変換を Composite 等の picturePixel に適用
  （アフィン近似、射影成分は無視）。AddGlyphsFromPicture も実装
- MIT-SHM AttachFd（ハンドル置換）/ CreateSegment（サーバ確保＋
  ハンドル返却）、PutImage の XYBitmap/XYPixmap（core/SHM 両経路）
- 追加拡張 RANDR（QueryVersion/GetScreenResourcesCurrent/GetCrtcInfo/
  GetOutputInfo/GetProviders 等）/ XFIXES（QueryVersion/Region 系/
  GetCursorImage 等）/ Composite（Redirect 系/NameWindowPixmap/
  GetOverlayWindow）/ DAMAGE（Create/Destroy、描画時に DamageNotify）/
  SHAPE（Rectangles/QueryExtents/GetRectangles/SelectInput）/
  SYNC（counter/alarm/fence、AlarmNotify）/ GLX（照会応答のみ）は
  present=1 で名乗る。ただし **GLX は present=1 で名乗ると実 GTK/Mesa
  が drisw screen 作成に失敗し epoxy assert で落ちることを実測**したため
  名乗らない（ハンドラ自体は直接 opcode 138 で照会応答する）
- `invalid extension event 128` 警告の発生源を特定・修正:
  MIT-SHM の first_event が 128 で、拡張イベントコードの有効範囲
  （64..127）外だったため Xlib が ShmCompletion を捨てていた。
  SHM=96 / XI=97 / RANDR=98 / XFIXES=99 / DAMAGE=100 / SHAPE=101 /
  SYNC=102 / GLX=103 へ再割り当てし、実 GTK で警告が消えたことを確認
- 実クライアント再実測（TCP ブリッジ経由）:
  - tkinter 8.6: 描画・クリック・キー（'a'）・正常終了、unsupported 空
    （XYBitmap 対応で未対応が消えた）
  - GTK3: gtk_init・表示・Cairo 描画（色分布確認）・motion/button 配送
    まで動作し、要求拡張 RANDR/XFIXES/Composite/DAMAGE/SHAPE/SYNC を
    present=1 で処理（unsupported は MIT-SHM Attach の実 shmid のみ）。
    ただしキー入力で GTK が SIGSEGV する（XI キーイベント変換経路と
    見られるが原因未特定。motion/button のみでは落ちない）。
    ボタン clicked 発火は今回の drive では未確認
  - Qt/AWT: ホストに実物が無く、apt は sources はあるが lists が空で
    `apt-get update` が 100 秒で完了せず候補が引けなかったため導入
    できず未実測のまま
- Node テスト `test/xwayland.test.js` は追加 3 件で計 12/12 pass、
  `test/wayland.test.js` と合わせて 45/45 pass

残課題: GTK キー入力 SIGSEGV の原因特定、GLX 描画実体（present=1 化
には Mesa が要求する fbconfig/visual 整合と GL 描画経路が必要）、
XInput2 グラブの passive 発火・デバイス階層の実変更、SHAPE の
合成クリッピング反映、Qt/AWT 実クライアント実測。

## GTK キー入力 SIGSEGV 修正（2026-12-16）

原因は XI キーイベントではなく **XKEYBOARD 拡張の不在**だった。
シムが XKEYBOARD を名乗らなかったため実 GTK のキーマップが
初期化されず（GetKeyboardMapping/GetModifierMapping の要求自体が
出ない）、キー入力時に `gdk_x11_keymap_key_is_modifier` が
NULL の modifier_keymap を参照して SIGSEGV していた
（LD_PRELOAD の SIGSEGV ハンドラでバックトレース取得）。

修正: XKEYBOARD（opcode 129、first_event 104）を present=1 で名乗り、
UseExtension / SelectEvents / GetState / GetControls / GetMap /
GetCompatMap / GetIndicatorState・Map / GetNamedIndicator / GetNames /
PerClientFlags / GetDeviceInfo の最小実装を追加。GetMap は
types（ONE/TWO/ALPHABETIC＋ダミー計24）・syms・modmap を返す。
ワイヤ形式は実 Xvfb の reply 捕捉で確認した:
sym map と keysym はキーごとに交互配置、modmap は疎な
(keycode, mask) 対のリスト、minor 番号は GetState=4 / GetMap=8
（3 と 7 は欠番）。あわせて GetKeyboardMapping を
keysyms-per-keycode=2（小文字/大文字）にした。

検証（TCP ブリッジ経由、実クライアント）:
- GTK3: motion → key 'a'（key-press-event で keyval=97, hw=38,
  string="a"）→ button clicked 発火、正常終了。SIGSEGV 解消
- tkinter 8.6: key 'a'・click 配送、正常終了
- libXi 自作クライアント: XI KeyPress/ButtonPress 変換正常
- XkbGetMap（types/syms/modmap/all）: 実 Xlib で desc 取得成功
- Node テスト xwayland + wayland 46/46 pass（XKEYBOARD テスト追加）

残課題: GetNames の名前実体（現状は件数最小の空応答）、
XKB イベント配送（SelectEvents 受理のみ）、GetGeometry/ListComponents/
GetKbdByName 未実装、Qt/AWT 実クライアント未実測。

## ELF/blink 残課題消化（2026-12-15〜16）

- memfd MAP_SHARED mmap copy-back を実装し、Wayland ELF クライアントが
  pool を mmap して直接描画→msync/munmap なし commit でピクセル一致を
  実測（libwayland 方式の描画が成立）。詳細は docs/blink-fork.md §6。
- 入力イベントのゲスト逆配送を実測: wl_seat bind 後、合成入力
  （pointer enter/motion/button、keyboard enter/key）をゲストが受信。
  keymap 実体は ELF 経路では渡らない（ハンドル値のみ）。
- runElf 待ちループをイベント駆動化（ポーリング再開廃止）。

## XWayland 残制限消化（2026-12-16）

- XKB イベント配送: SelectEvents の選択を保持し、修飾キー変化で
  StateNotify、SetMap で MapNotify、SetNames で NamesNotify、
  SetControls/SetCompatMap/SetIndicatorMap/SetNamedIndicator/Bell で
  各 Notify を全接続の選択者へ配送。LatchLockState は修飾状態へ反映
- GetNames 名前実体: keycodes/geometry/symbols/types/compat の atom、
  keyTypeNames、ktLevelNames、indicatorNames、keyNames（248 件、
  ESC 等の既知名＋生成名）、groupNames を which ビット順に返す。
  GetGeometry（最小ジオメトリ、found=1）、ListComponents
  （6 カテゴリの counted string）、GetKbdByName（found=0。
  コンポーネント実体転送は未実施）を実装
- SHAPE 合成クリッピング: bounding/clip 領域外を合成から除外
  （alpha 0）、input 領域（未設定時は bounding）外は入力配送から除外。
  Rectangles/Mask/Combine/Offset の op（Set/Union/Intersect/
  Subtract/Invert）を実装し、ShapeNotify を配送。
  あわせて Rectangles の op/kind 配置（op@4、kind@5）と
  QueryExtents の boundingShaped/clipShaped 配置を仕様通りへ修正
  （従来は kind と op を取り違えていた）
- XInput2 passive グラブ発火: PassiveGrabDevice の解析を仕様通りへ
  修正（window@8、detail@16、deviceid@20、modifiers、mask）。
  button/key 一致＋修飾一致＋グラブウィンドウ内判定で発火し、
  解放で解除。PassiveUngrab は条件一致分のみ解除
- XI 階層実変更: AddMaster（master ペア生成）、RemoveMaster
  （slave の再接続/floating 化）、AttachSlave、DetachSlave を
  デバイス表へ反映し、Hierarchy イベントに info 列を載せて配送。
  QueryDevice は変更後の表を返す
- GLX 切り分け: FBConfig/VisualConfigs を実 Xvfb 形式へ修正
  （属性トークン・複数構成）すると「No matching fbConfigs」は解消。
  しかし実 Mesa は DRI3 Open の fd（ancillary 受け渡し）が無いと
  drisw screen を作れず（"screen 0 does not appear to be DRI3
  capable"）、glXQueryServerString が NULL になって epoxy が
  assert する。DRI3/Present を名乗っても fd を渡せない限り同じ。
  よって GLX/DRI3/Present は名乗らない（名乗ると実 GTK が落ちる）。
  ハンドラは直接 opcode で応答し、minor 番号を仕様通りへ修正
  （SwapBuffers=11、CreateNewContext=24、MakeContextCurrent=26、
  CreateWindow=31 等）。SwapBuffers は GLX drawable 対応 window の
  backing を再合成して提示するソフトウェア経路を実装。
  GL Render コマンド列の描画実体は無い（受理のみ）

検証:
- Node テスト xwayland + wayland 52/52 pass（新規 4 件:
  XKB イベント/GetNames 等、SHAPE クリッピング/入力除外/Notify、
  XI passive 発火/階層実変更、GLX FBConfig/SwapBuffers）
- 実 GTK3（TCP ブリッジ）: gtk_init・表示・Cairo 描画・キー入力
  （クラッシュなし）・ボタンクリック clicked 発火・正常終了。
  SHAPE リクエスト（5 件）も処理し unsupported は MIT-SHM Attach の
  実 shmid のみ
- 実 tkinter 8.6: 描画・key 'a'・click 配送・正常終了

残課題: GLX を名乗るには DRI3 fd 受け渡し（輸送層の ancillary
相当）と Present 提示経路が必要。GetKbdByName のコンポーネント
実体転送、GL Render 描画実体、Qt/AWT 実クライアント実測は未実施。

## Java 残制限消化（2026-12-16）

詳細は docs/java-openjdk.md「残制限消化（2026-12-16）」。

- 1ページ1JVM: factory 直接呼び出しで同一ページ複数回生成・終了を
  実測（headless 2回、GUI 2回、別 root）。demo も再起動可能に。
  実行中の強制終了は不可。
- 起動高速化: 資産prefetch（warm pool prewarm / demo 並列取得）、
  jar 経路は source-file より main 約19秒短い（13.1秒 vs 32.2秒）。
  JRE 展開回避（javaFS=false＋共有 VFS /java）は未成立:
  OPFS 事前配置 154〜225秒、overlay tar マウント約4.5秒だが、
  どちらも spawn 後数秒で renderer クラッシュ（原因未特定）。
- copy 方式: 適応ポーリング 33〜500ms＋差分検出。静止 10秒で
  present 0回を実測。
- リサイズ伝達: 最大化/全画面/復元を configureWindowManager で
  Java へ伝達。800x426 追従と 240x120 復元を実測。

## Java 残制限解消（2026-12-16）

詳細は docs/java-openjdk.md「残制限解消（2026-12-16）」。

- JRE 展開回避が成立: 原因は tar 内 dir mode 644 と、
  memalign 未 export による mmap ENODEV（JVM が renderer ごと
  クラッシュ）。_malloc＋手動アラインで mmap 経路を供給し、
  javaFS:false＋/java overlay で exit 0 を2回実測。
  module 生成 2.4〜2.8秒（通常 14.4秒）だが実行全体は
  SAB 経由 pread のため通常経路より遅い（競合下）。
- 強制終了: Worker 経路は kill で exit 137＋再 spawn 実測。
  ページ内 GUI は PThread/_exit/abort 未 export で強制終了不可、
  killJavaGui() は requestWindowClose による協調終了のみ。
- ドラッグリサイズ: 内部 surface も onResizeRequest があれば
  ドラッグ対象になり、Java copy 統合へ伝達。240x120 → 360x190
  追従を実マウスで実測。

## Java XWayland 経由の試作（2026-12-16）

詳細は docs/java-openjdk.md「XWayland シム経由の試作」。
x11-wasm の JS バックエンド差し替え点
（Module.x11WasmCreateBackend）へ、意味的呼び出しを
X プロトコルへ変換してシムへ送るバックエンドを注入し、
AWT/Swing がコンポジタ surface として表示・クリック・
キー入力・close まで実測できた。copy 方式のポーリングと
入力逆配送は不要になるが、描画は damage 領域の PutImage
経由で、グラブ/セレクション/IME 等は未転送。

## コンポジタ修正（2026-12-16、GUI 応答速度計測の追随）

- **wire decode RangeError の原因と修正**: `wl_shm_pool.create_buffer`
  のシグネチャが protocol.js と guest スタブ（wayland-client.c の
  汎用定義）で `niiiiiu` と i が1つ多かった（正: `niiiiu`、
  32 バイト）。decoder は size を超えて読み、後続メッセージが
  同チャンクにあれば次ヘッダを format として誤読し、無ければ
  DataView の RangeError で落ちていた。C/WASI 高速 frame 往復で
  チャンク境界次第で間欠的に再現していたのはこのため。
  シグネチャを修正し、decoder に size 内境界検証（説明付き
  エラー）を追加、不正メッセージはプロトコルエラーとして
  接続だけ閉じるよう変更。C/WASI 320x200 高速往復 10/10 成功を
  確認（修正前は約半数でクラッシュ）。
- **damage 連動変換**: SAB スナップショットは前フレームを
  引き継ぎ、damage 範囲だけ変換して更新する（描画済み範囲は
  stale 管理で二重変換を回避、描かれなかった範囲は present 時に
  その範囲だけ変換）。コピー経路（非 SAB）も commit 時に
  damage 範囲だけ変換する。再計測（VM 競合下、中央値）:
  commit→present 320x200 全面 damage で SAB 1.09→0.65ms
  （ArrayBuffer 1.53ms より高速化）、800x450 で SAB
  5.35→3.15ms（ArrayBuffer 4.54ms）、800x450 の damage 32x32
  では両経路 2.42→約0.06ms。
- 残制限: damage を申告しないクライアント（全面 damage 扱い）
  では従来どおり全面変換。damage 外の書き換えは次フレームへ
  反映されない（Wayland の damage 契約どおり）。

### Python シム応答速度修正（2026-12-16）

- 描画データ受け渡し: bytes/bytearray を JS メソッドへ直接渡すと
  PyProxy のまま届き、bridge.js の `new Uint8Array(proxy)` が要素単位
  変換になっていた（320x240 で約170ms）。`_avfs_display.draw_window`
  で `pyodide.ffi.to_js()` による一括変換へ替えた（同 0.6〜0.8ms）。
  cv2/tk/PySide6/QML の全描画経路がこの関数を通る。あわせて
  `bytes(raster.buf)` 等の不要コピーを除去。
- `cv2.waitKey(1)` が実質待たなかった原因は、残り時間の `int()`
  切り捨て（0.9ms→0 で即 return）。切り上げへ修正し、実測
  中央値 1.2ms。tk/Qt のタイマ残り時間計算も同様に切り上げ。
- 再計測（VM 競合下、probe-gui-latency-python.mjs）: drawWindow
  320x240 中央値 0.60ms、640x480 0.58ms、cv2 キー入力→画面反映
  中央値 2.8ms（修正前 約170ms）。

## Java XWayland 本採用・copy キー配送修正（2026-12-16）

詳細は docs/java-openjdk.md「XWayland 本採用と copy 方式修正」。
バックエンドは src/display/java-xwayland-backend.js へ移管し既定経路化、
copy/overlay はフォールバック。copy 方式の単一 Swing ウィンドウ
キー不達（FocusProxy xid＋textarea フォーカス喪失）を修正し実測確認。
XWayland 経由クリック→反映中央値約26ms（競合軽時、n=12）。

## Java GUI Worker化（2026-12-17）

Java GUI は Worker 内 XWayland バックエンド＋MessagePort 中継で
main thread のシムへ接続する形になり、GUI でも Worker 実行
（kill 可能）になった。詳細は docs/java-openjdk.md の
「Java GUI Worker化」節。ページ実行（overlay/copy）は
フォールバックとして残る。

## 本家 tkinter（Tcl/Tk 9.0）配線とシム切替（2026-12-17）

PoC（`forks/tkinter/`）で成立した本家 `_tkinter`（Tcl/Tk 9.0.5 +
libX11/libxcb 静的リンク side module、ソケットシムで XWayland
シムへ中継）を本体へ配線し、現行シムと切替可能にした。

- 切替: `options.tkinter` > `env.AVFS_TKINTER` > `display.tkinter`
  の順で解決（`src/display/tkinter-mode.js`）。値は `shim` /
  `native`。**既定は `shim`**。本家は X コアフォントのみで
  日本語グリフが無く、既定にすると日本語表示が後退するため。
  本家は ttk/Tcl まで実物が要る場合に明示指定する。
- ホスト配線: `createPythonDisplay(compositor, xwaylandShim,
  {env})`（`src/display/python-display.js`）が Wayland SAB
  チャネル＋wl_shm pool と、native 時のみ X11 SAB チャネル
  プール 4 本（`src/display/x11-bridge.js`、main 側 pump は
  `src/display/x11-pump.js`）を発行し、ProcessManager
  `spec.display` 形式で返す。終了後に `close()` を呼ぶ。
  Manager は `display.workerDisplay` を python worker の
  `msg.display` へ渡す。
- worker 配線: native 指定かつ X11 チャネルがある実行でのみ、
  `_tkinter` import 前にブリッジを設置し、資産
  （`assets/tkinter/_tkinter...so` 約 3.7MB +
  `tk-assets.zip` 約 1.5MB）を遅延取得して site-packages /
  `/tkassets` へ展開、`DISPLAY=:0` 等を設定し sys.path 先頭を
  `/tkassets` にする。shim 指定時は `/avfs-shims` を先頭に戻す
  ため、warm pool 再利用でも run ごとに切り替わる。資産取得先は
  `options.tkinterAssets`（`{so, zip}` に URL か Uint8Array）で
  差し替え可能。native 指定でも X11 チャネルが無い場合は警告して
  shim へフォールバックする。
- 公開 shell は `tkinter native|shim` コマンドで切り替える
  （既定 shim）。資産は `assets/tkinter/` に同梱し、native
  実行時にのみ取得される。
- 制限: 本家は日本語フォント不可（Xft/fontconfig 未導入）、
  MIT-SHM / SCM_RIGHTS 非対応、Python から X fd を select する
  利用法は非対応。詳細は `forks/tkinter/shim/README.md`。
- 本家使用後の worker は warm pool へ戻さない（exit の
  `reusable:false`）。Tcl interp と X 接続がプロセス寿命で残り、
  次 run の新チャネルへ張り替えられないため（2 回目の native
  `Tk()` が旧接続で固まることを実測）。次回 Python 実行は
  Pyodide 再ロードになる。

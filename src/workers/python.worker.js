// Python (Pyodide) Worker。カスタム Emscripten FS で共有 VFS をマウントする。
// warm pool 対応: prewarm で Pyodide を事前ロードし、init を複数回受け付ける。
// 実行ごとに FS セッション（SAB/ポート）は差し替え、グローバルと
// 追加 import されたモジュールはリセットする。ヒープ量を exit で報告し、
// ProcessManager がリサイクル要否を判断する。
import { AsyncFsClient, SyncFsClient } from '../vfs/clients.js'
import { StdinReader } from '../vfs/protocol.js'
import { mountPyodideFs, probePyodideFs } from '../runtimes/python.js'
import { NetClient, netError } from '../net/sockets.js'
import { DisplayBridge } from '../display/python-shim/bridge.js'
import { installX11Bridge } from '../display/x11-bridge.js'
import { resolveTkinterMode } from '../display/tkinter-mode.js'

let pyodide = null
let baselineModules = null
let mounted = false
let currentGuest = null

// マウントは1回だけ。背後の fsSync は実行ごとに差し替える委譲プロキシ。
const delegatingFsSync = new Proxy({}, {
  get(_target, prop) {
    const client = currentGuest?.fsSync
    if (client == null) throw new Error('EIO: no active FS session')
    const value = client[prop]
    return typeof value === 'function' ? value.bind(client) : value
  },
  set(_target, prop, value) {
    if (currentGuest != null) currentGuest.fsSync[prop] = value
    return true
  }
})

function heapBytes() {
  return pyodide?._module?.wasmMemory?.buffer?.byteLength ??
    pyodide?._module?.memory?.buffer?.byteLength ?? 0
}

async function ensurePyodide(options = {}) {
  if (pyodide != null) return pyodide
  const url = options.pyodideUrl ??
    'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs'
  const { loadPyodide } = await import(url)
  pyodide = await loadPyodide({
    ...(options.pyodideIndexURL != null
      ? { indexURL: options.pyodideIndexURL } : {}),
    stdout: (text) => currentGuest?.stdout.write(text + '\n'),
    stderr: (text) => currentGuest?.stderr.write(text + '\n')
  })
  baselineModules = new Set(
    pyodide.runPython('import sys; list(sys.modules)').toJs())
  return pyodide
}

// マウントは FS セッションがある初回 init で行う（prewarm 時はセッションが無い）。
function ensureMounted() {
  if (mounted || pyodide == null) return
  const probe = probePyodideFs(pyodide)
  if (!probe.canRegister) {
    currentGuest?.stderr.write(
      `warning: custom FS registration unavailable (${probe.reason}); ` +
      'falling back to MEMFS snapshot-less mode\n')
  } else {
    mountPyodideFs(pyodide, delegatingFsSync, [
      { path: '/home' }, { path: '/tmp' }, { path: '/mnt' }
    ])
  }
  mounted = true
}

function resetInterpreter() {
  if (pyodide == null || baselineModules == null) return
  const added = pyodide.runPython('import sys; list(sys.modules)').toJs()
    .filter((name) => !baselineModules.has(name))
  if (added.length > 0) {
    pyodide.globals.set('__avfs_added_modules', pyodide.toPy(added))
    pyodide.runPython(
      'import sys\n' +
      'for _name in __avfs_added_modules:\n' +
      '    sys.modules.pop(_name, None)\n' +
      'del __avfs_added_modules')
  }
}


// tty/raw モード: Pyodide の setStdin が作る tty ops には
// ioctl_tcgets/tcsets が無く、Emscripten がダミー（全ゼロ）を返す。
// stream.tty.ops に実状態を返す ops を差し込むことで、Python termios
// だけでなく fcntl.ioctl(TIOCGWINSZ) や C 拡張の tcgetattr まで実値になる。
function defaultTermiosState() {
  // iflag: ICRNL|IXON, oflag: OPOST|ONLCR, cflag: CS8|CREAD|HUPCL,
  // lflag: ISIG|ICANON|ECHO|ECHOE|ECHOK|IEXTEN
  const cc = new Array(32).fill(0)
  cc[0] = 3   // VINTR ^C
  cc[1] = 28  // VQUIT
  cc[2] = 127 // VERASE
  cc[3] = 21  // VKILL
  cc[4] = 4   // VEOF ^D
  cc[5] = 0   // VTIME
  cc[6] = 1   // VMIN
  cc[8] = 17  // VSTART ^Q
  cc[9] = 19  // VSTOP ^S
  cc[10] = 26 // VSUSP ^Z
  cc[12] = 18 // VREPRINT
  cc[13] = 15 // VDISCARD
  cc[14] = 23 // VWERASE
  cc[15] = 22 // VLNEXT
  return {
    c_iflag: 0x100 | 0x400, c_oflag: 0x1 | 0x2,
    c_cflag: 0x30 | 0x80 | 0x400,
    c_lflag: 0x1 | 0x2 | 0x8 | 0x10 | 0x20 | 0x8000,
    c_cc: cc
  }
}

function installTtyOps(guest) {
  guest.termiosState = defaultTermiosState()
  const FS = pyodide._module.FS
  for (const fd of [0, 1, 2]) {
    const stream = FS.getStream?.(fd)
    if (stream?.tty?.ops == null) continue
    stream.tty.ops.ioctl_tcgets = () => ({
      ...guest.termiosState, c_cc: [...guest.termiosState.c_cc]
    })
    stream.tty.ops.ioctl_tcsets = (tty, optional, data) => {
      guest.termiosState = { ...data, c_cc: [...data.c_cc] }
      self.postMessage({
        type: 'termios',
        canonical: (data.c_lflag & 0x2) !== 0,
        echo: (data.c_lflag & 0x8) !== 0,
        isig: (data.c_lflag & 0x1) !== 0,
        lflag: data.c_lflag, iflag: data.c_iflag, oflag: data.c_oflag
      })
      return 0
    }
    stream.tty.ops.ioctl_tiocgwinsz = () => [
      guest.terminalSize?.rows ?? 24, guest.terminalSize?.cols ?? 80
    ]
  }
}

// cv2 / tkinter シム（src/display/python-shim/）の設置。
// 表示チャネル（msg.display）が渡された実行でのみ有効化する。
// シム本体は MEMFS の /avfs-shims に置き sys.path へ足す
// （/tmp は共有 VFS マウントなので使わない）。
// threading シム（src/display/python-shim/_avfs_threading.py）。
// JSPI stack switching で「1 スレッド = 1 promising スタック」の
// 協調実行にする。表示チャネルの有無によらず常時設置し、実行ごとに
// sys.modules['threading'] / ['_thread'] を新鮮なシムへ差し替える
// （本物は Pyodide 起動時点で baseline に入っているため、
// sys.path 先頭に置くだけでは差し替わらない）。
let threadingShimsInstalled = false
let threadGeneration = 0
async function installThreadingShims(options = {}) {
  if (threadingShimsInstalled || pyodide == null) return true
  const names = ['_avfs_threading.py', 'threading.py', '_thread.py',
    'queue.py']
  try {
    pyodide.FS.mkdirTree('/avfs-shims')
    for (const name of names) {
      let text = options.shimSources?.[name]
      if (text == null) {
        const url = new URL(`../display/python-shim/${name}`,
          import.meta.url)
        text = await (await fetch(url)).text()
      }
      pyodide.FS.writeFile(`/avfs-shims/${name}`, text)
    }
  } catch (e) {
    // Node テストハーネス等で shimSources 未指定の場合は fetch が
    // 失敗する。その実行では本物 threading のまま続行する。
    currentGuest?.stderr.write(
      `warning: threading shim unavailable (${e}); ` +
      'falling back to stock threading\n')
    return false
  }
  pyodide.runPython(
    "import sys\n" +
    "if '/avfs-shims' not in sys.path:\n" +
    "    sys.path.insert(0, '/avfs-shims')")
  threadingShimsInstalled = true
  return true
}

function makeThreadBridge() {
  return {
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    deferred: () => {
      let resolve
      const promise = new Promise((r) => { resolve = r })
      return { promise, resolve }
    },
    // Python callable を promising スタックで開始する。
    // 例外はシム側 _bootstrap で処理済みだが、未処理 rejection を防ぐ。
    start: (fn) => {
      const promise = fn.callWithOptions({ promising: true })
      promise.catch(() => {})
      return promise
    }
  }
}

// socket シム（src/display/python-shim/socket.py）。
// Pyodide 標準 socket は Emscripten ソケット依存で実通信できないため、
// 表示チャネルの有無によらず常時設置し、実行ごとに
// sys.modules['socket'] を差し替える（threading シムと同方式。
// 本物は Pyodide 起動時点で baseline に入っている）。
// ブリッジは guest.netClient（init の netSab/netSlots から組み立て。
// guest.js 経由でないこの Worker ではここで作る）を handle 表で
// Python へ公開する。ブロッキング・timeout・協調スレッドとの併用は
// シム側のポーリングが担うため、ブリッジは nohang 系だけを出す。
// null は Pyodide で jsnull になるため、無い場合は undefined を返す
// （Python 側では None になる）。
function makeNetBridge(netClient) {
  const handles = new Map()
  let nextId = 1
  const waitHeader = new Int32Array(new SharedArrayBuffer(4))
  const get = (id) => {
    const sock = handles.get(id)
    if (sock == null) throw netError('EBADF', `bad socket handle: ${id}`)
    return sock
  }
  const register = (sock) => {
    const id = nextId++
    handles.set(id, sock)
    return id
  }
  return {
    create(kind) {
      if (netClient == null) {
        throw netError('ENOSYS',
          'net channel not provided (ProcessManager spec.net)')
      }
      return register(
        kind === 'udp' ? netClient.udpSocket() : netClient.tcpSocket())
    },
    close(id) {
      const sock = handles.get(id)
      if (sock != null) {
        handles.delete(id)
        sock.close()
      }
    },
    // 実行終了時に開いたままのソケットを全て閉じる（warm pool 再利用で
    // スロット・listen ポートを次 run へ漏らさない）
    closeAll() {
      for (const sock of handles.values()) {
        try { sock.close() } catch { /* 無視 */ }
      }
      handles.clear()
    },
    tcpListen(id, port, address, backlog) {
      const sock = get(id)
      sock.listen(port, { address, backlog })
      return sock.localPort
    },
    tcpConnect(id, port, address) {
      const sock = get(id)
      sock.connect(port, address)
      return sock.localPort
    },
    // nohang accept。接続が無ければ undefined（Python 側でポーリング）
    accept(id) {
      const conn = get(id).accept({ nohang: true })
      return conn == null ? undefined : register(conn)
    },
    readAvailable(id, length) {
      return get(id).readAvailable(length)
    },
    eof(id) {
      return get(id).eof
    },
    available(id) {
      return get(id).available
    },
    writeAvailable(id, data) {
      return get(id).writeAvailable(data)
    },
    shutdownWrite(id) {
      get(id).shutdownWrite()
    },
    shutdownRead(id) {
      get(id).shutdownRead()
    },
    udpBind(id, port, address) {
      const sock = get(id)
      sock.bind(port, address)
      return sock.localPort
    },
    // 送信リング満杯は EAGAIN（Python 側ポーリングでブロック/timeout 化）
    udpSend(id, data, port, address) {
      return get(id).send(data, port, address, { overflow: 'error' })
    },
    udpRecvAvailable(id, length) {
      const datagram = get(id).recvAvailable(length)
      return datagram == null ? undefined : datagram
    },
    localPort(id) {
      return get(id).localPort ?? undefined
    },
    remotePort(id) {
      return get(id).remotePort ?? undefined
    },
    // 単独スレッド時のポーリング待機（ホストポンプ・相手プロセスは進む）
    waitMs(ms) {
      Atomics.wait(waitHeader, 0, 0, Math.max(0, ms | 0))
    }
  }
}

let socketShimInstalled = false
async function installSocketShim(options = {}) {
  if (socketShimInstalled || pyodide == null) return true
  try {
    pyodide.FS.mkdirTree('/avfs-shims')
    let text = options.shimSources?.['socket.py']
    if (text == null) {
      const url = new URL('../display/python-shim/socket.py',
        import.meta.url)
      text = await (await fetch(url)).text()
    }
    pyodide.FS.writeFile('/avfs-shims/socket.py', text)
  } catch (e) {
    // Node テストハーネス等で shimSources 未指定の場合は fetch が
    // 失敗する。その実行では本物 socket のまま続行する。
    currentGuest?.stderr.write(
      `warning: socket shim unavailable (${e}); ` +
      'falling back to stock socket\n')
    return false
  }
  pyodide.runPython(
    "import sys\n" +
    "if '/avfs-shims' not in sys.path:\n" +
    "    sys.path.insert(0, '/avfs-shims')")
  socketShimInstalled = true
  return true
}

let shimsInstalled = false
async function installDisplayShims(options = {}) {
  if (shimsInstalled || pyodide == null) return
  const names = ['_avfs_display.py', 'cv2.py', 'tkinter.py',
    'opencv_imshow.py', 'pygame.py',
    'PySide6/__init__.py', 'PySide6/QtCore.py',
    'PySide6/QtGui.py', 'PySide6/QtWidgets.py',
    'PySide6/QtQml.py', 'PySide6/QtQuick.py']
  pyodide.FS.mkdirTree('/avfs-shims/PySide6')
  for (const name of names) {
    let text = options.shimSources?.[name]
    if (text == null) {
      // pygame.py は任意（shimSources 一覧が旧い呼び出し側でも
      // 表示シム全体を落とさない。無い場合は実 pygame-ce が
      // そのまま import され、display は使えない）
      if (name === 'pygame.py' && options.shimSources != null) continue
      const url = new URL(`../display/python-shim/${name}`, import.meta.url)
      text = await (await fetch(url)).text()
    }
    pyodide.FS.writeFile(`/avfs-shims/${name}`, text)
  }
  pyodide.runPython(
    "import sys\n" +
    "if '/avfs-shims' not in sys.path:\n" +
    "    sys.path.insert(0, '/avfs-shims')")
  shimsInstalled = true
}

// 本家 tkinter（Tcl/Tk 9.0 + libX11 静的リンク _tkinter side module）。
// 資産は native 指定の実行でのみ遅延取得する（.so 約 3.7MB +
// tk-assets.zip 約 1.5MB。HTTP キャッシュと worker 内キャッシュで
// 2 回目以降は再取得しない）。取得先は options.tkinterAssets
// （{so, zip} に URL 文字列か Uint8Array）で差し替え可能、既定は
// assets/tkinter/ 配下。X11 接続は msg.display.x11Channels の
// SAB プールを x11-bridge 経由でホスト側 XWayland シムへ中継する。
let nativeTkinterInstalled = false
async function assetBytes(value, defaultPath) {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  const url = value ?? new URL(defaultPath, import.meta.url)
  const res = await fetch(url)
  if (!res.ok) throw new Error(`tkinter asset fetch failed: ${res.status} ${url}`)
  return new Uint8Array(await res.arrayBuffer())
}
async function installNativeTkinter(options = {}) {
  if (nativeTkinterInstalled || pyodide == null) return
  const assets = options.tkinterAssets ?? {}
  const [so, zip] = await Promise.all([
    assetBytes(assets.so,
      '../../assets/tkinter/_tkinter.cpython-314-wasm32-emscripten.so'),
    assetBytes(assets.zip, '../../assets/tkinter/tk-assets.zip')
  ])
  pyodide.FS.writeFile(
    '/lib/python3.14/site-packages/' +
    '_tkinter.cpython-314-wasm32-emscripten.so', so)
  pyodide.FS.writeFile('/tmp/tk-assets.zip', zip)
  pyodide.runPython(
    'import zipfile\n' +
    'zipfile.ZipFile("/tmp/tk-assets.zip").extractall("/tkassets")')
  nativeTkinterInstalled = true
}

// tkinter の実装切替を sys.path 順序で確定する。native は
// /tkassets（本家 tkinter パッケージ）を、shim は /avfs-shims
// （tkinter.py）を先頭に置く。warm pool 再利用で前 run の順序が
// 残っていても毎 run ここで並べ替える。
function applyTkinterMode(mode) {
  pyodide.runPython(
    'import os, sys\n' +
    `os.environ["AVFS_TKINTER"] = ${JSON.stringify(mode)}\n` +
    'for _p in ("/tkassets", "/avfs-shims"):\n' +
    '    while _p in sys.path:\n' +
    '        sys.path.remove(_p)\n' +
    (mode === 'native'
      ? 'os.environ["DISPLAY"] = ":0"\n' +
        'os.environ["TCL_LIBRARY"] = "/tkassets/tcl9.0"\n' +
        'os.environ["TK_LIBRARY"] = "/tkassets/tk9.0"\n' +
        'sys.path[0:0] = ["/tkassets", "/avfs-shims"]\n'
      : 'sys.path[0:0] = ["/avfs-shims"]\n') +
    'del _p')
  // C 側 getenv（Tk の DISPLAY / TCL_LIBRARY 参照）へも反映する。
  // os.environ は Emscripten environ と同期するはずだが、warm pool
  // 再利用時の取りこぼしを避けて ENV へ直接書く。
  const ENV = pyodide._module?.ENV
  if (ENV != null && mode === 'native') {
    ENV.DISPLAY = ':0'
    ENV.TCL_LIBRARY = '/tkassets/tcl9.0'
    ENV.TK_LIBRARY = '/tkassets/tk9.0'
  }
}

self.addEventListener('message', async (event) => {
  const msg = event.data
  if (msg.type === 'prewarm') {
    try {
      await ensurePyodide(msg.options ?? {})
      self.postMessage({ type: 'warm-ready', heapBytes: heapBytes() })
    } catch (e) {
      self.postMessage({ type: 'warm-ready', heapBytes: 0, error: String(e) })
    }
    return
  }
  if (msg.type === 'terminal-resize') {
    if (currentGuest != null) {
      currentGuest.terminalSize = { cols: msg.cols, rows: msg.rows }
    }
    return
  }
  if (msg.type !== 'init') return
  const guest = {
    stdinReader: msg.stdinSab != null ? new StdinReader(msg.stdinSab) : null,
    stdinIsTty: msg.stdinIsTty ?? false,
    terminalSize: msg.terminalSize ?? null,
    termiosState: null,
    fsSync: new SyncFsClient(msg.sab, msg.cwd),
    fsAsync: new AsyncFsClient(msg.fsPort, msg.cwd),
    // SAB localhost TCP/UDP（guest.js と同じ組み立て。この Worker は
    // guest.js を経由しないためここで作る）
    netClient: msg.netSab != null
      ? new NetClient({ sab: msg.netSab, slots: msg.netSlots ?? [] })
      : null,
    stdout: { write: (t) => self.postMessage({ type: 'stdout', data: String(t) }) },
    stderr: { write: (t) => self.postMessage({ type: 'stderr', data: String(t) }) }
  }
  currentGuest = guest
  let code = 0
  try {
    await ensurePyodide(msg.options ?? {})
    ensureMounted()
    // 対話 stdin: SAB リングバッファからブロッキング read する。
    // warm pool 再利用時は実行ごとに reader が差し替わる（currentGuest 経由）。
    pyodide.setStdin({
      isatty: guest.stdinIsTty,
      read: (buffer) => {
        const reader = currentGuest?.stdinReader
        if (reader == null) return 0
        const t = currentGuest?.termiosState
        const data = t != null && (t.c_lflag & 0x2) === 0
          ? reader.readTimed(buffer.length, {
              vmin: t.c_cc[6], vtimeMs: t.c_cc[5] * 100 })
          : reader.read(buffer.length)
        buffer.set(data)
        return data.length
      }
    })
    resetInterpreter()
    // threading シムを新鮮な状態で差し込む（warm pool 再利用対策で
    // 世代を進め、前 run の daemon スレッドは abort で畳む）。
    guest.threadingShim = await installThreadingShims(msg.options ?? {})
    if (guest.threadingShim) {
      threadGeneration++
      pyodide.globals.set('__avfs_thread_bridge__', makeThreadBridge())
      pyodide.globals.set('__avfs_thread_generation__', threadGeneration)
      pyodide.runPython(
        'import builtins, sys\n' +
        'builtins.__avfs_thread_bridge__ = __avfs_thread_bridge__\n' +
        'builtins.__avfs_thread_generation__ = ' +
        '__avfs_thread_generation__\n' +
        'del __avfs_thread_bridge__, __avfs_thread_generation__\n' +
        '_real_threading = sys.modules.get("threading")\n' +
        "for _name in ('threading', '_thread', '_avfs_threading', 'queue'):\n" +
        '    sys.modules.pop(_name, None)\n' +
        'import threading as _avfs_threading_module\n' +
        // baseline モジュール（concurrent.futures._base / logging /
        // asyncio 等）は本物 threading への参照を掴んだままなので、
        // シムへ差し替える（掴んだままだと Future.result 等が
        // 本物 Condition で待って協調スレッドと噛み合わない）
        'for _mod in list(sys.modules.values()):\n' +
        '    if _mod is not None and getattr(_mod, "threading", None) ' +
        'is _real_threading:\n' +
        '        _mod.threading = _avfs_threading_module\n' +
        'del _real_threading, _mod\n' +
        // _thread は builtin が sys.path より優先されるため明示ロード
        'import importlib.util as _ilu\n' +
        "_spec = _ilu.spec_from_file_location(\n" +
        "    '_thread', '/avfs-shims/_thread.py')\n" +
        '_low = _ilu.module_from_spec(_spec)\n' +
        "sys.modules['_thread'] = _low\n" +
        '_spec.loader.exec_module(_low)\n' +
        'del _ilu, _spec, _low\n' +
        'builtins.__avfs_threading_module__ = _avfs_threading_module\n' +
        'del _avfs_threading_module, _name')
    }
    // socket シムを新鮮な状態で差し込む（表示チャネル無しでも使える）。
    // baseline モジュール（asyncio 等）が掴んだ本物 socket 参照も
    // threading と同様にシムへ差し替える。
    guest.socketShim = await installSocketShim(msg.options ?? {})
    if (guest.socketShim) {
      guest.netBridge = makeNetBridge(guest.netClient)
      pyodide.globals.set('__avfs_net_bridge__', guest.netBridge)
      pyodide.runPython(
        'import builtins, sys\n' +
        'builtins.__avfs_net_bridge__ = __avfs_net_bridge__\n' +
        'del __avfs_net_bridge__\n' +
        '_real_socket = sys.modules.get("socket")\n' +
        'sys.modules.pop("socket", None)\n' +
        'import socket as _avfs_socket_module\n' +
        'for _mod in list(sys.modules.values()):\n' +
        '    if _mod is not None and getattr(_mod, "socket", None) ' +
        'is _real_socket:\n' +
        '        _mod.socket = _avfs_socket_module\n' +
        'del _real_socket, _mod, _avfs_socket_module')
    }
    // 表示ブリッジ: cv2.imshow / tkinter シムが使う。
    // ブリッジは実行ごとに差し替え、終了時に外す（warm pool 再利用対策）。
    if (msg.display != null) {
      await installDisplayShims(msg.options ?? {})
      // tkinter 切替: 既定 shim（日本語グリフ内蔵）。native は
      // options.tkinter / env.AVFS_TKINTER / display.tkinter で明示し、
      // X11 チャネルプール（createPythonDisplay が発行）が必須。
      let tkinterMode = resolveTkinterMode({
        env: msg.env, options: msg.options, display: msg.display
      })
      if (tkinterMode === 'native' && msg.display.x11Channels == null) {
        guest.stderr.write(
          'warning: AVFS_TKINTER=native but no X11 channels in ' +
          'display spec; falling back to tkinter shim\n')
        tkinterMode = 'shim'
      }
      if (tkinterMode === 'native') {
        // ブリッジは _tkinter import 前に設置し、run ごとに差し替える
        installX11Bridge(msg.display.x11Channels)
        await installNativeTkinter(msg.options ?? {})
      }
      guest.tkinterMode = tkinterMode
      applyTkinterMode(tkinterMode)
      guest.displayBridge = new DisplayBridge(msg.display)
      pyodide.globals.set('__avfs_display_bridge__', guest.displayBridge)
      pyodide.runPython(
        'import builtins\n' +
        'builtins.__avfs_display_bridge__ = __avfs_display_bridge__\n' +
        'del __avfs_display_bridge__')
    }
    if (guest.stdinIsTty) {
      pyodide.setStdout({
        isatty: true,
        write: (buffer) => {
          guest.stdout.write(new TextDecoder().decode(buffer))
          return buffer.length
        }
      })
      pyodide.setStderr({
        isatty: true,
        write: (buffer) => {
          guest.stderr.write(new TextDecoder().decode(buffer))
          return buffer.length
        }
      })
      installTtyOps(guest)
    }
    pyodide.FS.chdir(msg.cwd ?? '/')
    // pygame-ce は import 時に同期ロードできない（シムが実物を
    // 読み込む）ため、コードが pygame に触れる場合は先に取得する。
    // runPythonAsync の loadPackageFromImports でも入るが、
    // 動的 import やファイル経由の取りこぼしを避ける。
    if (/\bpygame\b/.test(msg.code ?? '')) {
      try {
        await pyodide.loadPackage('pygame-ce')
      } catch (e) {
        guest.stderr.write(
          `warning: pygame-ce load failed (${e}); ` +
          'import pygame will fail\n')
      }
    }
    const globals = pyodide.toPy({ __name__: '__main__' })
    try {
      await pyodide.runPythonAsync(msg.code ?? '', { globals })
      // 実 Python 互換: 非 daemon スレッドの完了まで実行を終えない
      if (guest.threadingShim) {
        await pyodide.runPythonAsync(
          'import builtins\n' +
          'builtins.__avfs_threading_module__._avfs_join_non_daemon()')
      }
    } finally {
      globals.destroy?.()
      // daemon スレッドを畳む（次 run へ漏らさない）
      if (guest.threadingShim) {
        try {
          pyodide.runPython(
            'import builtins\n' +
            'builtins.__avfs_threading_module__._avfs_abort_all()')
          // abort 例外で各スタックが巻き戻る猶予
          await new Promise((resolve) => setTimeout(resolve, 0))
          await new Promise((resolve) => setTimeout(resolve, 0))
        } catch { /* Pyodide 未ロード時は無視 */ }
      }
    }
  } catch (e) {
    guest.stderr.write(String(e?.stack ?? e?.message ?? e) + ' code=' + (e?.code ?? '') + '\n')
    code = 1
  } finally {
    try {
      pyodide?.runPython(
        'import builtins\n' +
        'builtins.__avfs_display_bridge__ = None\n' +
        'builtins.__avfs_net_bridge__ = None')
    } catch { /* Pyodide 未ロード時は無視 */ }
    try { guest.displayBridge?.close() } catch { /* 既に閉じていれば無視 */ }
    // 開いたままのソケットを閉じてスロットを返却する
    try { guest.netBridge?.closeAll() } catch { /* 無視 */ }
    // 本家 tkinter は Tcl interp と X 接続がプロセス寿命で残り、
    // 次 run の新チャネルへ張り替えられない（実測: 2 回目の native
    // Tk() が旧接続で固まる）。native 使用後は warm pool へ戻さず
    // worker を終了させる。
    const reusable = guest.tkinterMode !== 'native'
    currentGuest = null
    self.postMessage({
      type: 'exit', code, heapBytes: heapBytes(), reusable
    })
  }
})

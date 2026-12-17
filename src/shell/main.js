// 最小shell: async-vfs-runtimeの実行基盤（VFSデーモン＋ProcessManager）へ
// 接続し、ブラウザ上でコマンド実行できるターミナルUI。
// code-static（browser-ide）のshell/ターミナルUIを参考にした最小構成
// （xterm等は使わず、pre＋入力行のみ）。
import { AsyncFsClient } from '../vfs/clients.js'
import { ProcessManager } from '../process/manager.js'
import { Compositor } from '../display/compositor.js'
import { XWaylandShim } from '../display/xwayland-shim.js'
import { WaylandClient, loopbackEndpoint } from '../display/client.js'
import {
  createSabChannel, createDisplayArena, attachSabChannel
} from '../display/transport.js'
import { createPythonDisplay } from '../display/python-display.js'
import { seedInitialFs } from './seed.js'

const termEl = document.getElementById('term')
const inputEl = document.getElementById('input')
const promptEl = document.getElementById('prompt')
const waylandOverlayEl = document.getElementById('wayland-overlay')
const waylandCanvasEl = document.getElementById('wayland-canvas')
const waylandToggleEl = document.getElementById('wayland-toggle')
const waylandCloseEl = document.getElementById('wayland-close')
const javaX11RootEl = document.getElementById('java-x11-root')

const HOME = '/home/user/workspace'
let cwd = HOME
let fs = null
let manager = null
let daemonWorker = null
let clangWasmBytes = null
let clangSysrootPromise = null
let tkinterMode = 'shim' // tkinter native|shim で切替（既定 shim: 日本語可）
const compositor = new Compositor({
  width: waylandCanvasEl.width, height: waylandCanvasEl.height
})
compositor.setRenderingEnabled(false)
compositor.attachCanvas(waylandCanvasEl)
const seenMappedSurfaces = new Set()
const xwaylandShim = new XWaylandShim(compositor)

const ASSETS = {
  javaScript: new URL('../../assets/java/openjdk21-wasm/openjdk21.js', import.meta.url).href,
  javaHello: new URL('../../assets/java/Hello.java', import.meta.url).href,
  clangWasm: new URL('../../assets/clang/llvm.core.wasm', import.meta.url).href,
  clangSysroot: new URL('../../assets/clang/llvm-resources.tar', import.meta.url).href,
  elfModule: new URL('../../assets/elf/dist/index.mjs', import.meta.url).href,
  elfHello: new URL('../../assets/elf/hello.elf', import.meta.url).href,
  elfFsTest: new URL('../../assets/elf/fs-test.elf', import.meta.url).href,
  elfWayland: new URL('../../assets/elf/wayland-client.elf', import.meta.url).href,
  elfX11: new URL('../../assets/elf/x11-client.elf', import.meta.url).href,
  elfNetTest: new URL('../../assets/elf/net-test.elf', import.meta.url).href
}

function waylandVisible() {
  return waylandOverlayEl.style.display !== 'none'
}
function showWayland({ focus = true } = {}) {
  waylandOverlayEl.style.display = 'block'
  waylandToggleEl.setAttribute('aria-expanded', 'true')
  compositor.setRenderingEnabled(true)
  compositor.present()
  if (focus) waylandCanvasEl.focus()
}
function hideWayland({ focus = true } = {}) {
  waylandOverlayEl.style.display = 'none'
  waylandToggleEl.setAttribute('aria-expanded', 'false')
  compositor.setRenderingEnabled(false)
  if (focus && !inputEl.disabled) inputEl.focus()
}
function toggleWayland() {
  if (waylandVisible()) hideWayland()
  else showWayland()
}
waylandToggleEl.addEventListener('click', toggleWayland)
waylandCloseEl.addEventListener('click', () => hideWayland())
compositor.onSurfaceMapped = () => showWayland({ focus: false })
// XWayland/Java等の内部surfaceはonSurfaceMappedを通らないため、
// mapped surfaceの新規出現も監視する。手動で閉じた後に既存windowの
// commitだけでは再表示せず、新規window（または再map）で再表示する。
setInterval(() => {
  let hasNewWindow = false
  const mapped = new Set()
  for (const surface of compositor.surfaces) {
    if (!surface.mapped || surface.destroyed) continue
    mapped.add(surface)
    if (!seenMappedSurfaces.has(surface)) hasNewWindow = true
  }
  seenMappedSurfaces.clear()
  for (const surface of mapped) seenMappedSurfaces.add(surface)
  if (hasNewWindow) showWayland({ focus: false })
}, 100)
window.__waylandShell = {
  compositor,
  overlay: waylandOverlayEl,
  canvas: waylandCanvasEl,
  show: showWayland,
  hide: hideWayland,
  toggle: toggleWayland,
  visible: waylandVisible,
  surfaces: () => compositor.surfaces.map((surface) => ({
    title: surface.title, x: surface.x, y: surface.y,
    width: surface.width, height: surface.height,
    mapped: surface.mapped, role: surface.role
  }))
}
let running = null // 実行中プロセスハンドル
const history = []
let historyIndex = -1

function print(text = '') {
  termEl.textContent += text
  if (!text.endsWith('\n')) termEl.textContent += '\n'
  termEl.scrollTop = termEl.scrollHeight
}
function printRaw(text) {
  termEl.textContent += text
  termEl.scrollTop = termEl.scrollHeight
}
function updatePrompt() {
  const shown = cwd === HOME ? '~' : cwd.replace(HOME, '~')
  promptEl.textContent = `avfs:${shown}$ `
}

function resolve(path) {
  if (!path) return cwd
  if (path === '~') return HOME
  if (path.startsWith('~/')) return HOME + path.slice(1)
  if (path.startsWith('/')) return normalize(path)
  return normalize(cwd + '/' + path)
}
function normalize(path) {
  const parts = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}

// クォート対応の最小トークナイザ。; と > >> も分離する
function tokenize(line) {
  const tokens = []
  let cur = ''
  let quote = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === quote) quote = null
      else if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        cur += line[++i]
      } else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === ' ' || ch === '\t') {
      if (cur) { tokens.push(cur); cur = '' }
    } else if (ch === ';') {
      if (cur) { tokens.push(cur); cur = '' }
      tokens.push(';')
    } else if (ch === '>') {
      if (cur) { tokens.push(cur); cur = '' }
      if (line[i + 1] === '>') { tokens.push('>>'); i++ } else tokens.push('>')
    } else {
      cur += ch
    }
  }
  if (cur) tokens.push(cur)
  return tokens
}

const HELP = `組み込み: help pwd cd ls cat echo mkdir touch rm clear history
実行:     node -e '<code>' / node <file.js>
          python -c '<code>' / python <file.py>（初回はCDNからPyodide取得）
          java <file.java> [args...] / java Hello.java
          java-gui [<file.java>]（Worker実行でWayland overlayへ表示、Ctrl+Cで強制終了）
          clang <args...>（例: clang main.c -o main.wasm）
          wasi <file.wasm> [args...]
          elf <file.elf> [args...] / elf hello.elf / elf wayland-client.elf
表示:     wayland（canvas overlay表示切替）/ wayland-demo
          tkinter native|shim（本家Tcl/Tkとシムの切替、既定shim）
          Python cv2/tk/PySide6/pygame・C/WASI・ELF・Java GUIのwindowで自動表示
構文:     ; で複数コマンド、> >> で出力リダイレクト、Ctrl+C で中断
使い方:   cat README.md / テスト用スクリプトは examples/ 配下
ファイルはOPFS（不可時はIndexedDB）へ永続化されます。`

function createDisplay(runtime) {
  if (runtime === 'python') {
    const display = createPythonDisplay(compositor, xwaylandShim, {
      env: { AVFS_TKINTER: tkinterMode }
    })
    return { attached: display, spec: display.spec }
  }
  if (runtime === 'wasi') {
    const arena = createDisplayArena(16 * 1024 * 1024)
    const channel = createSabChannel({ arena })
    const attached = attachSabChannel(compositor, channel)
    return { attached, spec: { channel, buffers: [] } }
  }
  if (runtime === 'java') {
    // Worker 内 XWayland バックエンドからの X プロトコル中継ポートを
    // 既存シムへ接続する（GUI でも Worker 実行＝Ctrl+C で kill 可能）。
    const channel = new MessageChannel()
    const conn = xwaylandShim.connect((bytes) => {
      const copy = new Uint8Array(bytes)
      channel.port1.postMessage(copy, [copy.buffer])
    })
    channel.port1.onmessage = (event) => {
      const data = event.data
      if (data?.type === 'close') { conn.close?.(); return }
      conn.receive(data instanceof Uint8Array ? data : new Uint8Array(data))
    }
    channel.port1.start()
    return {
      attached: { close() { conn.close?.(); channel.port1.close() } },
      spec: { port: channel.port2 }
    }
  }
  if (runtime === 'elf') {
    // ELF Worker 内の blink AF_UNIX endpoint を MessagePort で受け、
    // Wayland はコンポジタ、X11 は XWayland シムへ接続する。
    // memfd pool は Worker 側でスナップショット化され、data の前に
    // buffers として届くため、commit 時点のピクセルを登録できる。
    const channel = new MessageChannel()
    const connections = new Set()
    channel.port1.addEventListener('message', (event) => {
      const msg = event.data
      if (msg.type !== 'unix-connect') return
      const port = msg.port
      const send = (bytes) => port.postMessage({ type: 'data', bytes })
      const connection = msg.protocol === 'x11'
        ? xwaylandShim.connect(send)
        : compositor.connect(send)
      connections.add(connection)
      port.addEventListener('message', (portEvent) => {
        const data = portEvent.data
        if (data.type === 'buffers' || data.type === 'data') {
          for (const { handle, bytes } of data.buffers ?? []) {
            connection.registerBuffer(handle, bytes)
          }
        }
        if (data.type === 'data') connection.receive(data.bytes)
        else if (data.type === 'close') {
          connection.close?.()
          connections.delete(connection)
          port.close()
        }
      })
      port.start()
    })
    channel.port1.start()
    return {
      attached: {
        close() {
          for (const connection of connections) connection.close?.()
          connections.clear()
          channel.port1.close()
        }
      },
      spec: { port: channel.port2 }
    }
  }
  return null
}

async function runSpec(spec, redirect) {
  let captured = ''
  const onStdout = (t) => {
    const text = typeof t === 'string' ? t : new TextDecoder().decode(t)
    if (redirect) captured += text
    else printRaw(text)
  }
  const display = createDisplay(spec.runtime)
  try {
    const handle = await manager.spawn({
      ...spec,
      cwd,
      stdinPipe: true,
      env: {
        ...(spec.env ?? {}),
        ...(display ? {
          WAYLAND_DISPLAY: spec.runtime === 'elf'
            ? '/run/user/1000/wayland-0' : 'wayland-0',
          XDG_RUNTIME_DIR: '/run/user/1000',
          DISPLAY: ':0',
          ...(spec.runtime === 'python'
            ? { AVFS_TKINTER: tkinterMode } : {})
        } : {})
      },
      ...(display ? { display: display.spec } : {}),
      onStdout,
      onStderr: (t) => printRaw(
        typeof t === 'string' ? t : new TextDecoder().decode(t))
    })
    running = handle
    const { code: exitCode } = await handle.exit
    running = null
    if (redirect) {
      const path = resolve(redirect.file)
      if (redirect.append && await fs.exists(path)) {
        const prev = new TextDecoder().decode(await fs.readFile(path))
        await fs.writeFile(path, new TextEncoder().encode(prev + captured))
      } else {
        await fs.writeFile(path, new TextEncoder().encode(captured))
      }
    }
    return exitCode
  } finally {
    running = null
    display?.attached.close()
  }
}

async function runProcess(runtime, code, filename, argv, redirect) {
  return runSpec({ runtime, code, filename, argv }, redirect)
}

async function fetchAssetBytes(url, label) {
  print(`${label}を取得中...`)
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${label} fetch failed: ${res.status}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  print(`${label}: ${bytes.length} bytes`)
  return bytes
}

async function ensureClang() {
  clangWasmBytes ??= await fetchAssetBytes(ASSETS.clangWasm, 'clang wasm')
  clangSysrootPromise ??= (async () => {
    const tarBytes = await fetchAssetBytes(
      ASSETS.clangSysroot, 'clang sysroot')
    await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(
        () => reject(new Error('clang sysroot mount timeout')), 120000)
      const onMessage = (e) => {
        if (e.data.type === 'mounted' && e.data.path === '/usr') {
          clearTimeout(timer)
          daemonWorker.removeEventListener('message', onMessage)
          resolvePromise()
        } else if (e.data.type === 'daemon-error' &&
            e.data.for === 'mount-overlay') {
          clearTimeout(timer)
          daemonWorker.removeEventListener('message', onMessage)
          reject(new Error(e.data.message))
        }
      }
      daemonWorker.addEventListener('message', onMessage)
      daemonWorker.postMessage({
        type: 'mount-overlay', path: '/usr',
        tarBytes: tarBytes.buffer,
        upperDbName: 'async-vfs-sysroot-upper'
      }, [tarBytes.buffer])
    })
    print('clang sysroot mounted at /usr')
  })()
  await clangSysrootPromise
  return clangWasmBytes
}

async function readCommandFile(arg, bundled = {}) {
  const path = resolve(arg)
  if (await fs.exists(path)) return fs.readFile(path)
  const name = arg.split('/').pop()
  if (bundled[name]) return fetchAssetBytes(bundled[name], name)
  throw new Error(`no such file: ${arg}`)
}

async function runWaylandDemo() {
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const width = 320
  const height = 200
  const win = await client.createToplevel({
    width, height, title: 'shell wayland demo', appId: 'avfs.shell.demo'
  })
  const pixels = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4
      pixels[p] = Math.round(x / width * 255)
      pixels[p + 1] = Math.round(y / height * 255)
      pixels[p + 2] = 128
      pixels[p + 3] = 255
    }
  }
  win.draw(pixels)
  showWayland()
  print('wayland demo window opened')
  return 0
}

async function execCommand(argv, redirect) {
  const [cmd, ...args] = argv
  if (!cmd) return 0
  const out = async (text) => {
    if (redirect) {
      const path = resolve(redirect.file)
      if (redirect.append && await fs.exists(path)) {
        const prev = new TextDecoder().decode(await fs.readFile(path))
        await fs.writeFile(path, new TextEncoder().encode(prev + text))
      } else {
        await fs.writeFile(path, new TextEncoder().encode(text))
      }
    } else {
      printRaw(text)
    }
  }
  try {
    switch (cmd) {
      case 'help': print(HELP); return 0
      case 'pwd': await out(cwd + '\n'); return 0
      case 'cd': {
        const target = resolve(args[0] ?? '~')
        const st = await fs.stat(target)
        if (st.kind !== 'directory') throw new Error(`not a directory: ${args[0]}`)
        cwd = target
        updatePrompt()
        return 0
      }
      case 'ls': {
        const target = resolve(args.find((a) => !a.startsWith('-')) ?? '.')
        const entries = await fs.readdir(target)
        const names = entries
          .map((e) => e.name + (e.kind === 'directory' ? '/' : ''))
          .sort()
        await out(names.length ? names.join('  ') + '\n' : '')
        return 0
      }
      case 'cat': {
        for (const arg of args) {
          const data = await fs.readFile(resolve(arg))
          await out(new TextDecoder().decode(data))
        }
        return 0
      }
      case 'echo': await out(args.join(' ') + '\n'); return 0
      case 'mkdir': await fs.mkdir(resolve(args[0])); return 0
      case 'touch': {
        const path = resolve(args[0])
        if (!await fs.exists(path)) await fs.writeFile(path, new Uint8Array(0))
        return 0
      }
      case 'rm': {
        const recursive = args.includes('-r') || args.includes('-rf')
        for (const arg of args.filter((a) => !a.startsWith('-'))) {
          const path = resolve(arg)
          const st = await fs.stat(path)
          if (st.kind === 'directory') {
            if (!recursive) throw new Error(`is a directory: ${arg}（-r が必要）`)
            for (const e of await fs.readdir(path)) {
              await execCommand(['rm', '-r', path + '/' + e.name], null)
            }
            await fs.rmdir(path)
          } else {
            await fs.unlink(path)
          }
        }
        return 0
      }
      case 'clear': termEl.textContent = ''; return 0
      case 'history':
        print(history.map((h, i) => `${i + 1}  ${h}`).join('\n'))
        return 0
      case 'node':
      case 'python': {
        const runtime = cmd
        const flag = runtime === 'node' ? '-e' : '-c'
        if (args[0] === flag) {
          return await runProcess(runtime, args[1] ?? '', undefined,
            args.slice(2), redirect)
        }
        if (args[0]) {
          const path = resolve(args[0])
          const code = new TextDecoder().decode(await fs.readFile(path))
          return await runProcess(runtime, code, path, args.slice(1), redirect)
        }
        print(`${cmd}: 対話モードは未対応。${flag} '<code>' かファイルを指定`)
        return 1
      }
      case 'wayland':
        toggleWayland()
        return 0
      case 'tkinter': {
        if (args[0] === 'native' || args[0] === 'shim') {
          tkinterMode = args[0]
        } else if (args[0]) {
          print('tkinter: native か shim を指定')
          return 1
        }
        print(`tkinter: ${tkinterMode}` +
          (tkinterMode === 'native'
            ? '（本家Tcl/Tk、日本語フォント不可、資産約5MBを初回取得）'
            : '（シム、日本語可）'))
        return 0
      }
      case 'wayland-demo':
        return await runWaylandDemo()
      case 'java': {
        if (!args[0]) {
          print('java: <file.java> [args...] を指定')
          return 1
        }
        let argv
        if (args[0].endsWith('.java')) {
          const path = resolve(args[0])
          if (!await fs.exists(path)) {
            if (args[0].split('/').pop() !== 'Hello.java') {
              throw new Error(`no such file: ${args[0]}`)
            }
            const bytes = await fetchAssetBytes(ASSETS.javaHello, 'Hello.java')
            await fs.writeFile(path, bytes)
          }
          argv = [path, ...args.slice(1)]
        } else {
          argv = args
        }
        return await runSpec({
          runtime: 'java', argv,
          options: { javaScriptUrl: ASSETS.javaScript }
        }, redirect)
      }
      case 'java-gui': {
        // Worker 実行（Ctrl+C で強制終了可能）。引数なしは同梱
        // AWT/Swing デモ、<file.java> 指定で任意 GUI プログラム。
        showWayland()
        let argv
        if (args[0]) {
          const path = resolve(args[0])
          if (!await fs.exists(path)) {
            throw new Error(`no such file: ${args[0]}`)
          }
          argv = [path, ...args.slice(1)]
        } else {
          const path = `${HOME}/AwtProbe.java`
          if (!await fs.exists(path)) {
            const bytes = await fetchAssetBytes(
              new URL('../../assets/java/AwtProbe.java', import.meta.url).href,
              'AwtProbe.java')
            await fs.writeFile(path, bytes)
          }
          argv = [path, 'gui']
        }
        return await runSpec({
          runtime: 'java', argv,
          options: {
            javaScriptUrl: ASSETS.javaScript,
            displayWidth: compositor.width,
            displayHeight: compositor.height
          }
        }, redirect)
      }
      case 'clang':
      case 'clang++': {
        const wasmBytes = await ensureClang()
        return await runSpec({
          runtime: 'clang',
          wasmBytes,
          argv: [cmd, ...args],
          options: { mode: 'compile' }
        }, redirect)
      }
      case 'wasi': {
        if (!args[0]) {
          print('wasi: <file.wasm> [args...] を指定')
          return 1
        }
        const wasmBytes = await readCommandFile(args[0])
        return await runSpec({
          runtime: 'wasi', wasmBytes,
          argv: [args[0].split('/').pop(), ...args.slice(1)]
        }, redirect)
      }
      case 'elf': {
        if (!args[0]) {
          print('elf: <file.elf> [args...] を指定')
          return 1
        }
        const elfBytes = await readCommandFile(args[0], {
          'hello.elf': ASSETS.elfHello,
          'fs-test.elf': ASSETS.elfFsTest,
          'wayland-client.elf': ASSETS.elfWayland,
          'x11-client.elf': ASSETS.elfX11,
          'net-test.elf': ASSETS.elfNetTest
        })
        return await runSpec({
          runtime: 'elf', elfBytes,
          argv: [args[0].split('/').pop(), ...args.slice(1)],
          options: { elfModuleUrl: ASSETS.elfModule }
        }, redirect)
      }
      default:
        print(`${cmd}: command not found（help 参照）`)
        return 127
    }
  } catch (e) {
    print(`${cmd}: ${e.message ?? e}`)
    return 1
  }
}

async function execLine(line) {
  const tokens = tokenize(line)
  // ; で分割し、各コマンドのリダイレクトを分離
  const commands = [[]]
  for (const token of tokens) {
    if (token === ';') commands.push([])
    else commands[commands.length - 1].push(token)
  }
  for (const argv of commands) {
    let redirect = null
    const idx = argv.findIndex((t) => t === '>' || t === '>>')
    if (idx !== -1) {
      redirect = { append: argv[idx] === '>>', file: argv[idx + 1] }
      argv.length = idx
    }
    if (argv.length) await execCommand(argv, redirect)
  }
}

// Ctrl+C は canvas フォーカス時（GUI 操作中）でも効くよう document で受ける
document.addEventListener('keydown', (e) => {
  if (e.key === 'c' && e.ctrlKey && running) {
    e.preventDefault()
    print('^C')
    running.kill()
  }
})
inputEl.addEventListener('keydown', async (e) => {
  if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (historyIndex > 0) inputEl.value = history[--historyIndex]
    return
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (historyIndex < history.length - 1) {
      inputEl.value = history[++historyIndex]
    } else {
      historyIndex = history.length
      inputEl.value = ''
    }
    return
  }
  if (e.key !== 'Enter') return
  const line = inputEl.value
  inputEl.value = ''
  if (running) {
    // 実行中は標準入力へ送る
    printRaw(line + '\n')
    running.writeStdin?.(line + '\n')
    return
  }
  printRaw(promptEl.textContent + line + '\n')
  if (line.trim()) {
    history.push(line)
    historyIndex = history.length
  }
  inputEl.disabled = true
  try {
    await execLine(line)
  } finally {
    inputEl.disabled = false
    inputEl.focus()
  }
})
document.body.addEventListener('click', (e) => {
  if (!waylandOverlayEl.contains(e.target) &&
      e.target !== waylandToggleEl) inputEl.focus()
})

async function boot() {
  print('async-vfs-runtime shell')
  if (!window.crossOriginIsolated) {
    print('cross-origin isolation が有効化されていません。')
    print('SharedArrayBuffer が必要なため、この環境では実行できません。')
    print('（Service WorkerによるCOOP/COEP付与後、自動で再読み込みされます）')
    return
  }
  daemonWorker = new Worker(
    new URL('../workers/vfs-daemon.worker.js', import.meta.url),
    { type: 'module' })
  const ready = await new Promise((resolve) => {
    daemonWorker.addEventListener('message', (e) => {
      if (e.data.type === 'ready') resolve(e.data)
    })
  })
  const channel = new MessageChannel()
  daemonWorker.postMessage({ type: 'attach', port: channel.port2 },
    [channel.port2])
  fs = new AsyncFsClient(channel.port1, HOME)
  manager = new ProcessManager({
    daemonPort: daemonWorker,
    workerUrls: {
      node: new URL('../workers/node.worker.js', import.meta.url),
      wasi: new URL('../workers/wasi.worker.js', import.meta.url),
      python: new URL('../workers/python.worker.js', import.meta.url),
      elf: new URL('../workers/elf.worker.js', import.meta.url),
      clang: new URL('../workers/clang.worker.js', import.meta.url),
      java: new URL('../workers/java.worker.js', import.meta.url)
    }
  })
  print(`VFS daemon ready (backend: ${ready.backend ?? 'unknown'})`)
  const seeded = await seedInitialFs(fs, HOME)
  if (seeded.length) {
    print(`初期ファイルを配置しました（${seeded.length}件）: ` +
      'README.md と examples/ 配下')
  }
  print('help でコマンド一覧。使い方: cat README.md')
  updatePrompt()
  inputEl.disabled = false
  inputEl.focus()
  window.__shellReady = true
}

updatePrompt()
boot().catch((e) => print('boot error: ' + (e.stack ?? e)))

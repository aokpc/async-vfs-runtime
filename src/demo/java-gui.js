// Java GUI (AWT/Swing) を demo ページで起動する。
// emscripten-forge openjdk21 の x11.wasm が root 要素内に window ごとの
// DOM canvas を作る。統合方式は2つ:
//  (a) overlay: root 要素をコンポジタ canvas と同じ領域に重ねる。
//      root 自体は pointer-events:none、window canvas のみ auto にして
//      Wayland ウィンドウ側の入力を塞がない。
//  (b) copy: window canvas を定期的にコンポジタ内部 surface へコピーし、
//      コンポジタ入力を合成イベントで window canvas へ逆配送する。
//      root は不可視化する（レイアウトは維持）。
const BASE = new URL('../../assets/java/openjdk21-wasm/', import.meta.url).href
let running = false
let scriptPromise = null

function loadOpenJdkScript() {
  if (globalThis.createOpenJDK21Module) return Promise.resolve()
  scriptPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = BASE + 'openjdk21.js'
    script.onload = resolve
    script.onerror = () => reject(new Error('openjdk21.js load error'))
    document.head.appendChild(script)
  })
  return scriptPromise
}

/** 資産を並列取得して HTTP キャッシュを温める（起動前 prefetch）。 */
export async function prefetchJavaGuiAssets() {
  const names = ['openjdk21.js', 'openjdk21.wasm',
    'openjdk21-jre.json', 'openjdk21-jre.data.gz']
  const sizes = await Promise.all(names.map(async (name) => {
    const res = await fetch(BASE + name)
    if (!res.ok) throw new Error(`java prefetch ${name}: ${res.status}`)
    return (await res.arrayBuffer()).byteLength
  }))
  return sizes.reduce((a, b) => a + b, 0)
}

// openjdk21-web.js は running フラグを解除せず1ページ1JVM固定のため、
// createOpenJDK21Module factory を直接呼ぶ。JVM 終了後は同一ページで
// 再生成できる（restart probe で実測）。実行中の強制終了はできない
// （pthread 群を安全に止める口が無い）ため、再起動は終了後のみ。
export async function startJavaGui({ root, log, args, files, env, xwayland }) {
  if (running) {
    log('java gui: already running (restart after exit)')
    return false
  }
  running = true
  const t0 = performance.now()
  const stamp = (label) =>
    log(`java gui [${((performance.now() - t0) / 1000).toFixed(1)}s] ${label}`)
  const lines = []
  const state = {
    lines, root, ready: false, copyMode: false, exited: false,
    exitCode: null, timings: {},
    canvases: () => [...root.querySelectorAll('canvas')].map((c) => ({
      w: c.width, h: c.height,
      left: c.offsetLeft, top: c.offsetTop,
      rect: (() => { const r = c.getBoundingClientRect()
        const rr = root.getBoundingClientRect()
        return { x: Math.round(r.left - rr.left),
          y: Math.round(r.top - rr.top), w: r.width, h: r.height } })(),
      style: c.getAttribute('style'),
      parentTag: c.parentElement?.tagName,
      parentStyle: c.parentElement?.getAttribute?.('style')
    })),
    rootChildren: () => [...root.children].map((el) => ({
      tag: el.tagName, style: el.getAttribute('style'),
      canvases: el.querySelectorAll?.('canvas').length ?? 0
    })),
    resources: () => performance.getEntriesByType('resource')
      .filter((r) => r.name.includes('openjdk21'))
      .map((r) => ({
        name: r.name.split('/').pop(),
        startMs: Math.round(r.startTime),
        durationMs: Math.round(r.duration),
        transferSize: r.transferSize
      }))
  }
  state.kill = () => killJavaGui()
  window.__javaGui = state
  root.replaceChildren()
  try {
    // 資産 prefetch とスクリプト取得を並列に進める
    const prefetch = prefetchJavaGuiAssets()
      .then((bytes) => stamp(`prefetched ${bytes} bytes`))
      .catch((e) => stamp('prefetch error ' + e))
    await loadOpenJdkScript()
    state.timings.scriptMs = Math.round(performance.now() - t0)
    stamp('openjdk21.js loaded')
    await prefetch
    state.timings.prefetchMs = Math.round(performance.now() - t0)
    const fileMap = files ??
      { '/app/AwtProbe.java': new URL('../../assets/java/AwtProbe.java', import.meta.url).href }
    let moduleArg
    // XWayland シム転送バックエンド（本採用経路）。
    // Module.x11WasmCreateBackend が差し替え点で、DOM canvas の
    // 代わりに X プロトコルでシムへ送る。
    let xwaylandBackend = null
    if (xwayland?.compositor) {
      const { createXWaylandBackend } = await import(
        '../display/java-xwayland-backend.js')
      xwaylandBackend = createXWaylandBackend({
        compositor: xwayland.compositor, log: stamp })
      state.xwaylandBackend = xwaylandBackend
    }
    const tFactory = performance.now()
    const module = await globalThis.createOpenJDK21Module(moduleArg = {
      thisProgram: '/java/bin/java',
      locateFile: (p) => BASE + p,
      x11WasmRoot: root,
      ...(xwaylandBackend ? {
        x11WasmCreateBackend: (m) => {
          xwaylandBackend.attachModule(m)
          return xwaylandBackend
        }
      } : {}),
      x11WasmDocumentTitle: false,
      javaEnv: { DISPLAY: ':0', HOME: '/home/web_user', ...env },
      print: (t) => {
        lines.push(String(t))
        stamp(String(t))
        if (String(t).includes('GUI READY')) state.ready = true
      },
      printErr: (t) => {
        lines.push('[stderr] ' + t)
        stamp('[stderr] ' + t)
      },
      onJreProgress: (p) => stamp(`jre progress ${JSON.stringify(p)}`),
      onExit: (code) => {
        state.exited = true
        state.exitCode = code ?? 0
        running = false
        stamp('EXIT ' + code + ' (restartable)')
      },
      onRuntimeInitialized: () => {
        moduleArg._jvm_enable_ring_buffer_stdin?.()
        moduleArg._jvm_stdin_close?.()
      },
      preRun: [(M) => {
        const names = Object.keys(fileMap)
        if (!names.length) return
        M.addRunDependency('java-app-files')
        Promise.all(names.map(async (vmPath) => {
          const buf = new Uint8Array(
            await (await fetch(fileMap[vmPath])).arrayBuffer())
          M.FS.mkdirTree(vmPath.replace(/\/[^/]*$/, '') || '/')
          M.FS.writeFile(vmPath, buf)
        })).then(() => M.removeRunDependency('java-app-files'))
      }]
    })
    state.module = module
    state.timings.factoryMs = Math.round(performance.now() - tFactory)
    stamp('module created, x11 backend=' +
      (module.x11WasmBackend != null))
    try {
      module.callMain([
        '-Dswing.bufferPerWindow=false', '-Xmx256m',
        ...(args ?? ['/app/AwtProbe.java', 'gui'])
      ])
    } catch (e) {
      if (e?.name !== 'ExitStatus') throw e
    }
    return true
  } catch (e) {
    running = false
    stamp('RUN ERROR ' + e)
    return false
  }
}

export function javaGuiRunning() { return running }

/**
 * 実行中 JVM の強制終了を試みる。
 * Worker 経路は ProcessManager の kill（Worker terminate）で確実に
 * 止まるが、ページ内 GUI 経路は pthread 群が同一ページにいるため
 * 安全な停止口が無い。ここでは到達可能な手段を順に試し、結果を返す:
 * 1. x11 backend へ全ウィンドウの close 要求（協調終了）
 * 2. Module.PThread.terminateAllThreads が export されていれば呼ぶ
 * 3. Module._exit(137) があれば呼ぶ
 * 戻り値: 試した手段と、呼び出し時点で exited になったか。
 * 実際に止まったかは state.exited / javaGuiRunning() で確認すること。
 */
export function killJavaGui() {
  const state = window.__javaGui
  const tried = []
  if (state == null || state.exited) return { tried, exited: true }
  const backend = state.module?.x11WasmBackend
  if (backend?.requestWindowClose && state.root) {
    for (const win of state.root.querySelectorAll('[data-x11-wasm-xid]')) {
      const xid = Number(win.getAttribute('data-x11-wasm-xid'))
      if (xid) backend.requestWindowClose(xid)
    }
    tried.push('requestWindowClose')
  }
  // XWayland 経路は DOM に xid が無いため backend の window 資源へ送る
  const xw = state.xwaylandBackend
  if (xw?.requestWindowClose && xw.resources) {
    for (const [id, r] of xw.resources) {
      if (r.kind === 'window' && r.mapped) xw.requestWindowClose(id)
    }
    tried.push('xwaylandRequestWindowClose')
  }
  const mod = state.module
  if (typeof mod?.PThread?.terminateAllThreads === 'function') {
    try {
      mod.PThread.terminateAllThreads()
      tried.push('PThread.terminateAllThreads')
    } catch (e) {
      tried.push('PThread.terminateAllThreads:error:' + e)
    }
  }
  if (typeof mod?._exit === 'function') {
    try {
      mod._exit(137)
      tried.push('_exit')
    } catch (e) {
      // ExitStatus は正常終了経路
      tried.push('_exit:' + (e?.name ?? e))
    }
  }
  return { tried, exited: state.exited }
}

// (b) window canvas → コンポジタ内部 surface コピー＋入力逆配送。
// compositor は window.__wayland.compositor を想定（wayland demo 起動後）。
// evdev キーコード → KeyboardEvent の key/code/keyCode。
// x11.wasm は textarea の keydown/keypress/keyup を event.key で解釈する
// （keyCode のみでは keysym が決まらない）。
const EVDEV_TO_KEY = (() => {
  const table = {
    1: ['Escape', 'Escape', 27], 14: ['Backspace', 'Backspace', 8],
    15: ['Tab', 'Tab', 9], 28: ['Enter', 'Enter', 13],
    57: [' ', 'Space', 32], 12: ['-', 'Minus', 189],
    13: ['=', 'Equal', 187], 26: ['[', 'BracketLeft', 219],
    27: [']', 'BracketRight', 221], 39: [';', 'Semicolon', 186],
    40: ["'", 'Quote', 222], 41: ['`', 'Backquote', 192],
    43: ['\\', 'Backslash', 220], 51: [',', 'Comma', 188],
    52: ['.', 'Period', 190], 53: ['/', 'Slash', 191],
    42: ['Shift', 'ShiftLeft', 16], 54: ['Shift', 'ShiftRight', 16],
    29: ['Control', 'ControlLeft', 17],
    97: ['Control', 'ControlRight', 17],
    56: ['Alt', 'AltLeft', 18], 100: ['Alt', 'AltRight', 18],
    58: ['CapsLock', 'CapsLock', 20],
    103: ['ArrowUp', 'ArrowUp', 38], 108: ['ArrowDown', 'ArrowDown', 40],
    105: ['ArrowLeft', 'ArrowLeft', 37],
    106: ['ArrowRight', 'ArrowRight', 39],
    102: ['Home', 'Home', 36], 107: ['End', 'End', 35],
    104: ['PageUp', 'PageUp', 33], 109: ['PageDown', 'PageDown', 34],
    110: ['Insert', 'Insert', 45], 111: ['Delete', 'Delete', 46]
  }
  const digits = '1234567890'
  for (let i = 0; i < digits.length; i++) {
    table[2 + i] = [digits[i], `Digit${digits[i]}`,
      digits[i] === '0' ? 48 : 48 + i + 1]
  }
  const rows = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm']
  const starts = [16, 30, 44]
  rows.forEach((row, r) => [...row].forEach((ch, i) => {
    table[starts[r] + i] = [ch, `Key${ch.toUpperCase()}`,
      ch.toUpperCase().charCodeAt(0)]
  }))
  for (let i = 1; i <= 12; i++) {
    table[i <= 10 ? 58 + i : 76 + i] = [`F${i}`, `F${i}`, 111 + i]
  }
  return table
})()

// コンポジタ側リサイズ（最大化/復元/明示 API）を Java ウィンドウへ
// 伝える。x11.wasm backend の configureWindowManager が
// _X11WasmManagerConfigureWindow 経由で ConfigureNotify を配送する。
// mask: CW_X=1 CW_Y=2 CW_WIDTH=4 CW_HEIGHT=8
export function resizeJavaWindow(win, width, height) {
  const backend = window.__javaGui?.module?.x11WasmBackend
  const xid = Number(win?.getAttribute?.('data-x11-wasm-xid'))
  if (backend?.configureWindowManager == null || !xid) return 0
  return backend.configureWindowManager(xid, 0, 0,
    Math.round(width), Math.round(height), 4 | 8)
}

export function enableJavaCopyMode({ root, compositor, log }) {
  const state = window.__javaGui
  if (state == null || state.copyMode) return
  state.copyMode = true
  root.style.opacity = '0'
  root.style.pointerEvents = 'none'
  // index.html の CSS が window canvas に pointer-events:auto を
  // 付けるため、copy mode では全 canvas/textarea の入力を切る
  // （切らないと不可視 overlay がコンポジタへのクリックを吸う）
  const surfaces = new Map() // ウィンドウ div -> {surface, canvas}
  const tmp = document.createElement('canvas')
  const dispatchMouse = (canvas, type, localX, localY, button = 0,
    win = null) => {
    const rect = canvas.getBoundingClientRect()
    const init = {
      bubbles: true, cancelable: true, button,
      buttons: type.endsWith('down') ? 1 : 0,
      clientX: rect.left + localX, clientY: rect.top + localY
    }
    // x11.wasm の入力リスナは root 側で受ける（実測: 内容層 canvas
    // 宛で発火、ウィンドウ div 宛は無反応）
    const target = canvas
    target.dispatchEvent(new PointerEvent(
      type.replace('mouse', 'pointer'), { ...init, pointerId: 1 }))
    target.dispatchEvent(new MouseEvent(type, init))
  }
  const sync = () => {
    for (const el of root.querySelectorAll('canvas, textarea')) {
      el.style.pointerEvents = 'none'
    }
    // x11.wasm の DOM 構造（実測）: root 直下に root window canvas と
    // 入力 textarea、ウィンドウごとに div があり、その中に複数 canvas
    // （背景層＋内容層）が重なる。表示中 div の最後の canvas だけを
    // ウィンドウ内容として取り込む。
    const byParent = new Map()
    for (const canvas of root.querySelectorAll('canvas')) {
      // ウィンドウ div（root の直下子）まで遡ってグループ化する。
      // canvas の直接の親は層ごとに別 div のため
      let win = canvas.parentElement
      if (win == null || win === root) continue
      while (win.parentElement !== root) win = win.parentElement
      if (getComputedStyle(win).display === 'none') continue
      byParent.set(win, canvas)
    }
    for (const [win, entry] of surfaces) {
      if (!byParent.has(win)) {
        compositor.removeSurface(entry.surface)
        surfaces.delete(win)
      }
    }
    let index = 0
    let changed = false
    for (const [win, canvas] of byParent) {
      index++
      if (canvas.width === 0 || canvas.height === 0) continue
      let entry = surfaces.get(win)
      const rootRect = root.getBoundingClientRect()
      const rect = canvas.getBoundingClientRect()
      const javaX = Math.round(rect.left - rootRect.left)
      const javaY = Math.round(rect.top - rootRect.top)
      if (entry == null) {
        const surface = compositor.createInternalSurface()
        entry = { surface, canvas, win, prevPixels: null,
          javaX, javaY, placed: false }
        surface.inputHandler = {
          motion: (x, y) =>
            dispatchMouse(entry.canvas, 'mousemove', x, y, 0, entry.win),
          button: (button, pressed, x, y) => dispatchMouse(
            entry.canvas, pressed ? 'mousedown' : 'mouseup', x, y,
            button === 0x111 ? 1 : button === 0x112 ? 2 : 0, entry.win),
          key: (evdev, pressed, modifiers) => {
            const target = root.querySelector('textarea')
            if (target == null) return
            // 実クリックでは display canvas へ DOM フォーカスが移り、
            // Java 側 textarea が blur して input context が外れる
            // （単一 Swing ウィンドウでキーが届かない原因、2026-12-16
            // 実測）。コンポジタのキーボードフォーカスがこの surface
            // にある間は、キー配送前に Java 入力要素へ戻す。
            if (document.activeElement !== target) {
              target.focus({ preventScroll: true })
            }
            const [key, code, keyCode] = EVDEV_TO_KEY[evdev] ??
              ['Unidentified', '', 0]
            const init = {
              bubbles: true, cancelable: true, key, code, keyCode,
              which: keyCode, charCode: pressed && key.length === 1
                ? key.charCodeAt(0) : 0,
              shiftKey: (modifiers & 1) !== 0,
              ctrlKey: (modifiers & 4) !== 0,
              altKey: (modifiers & 8) !== 0
            }
            target.dispatchEvent(new KeyboardEvent(
              pressed ? 'keydown' : 'keyup', init))
            if (pressed && key.length === 1 &&
                !init.ctrlKey && !init.altKey) {
              const backend = window.__javaGui.module?.x11WasmBackend
              // entry.win の xid は FocusProxy ウィンドウのもので、
              // flushInputText 宛先にすると単一 Swing ウィンドウでは
              // キーが届かない（2026-12-16 実測）。実フレームである
              // backend.focusedWindow（無ければ inputContextWindow）へ
              // 配送する。
              const xid = backend?.focusedWindow?.xid ??
                backend?.focusedWindow ??
                backend?.inputContextWindow?.xid ??
                backend?.inputContextWindow ??
                Number(win.getAttribute('data-x11-wasm-xid'))
              if (backend?.flushInputText) {
                backend.flushInputText(key, xid)
              } else {
                target.value += key
                target.dispatchEvent(new InputEvent('input', {
                  bubbles: true, inputType: 'insertText', data: key
                }))
              }
            }
          }
        }
        surface.onCloseRequest = () => {
          const xid = Number(win.getAttribute('data-x11-wasm-xid'))
          const backend = window.__javaGui.module?.x11WasmBackend
          const result = backend?.requestWindowClose?.(xid)
          log(`java copy: close request xid=${xid} result=${result}`)
        }
        // コンポジタのドラッグリサイズを Java ウィンドウへ伝える。
        // 実寸法の適用は sync 側（canvas 追従と競合しないよう
        // pendingResize 経由で1箇所に寄せる）。
        surface.onResizeRequest = (width, height, dragging) => {
          entry.pendingResize = { width, height, dragging }
          state.copySync?.()
        }
        surfaces.set(win, entry)
        changed = true
        log(`java copy: surface for canvas ${canvas.width}x${canvas.height}`)
      }
      entry.canvas = canvas
      const surface = entry.surface
      const title = win.getAttribute('data-x11-wasm-icon-name') ||
        win.getAttribute('data-x11-wasm-title')
      if (title) surface.title = title
      else if (!surface.title) surface.title = `Java window ${index}`
      // 位置は初回だけ Java 側位置へ置き、以後はコンポジタ側の
      // 移動を保持する。Java 側ウィンドウ自体が動いた場合は差分を反映。
      if (!entry.placed) {
        surface.x = javaX
        surface.y = javaY + (compositor.decorations ? 24 : 0)
        entry.placed = true
      } else if (javaX !== entry.javaX || javaY !== entry.javaY) {
        surface.x += javaX - entry.javaX
        surface.y += javaY - entry.javaY
        changed = true
      }
      entry.javaX = javaX
      entry.javaY = javaY
      // 最大化/全画面: コンポジタが決めた寸法を Java 側へ伝える。
      // 内部 surface はドラッグリサイズ対象外のため、明示リサイズは
      // resizeJavaWindow() API 経由でも同じ経路を使う。
      const titleH = compositor.decorations ? 24 : 0
      let wantW = null
      let wantH = null
      if (surface.fullscreen) {
        wantW = compositor.width
        wantH = compositor.height
      } else if (surface.maximized) {
        wantW = compositor.width
        wantH = compositor.height - titleH
      } else if (entry.wasMaximized &&
          entry.restoreW != null) {
        wantW = entry.restoreW
        wantH = entry.restoreH
      } else if (entry.pendingResize != null) {
        wantW = entry.pendingResize.width
        wantH = entry.pendingResize.height
        if (!entry.pendingResize.dragging &&
            canvas.width === wantW && canvas.height === wantH) {
          entry.pendingResize = null
        }
      }
      if (wantW != null &&
          canvas.width === wantW && canvas.height === wantH) {
        entry.lastResizeSent = null
      }
      if (wantW != null &&
          (canvas.width !== wantW || canvas.height !== wantH)) {
        if (!surface.maximized && !surface.fullscreen) {
          entry.restoreW = null
          entry.restoreH = null
        } else if (entry.restoreW == null) {
          entry.restoreW = canvas.width
          entry.restoreH = canvas.height
        }
        // ドラッグ中は sync が高頻度に回るため、同じ寸法の再送は省く
        const sentKey = `${wantW}x${wantH}`
        if (entry.lastResizeSent !== sentKey) {
          entry.lastResizeSent = sentKey
          const r = resizeJavaWindow(win, wantW, wantH)
          log(`java copy: resize -> ${wantW}x${wantH} result=${r}`)
        }
        changed = true
      }
      entry.wasMaximized = surface.maximized || surface.fullscreen
      if (surface.width !== canvas.width ||
          surface.height !== canvas.height) changed = true
      surface.width = canvas.width
      surface.height = canvas.height
      surface.mapped = true
      tmp.width = canvas.width
      tmp.height = canvas.height
      const tctx = tmp.getContext('2d', { willReadFrequently: true })
      tctx.drawImage(canvas, 0, 0)
      const pixels =
        tctx.getImageData(0, 0, canvas.width, canvas.height).data
      // 差分検出: 前回と同一なら present を起こさない
      let same = entry.prevPixels != null &&
        entry.prevPixels.length === pixels.length
      if (same) {
        const prev = entry.prevPixels
        for (let i = 0; i < pixels.length; i++) {
          if (pixels[i] !== prev[i]) { same = false; break }
        }
      }
      if (!same) {
        surface.pixels = pixels
        surface.damageRects = null
        entry.prevPixels = pixels
        changed = true
      }
    }
    if (changed) compositor.requestPresent()
    return changed
  }
  state.copyStats = { syncs: 0, presents: 0, diffSkips: 0 }
  const origSync = sync
  const countedSync = () => {
    state.copyStats.syncs++
    const changed = origSync()
    if (changed) state.copyStats.presents++
    else state.copyStats.diffSkips++
    return changed
  }
  let delay = 33
  const tick = () => {
    if (!state.copyMode) return
    const changed = countedSync()
    delay = changed ? 33 : Math.min(delay * 2, 500)
    state.copyTimer = setTimeout(tick, delay)
    state.copyDelay = delay
  }
  state.copySync = sync
  sync()
  state.copyTimer = setTimeout(tick, delay)
  log('java copy mode: on (adaptive poll 33-500ms, diff detect)')
}

export function disableJavaCopyMode({ root, compositor, log }) {
  const state = window.__javaGui
  if (state == null || !state.copyMode) return
  state.copyMode = false
  clearTimeout(state.copyTimer)
  for (const surface of compositor.surfaces.filter(
    (s) => s.onCloseRequest != null && s.client == null)) {
    compositor.removeSurface(surface)
  }
  root.style.opacity = ''
  root.style.pointerEvents = ''
  for (const el of root.querySelectorAll('canvas, textarea')) {
    el.style.pointerEvents = ''
  }
  log('java copy mode: off')
}
}

/**
 * Java GUI を Worker で起動する（本採用経路）。
 * Worker 内 XWayland バックエンドが X プロトコルを MessagePort で
 * main thread のシムへ中継するため、ページ実行と違い kill
 * （Worker terminate）で強制終了できる。任意の .java ファイルを
 * 共有 VFS 上のパスで指定できる（args）。
 */
export async function startJavaGuiWorker({ manager, compositor, log,
  args, code, className, scriptUrl, cwd }) {
  const { attachJavaDisplayPort } = await import(
    '../display/java-xwayland-backend.js')
  const t0 = performance.now()
  const stamp = (label) =>
    log(`java gui worker [${((performance.now() - t0) / 1000).toFixed(1)}s] ${label}`)
  const lines = []
  const channel = new MessageChannel()
  const attached = attachJavaDisplayPort(channel.port1, compositor)
  const state = {
    lines, ready: false, exited: false, exitCode: null,
    attached, handle: null,
    kill: () => state.handle?.kill()
  }
  window.__javaGuiWorker = state
  const onLine = (t) => {
    const line = String(t).trimEnd()
    if (!line) return
    lines.push(line)
    stamp(line)
    if (line.includes('GUI READY')) state.ready = true
  }
  const handle = await manager.spawn({
    runtime: 'java',
    code, argv: args ?? [], cwd: cwd ?? '/home/user/workspace',
    display: { port: channel.port2 },
    options: {
      javaScriptUrl: scriptUrl ??
        new URL(BASE + 'openjdk21.js', location.href).href,
      displayWidth: compositor.width,
      displayHeight: compositor.height,
      className
    },
    onStdout: onLine,
    onStderr: (t) => onLine('[stderr] ' + String(t).trimEnd())
  })
  state.handle = handle
  handle.exit.then(({ code }) => {
    state.exited = true
    state.exitCode = code
    attached.close()
    stamp('EXIT ' + code)
  })
  stamp('spawned pid=' + handle.pid)
  return state

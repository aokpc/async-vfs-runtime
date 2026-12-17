// Linux ELF (blink / @specy/x86) Worker。
// モジュール取得先は options.elfModuleUrl（既定 CDN）。
// displayPort が渡された場合は、ゲスト AF_UNIX 接続を
// Wayland / X11 の表示チャネルとしてホスト側コンポジタへ中継する。
import { runElf } from '../runtimes/elf.js'
import { onInit } from './guest.js'

function relayUnixSocket(displayPort, protocol, getEmulator) {
  return ({ endpoint }) => {
    const channel = new MessageChannel()
    const port = channel.port1
    const memfds = new Set()
    let closed = false
    const snapshots = () => [...memfds].flatMap((fd) => {
      const view = getEmulator()?.memfdView?.(fd)
      return view == null ? [] : [{ handle: fd, bytes: view.slice() }]
    })
    const postData = (bytes) => {
      if (closed) return
      const buffers = snapshots()
      port.postMessage(
        { type: 'data', bytes: bytes.slice(), buffers },
        buffers.map(({ bytes: buffer }) => buffer.buffer))
    }
    endpoint.onAncillary((fds) => {
      for (const fd of fds) memfds.add(fd)
      // create_pool のデータ到着前に pool 実体を登録できるよう送る。
      // 実データは後続 data でも最新スナップショットを再送する。
      const buffers = snapshots()
      if (buffers.length && !closed) {
        port.postMessage({ type: 'buffers', buffers },
          buffers.map(({ bytes }) => bytes.buffer))
      }
    })
    endpoint.onData(postData)
    endpoint.onClose(() => {
      if (closed) return
      closed = true
      port.postMessage({ type: 'close' })
      port.close()
    })
    port.addEventListener('message', (event) => {
      const msg = event.data
      if (msg.type === 'data') endpoint.send(msg.bytes)
      else if (msg.type === 'close' && !closed) {
        closed = true
        endpoint.close()
        port.close()
      }
    })
    port.start()
    displayPort.postMessage(
      { type: 'unix-connect', protocol, port: channel.port2 },
      [channel.port2])
  }
}

onInit(async (guest) => {
  const url = guest.options.elfModuleUrl ??
    'https://cdn.jsdelivr.net/npm/@specy/x86/dist/index.mjs'
  let emulator = null
  const unixSocketHosts = guest.displayPort == null ? null : [
    {
      path: '/run/user/1000/wayland-0',
      onConnect: relayUnixSocket(
        guest.displayPort, 'wayland', () => emulator)
    },
    {
      path: '/tmp/.X11-unix/X0',
      onConnect: relayUnixSocket(guest.displayPort, 'x11', () => emulator)
    }
  ]
  const { code } = await runElf({
    loadModule: () => import(url),
    elfBytes: guest.elfBytes,
    args: guest.argv,
    env: guest.env,
    fsSync: guest.fsSync,
    cwd: guest.cwd,
    stdin: guest.stdin,
    stdout: guest.stdout,
    stderr: guest.stderr,
    spawnClient: guest.spawnClient,
    netClient: guest.netClient,
    unixSocketHosts,
    onEmulator: (value) => { emulator = value }
  })
  return code
})

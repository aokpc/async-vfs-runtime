// デモ: VFS デーモンを起動し、Node プロセスを2つ同時実行して
// 同一ファイルへ append する。結果は非同期クライアントで読み戻す。
import { AsyncFsClient } from '../vfs/clients.js'
import { ProcessManager } from '../process/manager.js'
import { runVerify } from './verify.js'
import { runWaylandDemo } from './wayland-demo.js'
import {
  startJavaGui, enableJavaCopyMode, disableJavaCopyMode
} from './java-gui.js'

const logEl = document.getElementById('log')
const log = (text) => { logEl.textContent += text + '\n' }
document.getElementById('coi').textContent = String(crossOriginIsolated)

const daemonWorker = new Worker(
  new URL('../workers/vfs-daemon.worker.js', import.meta.url),
  { type: 'module' })
await new Promise((resolve) => {
  daemonWorker.addEventListener('message', (e) => {
    if (e.data.type === 'ready') resolve()
  })
})
log('VFS daemon ready')

// メインスレッド用の非同期クライアント
const channel = new MessageChannel()
daemonWorker.postMessage({ type: 'attach', port: channel.port2 }, [channel.port2])
const fs = new AsyncFsClient(channel.port1, '/home/user/workspace')

const manager = new ProcessManager({
  daemonPort: daemonWorker,
  workerUrls: {
    node: new URL('../workers/node.worker.js', import.meta.url),
    wasi: new URL('../workers/wasi.worker.js', import.meta.url),
    python: new URL('../workers/python.worker.js', import.meta.url),
    elf: new URL('../workers/elf.worker.js', import.meta.url),
    clang: new URL('../workers/clang.worker.js', import.meta.url)
  }
})

document.getElementById('run-node').addEventListener('click', async () => {
  const code = (id) => `
    const fs = require('fs')
    for (let i = 0; i < 50; i++) {
      fs.appendFileSync('shared.log', 'proc${id}:' + i + '\\n')
    }
    const lines = fs.readFileSync('shared.log', 'utf8').trim().split('\\n')
    console.log('proc${id} sees ' + lines.length + ' lines')
  `
  const procs = await Promise.all([0, 1].map((id) =>
    manager.spawn({
      runtime: 'node', code: code(id), cwd: '/home/user/workspace',
      onStdout: (t) => log(t.trimEnd()),
      onStderr: (t) => log('[stderr] ' + t.trimEnd())
    })))
  const results = await Promise.all(procs.map((p) => p.exit))
  log(`exit codes: ${results.map((r) => r.code).join(', ')}`)
  const text = new TextDecoder().decode(await fs.readFile('shared.log'))
  log(`shared.log: ${text.trim().split('\n').length} lines total`)
})

document.getElementById('list').addEventListener('click', async () => {
  const entries = await fs.readdir('/home/user/workspace')
  log(entries.map((e) => `${e.kind} ${e.name}`).join('\n') || '(empty)')
})

const verifyCtx = { fs, manager, log, daemonWorker }
for (const [id, which] of [
  ['verify-python', ['python']],
  ['verify-clang', ['clang']],
  ['verify-elf', ['elf']],
  ['verify-all', ['python', 'clang', 'elf']]
]) {
  document.getElementById(id).addEventListener('click', () =>
    runVerify(verifyCtx, which))
}
const autoVerify = new URLSearchParams(location.search).get('verify')
if (autoVerify != null) {
  runVerify(verifyCtx, autoVerify.split(',').filter(Boolean))
}

const startWayland = () =>
  runWaylandDemo(document.getElementById('display'), log)
document.getElementById('wayland-demo').addEventListener('click', startWayland)
if (new URLSearchParams(location.search).has('wayland')) startWayland()

const x11Root = document.getElementById('x11-wasm-root')
const startJava = () => startJavaGui({ root: x11Root, log })
document.getElementById('java-gui').addEventListener('click', startJava)
document.getElementById('java-copy').addEventListener('click', () => {
  const compositor = window.__wayland?.compositor
  if (compositor == null) { log('java copy: 先に Wayland デモを起動'); return }
  if (window.__javaGui?.copyMode) {
    disableJavaCopyMode({ root: x11Root, compositor, log })
  } else {
    enableJavaCopyMode({ root: x11Root, compositor, log })
  }
})
if (new URLSearchParams(location.search).has('java')) startJava()

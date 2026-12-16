// 最小shell: async-vfs-runtimeの実行基盤（VFSデーモン＋ProcessManager）へ
// 接続し、ブラウザ上でコマンド実行できるターミナルUI。
// code-static（browser-ide）のshell/ターミナルUIを参考にした最小構成
// （xterm等は使わず、pre＋入力行のみ）。
import { AsyncFsClient } from '../vfs/clients.js'
import { ProcessManager } from '../process/manager.js'

const termEl = document.getElementById('term')
const inputEl = document.getElementById('input')
const promptEl = document.getElementById('prompt')

const HOME = '/home/user/workspace'
let cwd = HOME
let fs = null
let manager = null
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
構文:     ; で複数コマンド、> >> で出力リダイレクト、Ctrl+C で中断
ファイルはOPFS（不可時はIndexedDB）へ永続化されます。`

async function runProcess(runtime, code, filename, argv, redirect) {
  let captured = ''
  const onStdout = (t) => {
    if (redirect) captured += t
    else printRaw(t)
  }
  const handle = await manager.spawn({
    runtime, code, filename, argv, cwd,
    onStdout,
    onStderr: (t) => printRaw(t)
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

inputEl.addEventListener('keydown', async (e) => {
  if (e.key === 'c' && e.ctrlKey && running) {
    e.preventDefault()
    print('^C')
    running.kill()
    return
  }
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
document.body.addEventListener('click', () => inputEl.focus())

async function boot() {
  print('async-vfs-runtime shell')
  if (!window.crossOriginIsolated) {
    print('cross-origin isolation が有効化されていません。')
    print('SharedArrayBuffer が必要なため、この環境では実行できません。')
    print('（Service WorkerによるCOOP/COEP付与後、自動で再読み込みされます）')
    return
  }
  const daemonWorker = new Worker(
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
      clang: new URL('../workers/clang.worker.js', import.meta.url)
    }
  })
  print(`VFS daemon ready (backend: ${ready.backend ?? 'unknown'})`)
  print('help でコマンド一覧。例: node -e "console.log(1+2)"')
  updatePrompt()
  inputEl.disabled = false
  inputEl.focus()
  window.__shellReady = true
}

updatePrompt()
boot().catch((e) => print('boot error: ' + (e.stack ?? e)))

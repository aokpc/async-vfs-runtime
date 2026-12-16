// 対話 stdin（SAB リングバッファ）とパイプライン同時実行のテスト。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import {
  createStdinChannel, StdinReader, StdinWriter
} from '../src/vfs/protocol.js'
import { ProcessManager } from '../src/process/manager.js'
import { AsyncVFS } from '../src/vfs/core.js'
import { MemoryBackend } from '../src/vfs/backend-memory.js'
import { VfsDaemon } from '../src/vfs/daemon.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(cond, timeoutMs = 30000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout')
    await sleep(20)
  }
}

test('stdin ring: 部分書き込み・ラップ・EOF・readerClosed', () => {
  const sab = createStdinChannel(8)
  const writer = new StdinWriter(sab)
  const reader = new StdinReader(sab)
  assert.equal(writer.write(enc.encode('abcdefghij')), 8) // 容量まで
  assert.equal(writer.write(enc.encode('x')), 0) // 満杯
  assert.equal(dec.decode(reader.readAvailable(3)), 'abc')
  assert.equal(writer.write(enc.encode('ij')), 2) // ラップして書ける
  assert.equal(dec.decode(reader.readAvailable(100)), 'defghij')
  assert.equal(reader.eof, false)
  writer.close()
  assert.equal(reader.eof, true)
  assert.equal(writer.write(enc.encode('x')), 0)
  reader.close()
  assert.equal(writer.readerClosed, true)
})

test('stdin ring: ゲストのブロッキング read は書き込みを待つ', async () => {
  const sab = createStdinChannel(64)
  const writer = new StdinWriter(sab)
  const worker = new Worker(`
    import { parentPort, workerData } from 'node:worker_threads'
    import { StdinReader } from 'file:///home/hatch/workspace/async-vfs-runtime/src/vfs/protocol.js'
    {
      const run = () => {
        const reader = new StdinReader(workerData.sab)
        const first = reader.read(64)
        parentPort.postMessage({ first: new TextDecoder().decode(first) })
        const rest = []
        for (;;) {
          const chunk = reader.read(64)
          if (chunk.length === 0) break
          rest.push(new TextDecoder().decode(chunk))
        }
        parentPort.postMessage({ rest: rest.join(''), eof: reader.eof })
      }
      run()
    }
  `, { eval: true, type: 'module', workerData: { sab } })
  const messages = []
  worker.on('message', (m) => messages.push(m))
  worker.on('error', (e) => messages.push({ error: String(e) }))
  try {
    await sleep(300)
    assert.equal(messages.length, 0) // まだブロック中
    writer.write(enc.encode('hello'))
    await waitUntil(() => messages.length >= 1)
    assert.deepEqual(messages[0], { first: 'hello' })
    writer.write(enc.encode(' world'))
    writer.close()
    await waitUntil(() => messages.length >= 2)
    assert.deepEqual(messages[1], { rest: ' world', eof: true })
  } finally {
    await worker.terminate()
  }
})

// --- ProcessManager + 実 Node Worker（worker_threads シム） ---

async function makeManager() {
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const root = vfs.createSession()
  await vfs.mkdir(root, '/home')
  await vfs.mkdir(root, '/home/user')
  await vfs.mkdir(root, '/tmp')
  await vfs.mkdir(root, '/mnt')
  const daemon = new VfsDaemon(vfs)
  const detach = new Map()
  const daemonPort = {
    postMessage(msg) {
      if (msg.type === 'attach') {
        detach.set(msg.sab, [
          daemon.attachSyncChannel(msg.sab),
          daemon.attachPort(msg.port)
        ])
      } else if (msg.type === 'detach') {
        for (const fn of detach.get(msg.sab) ?? []) fn()
        detach.delete(msg.sab)
      }
    }
  }
  const manager = new ProcessManager({
    daemonPort,
    workerUrls: { node: 'node.worker.js', wasi: 'wasi.worker.js' },
    warmPool: {},
    workerFactory: (url) => {
      const worker = new Worker(`
        import { parentPort } from 'node:worker_threads'
        globalThis.self = {
          addEventListener: (type, fn) =>
            parentPort.on('message', (data) => fn({ data })),
          postMessage: (msg) => parentPort.postMessage(msg)
        }
        await import('file:///home/hatch/workspace/async-vfs-runtime/src/workers/${url}')
      `, { eval: true, type: 'module' })
      // ProcessManager はブラウザ Worker 形（addEventListener/postMessage）を期待
      return {
        addEventListener: (type, fn) => {
          if (type === 'message') worker.on('message', (data) => fn({ data }))
          else if (type === 'error') worker.on('error', fn)
        },
        removeEventListener: () => {},
        postMessage: (msg, transfer) => worker.postMessage(msg, transfer),
        terminate: () => worker.terminate()
      }
    }
  })
  return manager
}

test('対話 stdin: Node が書かれるまで待ち、EOF で終わる', async () => {
  const manager = await makeManager()
  let out = ''
  const proc = await manager.spawn({
    runtime: 'node',
    cwd: '/home/user',
    stdinPipe: true,
    code: `
      const fs = require('fs')
      const data = fs.readFileSync(0, 'utf8')
      console.log('got:' + data)
    `,
    onStdout: (d) => { out += d },
    onStderr: (d) => { out += '[stderr]' + d }
  })
  await sleep(500)
  assert.equal(out, '') // EOF 前はブロック
  proc.writeStdin('interactive')
  await sleep(200)
  assert.equal(out, '')
  proc.closeStdin()
  const result = await proc.exit
  assert.equal(out, 'got:interactive\n')
  assert.equal(result.code, 0)
})

test('pipeline: 2段同時実行、リング容量超でもデッドロックしない', async () => {
  const manager = await makeManager()
  let out = ''
  const pipe = await manager.pipeline([
    {
      runtime: 'node', cwd: '/home/user',
      code: `
        for (let i = 0; i < 5000; i++) console.log('line-' + i + '-xxxxxxxxxx')
      `
    },
    {
      runtime: 'node', cwd: '/home/user',
      code: `
        const fs = require('fs')
        const data = fs.readFileSync(0, 'utf8')
        console.log('bytes=' + data.length)
        console.log('last=' + data.trim().split('\\n').pop())
      `,
      onStdout: (d) => { out += d }
    }
  ])
  const result = await pipe.exit
  assert.deepEqual(result.codes, [0, 0])
  assert.equal(result.code, 0)
  const expected = Array.from({ length: 5000 },
    (_, i) => `line-${i}-xxxxxxxxxx`).join('\n') + '\n'
  assert.ok(out.includes(`bytes=${expected.length}`), out)
  assert.ok(out.includes('last=line-4999-xxxxxxxxxx'), out)
})

test('pipeline: pipefail と最終段コード', async () => {
  const manager = await makeManager()
  const specs = [
    { runtime: 'node', cwd: '/home/user', code: 'process.exit(3)' },
    {
      runtime: 'node', cwd: '/home/user',
      code: "require('fs').readFileSync(0); console.log('done')"
    }
  ]
  const plain = await manager.pipeline(specs)
  assert.equal((await plain.exit).code, 0)
  const pipefail = await manager.pipeline(specs, { pipefail: true })
  const result = await pipefail.exit
  assert.equal(result.code, 3)
  assert.deepEqual(result.codes, [3, 0])
})

test('pipeline: 下流早期終了で上流が kill される（SIGPIPE 相当）', async () => {
  const manager = await makeManager()
  const pipe = await manager.pipeline([
    {
      runtime: 'node', cwd: '/home/user',
      code: `
        for (let i = 0; i < 200; i++) {
          process.stdout.write('x'.repeat(8192))
          await new Promise((r) => setTimeout(r, 5))
        }
        console.log('producer-finished')
      `
    },
    {
      runtime: 'node', cwd: '/home/user',
      code: `
        const buf = new Uint8Array(16)
        require('fs').readSync(0, buf, 0, 16)
        console.log('consumer-done')
      `
    }
  ])
  const result = await pipe.exit
  assert.equal(result.codes[1], 0)
  assert.equal(result.codes[0], 137) // kill された
})

test('jobs: list / wait / kill', async () => {
  const manager = await makeManager()
  const proc = await manager.spawn({
    runtime: 'node', cwd: '/home/user',
    code: 'await new Promise((r) => setTimeout(r, 5000))'
  })
  assert.ok(manager.list().some(
    (j) => j.pid === proc.pid && j.state === 'running'))
  assert.equal(manager.kill(proc.pid), true)
  const result = await manager.wait(proc.pid)
  assert.equal(result.code, 137)
  assert.equal(manager.list().some((j) => j.pid === proc.pid), false)
  assert.equal(await manager.wait(99999), null)
})

// --- 実 WASI wasm の対話 stdin ---

test('WASI fd_read: 実 wasm が対話 stdin を読む', async (t) => {
  let clangAvailable = true
  try { execFileSync('clang', ['--version']) } catch { clangAvailable = false }
  if (!clangAvailable) { t.skip('clang not available'); return }
  const dir = mkdtempSync(join(tmpdir(), 'avfs-stdin-'))
  writeFileSync(join(dir, 'cat.c'), `
    typedef unsigned int u32;
    __attribute__((import_module("wasi_snapshot_preview1"), import_name("fd_read")))
    int fd_read(int fd, const void *iovs, int iovs_len, u32 *nread);
    __attribute__((import_module("wasi_snapshot_preview1"), import_name("fd_write")))
    int fd_write(int fd, const void *iovs, int iovs_len, u32 *nwritten);
    struct iovec { void *buf; u32 len; };
    static char buf[64];
    void _start(void) {
      for (;;) {
        u32 nread = 0, nwritten = 0;
        struct iovec in = { buf, sizeof(buf) };
        if (fd_read(0, &in, 1, &nread) != 0 || nread == 0) return;
        struct iovec out = { buf, nread };
        fd_write(1, &out, 1, &nwritten);
      }
    }
  `)
  execFileSync('clang', [
    '--target=wasm32', '-nostdlib', '-Wl,--no-entry', '-Wl,--export=_start',
    '-o', join(dir, 'cat.wasm'), join(dir, 'cat.c')
  ])
  const wasmBytes = readFileSync(join(dir, 'cat.wasm'))
  const manager = await makeManager()
  let out = ''
  const proc = await manager.spawn({
    runtime: 'wasi', cwd: '/home/user', wasmBytes, stdinPipe: true,
    onStdout: (d) => { out += d },
    onStderr: (d) => { out += '[stderr]' + d }
  })
  await sleep(500)
  proc.writeStdin('ping\n')
  await waitUntil(() => out === 'ping\n')
  // EOF 前にエコーが返る＝対話的
  proc.writeStdin('pong\n')
  proc.closeStdin()
  const result = await proc.exit
  assert.equal(result.code, 0)
  assert.equal(out, 'ping\npong\n')
})

// --- バイナリ stdout と stdin バックプレッシャ（フェイク Worker） ---
// 実 worker は現状 stdout をテキスト化するため（docs 参照）、
// manager 層のバイナリ素通しはフェイク Worker が Uint8Array を
// postMessage する形で検証する。

class FakeWorker {
  constructor(onInit) {
    this.onInit = onInit
    this.listeners = new Map()
    this.init = null
    this.terminated = false
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(type, list.filter((f) => f !== fn))
  }
  emit(data) {
    for (const fn of this.listeners.get('message') ?? []) fn({ data })
  }
  postMessage(msg) {
    if (msg.type === 'init') {
      this.init = msg
      this.onInit?.(this, msg)
    }
  }
  terminate() { this.terminated = true }
}

function makeFakeManager(behaviors) {
  const workers = {}
  const manager = new ProcessManager({
    daemonPort: { postMessage() {} },
    workerUrls: Object.fromEntries(
      Object.keys(behaviors).map((k) => [k, k])),
    warmPool: {},
    workerFactory: (url) => {
      const worker = new FakeWorker(behaviors[url])
      workers[url] = worker
      return worker
    }
  })
  return { manager, workers }
}

async function collectUntilEof(reader) {
  const chunks = []
  let total = 0
  for (;;) {
    const chunk = reader.readAvailable(64)
    if (chunk.length > 0) { chunks.push(chunk); total += chunk.length }
    if (reader.eof && reader.available === 0) break
    if (chunk.length === 0) await sleep(5)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length }
  return out
}

test('binary stdout: onStdoutBytes は全出力をバイト列で受ける', async () => {
  const received = []
  let textCalls = 0
  const { manager } = makeFakeManager({
    fake: (worker) => {
      worker.emit({ type: 'stdout', data: 'hé' })
      worker.emit({ type: 'stdout', data: new Uint8Array([0, 255, 128]) })
      worker.emit({ type: 'stdout', data: new Uint8Array([1, 2]).buffer })
      worker.emit({ type: 'exit', code: 0 })
    }
  })
  const proc = await manager.spawn({
    runtime: 'fake',
    onStdout: () => { textCalls++ },
    onStdoutBytes: (d) => received.push(d)
  })
  await proc.exit
  assert.equal(textCalls, 0)
  assert.deepEqual(received, [
    enc.encode('hé'), new Uint8Array([0, 255, 128]), new Uint8Array([1, 2])
  ])
})

test('binary stdout: onStdout はテキスト互換・バイナリ素通し', async () => {
  const received = []
  const { manager } = makeFakeManager({
    fake: (worker) => {
      worker.emit({ type: 'stdout', data: 'text\n' })
      // byteOffset 付き view は範囲だけが渡る
      const padded = new Uint8Array([9, 9, 0, 255, 9])
      worker.emit({ type: 'stdout', data: padded.subarray(2, 4) })
      worker.emit({ type: 'exit', code: 0 })
    }
  })
  const proc = await manager.spawn({
    runtime: 'fake', onStdout: (d) => received.push(d)
  })
  await proc.exit
  assert.equal(received[0], 'text\n')
  assert.ok(received[1] instanceof Uint8Array)
  assert.deepEqual(received[1], new Uint8Array([0, 255]))
})

test('pipeline: バイナリ全バイト値が文字列化されず往復する', async () => {
  const allBytes = Uint8Array.from({ length: 256 }, (_, i) => i)
  const reversed = Uint8Array.from({ length: 256 }, (_, i) => 255 - i)
  const expected = new Uint8Array(256 * 3)
  expected.set(allBytes, 0)
  expected.set(reversed, 256)
  expected.set(allBytes, 512)
  const producerSeen = []
  let finalOut = null
  const { manager } = makeFakeManager({
    producer: (worker) => {
      worker.emit({ type: 'stdout', data: allBytes })
      const padded = new Uint8Array(260).fill(9)
      padded.set(reversed, 2)
      worker.emit({ type: 'stdout', data: padded.subarray(2, 258) })
      worker.emit({ type: 'stdout', data: allBytes.buffer.slice(0) })
      worker.emit({ type: 'exit', code: 0 })
    },
    consumer: async (worker, msg) => {
      const reader = new StdinReader(msg.stdinSab)
      const data = await collectUntilEof(reader)
      worker.emit({ type: 'stdout', data })
      worker.emit({ type: 'exit', code: 0 })
    }
  })
  const pipe = await manager.pipeline([
    { runtime: 'producer', onStdout: (d) => producerSeen.push(d) },
    {
      runtime: 'consumer', stdinCapacity: 64,
      onStdout: (d) => { finalOut = d }
    }
  ])
  const result = await pipe.exit
  assert.deepEqual(result.codes, [0, 0])
  assert.equal(producerSeen.length, 3)
  for (const chunk of producerSeen) {
    assert.ok(chunk instanceof Uint8Array)
  }
  assert.ok(finalOut instanceof Uint8Array)
  assert.deepEqual(finalOut, expected)
})

test('stdin backpressure: 上限で false、drain 通知、無損失', async () => {
  const drainInfos = []
  const { manager, workers } = makeFakeManager({ fake: () => {} })
  const proc = await manager.spawn({
    runtime: 'fake',
    stdinPipe: true,
    stdinCapacity: 8,
    stdinQueueLimitBytes: 16,
    onStdinDrain: (info) => drainInfos.push(info)
  })
  const reader = new StdinReader(workers.fake.init.stdinSab)
  const bytes = (from, n) =>
    Uint8Array.from({ length: n }, (_, i) => from + i)
  assert.equal(proc.writeStdin(bytes(0, 8)), true) // リングへ直行
  assert.equal(proc.stdinQueuedBytes, 0)
  assert.equal(proc.writeStdin(bytes(8, 16)), false) // キュー16=上限
  assert.equal(proc.stdinBackpressured, true)
  assert.equal(proc.stdinQueuedBytes, 16)
  // false でもデータは受け付ける（互換優先の高水位マーク）
  assert.equal(proc.writeStdin(bytes(24, 8)), false)
  assert.equal(proc.stdinQueuedBytes, 24)
  let waitResolved = null
  const waiting = proc.waitStdinDrain().then((v) => { waitResolved = v })
  const received = []
  while (received.length < 32) {
    const chunk = reader.readAvailable(8)
    for (const b of chunk) received.push(b)
    if (chunk.length === 0) await sleep(5)
  }
  await waiting
  assert.equal(waitResolved, true)
  assert.ok(drainInfos.length >= 1)
  assert.ok(drainInfos[0].queuedBytes < 16)
  assert.equal(proc.stdinBackpressured, false)
  assert.equal(proc.writeStdin(new Uint8Array([32])), true)
  proc.closeStdin()
  const rest = await collectUntilEof(reader)
  assert.deepEqual([...received, ...rest],
    Array.from({ length: 33 }, (_, i) => i))
  workers.fake.emit({ type: 'exit', code: 0 })
  await proc.exit
})

test('pipeline overflow: kill/drop/buffer で滞留が有界', async () => {
  async function run(mode) {
    let consumerReader = null
    let consumerWorker = null
    const { manager } = makeFakeManager({
      producer: (worker) => {
        for (let i = 0; i < 4; i++) {
          worker.emit({
            type: 'stdout', data: new Uint8Array(64).fill(i)
          })
        }
        if (mode !== 'kill') worker.emit({ type: 'exit', code: 0 })
      },
      consumer: (worker, msg) => {
        consumerWorker = worker
        consumerReader = new StdinReader(msg.stdinSab)
      }
    })
    const pipe = await manager.pipeline([
      { runtime: 'producer' },
      {
        runtime: 'consumer', stdinCapacity: 8, stdinQueueLimitBytes: 64
      }
    ], { stdinOverflow: mode })
    // 下流が読まない間も滞留は上限近傍に留まる（buffer は無制限が仕様）
    if (mode !== 'buffer') {
      assert.ok(pipe.links[0].pendingBytes <= 64,
        `${mode}: pending=${pipe.links[0].pendingBytes}`)
      assert.ok(pipe.stages[1].stdinQueuedBytes <= 128,
        `${mode}: queued=${pipe.stages[1].stdinQueuedBytes}`)
    }
    const received = await collectUntilEof(consumerReader)
    consumerWorker.emit({ type: 'exit', code: 0 })
    const result = await pipe.exit
    return { received, result, overflowed: pipe.links[0].overflowed }
  }
  const killed = await run('kill')
  assert.equal(killed.overflowed, true)
  assert.deepEqual(killed.result.codes, [137, 0]) // 上流 kill
  assert.deepEqual(killed.received, new Uint8Array(64).fill(0))

  const dropped = await run('drop')
  assert.equal(dropped.overflowed, true)
  assert.deepEqual(dropped.result.codes, [0, 0]) // 上流は継続
  assert.deepEqual(dropped.received, new Uint8Array(64).fill(0))

  const buffered = await run('buffer')
  assert.equal(buffered.overflowed, false)
  assert.deepEqual(buffered.result.codes, [0, 0])
  assert.equal(buffered.received.length, 256) // 無制限だが無損失
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(buffered.received.subarray(i * 64, (i + 1) * 64),
      new Uint8Array(64).fill(i))
  }
})

test('stdinQueueLimitBytes / stdinOverflow の不正値は弾く', async () => {
  const { manager } = makeFakeManager({ fake: () => {} })
  await assert.rejects(
    manager.spawn({ runtime: 'fake', stdinQueueLimitBytes: -1 }),
    RangeError)
  await assert.rejects(
    manager.pipeline([{ runtime: 'fake' }, { runtime: 'fake' }],
      { stdinOverflow: 'bogus' }),
    RangeError)
})

// clang 直接 WASI 実行の統合テスト。
// YoWASP 資産（llvm.core.wasm + sysroot）がローカルに無い環境では skip。
// 資産パスは環境変数 CLANG_WASM / CLANG_SYSROOT で上書き可能。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { AsyncVFS } from '../src/vfs/core.js'
import { VfsDaemon } from '../src/vfs/daemon.js'
import { MemoryBackend } from '../src/vfs/backend-memory.js'
import { createSyncChannel } from '../src/vfs/protocol.js'

const wasmPath = process.env.CLANG_WASM ??
  '/home/hatch/workspace/clang-wasm-min/node_modules/@yowasp/clang/gen/llvm.core.wasm'
const sysrootPath = process.env.CLANG_SYSROOT ??
  new URL('../forks/clang/probe/sysroot', import.meta.url).pathname
const available = existsSync(wasmPath) && existsSync(join(sysrootPath, 'include'))

test('compileWasi: 共有FS上のソースを -cc1→wasm-ld でコンパイル',
  { skip: available ? false : 'YoWASP 資産が無い' }, async () => {
    const wasmBytes = await readFile(wasmPath)
    const vfs = new AsyncVFS({ backend: new MemoryBackend() })
    await vfs.init()
    const root = vfs.createSession()
    const mkdirp = async (p) => {
      let cur = ''
      for (const part of p.split('/').filter(Boolean)) {
        cur += '/' + part
        try { await vfs.mkdir(root, cur) } catch (e) {
          if (e.code !== 'EEXIST') throw e
        }
      }
    }
    await mkdirp('/home/user')
    await mkdirp('/usr')
    await mkdirp('/tmp')
    const seed = async (localDir, vfsDir) => {
      for (const name of await readdir(localDir)) {
        const local = join(localDir, name)
        if ((await stat(local)).isDirectory()) {
          await mkdirp(`${vfsDir}/${name}`)
          await seed(local, `${vfsDir}/${name}`)
        } else {
          const h = await vfs.open(root, `${vfsDir}/${name}`,
            { write: true, create: true, truncate: true })
          await vfs.write(root, h, await readFile(local))
          await vfs.close(root, h)
        }
      }
    }
    await seed(sysrootPath, '/usr')
    const src = '#include <stdio.h>\nint main(void){ printf("hi\\n"); return 42; }\n'
    const h = await vfs.open(root, '/home/user/main.c',
      { write: true, create: true, truncate: true })
    await vfs.write(root, h, new TextEncoder().encode(src))
    await vfs.close(root, h)

    const daemon = new VfsDaemon(vfs)
    const sab = createSyncChannel()
    const detach = daemon.attachSyncChannel(sab)
    const guest = `
      const { workerData, parentPort } = await import('node:worker_threads')
      const { SyncFsClient } = await import(workerData.clientsUrl)
      const { compileWasi, runClangWasi } = await import(workerData.clangUrl)
      const fsSync = new SyncFsClient(workerData.sab, '/home/user')
      let err = ''
      const stderr = { write: (d) => { err += new TextDecoder().decode(d) } }
      const driver = await runClangWasi({
        wasmBytes: workerData.wasmBytes, fsSync, cwd: '/home/user', stderr,
        args: ['clang', '/home/user/main.c', '-o', '/home/user/driver.wasm']
      })
      const compiled = await compileWasi({
        wasmBytes: workerData.wasmBytes, fsSync, cwd: '/home/user', stderr,
        sources: ['/home/user/main.c'], output: '/home/user/main.wasm'
      })
      parentPort.postMessage({ driver, compiled, err })
    `
    const worker = new Worker(guest, {
      eval: true, type: 'module',
      workerData: {
        sab, wasmBytes,
        clientsUrl: new URL('../src/vfs/clients.js', import.meta.url).href,
        clangUrl: new URL('../src/runtimes/clang.js', import.meta.url).href
      }
    })
    const res = await new Promise((resolve, reject) => {
      worker.on('message', resolve)
      worker.on('error', reject)
      setTimeout(() => reject(new Error('timeout')), 120000)
    })
    await worker.terminate()
    await detach()

    // ドライバは子プロセス起動不可で失敗する（既知の制限）
    assert.notEqual(res.driver.code, 0)
    assert.match(res.err, /does not support spawning subprocesses/)
    // -cc1 → wasm-ld の2段階は成功し、出力が共有FSに書ける
    assert.deepEqual(res.compiled, { code: 0, stage: 'done' })
    const st = await vfs.stat(root, '/home/user/main.wasm')
    assert.ok(st.size > 1000, `main.wasm size ${st.size}`)
    const bytes = await vfs.readFile(root, '/home/user/main.wasm')
    assert.equal(bytes[0], 0x00)
    assert.equal(new TextDecoder().decode(bytes.subarray(1, 4)), 'asm')
  })

test('compile: ドライバ引数互換（C/C++/-shared/エラー系）',
  { skip: available ? false : 'YoWASP 資産が無い', timeout: 600000 }, async () => {
    const wasmBytes = await readFile(wasmPath)
    const vfs = new AsyncVFS({ backend: new MemoryBackend() })
    await vfs.init()
    const root = vfs.createSession()
    const mkdirp = async (p) => {
      let cur = ''
      for (const part of p.split('/').filter(Boolean)) {
        cur += '/' + part
        try { await vfs.mkdir(root, cur) } catch (e) {
          if (e.code !== 'EEXIST') throw e
        }
      }
    }
    await mkdirp('/home/user/inc')
    await mkdirp('/usr')
    await mkdirp('/tmp')
    const seed = async (localDir, vfsDir) => {
      for (const name of await readdir(localDir)) {
        const local = join(localDir, name)
        if ((await stat(local)).isDirectory()) {
          await mkdirp(`${vfsDir}/${name}`)
          await seed(local, `${vfsDir}/${name}`)
        } else {
          const h = await vfs.open(root, `${vfsDir}/${name}`,
            { write: true, create: true, truncate: true })
          await vfs.write(root, h, await readFile(local))
          await vfs.close(root, h)
        }
      }
    }
    await seed(sysrootPath, '/usr')
    const write = async (path, text) => {
      const h = await vfs.open(root, path,
        { write: true, create: true, truncate: true })
      await vfs.write(root, h, new TextEncoder().encode(text))
      await vfs.close(root, h)
    }
    await write('/home/user/inc/answer.h', '#pragma once\n#define ANSWER 42\n')
    await write('/home/user/main.c',
      '#include <stdio.h>\n#include "answer.h"\n' +
      'int main(void) { printf("%s %d\\n", GREETING, ANSWER); return 0; }\n')
    await write('/home/user/main.cpp',
      '#include <iostream>\n#include <string>\n#include <vector>\n' +
      'struct Base { virtual ~Base() = default;' +
      ' virtual const char* name() { return "base"; } };\n' +
      'struct Derived : Base {' +
      ' const char* name() override { return "derived"; } };\n' +
      'int main() { std::vector<std::string> v = {"a", "b"};' +
      ' Base* b = new Derived();' +
      ' std::cout << b->name() << " size=" << v.size()' +
      ' << " rtti=" << (dynamic_cast<Derived*>(b) != nullptr) << std::endl;' +
      ' delete b; return 7; }\n')
    await write('/home/user/foo.c',
      'int add(int a, int b) { return a + b; }\n' +
      'int answer(void) { return 42; }\n')

    const daemon = new VfsDaemon(vfs)
    const sab = createSyncChannel()
    const detach = daemon.attachSyncChannel(sab)
    const guest = `
      const { workerData, parentPort } = await import('node:worker_threads')
      const { SyncFsClient } = await import(workerData.clientsUrl)
      const { compile } = await import(workerData.clangUrl)
      const { createWasiImports, WasiExit } = await import(workerData.wasiUrl)
      const fsSync = new SyncFsClient(workerData.sab, '/home/user')
      let err = ''
      const stderr = { write: (d) => { err += new TextDecoder().decode(d) } }
      const run = async (args) => compile({
        wasmBytes: workerData.wasmBytes, fsSync, cwd: '/home/user',
        args, stderr
      })
      const runWasm = async (path) => {
        let out = ''
        const { imports, setMemory } = createWasiImports({
          fsSync, args: [path], env: {}, cwd: '/home/user', preopenPath: '/',
          stdout: { write: (d) => { out += new TextDecoder().decode(d) } },
          stderr, onExit: () => {}
        })
        const importObject = imports.wasi_snapshot_preview1
          ? imports : { wasi_snapshot_preview1: imports }
        const { instance } = await WebAssembly.instantiate(
          fsSync.readFile(path), importObject)
        setMemory(instance.exports.memory)
        let code = 0
        try { instance.exports._start() } catch (e) {
          if (e instanceof WasiExit) code = e.code; else throw e
        }
        return { code, out: out.trim() }
      }
      const c = await run(['clang', 'main.c', '-I', 'inc',
        '-DGREETING="hello"', '-O2', '-Wall', '-g', '-std=c17',
        '-o', 'main.wasm'])
      const cRun = await runWasm('/home/user/main.wasm')
      const cxx = await run(['clang++', 'main.cpp', '-std=c++17', '-O2',
        '-o', 'maincpp.wasm'])
      const cxxRun = await runWasm('/home/user/maincpp.wasm')
      const shared = await run(['clang', '-shared', 'foo.c', '-O2',
        '-o', 'foo.so'])
      const badTarget = await run(['clang', '--target=x86_64-linux-gnu',
        'main.c'])
      const badArg = await run(['clang', '-frobnicate', 'main.c'])
      parentPort.postMessage(
        { c, cRun, cxx, cxxRun, shared, badTarget, badArg, err })
    `
    const worker = new Worker(guest, {
      eval: true, type: 'module',
      workerData: {
        sab, wasmBytes,
        clientsUrl: new URL('../src/vfs/clients.js', import.meta.url).href,
        clangUrl: new URL('../src/runtimes/clang.js', import.meta.url).href,
        wasiUrl: new URL('../src/runtimes/wasi.js', import.meta.url).href
      }
    })
    const res = await new Promise((resolve, reject) => {
      worker.on('message', resolve)
      worker.on('error', reject)
      setTimeout(() => reject(new Error('timeout')), 540000)
    })
    await worker.terminate()
    await detach()

    assert.deepEqual(res.c, { code: 0, stage: 'done', outputs: ['/home/user/main.wasm'] })
    assert.deepEqual(res.cRun, { code: 0, out: 'hello 42' })
    assert.deepEqual(res.cxx, { code: 0, stage: 'done', outputs: ['/home/user/maincpp.wasm'] })
    assert.deepEqual(res.cxxRun, { code: 7, out: 'derived size=2 rtti=1' })
    assert.deepEqual(res.shared, { code: 0, stage: 'done', outputs: ['/home/user/foo.so'] })
    const so = await vfs.readFile(root, '/home/user/foo.so')
    assert.ok(so.length > 100, `foo.so size ${so.length}`)
    assert.equal(res.badTarget.code, 1)
    assert.equal(res.badTarget.stage, 'args')
    assert.equal(res.badArg.code, 1)
    assert.match(res.err, /unsupported target 'x86_64-linux-gnu'/)
    assert.match(res.err, /unsupported argument: '-frobnicate'/)
  })

// ブラウザ実測検証: Python (warm pool) / clang (74MB 資産) / ELF。
// index.html のボタン、または ?verify=python,clang,elf で自動実行する。
// 結果は window.__verifyResults に置き、完了で window.__verifyDone=true。
// 資産取得先はクエリで切替: pyodide=cdn|local, clang=assets|cdn|local,
// elf=assets|cdn。既定はリポジトリ同梱の assets/ 配下。local は
// scripts/verify-browser.mjs が配信する /__assets__/ 配下。
const CLANG_VERSION = '22.0.0-git20695-13'
const CLANG_CDN = `https://cdn.jsdelivr.net/npm/@yowasp/clang@${CLANG_VERSION}/gen`
const ELF_MODULE_CDN = 'https://cdn.jsdelivr.net/npm/@specy/x86@7.0.0/dist/index.mjs'
const ELF_MODULE_ASSET = new URL('../../assets/elf/dist/index.mjs', import.meta.url).href
const CLANG_ASSET_BASE = new URL('../../assets/clang/', import.meta.url).href
const ELF_ASSET_BASE = new URL('../../assets/elf/', import.meta.url).href

const now = () => performance.now()
const ms = (t0) => Math.round(now() - t0)

async function memorySnapshot() {
  const out = {}
  if (performance.memory != null) {
    out.jsHeapUsedMB = Math.round(performance.memory.usedJSHeapSize / 1048576)
    out.jsHeapTotalMB = Math.round(performance.memory.totalJSHeapSize / 1048576)
  }
  try {
    const m = await performance.measureUserAgentSpecificMemory?.()
    if (m != null) out.userAgentSpecificMB = Math.round(m.bytes / 1048576)
  } catch { /* COI でない等。取れない場合は省略 */ }
  return out
}

function collector(log) {
  const results = { crossOriginIsolated, hardwareConcurrency: navigator.hardwareConcurrency, items: [] }
  const record = (name, ok, detail) => {
    results.items.push({ name, ok, ...detail })
    log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`)
    return ok
  }
  return { results, record }
}

async function spawnAndWait(manager, spec) {
  let stdout = ''
  let stderr = ''
  const t0 = now()
  const proc = await manager.spawn({
    ...spec,
    onStdout: (t) => { stdout += t },
    onStderr: (t) => { stderr += t }
  })
  const spawnMs = ms(t0)
  const exit = await proc.exit
  return { code: exit.code, heapBytes: exit.heapBytes, stdout, stderr, spawnMs, totalMs: ms(t0) }
}

// ---------- Python ----------
async function verifyPython({ fs, manager, params, record }) {
  const local = params.get('pyodide') === 'local'
  const options = local
    ? { pyodideUrl: `${location.origin}/__assets__/pyodide/pyodide.mjs` }
    : {}
  const source = local ? 'local-substitute' : 'real-cdn'
  const cwd = '/home/user/workspace'

  let t0 = now()
  await manager.prewarm('python', options)
  record('python.prewarm', true, {
    source, ms: ms(t0), stats: manager.stats('python'),
    memory: await memorySnapshot()
  })

  const run1 = await spawnAndWait(manager, {
    runtime: 'python', cwd, options,
    code: [
      'x = 42',
      "with open('/home/user/workspace/py-one.txt', 'w') as f: f.write('first')",
      "print('run1 done')"
    ].join('\n')
  })
  record('python.run1', run1.code === 0 && run1.stdout.includes('run1 done'), {
    source, ms: run1.totalMs, heapMB: Math.round((run1.heapBytes ?? 0) / 1048576),
    stdout: run1.stdout.trim(), stderr: run1.stderr.trim().slice(0, 500)
  })

  const run2 = await spawnAndWait(manager, {
    runtime: 'python', cwd, options,
    code: [
      "print('x exists:', 'x' in globals())",
      "with open('/home/user/workspace/py-one.txt') as f: print('file:', f.read())",
      "with open('/home/user/workspace/py-two.txt', 'w') as f: f.write('second')"
    ].join('\n')
  })
  let hostTwo = null
  try { hostTwo = new TextDecoder().decode(await fs.readFile('py-two.txt')) } catch (e) { hostTwo = `ERR ${e.code ?? e}` }
  record('python.run2-warm-reuse', run2.code === 0 &&
    run2.stdout.includes('x exists: False') &&
    run2.stdout.includes('file: first') && hostTwo === 'second', {
    source, ms: run2.totalMs, heapMB: Math.round((run2.heapBytes ?? 0) / 1048576),
    stdout: run2.stdout.trim(), stderr: run2.stderr.trim().slice(0, 500),
    hostReadPyTwo: hostTwo, stats: manager.stats('python')
  })

  // 同時2プロセス: 同一ファイルへ append しながら sleep で重ねる。
  // ファイルが無い状態からの同時 open('a') は作成競合で片方が
  // FileExistsError になる既知の不具合があるため、事前作成ありも測る。
  const code = (id) => [
    'import time',
    'for i in range(20):',
    `    with open('/home/user/workspace/py-shared.log', 'a') as f: f.write('py${id}:' + str(i) + '\\n')`,
    '    time.sleep(0.05)',
    `print('py${id} done')`
  ].join('\n')
  const runConcurrent = async (name, precreate) => {
    try { await fs.unlink('py-shared.log') } catch { /* 無ければよい */ }
    if (precreate) await fs.writeFile('py-shared.log', new Uint8Array(0))
    const t = now()
    const [a, b] = await Promise.all([0, 1].map((id) =>
      spawnAndWait(manager, { runtime: 'python', cwd, options, code: code(id) })))
    const wallMs = ms(t)
    let lines = []
    try {
      lines = new TextDecoder().decode(await fs.readFile('py-shared.log'))
        .trim().split('\n').filter(Boolean)
    } catch { /* 下で FAIL になる */ }
    const wellFormed = lines.every((l) => /^py[01]:\d+$/.test(l))
    record(name, a.code === 0 && b.code === 0 &&
      lines.length === 40 && wellFormed, {
      source, wallMs, eachMs: [a.totalMs, b.totalMs], lines: lines.length,
      wellFormed, lineSample: lines.slice(0, 5),
      ids: [...new Set(lines.map((l) => l.split(':')[0]))],
      codes: [a.code, b.code],
      stdout: [a.stdout.trim(), b.stdout.trim()],
      stderr: [a.stderr.trim().slice(0, 2000), b.stderr.trim().slice(0, 2000)],
      stats: manager.stats('python'),
      memory: await memorySnapshot()
    })
  }
  await runConcurrent('python.concurrent-2-create-race', false)
  await runConcurrent('python.concurrent-2-precreated', true)
}

// ---------- clang ----------
function parseTar(bytes) {
  const entries = []
  const dec = new TextDecoder()
  const str = (off, len) => dec.decode(bytes.subarray(off, off + len)).replace(/\0.*$/, '')
  for (let off = 0; off + 512 <= bytes.length;) {
    const name = str(off, 100)
    if (name === '') break
    const size = parseInt(str(off + 124, 12).trim() || '0', 8)
    const type = String.fromCharCode(bytes[off + 156])
    const prefix = str(off + 345, 155)
    const path = prefix ? `${prefix}/${name}` : name
    entries.push({ path, size, type, dataOff: off + 512 })
    off += 512 + Math.ceil(size / 512) * 512
  }
  return entries
}

async function verifyClang({ fs, manager, params, record, daemonWorker }) {
  const local = params.get('clang') === 'local'
  const cdn = params.get('clang') === 'cdn'
  const base = local ? `${location.origin}/__assets__/clang`
    : cdn ? CLANG_CDN : CLANG_ASSET_BASE.replace(/\/$/, '')
  const source = local ? 'local-substitute' : cdn ? 'real-cdn' : 'bundled-assets'
  const cwd = '/home/user/workspace'

  let t0 = now()
  const wasmRes = await fetch(`${base}/llvm.core.wasm`)
  const wasmBytes = new Uint8Array(await wasmRes.arrayBuffer())
  const fetchMs = ms(t0)
  record('clang.fetch-wasm', wasmRes.ok && wasmBytes.length > 70_000_000, {
    source, ms: fetchMs, bytes: wasmBytes.length, status: wasmRes.status
  })

  t0 = now()
  await WebAssembly.compile(wasmBytes)
  record('clang.compile-mainthread', true, { source, ms: ms(t0) })

  // sysroot を /usr へ overlay mount する（tar を lower layer として
  // 参照するだけで、ファイルごとの永続化書き込みが無い）。
  // 従来の seeding（2,345ファイル writeFile）は OPFS 経由で 284 秒
  // かかった。daemonWorker が無い経路では従来 seeding へ落とす。
  if (daemonWorker != null) {
    t0 = now()
    const tarRes = await fetch(`${base}/llvm-resources.tar`)
    const tarBytes = new Uint8Array(await tarRes.arrayBuffer())
    const tarFetchMs = ms(t0)
    t0 = now()
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('mount-overlay timeout')), 120000)
      const onMessage = (e) => {
        if (e.data.type === 'mounted' && e.data.path === '/usr') {
          clearTimeout(timer)
          daemonWorker.removeEventListener('message', onMessage)
          resolve()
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
    const stdio = await fs.exists('/usr/include/wasm32-wasip1/stdio.h').catch(() => false)
    record('clang.seed-sysroot', stdio, {
      source, method: 'overlay-mount', tarFetchMs,
      tarBytes: tarBytes.length, mountMs: ms(t0),
      memory: await memorySnapshot()
    })
  } else {
    const seeded = await fs.exists('/usr/include/wasm32-wasip1/stdio.h').catch(() => false)
    if (!seeded) {
      t0 = now()
      const tarRes = await fetch(`${base}/llvm-resources.tar`)
      const tarBytes = new Uint8Array(await tarRes.arrayBuffer())
      const tarFetchMs = ms(t0)
      const entries = parseTar(tarBytes)
      t0 = now()
      const files = entries.filter((e) => e.type === '0' || e.type === '\0')
      const dirSet = new Set(['/usr'])
      for (const e of entries) {
        if (e.type === '5') dirSet.add(`/usr/${e.path.replace(/\/$/, '')}`)
      }
      for (const e of files) {
        const parts = e.path.split('/').slice(0, -1)
        let cur = '/usr'
        for (const part of parts) { cur += `/${part}`; dirSet.add(cur) }
      }
      const dirs = [...dirSet].sort((a, b) =>
        a.split('/').length - b.split('/').length || a.localeCompare(b))
      for (const dir of dirs) {
        try { await fs.mkdir(dir) } catch (e) {
          if (e.code !== 'EEXIST') throw e
        }
      }
      let idx = 0
      let retries = 0
      const workers = Array.from({ length: 8 }, async () => {
        while (idx < files.length) {
          const e = files[idx++]
          for (let attempt = 0; ; attempt++) {
            try {
              await fs.writeFile(`/usr/${e.path}`,
                tarBytes.slice(e.dataOff, e.dataOff + e.size))
              break
            } catch (err) {
              if (attempt >= 3) throw err
              retries++
              await new Promise((r) => setTimeout(r, 50 * (attempt + 1)))
            }
          }
        }
      })
      await Promise.all(workers)
      record('clang.seed-sysroot', true, {
        source, method: 'seed-fallback', tarFetchMs,
        tarBytes: tarBytes.length,
        files: files.length, dirs: dirs.length, retries, seedMs: ms(t0),
        memory: await memorySnapshot()
      })
    } else {
      record('clang.seed-sysroot', true,
        { source, method: 'seed-fallback', skipped: 'already seeded' })
    }
  }

  await fs.writeFile('main.c', new TextEncoder().encode(
    '#include <stdio.h>\nint main(void){ printf("hi\\n"); return 42; }\n'))

  const version = await spawnAndWait(manager, {
    runtime: 'clang', cwd, wasmBytes,
    argv: ['clang', '--version'], options: { mode: 'wasi' }
  })
  record('clang.version-in-worker', version.code === 0, {
    source, ms: version.totalMs, spawnMs: version.spawnMs,
    stdout: version.stdout.trim().split('\n')[0] ?? '',
    stderr: version.stderr.trim().slice(0, 300)
  })

  const cc1 = await spawnAndWait(manager, {
    runtime: 'clang', cwd, wasmBytes, options: { mode: 'wasi' },
    argv: ['clang', '-cc1', '-triple', 'wasm32-unknown-wasip1', '-emit-obj',
      '-main-file-name', 'main.c', '-resource-dir', '/usr', '-isysroot', '/usr',
      '-internal-isystem', '/usr/include',
      '-internal-isystem', '/usr/include/wasm32-wasip1',
      '-o', '/tmp/main.o', '-x', 'c', '/home/user/workspace/main.c']
  })
  record('clang.cc1', cc1.code === 0, {
    source, ms: cc1.totalMs, stderr: cc1.stderr.trim().slice(0, 500)
  })

  const ld = await spawnAndWait(manager, {
    runtime: 'clang', cwd, wasmBytes, options: { mode: 'wasi' },
    argv: ['wasm-ld', '-L/usr/lib/wasm32-wasip1',
      '-L/usr/lib/wasm32-unknown-wasip1',
      '/usr/lib/wasm32-wasip1/crt1-command.o', '/tmp/main.o',
      '-lc', '-o', '/home/user/workspace/main.wasm']
  })
  let outSize = null
  try { outSize = (await fs.stat('/home/user/workspace/main.wasm')).size } catch { /* FAIL */ }
  record('clang.wasm-ld', ld.code === 0 && outSize > 0, {
    source, ms: ld.totalMs, outputBytes: outSize,
    stderr: ld.stderr.trim().slice(0, 500), memory: await memorySnapshot()
  })
}

// ---------- ELF ----------
async function verifyElf({ fs, manager, params, record }) {
  const cwd = '/home/user/workspace'
  const cdn = params.get('elf') === 'cdn'
  const options = { elfModuleUrl: cdn ? ELF_MODULE_CDN : ELF_MODULE_ASSET }
  for (const dir of ['/project']) {
    try { await fs.mkdir(dir) } catch (e) { if (e.code !== 'EEXIST') throw e }
  }
  await fs.writeFile('/home/user/workspace/elf-in.txt',
    new TextEncoder().encode('host-input'))
  await fs.writeFile('/project/elf-in.txt',
    new TextEncoder().encode('host-input-project'))

  for (const name of ['hello.elf', 'fs-test.elf']) {
    let t0 = now()
    const res = await fetch(`${ELF_ASSET_BASE}${name}`)
    const elfBytes = new Uint8Array(await res.arrayBuffer())
    const fetchMs = ms(t0)
    const run = await spawnAndWait(manager, {
      runtime: 'elf', cwd, elfBytes, argv: [name], options
    })
    const detail = {
      source: cdn ? 'bundled-elf+real-cdn-module' : 'bundled-assets', fetchMs, bytes: elfBytes.length,
      ms: run.totalMs, code: run.code,
      stdout: run.stdout.trim().slice(0, 1000),
      stderr: run.stderr.trim().slice(0, 500)
    }
    if (name === 'fs-test.elf') {
      detail.hostVisible = {}
      for (const p of ['/elf-out.txt', '/project/elf-out.txt',
        '/home/user/workspace/elf-out.txt', '/home/user/elf-out.txt']) {
        try {
          detail.hostVisible[p] =
            new TextDecoder().decode(await fs.readFile(p))
        } catch { detail.hostVisible[p] = null }
      }
      const anyVisible = Object.values(detail.hostVisible).some((v) => v != null)
      record(`elf.${name}`, run.code === 0 && anyVisible, detail)
    } else {
      record(`elf.${name}`, run.code === 0 &&
        run.stdout.includes('elf-hello-42'), detail)
    }
  }
}

export async function runVerify(ctx, which) {
  const params = new URLSearchParams(location.search)
  const { results, record } = collector(ctx.log)
  results.which = which
  results.startedAt = new Date().toISOString()
  const c = { ...ctx, params, record }
  for (const name of which) {
    try {
      if (name === 'python') await verifyPython(c)
      else if (name === 'clang') await verifyClang(c)
      else if (name === 'elf') await verifyElf(c)
      else record(name, false, { error: 'unknown verify target' })
    } catch (e) {
      record(`${name}.exception`, false, { error: String(e?.stack ?? e).slice(0, 1000) })
    }
  }
  results.memory = await memorySnapshot()
  window.__verifyResults = results
  window.__verifyDone = true
  ctx.log(`VERIFY DONE ${JSON.stringify(results.items.map((i) => [i.name, i.ok]))}`)
  return results
}

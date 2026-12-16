// ブラウザ実測検証ランナー。
// COOP/COEP 付きでプロジェクトと検証資産を配信し、headless Chrome
// （browser-ide の QA ヘルパー経由、中継プロキシ＋証明書エラー無視）で
// index.html?verify=... を実行して結果 JSON を出力する。
//
// 使い方:
//   node scripts/verify-browser.mjs [--run=python,clang,elf]
//     [--pyodide=cdn|local] [--clang=cdn|local] [--timeout=600000]
// local は同一バージョン資産のローカル置換（/__assets__/ 配下で配信）。
// 終了コード: 全 PASS で 0、FAIL ありで 1、実行不能で 2。
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { launchQaBrowser } from '../../browser-ide/scripts/qa-browser.mjs'

const projectRoot = new URL('..', import.meta.url).pathname
const home = process.env.HOME ?? '/home/hatch'
// /tmp が満杯のことがあるため TMPDIR を作業配下へ
const tmpDir = join(projectRoot, '.verify-tmp')
mkdirSync(tmpDir, { recursive: true })
process.env.TMPDIR = tmpDir

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=')
  return [k, v ?? 'true']
}))
const run = args.run ?? 'python,clang,elf'
const timeoutMs = Number(args.timeout ?? 600_000)

// ELF 共有FS検証用バイナリを静的リンクで用意する
const fsTestElf = join(tmpDir, 'fs-test.elf')
try {
  execFileSync('gcc', ['-static', '-O2', '-o', fsTestElf,
    join(projectRoot, 'scripts/verify-assets/fs-test.c')], { stdio: 'pipe' })
} catch (e) {
  console.error(`fs-test.elf のビルド失敗: ${e.stderr ?? e}`)
}

const assetRoutes = [
  ['/__assets__/elf/hello.elf',
    join(home, 'workspace/browser-ide-qa-assets/hello.elf')],
  ['/__assets__/elf/fs-test.elf', fsTestElf],
  ['/__assets__/clang/llvm.core.wasm',
    join(home, 'workspace/clang-wasm-min/node_modules/@yowasp/clang/gen/llvm.core.wasm')],
  ['/__assets__/clang/llvm-resources.tar',
    join(home, 'workspace/clang-wasm-min/node_modules/@yowasp/clang/gen/llvm-resources.tar')]
]
const pyodideDir = join(home, 'workspace/browser-ide-qa-assets/pyodide')

const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm',
  '.md': 'text/markdown', '.zip': 'application/zip'
}
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(req.url.split('?')[0]))
  let file = null
  for (const [route, target] of assetRoutes) {
    if (path === route) file = target
  }
  if (file == null && path.startsWith('/__assets__/pyodide/')) {
    file = join(pyodideDir, path.slice('/__assets__/pyodide/'.length))
  }
  if (file == null) {
    file = join(projectRoot, path === '/' ? 'index.html' : path)
    if (!file.startsWith(projectRoot)) { res.writeHead(403).end(); return }
  }
  if (!existsSync(file)) { res.writeHead(404).end('not found'); return }
  res.writeHead(200, {
    'Content-Type': types[extname(file)] ?? 'application/octet-stream',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin'
  }).end(readFileSync(file))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const query = new URLSearchParams({ verify: run })
if (args.pyodide) query.set('pyodide', args.pyodide)
if (args.clang) query.set('clang', args.clang)
const url = `http://127.0.0.1:${port}/?${query}`
console.error(`serving ${url}`)

let browser
try {
  const launched = await launchQaBrowser({
    args: ['--proxy-bypass-list=127.0.0.1,localhost']
  })
  browser = launched.browser
  const page = launched.page
  page.on('console', (msg) => console.error(`[page:${msg.type()}] ${msg.text()}`))
  page.on('pageerror', (err) => console.error(`[pageerror] ${err}`))
  page.on('requestfailed', (req) =>
    console.error(`[requestfailed] ${req.url()} ${req.failure()?.errorText}`))
  await page.goto(url, { waitUntil: 'load', timeout: 60_000 })
  await page.waitForFunction(() => window.__verifyDone === true,
    null, { timeout: timeoutMs })
  const results = await page.evaluate(() => window.__verifyResults)
  console.log(JSON.stringify(results, null, 2))
  const failed = results.items.filter((i) => !i.ok)
  console.error(`items: ${results.items.length}, failed: ${failed.length}`)
  process.exitCode = failed.length === 0 ? 0 : 1
} catch (e) {
  console.error(`検証実行不能: ${e?.stack ?? e}`)
  process.exitCode = 2
} finally {
  await browser?.close().catch(() => {})
  server.close()
}

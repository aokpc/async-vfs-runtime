// マルチタブ FS 共有とリーダー再選出の headless Chrome 実測。
// 2ページ（同一 origin）でリーダー/フォロワーを作り、共有読み書き、
// リーダーページを閉じた後のフォロワー昇格（Web Locks）と
// 既存 AsyncFsClient の継続利用、データ引き継ぎを確認する。
// QA ブラウザが無い環境では skip する。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'

const projectRoot = new URL('..', import.meta.url).pathname
const qaBrowserPath = join(
  process.env.HOME ?? '/home/hatch',
  'workspace/browser-ide/scripts/qa-browser.mjs')
const hasQaBrowser = existsSync(qaBrowserPath)

const PAGE = `<!doctype html>
<meta charset="utf-8">
<script type="module">
import { MultiTabFsHost } from '/src/vfs/multi-tab.js'
import { AsyncFsClient } from '/src/vfs/clients.js'

window.__role = null
window.__backend = null
window.__error = null
try {
  const host = new MultiTabFsHost({
    sharedWorkerUrl: new URL('/src/vfs/multi-tab-shared.js', location.origin),
    daemonWorkerUrl: new URL(
      '/src/workers/vfs-daemon.worker.js', location.origin),
    onRoleChange: (role) => { window.__role = role }
  })
  window.__host = host
  const started = await host.start()
  window.__role = started.role
  window.__backend = started.backend
  const channel = new MessageChannel()
  host.attachPort(channel.port2)
  const fs = new AsyncFsClient(channel.port1, '/home/user/workspace')
  window.__fs = fs
  window.__ready = true
} catch (e) {
  window.__error = String(e?.stack ?? e)
}
</script>`

test('multi-tab: 共有読み書きとリーダー再選出',
  { skip: !hasQaBrowser && 'qa-browser not found', timeout: 180000 },
  async () => {
    const types = {
      '.html': 'text/html', '.js': 'text/javascript',
      '.mjs': 'text/javascript', '.json': 'application/json',
      '.wasm': 'application/wasm'
    }
    const server = createServer((req, res) => {
      const path = normalize(decodeURIComponent(req.url.split('?')[0]))
      const headers = {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin'
      }
      if (path === '/') {
        res.writeHead(200, { ...headers, 'Content-Type': 'text/html' })
          .end(PAGE)
        return
      }
      const file = join(projectRoot, path)
      if (!file.startsWith(projectRoot) || !existsSync(file)) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, {
        ...headers,
        'Content-Type': types[extname(file)] ?? 'application/octet-stream'
      }).end(readFileSync(file))
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const url = `http://127.0.0.1:${port}/`
    let browser
    const logs = []
    try {
      const { launchQaBrowser } = await import(qaBrowserPath)
      const launched = await launchQaBrowser({
        proxy: '',
        args: ['--proxy-bypass-list=127.0.0.1,localhost']
      })
      browser = launched.browser
      const context = launched.context
      const open = async () => {
        const page = await context.newPage()
        page.on('console', (m) => logs.push(m.text()))
        page.on('pageerror', (e) => logs.push('pageerror: ' + e))
        await page.goto(url, { waitUntil: 'load', timeout: 60000 })
        await page.waitForFunction(
          () => window.__ready === true || window.__error != null,
          null, { timeout: 60000 })
        const error = await page.evaluate(() => window.__error)
        assert.equal(error, null, error + '\n' + logs.join('\n'))
        return page
      }
      const write = (page, name, text) => page.evaluate(
        async ([n, t]) => {
          await window.__fs.writeFile(n, new TextEncoder().encode(t))
        }, [name, text])
      const read = (page, name) => page.evaluate(
        async (n) => new TextDecoder().decode(
          await window.__fs.readFile(n)), name)

      const p1 = await open()
      assert.equal(await p1.evaluate(() => window.__role), 'leader')
      const backend1 = await p1.evaluate(() => window.__backend)
      await write(p1, 'mt-leader.txt', 'from-leader')

      const p2 = await open()
      assert.equal(await p2.evaluate(() => window.__role), 'follower')
      assert.equal(await read(p2, 'mt-leader.txt'), 'from-leader')
      await write(p2, 'mt-follower.txt', 'from-follower')
      assert.equal(await read(p1, 'mt-follower.txt'), 'from-follower')

      // リーダーを閉じる → フォロワーが Web Locks で昇格する
      const t0 = Date.now()
      await p1.close()
      await p2.waitForFunction(() => window.__role === 'leader',
        null, { timeout: 60000 })
      const promoteMs = Date.now() - t0
      const backend2 = await p2.evaluate(() => window.__host.backend)
      // 既存クライアントのまま、データ引き継ぎと新規書き込み
      assert.equal(await read(p2, 'mt-leader.txt'), 'from-leader')
      assert.equal(await read(p2, 'mt-follower.txt'), 'from-follower')
      await write(p2, 'mt-after.txt', 'after-promotion')
      assert.equal(await read(p2, 'mt-after.txt'), 'after-promotion')

      // 新規タブはフォロワーとして参加し、昇格後のデータが見える
      const p3 = await open()
      assert.equal(await p3.evaluate(() => window.__role), 'follower')
      assert.equal(await read(p3, 'mt-after.txt'), 'after-promotion')

      console.log(
        `multi-tab backend=${backend1}->${backend2} promoteMs=${promoteMs}`)
    } finally {
      await browser?.close().catch(() => {})
      server.close()
    }
  })

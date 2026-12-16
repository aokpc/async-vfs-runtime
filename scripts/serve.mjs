// COOP/COEP 付き静的サーバ（SharedArrayBuffer 用）。
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const port = Number(process.env.PORT ?? 8321)
const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm', '.md': 'text/markdown'
}
createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(req.url.split('?')[0]))
  const file = join(root, path === '/' ? 'index.html' : path)
  if (!file.startsWith(root)) { res.writeHead(403).end(); return }
  try {
    const data = await readFile(file)
    res.writeHead(200, {
      'Content-Type': types[extname(file)] ?? 'application/octet-stream',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp'
    }).end(data)
  } catch {
    res.writeHead(404).end('not found')
  }
}).listen(port, () => console.log(`http://localhost:${port}/`))

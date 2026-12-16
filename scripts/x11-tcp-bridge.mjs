// XWayland 的シムを TCP で公開する実測用ブリッジ。
// 実 X11 クライアント（Xlib/Tk/GTK 等）を DISPLAY=127.0.0.1:<display>
// で接続させ、描画ピクセル・要求リクエスト・合成入力を観測する。
//
// 使い方: node scripts/x11-tcp-bridge.mjs [display=99] [width] [height]
// 制御は stdin の行コマンド:
//   stats            接続数・surface・リクエスト集計・拡張照会・unsupported
//   pixel <x> <y>    フレームバッファのピクセル (r,g,b,a)
//   dump <path.ppm>  フレームバッファを PPM で保存
//   motion <x> <y> / button <n> <down|up> / key <evdev> <down|up>
//   close            最前面 surface へ close 要求
//   quit
import net from 'node:net'
import readline from 'node:readline'
import { writeFileSync } from 'node:fs'
import { Compositor } from '../src/display/compositor.js'
import { XWaylandShim } from '../src/display/xwayland-shim.js'

const display = Number(process.argv[2] ?? 99)
const width = Number(process.argv[3] ?? 1024)
const height = Number(process.argv[4] ?? 768)

// フレームバッファ付き canvas ctx スタブ
const fb = new Uint8ClampedArray(width * height * 4)
function parseColor(style) {
  const m = /^#([0-9a-f]{6})$/i.exec(style ?? '')
  if (!m) return [0, 0, 0, 255]
  const v = parseInt(m[1], 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255, 255]
}
const ctx = {
  fillStyle: '#000000',
  strokeStyle: '#000000',
  font: '',
  textBaseline: '',
  fillRect(x, y, w, h) {
    const [r, g, b, a] = parseColor(this.fillStyle)
    for (let j = Math.max(0, y | 0); j < Math.min(height, (y + h) | 0); j++) {
      for (let i = Math.max(0, x | 0); i < Math.min(width, (x + w) | 0); i++) {
        const o = (j * width + i) * 4
        fb[o] = r; fb[o + 1] = g; fb[o + 2] = b; fb[o + 3] = a
      }
    }
  },
  createImageData(w, h) {
    return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }
  },
  putImageData(image, dx, dy) {
    for (let j = 0; j < image.height; j++) {
      const y = dy + j
      if (y < 0 || y >= height) continue
      for (let i = 0; i < image.width; i++) {
        const x = dx + i
        if (x < 0 || x >= width) continue
        const s = (j * image.width + i) * 4
        const d = (y * width + x) * 4
        fb[d] = image.data[s]; fb[d + 1] = image.data[s + 1]
        fb[d + 2] = image.data[s + 2]; fb[d + 3] = image.data[s + 3]
      }
    }
  },
  save() {}, restore() {}, beginPath() {}, rect() {}, clip() {},
  moveTo() {}, lineTo() {}, stroke() {}, fillText() {}
}

const compositor = new Compositor({ width, height })
compositor.ctx = ctx
const shim = new XWaylandShim(compositor)

// クライアント→サーバのリクエスト集計（ブリッジ側でワイヤを解析）
const requestCounts = new Map() // opcode -> count
const extensionQueries = []
const errorCounts = new Map() // error code -> count
let connections = 0

function makeRequestParser() {
  let buf = Buffer.alloc(0)
  let setupDone = false
  return (chunk) => {
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      if (!setupDone) {
        if (buf.length < 12) return
        const authName = buf.readUInt16LE(6)
        const authData = buf.readUInt16LE(8)
        const total = 12 + ((authName + 3) & ~3) + ((authData + 3) & ~3)
        if (buf.length < total) return
        buf = buf.subarray(total)
        setupDone = true
        continue
      }
      if (buf.length < 4) return
      let len = buf.readUInt16LE(2) * 4
      if (len === 0) { // BigReq
        if (buf.length < 8) return
        len = buf.readUInt32LE(4) * 4
      }
      if (len < 4 || buf.length < len) return
      const opcode = buf[0]
      requestCounts.set(opcode, (requestCounts.get(opcode) ?? 0) + 1)
      if (process.env.BRIDGE_LOG) {
        console.log(`REQ op=${opcode} data=${buf[1]} len=${len}` +
          (opcode >= 128 ? ' hex=' + buf.subarray(0, Math.min(len, 64)).toString('hex') : ''))
      }
      if (opcode === 98 && len >= 8) { // QueryExtension
        const nameLen = buf.readUInt16LE(4)
        extensionQueries.push(buf.subarray(8, 8 + nameLen).toString())
      }
      buf = buf.subarray(len)
    }
  }
}

const server = net.createServer((socket) => {
  connections++
  const parse = makeRequestParser()
  const conn = shim.connect((bytes) => {
    // サーバ→クライアントのエラー集計（32B 固定メッセージ）
    for (let o = 0; o + 32 <= bytes.length; o += 32) {
      if (bytes[o] === 0) {
        const code = bytes[o + 1]
        errorCounts.set(code, (errorCounts.get(code) ?? 0) + 1)
      } else if (bytes[o] === 1 || bytes[o] === 35) break
    }
    socket.write(Buffer.from(bytes))
  })
  socket.on('data', (chunk) => {
    parse(chunk)
    try {
      conn.receive(new Uint8Array(chunk))
    } catch (e) {
      console.log('shim receive error:', e.stack)
    }
  })
  socket.on('close', () => { conn.close?.() })
  socket.on('error', () => {})
})

server.listen(6000 + display, '127.0.0.1', () => {
  console.log(`READY display=:${display} port=${6000 + display} ${width}x${height}`)
})

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const [cmd, ...args] = line.trim().split(/\s+/)
  try {
    if (cmd === 'stats') {
      console.log(JSON.stringify({
        connections,
        surfaces: compositor.surfaces.map((s) => ({
          title: s.title ?? null, x: s.x, y: s.y,
          width: s.width, height: s.height, mapped: s.mapped
        })),
        requests: Object.fromEntries(
          [...requestCounts.entries()].sort((a, b) => a[0] - b[0])),
        extensionQueries,
        errors: Object.fromEntries(errorCounts),
        unsupported: shim.unsupported
      }))
    } else if (cmd === 'pixel') {
      const x = Number(args[0]); const y = Number(args[1])
      const o = (y * width + x) * 4
      console.log(`PIXEL ${x} ${y} ${fb[o]} ${fb[o + 1]} ${fb[o + 2]} ${fb[o + 3]}`)
    } else if (cmd === 'colors') {
      const seen = new Map()
      for (let o = 0; o < fb.length; o += 4) {
        const key = `${fb[o]},${fb[o + 1]},${fb[o + 2]}`
        seen.set(key, (seen.get(key) ?? 0) + 1)
      }
      const top = [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
      console.log('COLORS ' + JSON.stringify(top))
    } else if (cmd === 'dump') {
      const header = Buffer.from(`P6\n${width} ${height}\n255\n`)
      const body = Buffer.alloc(width * height * 3)
      for (let i = 0, o = 0; o < fb.length; o += 4, i += 3) {
        body[i] = fb[o]; body[i + 1] = fb[o + 1]; body[i + 2] = fb[o + 2]
      }
      writeFileSync(args[0], Buffer.concat([header, body]))
      console.log('DUMPED ' + args[0])
    } else if (cmd === 'motion') {
      compositor.pointerMotion(Number(args[0]), Number(args[1]))
      console.log('OK')
    } else if (cmd === 'button') {
      compositor.pointerButton(Number(args[0]), args[1] === 'down')
      console.log('OK')
    } else if (cmd === 'key') {
      compositor.key(Number(args[0]), args[1] === 'down')
      console.log('OK')
    } else if (cmd === 'close') {
      const s = compositor.surfaces[compositor.surfaces.length - 1]
      if (s) compositor.closeSurface(s)
      console.log('OK')
    } else if (cmd === 'quit') {
      process.exit(0)
    }
  } catch (e) {
    console.log('CMDERR ' + e.stack)
  }
})

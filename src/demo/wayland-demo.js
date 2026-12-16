// Wayland コンポジタ核 + XWayland シムの demo。
// JS クライアント（ワイヤプロトコル直接）と X11 クライアント（シム経由）
// の2ウィンドウを canvas へ合成する。
import { Compositor } from '../display/compositor.js'
import { WaylandClient, loopbackEndpoint } from '../display/client.js'
import { XWaylandShim } from '../display/xwayland-shim.js'

export async function runWaylandDemo(canvas, log) {
  const compositor = new Compositor({ width: canvas.width, height: canvas.height })
  compositor.attachCanvas(canvas)

  // --- Wayland クライアント: グラデーション + 動く矩形 ---
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const width = 320
  const height = 200
  const win = await client.createToplevel(
    { width, height, title: 'wayland demo', appId: 'demo.wayland' })
  const pixels = new Uint8ClampedArray(width * height * 4)
  let tick = 0
  const drawFrame = () => {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = (y * width + x) * 4
        pixels[p] = Math.round(x / width * 255)
        pixels[p + 1] = Math.round(y / height * 255)
        pixels[p + 2] = 128
        pixels[p + 3] = 255
      }
    }
    const boxX = (tick * 3) % (width - 40)
    for (let y = 80; y < 120; y++) {
      for (let x = boxX; x < boxX + 40; x++) {
        const p = (y * width + x) * 4
        pixels[p] = 255; pixels[p + 1] = 255; pixels[p + 2] = 0
      }
    }
    tick++
    win.frame(() => requestAnimationFrame(drawFrame))
    win.draw(pixels)
  }
  drawFrame()
  win.onPointer('button', (serial, time, button, state) =>
    log(`wayland pointer button ${button.toString(16)} state=${state}`))
  win.onKey((serial, time, key, state) =>
    log(`wayland key ${key} state=${state}`))

  // --- X11 クライアント（XWayland シム経由）: 青地に白矩形 ---
  const shim = new XWaylandShim(compositor)
  const xconn = shim.connect(() => {})
  const xsend = (bytes) => xconn.receive(bytes)
  const setup = new Uint8Array(12)
  setup[0] = 0x6c
  new DataView(setup.buffer).setUint16(2, 11, true)
  xsend(setup)
  const req = (opcode, data, length, fill) => {
    const buf = new Uint8Array(length)
    const view = new DataView(buf.buffer)
    buf[0] = opcode
    buf[1] = data
    view.setUint16(2, length / 4, true)
    fill(buf, view)
    xsend(buf)
  }
  const WIN = 0x400001
  const GC = 0x400002
  req(1, 24, 32, (buf, v) => { // CreateWindow 200x140
    v.setUint32(4, WIN, true)
    v.setUint32(8, 0x20, true)
    v.setUint16(16, 200, true)
    v.setUint16(18, 140, true)
    v.setUint16(22, 1, true)
    v.setUint32(24, 0x21, true)
  })
  req(8, 0, 8, (buf, v) => v.setUint32(4, WIN, true)) // MapWindow
  req(55, 0, 16 + 8, (buf, v) => { // CreateGC fg=青
    v.setUint32(4, GC, true)
    v.setUint32(8, WIN, true)
    v.setUint32(12, (1 << 2) | (1 << 3), true)
    v.setUint32(16, 0x2040c0, true)
    v.setUint32(20, 0xffffff, true)
  })
  req(70, 0, 12 + 8, (buf, v) => { // PolyFillRectangle 全面
    v.setUint32(4, WIN, true)
    v.setUint32(8, GC, true)
    v.setInt16(12, 0, true)
    v.setInt16(14, 0, true)
    v.setUint16(16, 200, true)
    v.setUint16(18, 140, true)
  })
  // PutImage で白い帯
  const strip = new Uint8Array(200 * 4 * 20)
  for (let i = 0; i < 200 * 20; i++) strip.set([255, 255, 255, 0], i * 4)
  req(72, 2, 24 + strip.length, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint32(8, GC, true)
    v.setUint16(12, 200, true)
    v.setUint16(14, 20, true)
    v.setInt16(16, 0, true)
    v.setInt16(18, 60, true)
    buf[21] = 24
    buf.set(strip, 24)
  })

  compositor.present()
  log('wayland demo: 2 windows (wayland + x11 shim)')
  window.__wayland = {
    compositor,
    ready: true,
    sample(x, y) {
      const data = canvas.getContext('2d').getImageData(x, y, 1, 1).data
      return [...data]
    },
    surfaces: () => compositor.surfaces.map((s) => ({
      title: s.title, x: s.x, y: s.y,
      width: s.width, height: s.height, mapped: s.mapped
    }))
  }
  return compositor
}

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Compositor } from '../src/display/compositor.js'
import { XWaylandShim } from '../src/display/xwayland-shim.js'

function stubCtx() {
  return {
    images: [],
    fillStyle: '',
    fillRect() {},
    createImageData(width, height) {
      return { data: new Uint8ClampedArray(width * height * 4), width, height }
    },
    putImageData(image, x, y) { this.images.push({ image, x, y }) }
  }
}

function x11Client(shim, options) {
  const received = []
  const conn = shim.connect((bytes) => received.push(bytes), options)
  let consumed = 0
  const allBytes = () => {
    const total = received.reduce((n, b) => n + b.length, 0)
    const out = new Uint8Array(total)
    let offset = 0
    for (const b of received) { out.set(b, offset); offset += b.length }
    return out
  }
  return {
    conn,
    send(bytes) { conn.receive(bytes) },
    skipSetupReply() {
      const bytes = allBytes()
      const view = new DataView(bytes.buffer, bytes.byteOffset)
      consumed = 8 + view.getUint16(6, true) * 4
    },
    /** 未読メッセージを {code, view, bytes} の配列で返す。 */
    drain() {
      const bytes = allBytes().subarray(consumed)
      const messages = []
      let offset = 0
      while (offset + 32 <= bytes.length) {
        const view = new DataView(bytes.buffer, bytes.byteOffset + offset)
        let size = 32
        if (bytes[offset] === 1 || bytes[offset] === 35) {
          size = 32 + view.getUint32(4, true) * 4
        }
        if (offset + size > bytes.length) break
        messages.push({
          code: bytes[offset],
          detail: bytes[offset + 1],
          view: new DataView(bytes.buffer, bytes.byteOffset + offset, size),
          bytes: bytes.subarray(offset, offset + size)
        })
        offset += size
      }
      consumed += offset
      return messages
    }
  }
}

function req(opcode, data, length, fill) {
  const buf = new Uint8Array(length)
  const view = new DataView(buf.buffer)
  buf[0] = opcode
  buf[1] = data
  view.setUint16(2, length / 4, true)
  fill?.(buf, view)
  return buf
}

function setup(client) {
  const bytes = new Uint8Array(12)
  bytes[0] = 0x6c
  new DataView(bytes.buffer).setUint16(2, 11, true)
  client.send(bytes)
  client.skipSetupReply()
}

function createWindow(client, wid, parent, x, y, width, height, eventMask = 0) {
  client.send(req(1, 24, 32 + (eventMask ? 4 : 0), (buf, v) => {
    v.setUint32(4, wid, true)
    v.setUint32(8, parent, true)
    v.setInt16(12, x, true)
    v.setInt16(14, y, true)
    v.setUint16(16, width, true)
    v.setUint16(18, height, true)
    v.setUint16(22, 1, true)
    v.setUint32(24, 0x21, true)
    v.setUint32(28, eventMask ? 1 << 11 : 0, true)
    if (eventMask) v.setUint32(32, eventMask, true)
  }))
}

function mapWindow(client, wid) {
  client.send(req(8, 0, 8, (buf, v) => v.setUint32(4, wid, true)))
}

function createGc(client, cid, foreground) {
  client.send(req(55, 0, 16 + 4, (buf, v) => {
    v.setUint32(4, cid, true)
    v.setUint32(8, 0x20, true)
    v.setUint32(12, 1 << 2, true)
    v.setUint32(16, foreground, true)
  }))
}

function fillRect(client, wid, gc, x, y, width, height) {
  client.send(req(70, 0, 12 + 8, (buf, v) => {
    v.setUint32(4, wid, true)
    v.setUint32(8, gc, true)
    v.setInt16(12, x, true)
    v.setInt16(14, y, true)
    v.setUint16(16, width, true)
    v.setUint16(18, height, true)
  }))
}

const MASK = {
  KeyPress: 1, ButtonPress: 4, ButtonRelease: 8, EnterWindow: 16,
  LeaveWindow: 32, PointerMotion: 64, Exposure: 32768,
  StructureNotify: 131072, FocusChange: 2097152, PropertyChange: 4194304
}

test('xwayland: 入力イベント変換（子への配送・伝播・マスク）', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)

  const WIN = 0x400001
  const CHILD = 0x400002
  createWindow(client, WIN, 0x20, 0, 0, 200, 150,
    MASK.ButtonPress | MASK.PointerMotion | MASK.KeyPress |
    MASK.EnterWindow | MASK.LeaveWindow)
  // 子は ButtonPress のみ選択
  createWindow(client, CHILD, WIN, 20, 20, 50, 50, MASK.ButtonPress)
  mapWindow(client, CHILD)
  mapWindow(client, WIN)
  client.drain()

  const surface = compositor.surfaces[0]
  // 子の上へ移動（surface 配置 16,16 + 子 20,20 + 10,10）
  compositor.pointerMotion(surface.x + 30, surface.y + 30)
  let events = client.drain()
  // EnterNotify は親（子は EnterWindow 未選択、伝播はしない）
  // MotionNotify は親へ伝播（child=CHILD）
  const motion = events.find((e) => e.code === 6)
  assert.ok(motion, 'MotionNotify が届く')
  assert.equal(motion.view.getUint32(12, true), WIN)
  assert.equal(motion.view.getUint32(16, true), CHILD)
  assert.equal(motion.view.getInt16(24, true), 30) // event-x
  assert.equal(motion.view.getInt16(20, true), surface.x + 30) // root-x

  // 子の上でクリック → ButtonPress は子へ、detail=1
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  events = client.drain()
  const press = events.find((e) => e.code === 4)
  assert.ok(press, 'ButtonPress が届く')
  assert.equal(press.detail, 1)
  assert.equal(press.view.getUint32(12, true), CHILD)
  assert.equal(press.view.getInt16(24, true), 10) // 子ローカル x
  // ButtonRelease は誰も選択していないので届かない
  assert.equal(events.find((e) => e.code === 5), undefined)

  // キー（'a' evdev 30 → keycode 38）→ 親へ伝播
  compositor.key(30, true)
  compositor.key(30, false)
  events = client.drain()
  const key = events.find((e) => e.code === 2)
  assert.ok(key, 'KeyPress が届く')
  assert.equal(key.detail, 38)
  assert.equal(key.view.getUint32(12, true), WIN)

  // ウィンドウ外へ移動 → LeaveNotify
  compositor.pointerMotion(700, 500)
  events = client.drain()
  assert.ok(events.find((e) => e.code === 8), 'LeaveNotify が届く')
})

test('xwayland: 子ウィンドウ合成・クリッピング・スタック・Configure', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)

  const WIN = 0x400001
  const CHILD_A = 0x400002
  const CHILD_B = 0x400003
  const GC = 0x400010
  createWindow(client, WIN, 0x20, 0, 0, 100, 80)
  createWindow(client, CHILD_A, WIN, 10, 10, 40, 40)
  createWindow(client, CHILD_B, WIN, 30, 30, 40, 40)
  createGc(client, GC, 0x0000ff)
  fillRect(client, WIN, GC, 0, 0, 100, 80) // 親: 青
  client.send(req(56, 0, 12 + 4, (buf, v) => { // ChangeGC fg=赤
    v.setUint32(4, GC, true)
    v.setUint32(8, 1 << 2, true)
    v.setUint32(12, 0xff0000, true)
  }))
  fillRect(client, CHILD_A, GC, 0, 0, 40, 40) // 子A: 赤
  client.send(req(56, 0, 12 + 4, (buf, v) => {
    v.setUint32(4, GC, true)
    v.setUint32(8, 1 << 2, true)
    v.setUint32(12, 0x00ff00, true)
  }))
  fillRect(client, CHILD_B, GC, 0, 0, 40, 40) // 子B: 緑
  mapWindow(client, CHILD_A)
  mapWindow(client, CHILD_B)
  mapWindow(client, WIN)
  await new Promise((r) => setTimeout(r, 10))

  const pixel = (x, y) => {
    const surface = compositor.surfaces[0]
    const data = surface.pixels
    return [...data.subarray(
      (y * surface.width + x) * 4, (y * surface.width + x) * 4 + 4)]
  }
  assert.deepEqual(pixel(5, 5), [0, 0, 255, 255]) // 親のみ
  assert.deepEqual(pixel(15, 15), [255, 0, 0, 255]) // 子Aのみ
  assert.deepEqual(pixel(35, 35), [0, 255, 0, 255]) // 重なりは後勝ち子B

  // 子Bを unmap → 子Aが見える
  client.send(req(10, 0, 8, (buf, v) => v.setUint32(4, CHILD_B, true)))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(pixel(35, 35), [255, 0, 0, 255])

  // 子Aを親の外へはみ出させて移動 → クリッピングされる
  mapWindow(client, CHILD_B)
  client.send(req(12, 0, 12 + 8, (buf, v) => { // ConfigureWindow x,y
    v.setUint32(4, CHILD_A, true)
    v.setUint16(8, 0b11, true)
    v.setUint32(12, 80, true)
    v.setUint32(16, 60, true)
  }))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(pixel(90, 70), [255, 0, 0, 255]) // はみ出し内側は赤
  assert.deepEqual(pixel(15, 15), [0, 0, 255, 255]) // 元位置は親の青

  // ConfigureNotify（StructureNotify 選択時）
  client.send(req(2, 0, 12 + 4, (buf, v) => { // ChangeWindowAttributes
    v.setUint32(4, WIN, true)
    v.setUint32(8, 1 << 11, true)
    v.setUint32(12, MASK.StructureNotify, true)
  }))
  client.drain()
  client.send(req(12, 0, 12 + 8, (buf, v) => { // ConfigureWindow w,h
    v.setUint32(4, WIN, true)
    v.setUint16(8, 0b1100, true)
    v.setUint32(12, 120, true)
    v.setUint32(16, 90, true)
  }))
  const events = client.drain()
  const configure = events.find((e) => e.code === 22)
  assert.ok(configure, 'ConfigureNotify が届く')
  assert.equal(configure.view.getUint16(20, true), 120)
  assert.equal(configure.view.getUint16(22, true), 90)
  assert.equal(compositor.surfaces[0].width, 120)
})

test('xwayland: XRender（QueryVersion/PictFormats/Composite/FillRectangles）', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)

  // QueryExtension RENDER
  const name = new TextEncoder().encode('RENDER')
  client.send(req(98, 0, 8 + 8, (buf, v) => {
    v.setUint16(4, name.length, true)
    buf.set(name, 8)
  }))
  let messages = client.drain()
  assert.equal(messages[0].bytes[8], 1) // present
  const renderOpcode = messages[0].bytes[9]
  assert.ok(renderOpcode >= 128)

  // QueryVersion
  client.send(req(renderOpcode, 0, 12, (buf, v) => {
    v.setUint32(4, 0, true)
    v.setUint32(8, 11, true)
  }))
  messages = client.drain()
  assert.equal(messages[0].code, 1)
  assert.equal(messages[0].view.getUint32(12, true), 11)

  // QueryPictFormats
  client.send(req(renderOpcode, 1, 4))
  messages = client.drain()
  const numFormats = messages[0].view.getUint32(8, true)
  assert.ok(numFormats >= 2)
  const argb32 = messages[0].view.getUint32(32, true)
  assert.equal(messages[0].bytes[32 + 5], 32) // depth

  const WIN = 0x400001
  const SRC_PIX = 0x400002
  const DST_PIC = 0x400003
  const SRC_PIC = 0x400004
  createWindow(client, WIN, 0x20, 0, 0, 20, 20)
  mapWindow(client, WIN)
  // src pixmap 10x10 を半透明赤で PutImage（depth32）
  client.send(req(53, 32, 16, (buf, v) => { // CreatePixmap
    v.setUint32(4, SRC_PIX, true)
    v.setUint32(8, WIN, true)
    v.setUint16(12, 10, true)
    v.setUint16(14, 10, true)
  }))
  const image = new Uint8Array(10 * 10 * 4)
  for (let i = 0; i < image.length; i += 4) {
    image[i] = 0; image[i + 1] = 0; image[i + 2] = 255; image[i + 3] = 128
  }
  client.send(req(72, 2, 24 + image.length, (buf, v) => {
    v.setUint32(4, SRC_PIX, true)
    v.setUint32(8, 0, true)
    v.setUint16(12, 10, true)
    v.setUint16(14, 10, true)
    buf[21] = 32
    buf.set(image, 24)
  }))
  // dst を白で FillRectangles（Src）してから src を Over
  for (const [pid, drawable] of [[DST_PIC, WIN], [SRC_PIC, SRC_PIX]]) {
    client.send(req(renderOpcode, 4, 20, (buf, v) => { // CreatePicture
      v.setUint32(4, pid, true)
      v.setUint32(8, drawable, true)
      v.setUint32(12, argb32, true)
      v.setUint32(16, 0, true)
    }))
  }
  client.send(req(renderOpcode, 26, 20 + 8, (buf, v) => { // FillRectangles
    buf[4] = 1 // PictOpSrc
    v.setUint32(8, DST_PIC, true)
    v.setUint16(12, 65535, true)
    v.setUint16(14, 65535, true)
    v.setUint16(16, 65535, true)
    v.setUint16(18, 65535, true)
    v.setInt16(20, 0, true)
    v.setInt16(22, 0, true)
    v.setUint16(24, 20, true)
    v.setUint16(26, 20, true)
  }))
  client.send(req(renderOpcode, 8, 36, (buf, v) => { // Composite Over
    buf[4] = 3 // PictOpOver
    v.setUint32(8, SRC_PIC, true)
    v.setUint32(12, 0, true) // mask None
    v.setUint32(16, DST_PIC, true)
    v.setUint16(32, 10, true)
    v.setUint16(34, 10, true)
  }))
  await new Promise((r) => setTimeout(r, 10))
  const data = compositor.surfaces[0].pixels
  // 半透明赤 over 白 ≒ (255, 127, 127)
  assert.equal(data[0], 255)
  assert.ok(Math.abs(data[1] - 127) <= 2, `g=${data[1]}`)
  assert.ok(Math.abs(data[2] - 127) <= 2, `b=${data[2]}`)
  // 範囲外は白のまま
  const outside = (15 * 20 + 15) * 4
  assert.deepEqual([...data.subarray(outside, outside + 4)], [255, 255, 255, 255])
})

test('xwayland: 照会系・Grab・WM_DELETE_WINDOW・SendEvent', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)

  const WIN = 0x400001
  const CHILD = 0x400002
  createWindow(client, WIN, 0x20, 0, 0, 200, 150,
    MASK.ButtonPress | MASK.PropertyChange)
  createWindow(client, CHILD, WIN, 20, 20, 50, 50, MASK.ButtonPress)
  mapWindow(client, CHILD)
  mapWindow(client, WIN)
  client.drain()

  // QueryTree
  client.send(req(15, 0, 8, (buf, v) => v.setUint32(4, WIN, true)))
  let messages = client.drain()
  assert.equal(messages[0].view.getUint16(16, true), 1)
  assert.equal(messages[0].view.getUint32(32, true), CHILD)

  // プロパティ: WM_PROTOCOLS に WM_DELETE_WINDOW を設定
  const intern = (name) => {
    const bytes = new TextEncoder().encode(name)
    client.send(req(16, 0, 8 + ((bytes.length + 3) & ~3), (buf, v) => {
      v.setUint16(4, bytes.length, true)
      buf.set(bytes, 8)
    }))
    return client.drain()[0].view.getUint32(8, true)
  }
  const wmProtocols = intern('WM_PROTOCOLS')
  const wmDelete = intern('WM_DELETE_WINDOW')
  client.send(req(18, 0, 24 + 4, (buf, v) => { // ChangeProperty
    v.setUint32(4, WIN, true)
    v.setUint32(8, wmProtocols, true)
    v.setUint32(12, 4, true) // ATOM
    buf[16] = 32
    v.setUint32(20, 1, true)
    v.setUint32(24, wmDelete, true)
  }))
  messages = client.drain()
  assert.ok(messages.find((e) => e.code === 28), 'PropertyNotify が届く')

  // ListProperties / GetProperty
  client.send(req(21, 0, 8, (buf, v) => v.setUint32(4, WIN, true)))
  messages = client.drain()
  assert.equal(messages[0].view.getUint16(8, true), 1)
  assert.equal(messages[0].view.getUint32(32, true), wmProtocols)
  client.send(req(20, 0, 24, (buf, v) => { // GetProperty
    v.setUint32(4, WIN, true)
    v.setUint32(8, wmProtocols, true)
    v.setUint32(12, 0, true)
    v.setUint32(16, 0, true)
    v.setUint32(20, 1, true)
  }))
  messages = client.drain()
  assert.equal(messages[0].detail, 32) // format
  assert.equal(messages[0].view.getUint32(32, true), wmDelete)

  // SetInputFocus / GetInputFocus
  client.send(req(42, 0, 12, (buf, v) => {
    v.setUint32(4, CHILD, true)
    v.setUint32(8, 0, true)
  }))
  client.send(req(43, 0, 4))
  messages = client.drain()
  assert.equal(messages[0].view.getUint32(8, true), CHILD)

  // QueryPointer
  const surface = compositor.surfaces[0]
  compositor.pointerMotion(surface.x + 30, surface.y + 30)
  client.drain()
  client.send(req(38, 0, 8, (buf, v) => v.setUint32(4, WIN, true)))
  messages = client.drain()
  assert.equal(messages[0].view.getUint32(12, true), CHILD) // child
  assert.equal(messages[0].view.getInt16(20, true), 30) // win-x

  // GrabPointer: 子の外をクリックしてもグラブ先（WIN）へ届く
  client.send(req(26, 0, 24, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint16(8, MASK.ButtonPress, true)
    buf[10] = 1; buf[11] = 1
  }))
  messages = client.drain()
  assert.equal(messages[0].detail, 0) // GrabSuccess
  compositor.pointerMotion(surface.x + 150, surface.y + 100)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  messages = client.drain()
  const press = messages.find((e) => e.code === 4)
  assert.ok(press)
  assert.equal(press.view.getUint32(12, true), WIN)
  client.send(req(27, 0, 8, (buf, v) => v.setUint32(4, 0, true)))

  // SendEvent: ClientMessage をそのまま配送（synthetic ビット付き）
  const event = new Uint8Array(32)
  const ev = new DataView(event.buffer)
  event[0] = 33
  event[1] = 32
  ev.setUint32(4, WIN, true)
  ev.setUint32(8, wmProtocols, true)
  ev.setUint32(12, wmDelete, true)
  client.send(req(25, 0, 44, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint32(8, 0, true)
    buf.set(event, 12)
  }))
  messages = client.drain()
  assert.equal(messages[0].code, 33 | 0x80)
  assert.equal(messages[0].view.getUint32(12, true), wmDelete)

  // 閉じる要求 → WM_DELETE_WINDOW の ClientMessage（破棄されない）
  compositor.closeSurface(surface)
  messages = client.drain()
  const close = messages.find((e) => e.code === 33)
  assert.ok(close, 'WM_DELETE_WINDOW が届く')
  assert.equal(close.view.getUint32(12, true), wmDelete)
  assert.equal(compositor.surfaces.length, 1)
})

function queryExtension(client, name) {
  const bytes = new TextEncoder().encode(name)
  client.send(req(98, 0, 8 + ((bytes.length + 3) & ~3), (buf, v) => {
    v.setUint16(4, bytes.length, true)
    buf.set(bytes, 8)
  }))
  const [reply] = client.drain()
  assert.equal(reply.code, 1)
  assert.equal(reply.bytes[8], 1, `${name} present`)
  return reply.bytes[9]
}

function internAtom(client, name) {
  const bytes = new TextEncoder().encode(name)
  client.send(req(16, 0, 8 + ((bytes.length + 3) & ~3), (buf, v) => {
    v.setUint16(4, bytes.length, true)
    buf.set(bytes, 8)
  }))
  const [reply] = client.drain()
  return reply.view.getUint32(8, true)
}

function surfacePixel(compositor, x, y) {
  const surface = compositor.surfaces[0]
  return [...surface.pixels.subarray(
    (y * surface.width + x) * 4, (y * surface.width + x) * 4 + 4)]
}

test('xwayland: MIT-SHM（Attach/PutImage/GetImage/Detach）', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const shmData = new Uint8Array(64 * 64 * 4)
  const client = x11Client(shim, { buffers: [{ handle: 7, buffer: shmData }] })
  setup(client)
  const WIN = 0x400001
  const GC = 0x400010
  createWindow(client, WIN, 0x20, 0, 0, 64, 64)
  createGc(client, GC, 0)
  mapWindow(client, WIN)
  client.drain()

  const shmOpcode = queryExtension(client, 'MIT-SHM')
  // QueryVersion
  client.send(req(shmOpcode, 0, 4))
  let [reply] = client.drain()
  assert.equal(reply.bytes[1], 1) // sharedPixmaps
  assert.equal(reply.view.getUint16(8, true), 1)
  // Attach（shmid=登録ハンドル7）
  const SEG = 0x400020
  client.send(req(shmOpcode, 1, 16, (buf, v) => {
    v.setUint32(4, SEG, true)
    v.setUint32(8, 7, true)
  }))
  // 共有バッファへ BGRA 赤を書いて PutImage（sendEvent=1）
  for (let i = 0; i < 16; i++) {
    shmData[i * 4] = 0; shmData[i * 4 + 1] = 0
    shmData[i * 4 + 2] = 255; shmData[i * 4 + 3] = 255
  }
  client.send(req(shmOpcode, 3, 40, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint32(8, GC, true)
    v.setUint16(12, 4, true); v.setUint16(14, 4, true) // total
    v.setUint16(20, 4, true); v.setUint16(22, 4, true) // src size
    v.setInt16(24, 10, true); v.setInt16(26, 10, true) // dst
    buf[28] = 24; buf[29] = 2; buf[30] = 1 // depth/format/sendEvent
    v.setUint32(32, SEG, true)
  }))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(surfacePixel(compositor, 11, 11), [255, 0, 0, 255])
  const events = client.drain()
  assert.ok(events.find((e) => e.code === 96), 'ShmCompletion が届く')

  // GetImage で読み戻す（offset 1024 へ）
  client.send(req(shmOpcode, 4, 32, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setInt16(8, 10, true); v.setInt16(10, 10, true)
    v.setUint16(12, 4, true); v.setUint16(14, 4, true)
    v.setUint32(16, 0xffffffff, true)
    buf[20] = 2
    v.setUint32(24, SEG, true)
    v.setUint32(28, 1024, true)
  }))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint32(12, true), 64) // size
  assert.deepEqual([...shmData.subarray(1024, 1028)], [0, 0, 255, 255])

  // Detach 後は PutImage が効かない
  client.send(req(shmOpcode, 2, 8, (buf, v) => v.setUint32(4, SEG, true)))
  for (let i = 0; i < 16; i++) shmData[i * 4 + 1] = 255 // 緑化
  client.send(req(shmOpcode, 3, 40, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint32(8, GC, true)
    v.setUint16(12, 4, true); v.setUint16(14, 4, true)
    v.setUint16(20, 4, true); v.setUint16(22, 4, true)
    v.setInt16(24, 10, true); v.setInt16(26, 10, true)
    buf[28] = 24; buf[29] = 2
    v.setUint32(32, SEG, true)
  }))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(surfacePixel(compositor, 11, 11), [255, 0, 0, 255])
})

test('xwayland: XInput2（QueryVersion/SelectEvents/QueryDevice/配送）', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)
  const WIN = 0x400001
  createWindow(client, WIN, 0x20, 0, 0, 200, 150)
  mapWindow(client, WIN)
  client.drain()

  const xiOpcode = queryExtension(client, 'XInputExtension')
  client.send(req(xiOpcode, 47, 8, (buf, v) => { // XIQueryVersion 2.0
    v.setUint16(4, 2, true); v.setUint16(6, 0, true)
  }))
  let [reply] = client.drain()
  assert.equal(reply.view.getUint16(8, true), 2)
  assert.ok(reply.view.getUint16(10, true) >= 2)

  // XIQueryDevice（全デバイス）
  client.send(req(xiOpcode, 48, 8, (buf, v) => v.setUint16(4, 0, true)))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint16(8, true), 4) // num_devices
  assert.equal(reply.view.getUint16(32, true), 2) // 先頭 deviceid

  // XISelectEvents: Motion(6)/ButtonPress(4)/KeyPress(2)
  const mask = (1 << 6) | (1 << 4) | (1 << 2)
  client.send(req(xiOpcode, 46, 12 + 8, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint16(8, 1, true)
    v.setUint16(12, 1, true) // deviceid=AllMasterDevices
    v.setUint16(14, 1, true) // mask_len
    v.setUint32(16, mask, true)
  }))
  client.send(req(xiOpcode, 60, 8, (buf, v) => v.setUint32(4, WIN, true)))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint16(8, true), 1)
  assert.equal(reply.view.getUint32(36, true), mask)

  const surface = compositor.surfaces[0]
  compositor.pointerMotion(surface.x + 30, surface.y + 40)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  compositor.key(30, true)
  compositor.key(30, false)
  const events = client.drain().filter((e) => e.code === 35)
  const byType = (t) => events.find((e) => e.view.getUint16(8, true) === t)
  const motion = byType(6)
  assert.ok(motion, 'XI_Motion が届く')
  assert.equal(motion.bytes[1], xiOpcode)
  assert.equal(motion.view.getUint32(24, true), WIN)
  assert.equal(motion.view.getInt32(40, true) >> 16, 30) // event_x
  const button = byType(4)
  assert.ok(button, 'XI_ButtonPress が届く')
  assert.equal(button.view.getUint32(16, true), 1) // detail
  const key = byType(2)
  assert.ok(key, 'XI_KeyPress が届く')
  assert.equal(key.view.getUint32(16, true), 38) // keycode
  assert.equal(key.view.getUint16(10, true), 3) // deviceid keyboard
})

test('xwayland: フォントグリフ描画（PolyText8/ImageText8/QueryFont）', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)
  const WIN = 0x400001
  const GC = 0x400010
  createWindow(client, WIN, 0x20, 0, 0, 100, 60)
  createGc(client, GC, 0xffffff)
  mapWindow(client, WIN)
  client.drain()

  // QueryFont メトリクス
  client.send(req(47, 0, 8, (buf, v) => v.setUint32(4, 0x400020, true)))
  const [reply] = client.drain()
  assert.equal(reply.view.getInt16(52, true), 10) // font-ascent
  assert.equal(reply.view.getInt16(54, true), 3) // font-descent
  assert.equal(reply.view.getInt16(28, true), 8) // max-bounds width

  // PolyText8 "Hi" baseline y=20
  const text = new TextEncoder().encode('Hi')
  client.send(req(74, 0, 24, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint32(8, GC, true)
    v.setInt16(12, 10, true); v.setInt16(14, 20, true)
    buf[16] = text.length; buf[17] = 0
    buf.set(text, 18)
  }))
  await new Promise((r) => setTimeout(r, 10))
  // 'H' の左縦棒（x=12 前後、baseline-7 付近）が白い
  let white = 0
  for (let y = 10; y < 23; y++) {
    for (let x = 10; x < 26; x++) {
      if (surfacePixel(compositor, x, y)[0] === 255) white++
    }
  }
  assert.ok(white > 10, `グリフが描かれている (white=${white})`)
  assert.ok(white < 16 * 13, 'セル全体が塗られていない')

  // ImageText8: 背景（GC background 既定白）でセルが塗られる
  client.send(req(56, 0, 12 + 8, (buf, v) => { // ChangeGC fg=黒 bg=赤
    v.setUint32(4, GC, true)
    v.setUint32(8, (1 << 2) | (1 << 3), true)
    v.setUint32(12, 0x000000, true)
    v.setUint32(16, 0xff0000, true)
  }))
  client.send(req(76, 1, 16 + 4, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint32(8, GC, true)
    v.setInt16(12, 40, true); v.setInt16(14, 20, true)
    buf[16] = 0x20 // space
  }))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(surfacePixel(compositor, 41, 15), [255, 0, 0, 255])
})

test('xwayland: セレクション転送（接続またぎ TARGETS/UTF8_STRING）', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const owner = x11Client(shim)
  const requestor = x11Client(shim)
  setup(owner)
  setup(requestor)
  const OWNER_WIN = 0x400001
  const REQ_WIN = 0x500001
  createWindow(owner, OWNER_WIN, 0x20, 0, 0, 50, 50)
  createWindow(requestor, REQ_WIN, 0x20, 60, 0, 50, 50)
  mapWindow(owner, OWNER_WIN)
  mapWindow(requestor, REQ_WIN)
  owner.drain(); requestor.drain()

  const clipboard = internAtom(owner, 'CLIPBOARD')
  const targets = internAtom(owner, 'TARGETS')
  const utf8 = internAtom(owner, 'UTF8_STRING')
  const xsel = internAtom(requestor, 'XSEL_DATA')
  // atom は接続間で共有される
  assert.equal(internAtom(requestor, 'CLIPBOARD'), clipboard)

  owner.send(req(22, 0, 16, (buf, v) => { // SetSelectionOwner
    v.setUint32(4, OWNER_WIN, true)
    v.setUint32(8, clipboard, true)
  }))
  requestor.send(req(23, 0, 8, (buf, v) => // GetSelectionOwner
    v.setUint32(4, clipboard, true)))
  let [reply] = requestor.drain()
  assert.equal(reply.view.getUint32(8, true), OWNER_WIN)

  const convertAndRespond = (target, type, format, data) => {
    requestor.send(req(24, 0, 24, (buf, v) => { // ConvertSelection
      v.setUint32(4, REQ_WIN, true)
      v.setUint32(8, clipboard, true)
      v.setUint32(12, target, true)
      v.setUint32(16, xsel, true)
    }))
    const request = owner.drain().find((e) => e.code === 30)
    assert.ok(request, 'SelectionRequest が所有者へ届く')
    assert.equal(request.view.getUint32(12, true), REQ_WIN)
    assert.equal(request.view.getUint32(20, true), target)
    assert.equal(request.view.getUint32(24, true), xsel)
    // 所有者: ChangeProperty + SendEvent(SelectionNotify)
    owner.send(req(18, 0, 24 + ((data.length + 3) & ~3), (buf, v) => {
      v.setUint32(4, REQ_WIN, true)
      v.setUint32(8, xsel, true)
      v.setUint32(12, type, true)
      buf[16] = format
      v.setUint32(20, data.length / (format / 8), true)
      buf.set(data, 24)
    }))
    owner.send(req(25, 0, 44, (buf, v) => { // SendEvent
      v.setUint32(4, REQ_WIN, true)
      v.setUint32(8, 0, true)
      buf[12] = 31 // SelectionNotify
      v.setUint32(12 + 8, REQ_WIN, true)
      v.setUint32(12 + 12, clipboard, true)
      v.setUint32(12 + 16, target, true)
      v.setUint32(12 + 20, xsel, true)
    }))
    const notify = requestor.drain()
      .find((e) => (e.code & 0x7f) === 31)
    assert.ok(notify, 'SelectionNotify が要求者へ届く')
    assert.equal(notify.view.getUint32(20, true), xsel)
    requestor.send(req(20, 1, 24, (buf, v) => { // GetProperty delete=1
      v.setUint32(4, REQ_WIN, true)
      v.setUint32(8, xsel, true)
      v.setUint32(12, 0, true) // AnyPropertyType
      v.setUint32(20, 1024, true)
    }))
    const [prop] = requestor.drain()
    return prop
  }

  // TARGETS
  const targetsData = new Uint8Array(12)
  const tv = new DataView(targetsData.buffer)
  tv.setUint32(0, targets, true)
  tv.setUint32(4, utf8, true)
  tv.setUint32(8, 31, true) // STRING
  let prop = convertAndRespond(targets, 4, 32, targetsData) // type=ATOM
  assert.equal(prop.view.getUint32(8, true), 4)
  assert.equal(prop.view.getUint32(32 + 4, true), utf8)

  // UTF8_STRING
  prop = convertAndRespond(utf8, utf8, 8,
    new TextEncoder().encode('こんにちは'))
  assert.equal(prop.view.getUint32(8, true), utf8)
  const len = prop.view.getUint32(16, true)
  assert.equal(new TextDecoder().decode(prop.bytes.subarray(32, 32 + len)),
    'こんにちは')

  // 所有者なし → SelectionNotify property=None
  const primary = 1
  requestor.send(req(24, 0, 24, (buf, v) => {
    v.setUint32(4, REQ_WIN, true)
    v.setUint32(8, primary, true)
    v.setUint32(12, utf8, true)
    v.setUint32(16, xsel, true)
  }))
  const notify = requestor.drain().find((e) => e.code === 31)
  assert.ok(notify)
  assert.equal(notify.view.getUint32(20, true), 0)
})

test('xwayland: XRender Trapezoids/Triangles/Glyphs/Gradient', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)
  const WIN = 0x400001
  const DST = 0x400100
  const SOLID = 0x400101
  createWindow(client, WIN, 0x20, 0, 0, 100, 80)
  mapWindow(client, WIN)
  client.drain()
  const renderOpcode = queryExtension(client, 'RENDER')
  const fixed = (v, o, value) => v.setInt32(o, Math.round(value * 65536), true)

  client.send(req(renderOpcode, 4, 20, (buf, v) => { // CreatePicture dst
    v.setUint32(4, DST, true)
    v.setUint32(8, WIN, true)
    v.setUint32(12, 0x1001, true)
  }))
  client.send(req(renderOpcode, 33, 20, (buf, v) => { // CreateSolidFill 赤
    v.setUint32(4, SOLID, true)
    v.setUint16(8, 65535, true); v.setUint16(14, 65535, true)
  }))
  // Trapezoids: 矩形台形 (10,10)-(30,30)
  client.send(req(renderOpcode, 10, 24 + 40, (buf, v) => {
    buf[4] = 3 // Over
    v.setUint32(8, SOLID, true)
    v.setUint32(12, DST, true)
    v.setUint32(16, 0x1002, true) // maskFormat A8
    fixed(v, 24, 10); fixed(v, 28, 30) // top/bottom
    fixed(v, 32, 10); fixed(v, 36, 10); fixed(v, 40, 10); fixed(v, 44, 30)
    fixed(v, 48, 30); fixed(v, 52, 10); fixed(v, 56, 30); fixed(v, 60, 30)
  }))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(surfacePixel(compositor, 20, 20), [255, 0, 0, 255])
  assert.notDeepEqual(surfacePixel(compositor, 5, 5), [255, 0, 0, 255])

  // Triangles: (40,10) (60,10) (50,30)
  client.send(req(renderOpcode, 11, 24 + 24, (buf, v) => {
    buf[4] = 3
    v.setUint32(8, SOLID, true)
    v.setUint32(12, DST, true)
    v.setUint32(16, 0x1002, true)
    fixed(v, 24, 40); fixed(v, 28, 10)
    fixed(v, 32, 60); fixed(v, 36, 10)
    fixed(v, 40, 50); fixed(v, 44, 30)
  }))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(surfacePixel(compositor, 50, 15), [255, 0, 0, 255])
  assert.notDeepEqual(surfacePixel(compositor, 41, 29), [255, 0, 0, 255])

  // Gradient: 左赤→右青を Composite で (0,40,100,20) へ
  const GRAD = 0x400102
  client.send(req(renderOpcode, 34, 28 + 8 + 16, (buf, v) => {
    v.setUint32(4, GRAD, true)
    fixed(v, 8, 0); fixed(v, 12, 0)
    fixed(v, 16, 100); fixed(v, 20, 0)
    v.setUint32(24, 2, true)
    fixed(v, 28, 0); fixed(v, 32, 1)
    v.setUint16(36, 65535, true); v.setUint16(42, 65535, true) // 赤
    v.setUint16(44 + 4, 65535, true); v.setUint16(44 + 6, 65535, true) // 青
  }))
  client.send(req(renderOpcode, 8, 36, (buf, v) => { // Composite
    buf[4] = 1 // Src
    v.setUint32(8, GRAD, true)
    v.setUint32(16, DST, true)
    v.setInt16(28, 0, true); v.setInt16(30, 40, true)
    v.setUint16(32, 100, true); v.setUint16(34, 20, true)
  }))
  await new Promise((r) => setTimeout(r, 10))
  const left = surfacePixel(compositor, 2, 50)
  const right = surfacePixel(compositor, 97, 50)
  assert.ok(left[0] > 200 && left[2] < 60, `左は赤寄り ${left}`)
  assert.ok(right[2] > 200 && right[0] < 60, `右は青寄り ${right}`)

  // Glyphs: 4x4 全面アルファのグリフを (70,60) へ
  const GS = 0x400103
  client.send(req(renderOpcode, 17, 12, (buf, v) => { // CreateGlyphSet
    v.setUint32(4, GS, true)
    v.setUint32(8, 0x1002, true)
  }))
  client.send(req(renderOpcode, 20, 12 + 4 + 12 + 16, (buf, v) => {
    v.setUint32(4, GS, true)
    v.setUint32(8, 1, true)
    v.setUint32(12, 65, true) // glyph id 'A'
    v.setUint16(16, 4, true); v.setUint16(18, 4, true) // w/h
    v.setInt16(20, 0, true); v.setInt16(22, 4, true) // x/y
    v.setInt16(24, 5, true); v.setInt16(26, 0, true) // xOff/yOff
    buf.fill(255, 28, 44)
  }))
  client.send(req(renderOpcode, 23, 28 + 8 + 4, (buf, v) => {
    buf[4] = 3 // Over
    v.setUint32(8, SOLID, true)
    v.setUint32(12, DST, true)
    v.setUint32(16, 0x1002, true)
    v.setUint32(20, GS, true)
    buf[28] = 1 // elt len
    v.setInt16(32, 70, true); v.setInt16(34, 64, true) // dx/dy
    buf[36] = 65
  }))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(surfacePixel(compositor, 71, 61), [255, 0, 0, 255])
})

test('xwayland: 追加拡張（RANDR/XFIXES/Composite/DAMAGE/SHAPE/SYNC/GLX）', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)
  const WIN = 0x400001
  const GC = 0x400010
  createWindow(client, WIN, 0x20, 0, 0, 100, 80)
  createGc(client, GC, 0xff0000)
  mapWindow(client, WIN)
  client.drain()

  // 全拡張 present + first_event が 64..127
  for (const name of ['RANDR', 'XFIXES', 'Composite', 'DAMAGE',
    'SHAPE', 'SYNC', 'MIT-SHM', 'XInputExtension', 'RENDER']) {
    const bytes = new TextEncoder().encode(name)
    client.send(req(98, 0, 8 + ((bytes.length + 3) & ~3), (buf, v) => {
      v.setUint16(4, bytes.length, true)
      buf.set(bytes, 8)
    }))
    const [reply] = client.drain()
    assert.equal(reply.bytes[8], 1, `${name} present`)
    assert.ok(reply.bytes[10] < 128, `${name} first_event < 128`)
  }

  const randr = queryExtension(client, 'RANDR')
  client.send(req(randr, 0, 8, (buf, v) => { // QueryVersion 1.6
    v.setUint32(4, 1, true)
  }))
  let [reply] = client.drain()
  assert.equal(reply.view.getUint32(8, true), 1)
  client.send(req(randr, 25, 8, (buf, v) => // GetScreenResourcesCurrent
    v.setUint32(4, 0x20, true)))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint16(16, true), 1) // numCrtcs
  assert.equal(reply.view.getUint16(18, true), 1) // numOutputs
  client.send(req(randr, 16, 12, (buf, v) => { // GetCrtcInfo
    v.setUint32(4, 0x300, true)
  }))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint16(16, true), 800) // width
  assert.equal(reply.view.getUint16(18, true), 600) // height

  const xfixes = queryExtension(client, 'XFIXES')
  client.send(req(xfixes, 0, 12, (buf, v) => {
    v.setUint32(4, 6, true)
  }))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint32(8, true), 6)

  const composite = queryExtension(client, 'Composite')
  client.send(req(composite, 7, 8, (buf, v) => // GetOverlayWindow
    v.setUint32(4, 0x20, true)))
  ;[reply] = client.drain()
  assert.notEqual(reply.view.getUint32(8, true), 0)

  // DAMAGE: Create 後の描画で DamageNotify
  const damage = queryExtension(client, 'DAMAGE')
  const DAMAGE_ID = 0x400020
  client.send(req(damage, 1, 16, (buf, v) => {
    v.setUint32(4, DAMAGE_ID, true)
    v.setUint32(8, WIN, true)
    buf[12] = 2 // BoundingBox
  }))
  fillRect(client, WIN, GC, 0, 0, 10, 10)
  let events = client.drain()
  const notify = events.find((e) => e.code === 100)
  assert.ok(notify, 'DamageNotify が届く')
  assert.equal(notify.view.getUint32(8, true), DAMAGE_ID)

  // SHAPE: Rectangles → QueryExtents / GetRectangles
  const shape = queryExtension(client, 'SHAPE')
  client.send(req(shape, 1, 16 + 8, (buf, v) => { // Rectangles Set bounding
    buf[4] = 0 // op Set
    buf[5] = 0 // kind Bounding
    buf[6] = 0 // ordering
    v.setUint32(8, WIN, true)
    v.setInt16(16, 5, true); v.setInt16(18, 6, true)
    v.setUint16(20, 50, true); v.setUint16(22, 40, true)
  }))
  client.send(req(shape, 5, 8, (buf, v) => v.setUint32(4, WIN, true)))
  reply = client.drain().find((e) => e.code === 1)
  assert.equal(reply.bytes[8], 1) // boundingShaped
  assert.equal(reply.view.getUint16(16, true), 50)
  client.send(req(shape, 8, 12, (buf, v) => { // GetRectangles bounding
    v.setUint32(4, WIN, true)
    buf[8] = 0
  }))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint32(8, true), 1)
  assert.equal(reply.view.getInt16(32, true), 5)

  // SYNC: counter + alarm
  const sync = queryExtension(client, 'SYNC')
  const COUNTER = 0x400030
  const ALARM = 0x400031
  client.send(req(sync, 0, 8, (buf, v) => { buf[4] = 3; buf[5] = 1 }))
  client.drain()
  client.send(req(sync, 2, 16, (buf, v) => { // CreateCounter =0
    v.setUint32(4, COUNTER, true)
  }))
  client.send(req(sync, 7, 12 + 4 + 8 + 4, (buf, v) => { // CreateAlarm
    v.setUint32(4, ALARM, true)
    v.setUint32(8, 0b111, true) // counter|value|testType
    v.setUint32(12, COUNTER, true)
    v.setUint32(16, 10, true) // value lo
    v.setUint32(24, 2, true) // testType >=
  }))
  client.drain()
  client.send(req(sync, 3, 16, (buf, v) => { // SetCounter =10
    v.setUint32(4, COUNTER, true)
    v.setUint32(8, 10, true)
  }))
  events = client.drain()
  assert.ok(events.find((e) => e.code === 103), 'AlarmNotify が届く')

  // GLX: present=1 で名乗ると実 GTK/Mesa が落ちるため名乗らない。
  // ハンドラ自体は直接 opcode (138) で照会応答する
  const glx = 138
  client.send(req(glx, 7, 12, (buf, v) => {
    v.setUint32(4, 1, true); v.setUint32(8, 4, true)
  }))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint32(8, true), 1)
  client.send(req(glx, 21, 12, (buf, v) => v.setUint32(4, 0x20, true)))
  ;[reply] = client.drain()
  assert.ok(reply.view.getUint32(8, true) >= 1) // numFBConfigs
  assert.equal(shim.unsupported.length, 0)
})

test('xwayland: XI グラブ/プロパティ/階層/Raw イベント', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)
  const WIN = 0x400001
  const GRABWIN = 0x400002
  createWindow(client, WIN, 0x20, 0, 0, 200, 150)
  createWindow(client, GRABWIN, WIN, 150, 100, 40, 40)
  mapWindow(client, WIN)
  mapWindow(client, GRABWIN)
  client.drain()
  const xi = queryExtension(client, 'XInputExtension')

  // XISelectEvents: WIN に ButtonPress、root に RawMotion/RawKeyPress
  const select = (wid, deviceid, mask) => client.send(
    req(xi, 46, 12 + 8, (buf, v) => {
      v.setUint32(4, wid, true)
      v.setUint16(8, 1, true)
      v.setUint16(12, deviceid, true)
      v.setUint16(14, 1, true)
      v.setUint32(16, mask, true)
    }))
  select(WIN, 1, 1 << 4)
  select(0x20, 0, (1 << 17) | (1 << 13))
  client.drain()

  const surface = compositor.surfaces[0]
  compositor.pointerMotion(surface.x + 30, surface.y + 40)
  compositor.key(30, true)
  let events = client.drain().filter((e) => e.code === 35)
  assert.ok(events.find((e) => e.view.getUint16(8, true) === 17),
    'RawMotion が届く')
  const rawKey = events.find((e) => e.view.getUint16(8, true) === 13)
  assert.ok(rawKey, 'RawKeyPress が届く')
  assert.equal(rawKey.view.getUint32(16, true), 38)

  // プロパティ: Change → List → Get → Delete
  const atom = internAtom(client, 'Device Node')
  const typeAtom = internAtom(client, 'STRING')
  const value = new TextEncoder().encode('/dev/input/event0')
  client.send(req(xi, 57, 20 + ((value.length + 3) & ~3), (buf, v) => {
    v.setUint16(4, 4, true) // deviceid
    buf[6] = 0 // mode Replace
    buf[7] = 8 // format
    v.setUint32(8, atom, true)
    v.setUint32(12, typeAtom, true)
    v.setUint32(16, value.length, true)
    buf.set(value, 20)
  }))
  client.send(req(xi, 56, 8, (buf, v) => v.setUint16(4, 4, true)))
  let [reply] = client.drain()
  assert.equal(reply.view.getUint16(8, true), 1)
  assert.equal(reply.view.getUint32(32, true), atom)
  client.send(req(xi, 59, 24, (buf, v) => {
    v.setUint16(4, 4, true)
    v.setUint32(8, atom, true)
    v.setUint32(12, 0, true) // type Any
    v.setUint32(16, 0, true)
    v.setUint32(20, 100, true)
  }))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint32(16, true), value.length)
  assert.equal(new TextDecoder().decode(
    reply.bytes.subarray(32, 32 + value.length)), '/dev/input/event0')
  client.send(req(xi, 58, 12, (buf, v) => {
    v.setUint16(4, 4, true)
    v.setUint32(8, atom, true)
  }))
  client.send(req(xi, 56, 8, (buf, v) => v.setUint16(4, 4, true)))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint16(8, true), 0)

  // 階層変更: Hierarchy 選択者へイベント
  select(WIN, 0, (1 << 11) | (1 << 4))
  client.drain()
  client.send(req(xi, 43, 8, (buf, v) => v.setUint32(4, 0, true)))
  events = client.drain().filter((e) => e.code === 35)
  assert.ok(events.find((e) => e.view.getUint16(8, true) === 11),
    'Hierarchy イベントが届く')

  // グラブ: GRABWIN へ XI グラブ中は WIN 上のクリックも GRABWIN へ
  select(GRABWIN, 1, 1 << 4)
  client.send(req(xi, 51, 28, (buf, v) => { // XIGrabDevice
    v.setUint32(4, GRABWIN, true)
    v.setUint16(16, 2, true) // deviceid pointer
    buf[20] = 0 // mode
    buf[21] = 0 // paired
    buf[22] = 0 // ownerEvents false
    v.setUint32(24, 1 << 4, true) // eventMask ButtonPress
  }))
  ;[reply] = client.drain()
  assert.equal(reply.bytes[8], 0) // status Success
  compositor.pointerMotion(surface.x + 30, surface.y + 40)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  events = client.drain().filter((e) => e.code === 35)
  const grabbed = events.filter((e) => e.view.getUint16(8, true) === 4)
  assert.equal(grabbed.length, 1)
  assert.equal(grabbed[0].view.getUint32(24, true), GRABWIN)
  client.send(req(xi, 52, 12, (buf, v) => v.setUint16(8, 2, true)))
  client.drain()
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  events = client.drain().filter((e) => e.code === 35)
  const ungrabbed = events.filter((e) => e.view.getUint16(8, true) === 4)
  assert.equal(ungrabbed.length, 1)
  assert.equal(ungrabbed[0].view.getUint32(24, true), WIN)
})

test('xwayland: SetPictureTransform / XY PutImage / SHM AttachFd・CreateSegment', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const shmData = new Uint8Array(64 * 64 * 4)
  const client = x11Client(shim, { buffers: [{ handle: 9, buffer: shmData }] })
  setup(client)
  const WIN = 0x400001
  const GC = 0x400010
  createWindow(client, WIN, 0x20, 0, 0, 100, 80)
  createGc(client, GC, 0xff0000) // fg 赤
  client.send(req(56, 0, 12 + 4, (buf, v) => { // ChangeGC bg=黒
    v.setUint32(4, GC, true)
    v.setUint32(8, 1 << 3, true)
    v.setUint32(12, 0x000000, true)
  }))
  mapWindow(client, WIN)
  client.drain()
  await new Promise((r) => setTimeout(r, 10))

  // XYBitmap: 8x2、左半分 1（fg 赤）右半分 0（bg 黒）
  const bitmap = new Uint8Array([0xf0, 0, 0, 0, 0xf0, 0, 0, 0])
  client.send(req(72, 0, 24 + bitmap.length, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint32(8, GC, true)
    v.setUint16(12, 8, true); v.setUint16(14, 2, true)
    v.setInt16(16, 0, true); v.setInt16(18, 0, true)
    buf[20] = 0 // leftPad
    buf[21] = 1 // depth
    buf.set(bitmap, 24)
  }))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(surfacePixel(compositor, 1, 1), [255, 0, 0, 255])
  assert.deepEqual(surfacePixel(compositor, 6, 1), [0, 0, 0, 255])

  // XYPixmap depth24: 全プレーン 1 → 白
  const plane = new Uint8Array(4 * 2)
  plane.fill(0xff)
  const xyData = new Uint8Array(plane.length * 24)
  for (let i = 0; i < 24; i++) xyData.set(plane, i * plane.length)
  client.send(req(72, 1, 24 + xyData.length, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint32(8, GC, true)
    v.setUint16(12, 8, true); v.setUint16(14, 2, true)
    v.setInt16(16, 0, true); v.setInt16(18, 10, true)
    buf[21] = 24
    buf.set(xyData, 24)
  }))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(surfacePixel(compositor, 3, 11), [255, 255, 255, 255])

  // SetPictureTransform: src を 2 倍スケールで Composite
  const render = queryExtension(client, 'RENDER')
  const SRC_PIX = 0x400020
  const SRC_PIC = 0x400021
  const DST_PIC = 0x400022
  client.send(req(53, 24, 16, (buf, v) => { // CreatePixmap 4x4
    v.setUint32(4, SRC_PIX, true)
    v.setUint32(8, WIN, true)
    v.setUint16(12, 4, true); v.setUint16(14, 4, true)
  }))
  // pixmap 左半分赤・右半分青
  const img = new Uint8Array(4 * 4 * 4)
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const p = (y * 4 + x) * 4
      if (x < 2) { img[p + 2] = 255 } else { img[p] = 255 }
      img[p + 3] = 255
    }
  }
  client.send(req(72, 2, 24 + img.length, (buf, v) => {
    v.setUint32(4, SRC_PIX, true)
    v.setUint32(8, GC, true)
    v.setUint16(12, 4, true); v.setUint16(14, 4, true)
    buf[21] = 32
    buf.set(img, 24)
  }))
  const createPicture = (pid, drawable, format) =>
    client.send(req(render, 4, 20, (buf, v) => {
      v.setUint32(4, pid, true)
      v.setUint32(8, drawable, true)
      v.setUint32(12, format, true)
    }))
  createPicture(SRC_PIC, SRC_PIX, 0x1000)
  createPicture(DST_PIC, WIN, 0x1001)
  client.send(req(render, 28, 44, (buf, v) => { // SetPictureTransform 2x
    v.setUint32(4, SRC_PIC, true)
    const f = (o, value) => v.setInt32(o, value * 65536, true)
    f(8, 2); f(12, 0); f(16, 0)
    f(20, 0); f(24, 2); f(28, 0)
    f(32, 0); f(36, 0); f(40, 1)
  }))
  client.send(req(render, 8, 36, (buf, v) => { // Composite Src 8x8 at (20,20)
    buf[4] = 1
    v.setUint32(8, SRC_PIC, true)
    v.setUint32(12, 0, true)
    v.setUint32(16, DST_PIC, true)
    v.setInt16(28, 20, true); v.setInt16(30, 20, true)
    v.setUint16(32, 8, true); v.setUint16(34, 8, true)
  }))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(surfacePixel(compositor, 21, 21), [255, 0, 0, 255])
  assert.deepEqual(surfacePixel(compositor, 26, 21), [0, 0, 255, 255])

  // MIT-SHM AttachFd（ハンドル置換）と CreateSegment
  const shm = queryExtension(client, 'MIT-SHM')
  const SEG = 0x400030
  client.send(req(shm, 6, 16, (buf, v) => { // AttachFd handle=9
    v.setUint32(4, SEG, true)
    v.setUint32(8, 9, true)
  }))
  // shmData に緑 4x4 を書いて PutImage
  for (let i = 0; i < 4 * 4; i++) {
    shmData[i * 4 + 1] = 255
    shmData[i * 4 + 3] = 255
  }
  client.send(req(shm, 3, 40, (buf, v) => { // PutImage
    v.setUint32(4, WIN, true)
    v.setUint32(8, GC, true)
    v.setUint16(12, 4, true); v.setUint16(14, 4, true)
    v.setUint16(20, 4, true); v.setUint16(22, 4, true)
    v.setInt16(24, 40, true); v.setInt16(26, 40, true)
    buf[28] = 32; buf[29] = 2; buf[30] = 1 // sendEvent
    v.setUint32(32, SEG, true)
  }))
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(surfacePixel(compositor, 41, 41), [0, 255, 0, 255])
  let events = client.drain()
  assert.ok(events.find((e) => e.code === 96), 'ShmCompletion (96) が届く')

  const SEG2 = 0x400031
  client.send(req(shm, 7, 16, (buf, v) => { // CreateSegment 1024B
    v.setUint32(4, SEG2, true)
    v.setUint32(8, 1024, true)
  }))
  const [reply] = client.drain()
  assert.equal(reply.view.getUint32(8, true), SEG2) // ハンドル返却
  assert.equal(shim.unsupported.length, 0)
})

test('xwayland: XKEYBOARD（UseExtension/GetState/GetMap）', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)
  client.drain()
  const xkb = queryExtension(client, 'XKEYBOARD')
  assert.ok(xkb > 0, 'XKEYBOARD present')
  // UseExtension (minor 0)
  client.send(req(xkb, 0, 8, (buf, v) => {
    v.setUint16(4, 1, true); v.setUint16(6, 0, true)
  }))
  let [reply] = client.drain()
  assert.equal(reply.bytes[1], 1) // supported
  assert.equal(reply.view.getUint16(8, true), 1) // serverMajor
  // GetState (minor 4。3 は欠番)
  client.send(req(xkb, 4, 8, (buf, v) => v.setUint16(4, 0x100, true)))
  ;[reply] = client.drain()
  assert.equal(reply.code, 1)
  // GetMap (minor 8) types|syms|modmap
  client.send(req(xkb, 8, 28, (buf, v) => {
    v.setUint16(4, 0x100, true) // deviceSpec = XkbUseCoreKbd
    v.setUint16(6, 1 | 2 | 4, true) // full
  }))
  ;[reply] = client.drain()
  assert.equal(reply.bytes[10], 8) // minKeyCode
  assert.equal(reply.bytes[11], 255) // maxKeyCode
  assert.equal(reply.view.getUint16(12, true), 1 | 2 | 4) // present
  assert.equal(reply.bytes[15], 24) // nTypes
  assert.equal(reply.bytes[20], 248) // nKeySyms
  assert.equal(reply.bytes[33], 11) // totalModMapKeys（疎な対の数）
  // sym map + keysym はキーごとに交互: types 40B の後に keycode 38 ('a')
  // まで 30 キー分（各 16B）進んだ位置に ktIndex/groupInfo/width/nSyms
  const symOff = 40 + 216 + 30 * 16 // header + types + 30 keys
  assert.equal(reply.bytes[symOff], 2) // ktIndex = ALPHABETIC
  assert.equal(reply.bytes[symOff + 5], 2) // width
  assert.equal(reply.view.getUint32(symOff + 8, true), 0x61) // 'a'
  assert.equal(reply.view.getUint32(symOff + 12, true), 0x41) // 'A'
  // modmap 末尾: (keycode, mask) 対。Shift_L(50) -> 1 を含む
  const modOff = reply.bytes.length - 24
  const pairs = []
  for (let i = 0; i < 11; i++) {
    pairs.push([reply.bytes[modOff + i * 2], reply.bytes[modOff + i * 2 + 1]])
  }
  assert.ok(pairs.some(([kc, m]) => kc === 50 && m === 1))
  assert.equal(shim.unsupported.length, 0)
})

test('xwayland: XKB イベント配送・GetNames・GetGeometry・ListComponents', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)
  const WIN = 0x400001
  createWindow(client, WIN, 0x20, 0, 0, 100, 100, MASK.KeyPress)
  mapWindow(client, WIN)
  client.drain()
  const xkb = queryExtension(client, 'XKEYBOARD')
  // SelectEvents: StateNotify(1<<2) + MapNotify(1<<1) を選択
  client.send(req(xkb, 1, 16, (buf, v) => {
    v.setUint16(4, 0x100, true)
    v.setUint16(6, 0xffff, true) // affectWhich
    v.setUint16(8, 0, true) // clear
    v.setUint16(10, (1 << 2) | (1 << 1), true) // selectAll
  }))
  // Shift 押下（evdev 42）→ modifiers 変化で StateNotify
  const surface = compositor.surfaces[0]
  compositor.pointerMotion(surface.x + 10, surface.y + 10)
  client.drain()
  compositor.key(42, true)
  let events = client.drain()
  const state = events.find((e) => e.code === 104 && e.detail === 2)
  assert.ok(state, 'XKB StateNotify が届く')
  assert.equal(state.bytes[9] & 1, 1) // mods Shift
  compositor.key(42, false)
  events = client.drain()
  assert.ok(events.find((e) => e.code === 104 && e.detail === 2),
    'Shift 解放でも StateNotify')
  // SetMap → MapNotify
  client.send(req(xkb, 9, 8, (buf, v) => v.setUint16(4, 0x100, true)))
  events = client.drain()
  assert.ok(events.find((e) => e.code === 104 && e.detail === 1),
    'XKB MapNotify が届く')
  // GetNames: keycodes|symbols|types|keyTypeNames|keyNames|groupNames
  const which = (1 << 0) | (1 << 2) | (1 << 4) | (1 << 6) |
    (1 << 9) | (1 << 12)
  client.send(req(xkb, 17, 12, (buf, v) => {
    v.setUint16(4, 0x100, true)
    v.setUint32(8, which, true)
  }))
  let [reply] = client.drain()
  assert.equal(reply.view.getUint32(8, true), which)
  assert.equal(reply.bytes[14], 3) // nTypes
  assert.equal(reply.bytes[19], 248) // nKeys
  const keycodesAtom = reply.view.getUint32(32, true)
  assert.ok(keycodesAtom > 68, 'keycodes 名 atom が実体を持つ')
  // keyNames は atom 5 個 + typeNames 3 個の後、ESC から始まる
  const keyNamesOff = 32 + 3 * 4 + 3 * 4 + 4 // ESC は keycode 9
  assert.equal(new TextDecoder().decode(
    reply.bytes.subarray(keyNamesOff, keyNamesOff + 3)), 'ESC')
  // GetGeometry
  client.send(req(xkb, 19, 12, (buf, v) => {
    v.setUint16(4, 0x100, true)
    v.setUint32(8, keycodesAtom, true)
  }))
  ;[reply] = client.drain()
  assert.equal(reply.bytes[12], 1) // found
  assert.equal(reply.view.getUint16(14, true), 450) // widthMM
  // ListComponents
  client.send(req(xkb, 22, 8, (buf, v) => {
    v.setUint16(4, 0x100, true)
    v.setUint16(6, 10, true) // maxNames
  }))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint16(8, true), 1) // nKeymaps
  assert.equal(reply.view.getUint16(18, true), 1) // nGeometries
  assert.equal(reply.bytes[32], 7) // "default" の長さ
  // GetKbdByName: found=0
  client.send(req(xkb, 23, 12, (buf, v) => {
    v.setUint16(4, 0x100, true)
    v.setUint16(6, 0xff, true)
    v.setUint16(8, 0xff, true)
  }))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint16(12, true), 0) // found
  assert.equal(shim.unsupported.length, 0)
})

test('xwayland: SHAPE 合成クリッピング・入力除外・ShapeNotify', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)
  const WIN = 0x400001
  const GC = 0x400010
  createWindow(client, WIN, 0x20, 0, 0, 100, 100, MASK.ButtonPress)
  createGc(client, GC, 0xff0000)
  mapWindow(client, WIN)
  fillRect(client, WIN, GC, 0, 0, 100, 100)
  client.drain()
  assert.deepEqual(surfacePixel(compositor, 10, 10), [255, 0, 0, 255])
  const shape = queryExtension(client, 'SHAPE')
  // SelectInput 有効化
  client.send(req(shape, 6, 12, (buf, v) => {
    v.setUint32(4, WIN, true); buf[8] = 1
  }))
  // bounding shape を左上 50x50 に Set
  client.send(req(shape, 1, 16 + 8, (buf, v) => {
    buf[4] = 0; buf[5] = 0; buf[6] = 0
    v.setUint32(8, WIN, true)
    v.setInt16(16, 0, true); v.setInt16(18, 0, true)
    v.setUint16(20, 50, true); v.setUint16(22, 50, true)
  }))
  let events = client.drain()
  const notify = events.find((e) => e.code === 101)
  assert.ok(notify, 'ShapeNotify が届く')
  assert.equal(notify.detail, 0) // kind bounding
  assert.equal(notify.view.getUint16(12, true), 50)
  // 合成: shape 内は赤、shape 外は alpha 0
  assert.deepEqual(surfacePixel(compositor, 10, 10), [255, 0, 0, 255])
  assert.deepEqual(surfacePixel(compositor, 75, 75), [0, 0, 0, 0])
  // 入力: shape 外クリックは配送されない
  const surface = compositor.surfaces[0]
  compositor.pointerMotion(surface.x + 75, surface.y + 75)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  events = client.drain()
  assert.equal(events.find((e) => e.code === 4), undefined,
    'shape 外 ButtonPress は届かない')
  // shape 内クリックは届く
  compositor.pointerMotion(surface.x + 10, surface.y + 10)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  events = client.drain()
  assert.ok(events.find((e) => e.code === 4), 'shape 内 ButtonPress が届く')
  // Union で右下を追加 → 75,75 が描画される
  client.send(req(shape, 1, 16 + 8, (buf, v) => {
    buf[4] = 1; buf[5] = 0; buf[6] = 0 // Union bounding
    v.setUint32(8, WIN, true)
    v.setInt16(16, 50, true); v.setInt16(18, 50, true)
    v.setUint16(20, 50, true); v.setUint16(22, 50, true)
  }))
  client.drain()
  assert.deepEqual(surfacePixel(compositor, 75, 75), [255, 0, 0, 255])
  assert.deepEqual(surfacePixel(compositor, 75, 10), [0, 0, 0, 0])
  assert.equal(shim.unsupported.length, 0)
})

test('xwayland: XI passive グラブ発火・階層実変更', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)
  const WIN = 0x400001
  const OTHER = 0x400002
  createWindow(client, WIN, 0x20, 0, 0, 100, 100, MASK.ButtonPress)
  createWindow(client, OTHER, 0x20, 200, 0, 100, 100, MASK.ButtonPress)
  mapWindow(client, WIN)
  mapWindow(client, OTHER)
  client.drain()
  const xi = queryExtension(client, 'XInputExtension')
  // Hierarchy 選択（root, device 0, mask bit11）
  client.send(req(xi, 46, 12 + 8, (buf, v) => {
    v.setUint32(4, 0x20, true)
    v.setUint16(8, 1, true) // numMask
    v.setUint16(12, 0, true) // deviceid all
    v.setUint16(14, 1, true) // maskLen
    v.setUint32(16, 1 << 11, true)
  }))
  // PassiveGrab: WIN 上で button1、XI_ButtonPress(4) をグラブ先へ
  client.send(req(xi, 54, 32 + 4 + 4, (buf, v) => {
    v.setUint32(8, WIN, true) // grab_window
    v.setUint32(16, 1, true) // detail button1
    v.setUint16(20, 2, true) // deviceid master pointer
    v.setUint16(22, 1, true) // num_modifiers
    v.setUint16(24, 1, true) // mask_len
    buf[26] = 0 // grab_type Button
    buf[29] = 0 // owner_events false
    v.setUint32(32, 0x80000000, true) // AnyModifier
    v.setUint32(36, 1 << 4, true) // XI_ButtonPress
  }))
  let [reply] = client.drain()
  assert.equal(reply.view.getUint16(8, true), 1) // num_modifiers
  // WIN 上でクリック → XI ButtonPress がグラブ先 WIN へ GenericEvent 配送
  const surface = compositor.surfaces.find((s) => s.width === 100)
  compositor.pointerMotion(surface.x + 10, surface.y + 10)
  client.drain()
  compositor.pointerButton(0x110, true)
  let events = client.drain()
  const xiPress = events.find((e) => e.code === 35 &&
    e.view.getUint16(8, true) === 4)
  assert.ok(xiPress, 'passive グラブ発火で XI_ButtonPress が届く')
  assert.equal(xiPress.view.getUint32(24, true), WIN)
  compositor.pointerButton(0x110, false)
  client.drain()
  // ChangeHierarchy: AddMaster
  const name = new TextEncoder().encode('test master')
  const changeLen = 8 + ((name.length + 3) & ~3)
  client.send(req(xi, 43, 8 + changeLen, (buf, v) => {
    buf[4] = 1 // num_changes
    v.setUint16(8, 1, true) // XIAddMaster
    v.setUint16(10, changeLen / 4, true)
    v.setUint16(12, name.length, true)
    buf[14] = 1; buf[15] = 1 // send_core / enable
    buf.set(name, 16)
  }))
  events = client.drain()
  const hierarchy = events.find((e) => e.code === 35 &&
    e.view.getUint16(8, true) === 11)
  assert.ok(hierarchy, 'Hierarchy イベントが届く')
  assert.equal(hierarchy.view.getUint32(16, true) & 1, 1) // MasterAdded
  assert.equal(hierarchy.view.getUint16(20, true), 2) // num_info
  const newPointerId = hierarchy.view.getUint16(32, true)
  assert.ok(newPointerId >= 6)
  // QueryDevice 全件: 4 + 2 = 6 デバイス
  client.send(req(xi, 48, 8, (buf, v) => v.setUint16(4, 0, true)))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint16(8, true), 6)
  // RemoveMaster（floating へ）
  client.send(req(xi, 43, 8 + 12, (buf, v) => {
    buf[4] = 1
    v.setUint16(8, 2, true) // XIRemoveMaster
    v.setUint16(10, 3, true)
    v.setUint16(12, newPointerId, true)
    buf[14] = 2 // XIFloating
  }))
  events = client.drain()
  assert.ok(events.find((e) => e.code === 35 &&
    e.view.getUint16(8, true) === 11), 'RemoveMaster でも Hierarchy')
  client.send(req(xi, 48, 8, (buf, v) => v.setUint16(4, 0, true)))
  ;[reply] = client.drain()
  assert.equal(reply.view.getUint16(8, true), 4)
  assert.equal(shim.unsupported.length, 0)
})

test('xwayland: GLX FBConfig・SwapBuffers 提示経路', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  setup(client)
  const WIN = 0x400001
  const GC = 0x400010
  createWindow(client, WIN, 0x20, 0, 0, 64, 64)
  createGc(client, GC, 0x00ff00)
  mapWindow(client, WIN)
  client.drain()
  const glx = 138 // GLX は名乗らないが直接 opcode で応答する
  // GetFBConfigs
  client.send(req(glx, 21, 8, (buf, v) => v.setUint32(4, 0, true)))
  let [reply] = client.drain()
  assert.ok(reply.view.getUint32(8, true) >= 1, 'FBConfig がある')
  assert.equal(reply.view.getUint32(32, true), 0x800b) // GLX_VISUAL_ID
  // CreateNewContext / CreateWindow / MakeContextCurrent / SwapBuffers
  const CTX = 0x400020
  const GLXWIN = 0x400021
  client.send(req(glx, 24, 28, (buf, v) => {
    v.setUint32(4, CTX, true)
    v.setUint32(8, 0x41, true) // fbconfig
    v.setUint32(12, 0, true) // screen
    v.setUint32(16, 1, true) // renderType RGBA
  }))
  client.send(req(glx, 31, 24, (buf, v) => {
    v.setUint32(4, 0, true)
    v.setUint32(8, 0x41, true)
    v.setUint32(12, WIN, true)
    v.setUint32(16, GLXWIN, true)
  }))
  client.send(req(glx, 26, 20, (buf, v) => {
    v.setUint32(4, GLXWIN, true)
    v.setUint32(8, GLXWIN, true)
    v.setUint32(12, CTX, true)
  }))
  ;[reply] = client.drain()
  assert.equal(reply.code, 1) // MakeContextCurrent reply
  fillRect(client, WIN, GC, 0, 0, 64, 64)
  client.drain()
  client.send(req(glx, 11, 12, (buf, v) => { // SwapBuffers
    v.setUint32(4, 1, true) // contextTag
    v.setUint32(8, GLXWIN, true)
  }))
  client.drain()
  assert.deepEqual(surfacePixel(compositor, 10, 10), [0, 255, 0, 255])
  assert.equal(shim.unsupported.length, 0)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeMessage, decodeMessage } from '../src/display/wire.js'
import {
  Compositor, TITLE_BAR_HEIGHT, RESIZE_BORDER
} from '../src/display/compositor.js'
import { WaylandClient, loopbackEndpoint } from '../src/display/client.js'
import {
  createSabChannel, attachSabChannel, sabClientEndpoint
} from '../src/display/transport.js'
import { XWaylandShim } from '../src/display/xwayland-shim.js'

function stubCtx() {
  return {
    fillStyle: null,
    strokeStyle: null,
    font: null,
    textBaseline: null,
    lineWidth: 1,
    fills: [],
    images: [],
    texts: [],
    fillRect(x, y, w, h) { this.fills.push([x, y, w, h]) },
    fillText(text, x, y) { this.texts.push([text, x, y]) },
    save() {}, restore() {}, beginPath() {}, rect() {}, clip() {},
    moveTo() {}, lineTo() {}, closePath() {}, fill() {}, stroke() {},
    createImageData(w, h) {
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }
    },
    putImageData(image, x, y) { this.images.push({ image, x, y }) }
  }
}

function solidPixels(width, height, [r, g, b, a]) {
  const pixels = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    pixels.set([r, g, b, a], i * 4)
  }
  return pixels
}

test('wire: encode/decode roundtrip（全引数型）', () => {
  const msg = encodeMessage(7, 3, 'iufsonah',
    [-5, 42, 1.5, 'hello', 9, 10, new Uint8Array([1, 2, 3]), 11])
  const decoded = decodeMessage(msg, 'iufsonah')
  assert.equal(decoded.id, 7)
  assert.equal(decoded.opcode, 3)
  assert.deepEqual(decoded.args.slice(0, 6), [-5, 42, 1.5, 'hello', 9, 10])
  assert.deepEqual([...decoded.args[6]], [1, 2, 3])
  assert.equal(decoded.args[7], 11)
  assert.equal(decoded.bytesConsumed, msg.length)
  // 不完全なメッセージは null
  assert.equal(decodeMessage(msg.subarray(0, 10), 'iufsonah'), null)
  // null 文字列
  const nullStr = encodeMessage(1, 0, 's', [null])
  assert.deepEqual(decodeMessage(nullStr, 's').args, [null])
})

test('wire: create_buffer は正確な size で decode できる（回帰）', () => {
  // wl_shm_pool.create_buffer(new_id, offset, width, height, stride,
  // format) = 'niiiiu' で 32 バイト。シグネチャに i が1つ多かった
  // 頃は、後続メッセージが同チャンクに無い場合だけ RangeError に
  // なり、ある場合は次ヘッダを format として誤読していた
  // （C/WASI 高速 frame 往復で間欠的に再現、2026-12-16）。
  const msg = encodeMessage(13, 0, 'niiiiu', [14, 0, 320, 200, 1280, 0])
  assert.equal(msg.length, 32)
  const decoded = decodeMessage(msg, 'niiiiu')
  assert.deepEqual(decoded.args, [14, 0, 320, 200, 1280, 0])
  assert.equal(decoded.bytesConsumed, 32)
  // 引数が size に収まらない場合は RangeError でなく説明付きエラー
  assert.throws(() => decodeMessage(msg, 'niiiiiu'),
    /wayland message too short/)
  // 文字列長が size を超える場合も同様
  const badStr = encodeMessage(1, 0, 'u', [9999])
  assert.throws(() => decodeMessage(badStr, 's'),
    /wayland message too short/)
})

test('wayland: registry→bind→toplevel→描画→commit→canvas', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  const ctx = stubCtx()
  compositor.ctx = ctx
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const win = await client.createToplevel(
    { width: 4, height: 3, title: 'test', appId: 'test.app' })
  assert.ok(win.configureSerial > 0)
  const surface = compositor.surfaces[0]
  assert.equal(surface.title, 'test')
  assert.equal(surface.appId, 'test.app')

  win.draw(solidPixels(4, 3, [255, 0, 0, 255]))
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(surface.mapped, true)
  assert.equal(ctx.images.length, 1)
  const image = ctx.images[0].image
  assert.equal(image.width, 4)
  assert.equal(image.height, 3)
  assert.deepEqual([...image.data.subarray(0, 4)], [255, 0, 0, 255])
  assert.deepEqual([...image.data.subarray(-4)], [255, 0, 0, 255])
})

test('wayland: frame callback と buffer release', async () => {
  const compositor = new Compositor({})
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const win = await client.createToplevel({ width: 2, height: 2 })
  const frameTime = new Promise((resolve) => win.frame(resolve))
  win.draw(solidPixels(2, 2, [0, 255, 0, 255]))
  const time = await frameTime
  assert.equal(typeof time, 'number')
  // 2回目・3回目の draw（ダブルバッファ再利用）も通る
  win.draw(solidPixels(2, 2, [0, 0, 255, 255]))
  win.draw(solidPixels(2, 2, [255, 255, 0, 255]))
  await new Promise((resolve) => setTimeout(resolve, 10))
  const images = compositor.ctx.images
  const last = images[images.length - 1].image
  assert.deepEqual([...last.data.subarray(0, 4)], [255, 255, 0, 255])
})

test('wayland: 入力イベント配送（pointer / keyboard）', async () => {
  const compositor = new Compositor({})
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const win = await client.createToplevel({ width: 100, height: 80 })
  win.draw(solidPixels(100, 80, [10, 20, 30, 255]))
  await new Promise((resolve) => setTimeout(resolve, 10))
  const surface = compositor.surfaces[0]

  const events = []
  win.onPointer('enter', (serial, id, x, y) => events.push(['enter', x, y]))
  win.onPointer('motion', (time, x, y) => events.push(['motion', x, y]))
  win.onPointer('button', (serial, time, button, state) =>
    events.push(['button', button, state]))
  win.onPointer('leave', () => events.push(['leave']))
  const keys = []
  win.onKey((serial, time, key, state) => keys.push([key, state]))

  compositor.pointerMotion(surface.x + 10, surface.y + 5)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  compositor.key(30, true) // KeyA
  compositor.key(30, false)
  compositor.pointerMotion(0, 0) // surface 外へ

  assert.deepEqual(events[0], ['enter', 10, 5])
  assert.ok(events.some((e) => e[0] === 'motion' && e[1] === 10 && e[2] === 5))
  assert.ok(events.some((e) => e[0] === 'button' && e[1] === 0x110 && e[2] === 1))
  assert.ok(events.some((e) => e[0] === 'button' && e[1] === 0x110 && e[2] === 0))
  assert.ok(events.some((e) => e[0] === 'leave'))
  assert.deepEqual(keys, [[30, 1], [30, 0]])
})

test('wayland: 複数 toplevel のスタックと最前面への入力', async () => {
  const compositor = new Compositor({})
  compositor.ctx = stubCtx()
  const clientA = new WaylandClient(loopbackEndpoint(compositor))
  const clientB = new WaylandClient(loopbackEndpoint(compositor))
  const winA = await clientA.createToplevel({ width: 100, height: 100 })
  const winB = await clientB.createToplevel({ width: 100, height: 100 })
  winA.draw(solidPixels(100, 100, [255, 0, 0, 255]))
  winB.draw(solidPixels(100, 100, [0, 0, 255, 255]))
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(compositor.surfaces.length, 2)
  // B が前面（スタック後方）で、重なり領域の入力は B へ行く
  const [surfaceA, surfaceB] = compositor.surfaces
  const overlapX = Math.max(surfaceA.x, surfaceB.x) + 5
  const overlapY = Math.max(surfaceA.y, surfaceB.y) + 5
  const enters = []
  winA.onPointer('enter', () => enters.push('A'))
  winB.onPointer('enter', () => enters.push('B'))
  compositor.pointerMotion(overlapX, overlapY)
  assert.deepEqual(enters, ['B'])
  // 描画順も A → B
  const images = compositor.ctx.images
  const lastTwo = images.slice(-2)
  assert.deepEqual([...lastTwo[0].image.data.subarray(0, 4)], [255, 0, 0, 255])
  assert.deepEqual([...lastTwo[1].image.data.subarray(0, 4)], [0, 0, 255, 255])
})

test('wayland: xdg_wm_base ping/pong と sync', async () => {
  const compositor = new Compositor({})
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  await client.createToplevel({ width: 2, height: 2 })
  // ping に対して client 側ヘルパが pong を返す（エラーで切断されない）
  compositor.pingAll()
  await client.roundtrip()
  assert.equal(compositor.clients.size, 1)
})

test('transport: SAB リング経由のクライアント', async () => {
  const compositor = new Compositor({})
  compositor.ctx = stubCtx()
  const poolSab = new SharedArrayBuffer(4 * 4 * 4 * 2)
  const channel = createSabChannel({ buffers: [{ handle: 1, sab: poolSab }] })
  const attached = attachSabChannel(compositor, channel)
  const endpoint = sabClientEndpoint(channel)
  // 同期クライアントとして最小の手続きを直接話す:
  // get_registry(2) → sync(3) の応答に global が含まれること
  const { encodeMessage: enc } = await import('../src/display/wire.js')
  endpoint.send(enc(1, 1, 'n', [2])) // get_registry
  endpoint.send(enc(1, 0, 'n', [3])) // sync
  const deadline = Date.now() + 5000
  let received = new Uint8Array(0)
  while (Date.now() < deadline) {
    const chunk = endpoint.receiveAvailable()
    if (chunk.length > 0) {
      const merged = new Uint8Array(received.length + chunk.length)
      merged.set(received)
      merged.set(chunk, received.length)
      received = merged
      if (new TextDecoder().decode(received).includes('wl_compositor')) break
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const text = new TextDecoder().decode(received)
  assert.ok(text.includes('wl_compositor'))
  assert.ok(text.includes('xdg_wm_base'))
  assert.ok(text.includes('wl_seat'))
  attached.close()
})

// --- XWayland シム ---

function x11Client(shim) {
  const received = []
  const conn = shim.connect((bytes) => received.push(bytes))
  return {
    conn,
    receivedBytes() {
      const total = received.reduce((n, b) => n + b.length, 0)
      const out = new Uint8Array(total)
      let offset = 0
      for (const b of received) { out.set(b, offset); offset += b.length }
      return out
    },
    send(bytes) { conn.receive(bytes) }
  }
}

function xRequest(opcode, data, length, fill) {
  const buf = new Uint8Array(length)
  const view = new DataView(buf.buffer)
  buf[0] = opcode
  buf[1] = data
  view.setUint16(2, length / 4, true)
  fill?.(buf, view)
  return buf
}

test('xwayland: handshake → CreateWindow → Map → PutImage → 合成', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)

  // セットアップ要求（'l', 11.0, 認証なし）
  const setup = new Uint8Array(12)
  setup[0] = 0x6c
  new DataView(setup.buffer).setUint16(2, 11, true)
  client.send(setup)
  const reply = client.receivedBytes()
  assert.equal(reply[0], 1) // success
  const view = new DataView(reply.buffer, reply.byteOffset, reply.length)
  assert.equal(view.getUint16(2, true), 11)
  const setupLength = view.getUint16(6, true) * 4
  assert.equal(reply.length, 8 + setupLength)

  const WIN = 0x400001
  // CreateWindow: depth24, parent=root(0x20), 100x80
  client.send(xRequest(1, 24, 32, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint32(8, 0x20, true)
    v.setInt16(12, 0, true)
    v.setInt16(14, 0, true)
    v.setUint16(16, 100, true)
    v.setUint16(18, 80, true)
    v.setUint16(20, 0, true)
    v.setUint16(22, 1, true) // InputOutput
    v.setUint32(24, 0x21, true) // visual
    v.setUint32(28, 0, true) // value mask
  }))
  // ChangeProperty WM_NAME = "x11-test"
  const title = new TextEncoder().encode('x11-test')
  client.send(xRequest(18, 0, 24 + 12, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint32(8, 39, true) // WM_NAME
    v.setUint32(12, 31, true) // STRING
    buf[16] = 8
    v.setUint32(20, title.length, true)
    buf.set(title, 24)
  }))
  // MapWindow
  client.send(xRequest(8, 0, 8, (buf, v) => v.setUint32(4, WIN, true)))
  assert.equal(compositor.surfaces.length, 1)
  const surface = compositor.surfaces[0]
  assert.equal(surface.mapped, true)
  assert.equal(surface.title, 'x11-test')
  assert.equal(surface.width, 100)
  // MapNotify(19) と Expose(12) が届いている
  const events = client.receivedBytes().subarray(8 + setupLength)
  assert.equal(events[0], 19)
  assert.equal(events[32], 12)

  // PutImage ZPixmap depth24: 2x1 赤・緑（B,G,R,pad 順）
  const imageData = new Uint8Array([0, 0, 255, 0, 0, 255, 0, 0])
  client.send(xRequest(72, 2, 24 + imageData.length, (buf, v) => {
    v.setUint32(4, WIN, true)
    v.setUint32(8, 0x400002, true) // gc（未作成でも可）
    v.setUint16(12, 2, true)
    v.setUint16(14, 1, true)
    v.setInt16(16, 0, true)
    v.setInt16(18, 0, true)
    buf[20] = 0 // left pad
    buf[21] = 24 // depth
    buf.set(imageData, 24)
  }))
  await new Promise((resolve) => setTimeout(resolve, 10))
  const images = compositor.ctx.images
  const last = images[images.length - 1].image
  assert.deepEqual([...last.data.subarray(0, 4)], [255, 0, 0, 255])
  assert.deepEqual([...last.data.subarray(4, 8)], [0, 255, 0, 255])
})

test('xwayland: InternAtom / QueryExtension / 未知リクエスト', () => {
  const compositor = new Compositor({})
  const shim = new XWaylandShim(compositor)
  const client = x11Client(shim)
  const setup = new Uint8Array(12)
  setup[0] = 0x6c
  new DataView(setup.buffer).setUint16(2, 11, true)
  client.send(setup)
  const setupReplyLength = client.receivedBytes().length

  const name = new TextEncoder().encode('_NET_WM_NAME')
  client.send(xRequest(16, 0, 8 + 12, (buf, v) => {
    v.setUint16(4, name.length, true)
    buf.set(name, 8)
  }))
  let bytes = client.receivedBytes().subarray(setupReplyLength)
  assert.equal(bytes[0], 1) // reply
  const atom = new DataView(bytes.buffer, bytes.byteOffset)
    .getUint32(8, true)
  assert.ok(atom >= 69)

  client.send(xRequest(98, 0, 8 + 12, (buf, v) => {
    const ext = new TextEncoder().encode('MIT-SHM')
    v.setUint16(4, ext.length, true)
    buf.set(ext, 8)
  }))
  bytes = client.receivedBytes().subarray(setupReplyLength + 32)
  assert.equal(bytes[0], 1)
  assert.equal(bytes[8], 1) // present = true（MIT-SHM 実装済み）

  client.send(xRequest(200, 0, 4))
  bytes = client.receivedBytes().subarray(setupReplyLength + 64)
  assert.equal(bytes[0], 0) // error
  assert.deepEqual(shim.unsupported, [200])
})

// --- 装飾 / 移動 / リサイズ / close / damage / カーソル / keymap / touch ---

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

async function setupWindow(width = 100, height = 80, title = 'win') {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const win = await client.createToplevel({ width, height, title })
  win.draw(solidPixels(width, height, [255, 0, 0, 255]))
  await tick()
  const surface = compositor.surfaces.find((s) => s.role === 'toplevel')
  return { compositor, client, win, surface }
}

test('enter/leave: map で enter、detach で leave', async () => {
  const { compositor, client, win, surface } = await setupWindow()
  assert.equal(surface.mapped, true)
  // enter は draw 前にハンドラ未登録だったので、再 map で確認する
  const events = []
  win.onSurfaceEnter((outputId) => events.push(['enter', outputId]))
  win.onSurfaceLeave((outputId) => events.push(['leave', outputId]))
  client.request(win.surfaceId, 'attach', [0, 0, 0])
  client.request(win.surfaceId, 'commit')
  await tick()
  assert.equal(surface.mapped, false)
  assert.deepEqual(events.map((e) => e[0]), ['leave'])
  win.draw(solidPixels(100, 80, [0, 255, 0, 255]))
  await tick()
  assert.equal(surface.mapped, true)
  assert.deepEqual(events.map((e) => e[0]), ['leave', 'enter'])
  assert.equal(events[1][1], client.outputId)
  void compositor
})

test('close: closeSurface と閉じるボタン', async () => {
  const { compositor, win, surface } = await setupWindow()
  let closes = 0
  win.onClose(() => { closes++; win.destroy() })
  compositor.closeSurface(surface)
  assert.equal(closes, 1)
  await tick()
  assert.equal(compositor.surfaces.length, 0)

  const s2 = await setupWindow()
  let closes2 = 0
  s2.win.onClose(() => { closes2++ })
  const btn = s2.surface.closeButtonRect()
  s2.compositor.pointerMotion(btn.x + 2, btn.y + 2)
  s2.compositor.pointerButton(0x110, true)
  assert.equal(closes2, 1)
  // クライアントが destroy しない限り surface は残る
  assert.equal(s2.surface.destroyed, false)
})

test('装飾: タイトルバーとタイトル描画', async () => {
  const { compositor, surface } = await setupWindow(100, 80, 'my title')
  const ctx = compositor.ctx
  assert.ok(ctx.texts.some(([t]) => t === 'my title'))
  const titleBar = surface.titleBarRect()
  assert.equal(titleBar.height, TITLE_BAR_HEIGHT)
  assert.equal(titleBar.y + TITLE_BAR_HEIGHT, surface.y)
  assert.ok(ctx.fills.some(([x, y, w, h]) =>
    x === titleBar.x && y === titleBar.y && w === 100 && h === TITLE_BAR_HEIGHT))
})

test('移動: タイトルバードラッグ', async () => {
  const { compositor, surface } = await setupWindow()
  const origX = surface.x
  const origY = surface.y
  compositor.pointerMotion(surface.x + 10, surface.y - 10)
  compositor.pointerButton(0x110, true)
  compositor.pointerMotion(surface.x + 60, surface.y + 30)
  compositor.pointerButton(0x110, false)
  assert.equal(surface.x, origX + 50)
  assert.equal(surface.y, origY + 40)
  // ドラッグ中はクライアントへ button/motion が行かない
})

test('リサイズ: 右下端ドラッグで configure、ack、再描画で追従', async () => {
  const { compositor, win, surface } = await setupWindow()
  const configures = []
  win.onConfigure((w, h, states) => {
    configures.push([w, h, [...states]])
    if (w > 0 && h > 0) {
      win.resize(w, h)
      win.draw(solidPixels(w, h, [0, 0, 255, 255]))
    }
  })
  const startX = surface.x + surface.width + RESIZE_BORDER - 2
  const startY = surface.y + surface.height + RESIZE_BORDER - 2
  compositor.pointerMotion(startX, startY)
  compositor.pointerButton(0x110, true)
  compositor.pointerMotion(startX + 40, startY + 30)
  await tick()
  assert.equal(surface.width, 140)
  assert.equal(surface.height, 110)
  compositor.pointerButton(0x110, false)
  await tick()
  assert.ok(configures.length >= 2)
  const last = configures[configures.length - 1]
  assert.deepEqual([last[0], last[1]], [140, 110])
  // states は u32 列: resizing=3, activated=4
  const resizing = configures.find(([w]) => w === 140)
  const stateView = new DataView(new Uint8Array(resizing[2]).buffer)
  assert.equal(stateView.getUint32(0, true), 3)
  assert.equal(stateView.getUint32(4, true), 4)
})

test('damage 部分再描画: 小さい damage は小さい putImageData', async () => {
  const { compositor, win } = await setupWindow(100, 80)
  compositor.ctx.images.length = 0
  compositor.ctx.fills.length = 0
  win.draw(solidPixels(100, 80, [0, 255, 0, 255]),
    { x: 10, y: 10, width: 5, height: 4 })
  await tick()
  assert.equal(compositor.ctx.images.length, 1)
  const img = compositor.ctx.images[0]
  assert.equal(img.image.width, 5)
  assert.equal(img.image.height, 4)
  // damage 無しの present では再描画しない
  compositor.ctx.images.length = 0
  compositor.present()
  assert.equal(compositor.ctx.images.length, 0)
})

test('カーソル: set_cursor でクライアントカーソル合成、hide で消える', async () => {
  const { compositor, win, surface } = await setupWindow()
  compositor.pointerMotion(surface.x + 20, surface.y + 20)
  await tick()
  win.setCursor(solidPixels(8, 8, [255, 255, 0, 255]), 8, 8, 2, 2)
  await tick()
  assert.ok(compositor.cursor?.surface != null)
  assert.equal(compositor.cursor.surface.mapped, false)
  compositor.ctx.images.length = 0
  compositor.pointerMotion(surface.x + 30, surface.y + 30)
  await tick()
  const cursorImg = compositor.ctx.images.find(
    (i) => i.image.width === 8 && i.image.height === 8 &&
      i.image.data[0] === 255 && i.image.data[1] === 255)
  assert.ok(cursorImg != null)
  win.hideCursor()
  await tick()
  assert.equal(compositor.cursor.surface, null)
})

test('カーソル: 右移動で旧位置の左端まで消去範囲に入る（残像回帰）', async () => {
  // 既定カーソルの stroke は矩形左端の外へはみ出すため、消去
  // （dirty）範囲が矩形ちょうどだと左端列が残像になった
  // （2026-12-17、index.html オーバーレイで実測）。
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  compositor.pointerMotion(100, 100)
  await tick()
  compositor.ctx.fills.length = 0
  compositor.pointerMotion(103, 100)
  await tick()
  const erased = compositor.ctx.fills.some(
    ([x, y, w, h]) => x <= 98 && y <= 98 && x + w >= 112 && y + h >= 118)
  assert.ok(erased, `fills=${JSON.stringify(compositor.ctx.fills)}`)
})

test('keymap: xkb 文字列が共有バッファ経由で届く', async () => {
  const { client } = await setupWindow()
  assert.ok(client.keymap != null)
  assert.ok(client.keymap.includes('xkb_keymap'))
  // KeyA evdev 30 → xkb 38
  assert.ok(client.keymap.includes('<K38> = 38;'))
  assert.ok(client.keymap.includes('key <K38>'))
  assert.ok(client.keymap.includes('[ a, A ]'))
  assert.ok(client.keymap.includes('modifier_map Shift'))
})

test('touch: down/motion/up 配送', async () => {
  const { compositor, win, surface } = await setupWindow()
  const events = []
  win.onTouch('down', (serial, time, id, touchId, x, y) =>
    events.push(['down', touchId, x, y]))
  win.onTouch('motion', (time, touchId, x, y) =>
    events.push(['motion', touchId, x, y]))
  win.onTouch('up', (serial, time, touchId) => events.push(['up', touchId]))
  compositor.touchDown(7, surface.x + 15, surface.y + 25)
  compositor.touchMotion(7, surface.x + 20, surface.y + 30)
  compositor.touchUp(7)
  assert.deepEqual(events, [
    ['down', 7, 15, 25], ['motion', 7, 20, 30], ['up', 7]
  ])
})

// --- 最大化 / 全画面 / 最小化 / ゼロコピー / カーソル半透明 / keymap 輸送 ---

import {
  attachMessagePort, messagePortClientEndpoint
} from '../src/display/transport.js'

function autoResize(win) {
  const configures = []
  win.onConfigure((w, h, states) => {
    configures.push([w, h, [...win.configureStates]])
    if (w > 0 && h > 0 && (w !== win.width || h !== win.height)) {
      win.resize(w, h)
      win.draw(solidPixels(w, h, [0, 0, 255, 255]))
    }
  })
  return configures
}

test('最大化: set_maximized で全面化、unset で寸法・位置復元', async () => {
  const { compositor, win, surface } = await setupWindow(100, 80)
  const configures = autoResize(win)
  const origX = surface.x
  const origY = surface.y
  win.setMaximized()
  await tick()
  assert.equal(surface.maximized, true)
  assert.equal(surface.x, 0)
  assert.equal(surface.y, TITLE_BAR_HEIGHT)
  assert.equal(surface.width, 800)
  assert.equal(surface.height, 600 - TITLE_BAR_HEIGHT)
  const maxConf = configures[configures.length - 1]
  assert.deepEqual([maxConf[0], maxConf[1]], [800, 600 - TITLE_BAR_HEIGHT])
  assert.ok(maxConf[2].includes(1)) // maximized state
  assert.ok(maxConf[2].includes(4)) // activated

  win.unsetMaximized()
  await tick()
  assert.equal(surface.maximized, false)
  assert.equal(surface.x, origX)
  assert.equal(surface.y, origY)
  assert.equal(surface.width, 100)
  assert.equal(surface.height, 80)
  const restoreConf = configures[configures.length - 1]
  assert.deepEqual([restoreConf[0], restoreConf[1]], [100, 80])
  assert.ok(!restoreConf[2].includes(1))
  void compositor
})

test('最大化: 装飾ボタンとタイトルバーダブルクリック', async () => {
  const { compositor, win, surface } = await setupWindow(100, 80)
  autoResize(win)
  const btn = surface.maximizeButtonRect()
  compositor.pointerMotion(btn.x + 2, btn.y + 2)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  await tick()
  assert.equal(surface.maximized, true)
  assert.equal(surface.width, 800)
  // 最大化中はタイトルバードラッグで移動しない
  compositor.pointerMotion(100, 10)
  compositor.pointerButton(0x110, true)
  compositor.pointerMotion(200, 60)
  compositor.pointerButton(0x110, false)
  await tick()
  assert.equal(surface.x, 0)
  // ダブルクリックで復元
  compositor.pointerMotion(100, 10)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  await tick()
  assert.equal(surface.maximized, false)
  assert.equal(surface.width, 100)
  assert.equal(surface.height, 80)
})

test('全画面: 装飾なしで canvas 全面、unset で復元', async () => {
  const { compositor, win, surface } = await setupWindow(100, 80)
  const configures = autoResize(win)
  const origX = surface.x
  const origY = surface.y
  win.setFullscreen()
  await tick()
  assert.equal(surface.fullscreen, true)
  assert.equal(surface.decorated, false)
  assert.deepEqual([surface.x, surface.y], [0, 0])
  assert.deepEqual([surface.width, surface.height], [800, 600])
  const conf = configures[configures.length - 1]
  assert.ok(conf[2].includes(2)) // fullscreen state
  // 全画面中は装飾ボタンが無い（ヒットは content）
  const hit = compositor.hitTest(790, 10)
  assert.equal(hit.zone, 'content')

  win.unsetFullscreen()
  await tick()
  assert.equal(surface.fullscreen, false)
  assert.equal(surface.decorated, true)
  assert.deepEqual([surface.x, surface.y], [origX, origY])
  assert.deepEqual([surface.width, surface.height], [100, 80])
})

test('最小化: 非表示化と入力停止、restoreSurface で復元', async () => {
  const { compositor, win, surface } = await setupWindow(100, 80)
  autoResize(win)
  const enters = []
  win.onPointer('enter', () => enters.push('enter'))
  // 最小化ボタン
  const btn = surface.minimizeButtonRect()
  compositor.pointerMotion(btn.x + 2, btn.y + 2)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  await tick()
  assert.equal(surface.minimized, true)
  assert.equal(surface.mapped, false)
  // 最小化中は入力が届かない・描画されない
  compositor.ctx.images.length = 0
  compositor.pointerMotion(surface.x + 10, surface.y + 10)
  compositor.present()
  assert.deepEqual(enters, [])
  assert.equal(compositor.ctx.images.length, 0)
  // 最小化中の commit でも map しない
  win.draw(solidPixels(100, 80, [0, 255, 0, 255]))
  await tick()
  assert.equal(surface.mapped, false)

  compositor.restoreSurface(surface)
  await tick()
  assert.equal(surface.minimized, false)
  assert.equal(surface.mapped, true)
  assert.deepEqual([surface.width, surface.height], [100, 80])
  compositor.pointerMotion(surface.x + 10, surface.y + 10)
  assert.deepEqual(enters, ['enter'])

  // set_minimized リクエスト経由でも同じ
  win.setMinimized()
  await tick()
  assert.equal(surface.minimized, true)
  assert.equal(surface.mapped, false)
  compositor.setMinimized(surface, false)
  await tick()
  assert.equal(surface.mapped, true)
})

test('ゼロコピー: SAB は present 後スナップショット保持で release', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const win = await client.createToplevel(
    { width: 4, height: 3, title: 'zc', shared: true })
  const releases = []
  win.bufferIds.forEach((id, i) =>
    client.on(id, 'release', () => releases.push(i)))
  win.draw(solidPixels(4, 3, [255, 0, 0, 255]))
  await tick()
  const surface = compositor.surfaces[0]
  // present 済みなので release され、再描画用スナップショットが残る
  assert.deepEqual(releases, [0])
  assert.equal(surface.bufferRef, null)
  assert.ok(surface.pixels != null)
  let image = compositor.ctx.images[compositor.ctx.images.length - 1].image
  assert.deepEqual([...image.data.subarray(0, 4)], [255, 0, 0, 255])

  // release 後の SAB 書き換えは再描画に反映されない（スナップショット）
  win.poolData.set([0, 255, 0, 255], 0) // BGRA: 緑
  surface.damageRects = null
  compositor.present()
  image = compositor.ctx.images[compositor.ctx.images.length - 1].image
  assert.deepEqual([...image.data.subarray(0, 4)], [255, 0, 0, 255])

  // 単一バッファ相当: 同じバッファを再 commit しても進める
  win.draw(solidPixels(4, 3, [0, 0, 255, 255]))
  await tick()
  image = compositor.ctx.images[compositor.ctx.images.length - 1].image
  assert.deepEqual([...image.data.subarray(0, 4)], [0, 0, 255, 255])
  assert.equal(releases.length, 2)

  // detach 後も mapped は落ちる
  client.request(win.surfaceId, 'attach', [0, 0, 0])
  client.request(win.surfaceId, 'commit')
  await tick()
  assert.equal(surface.mapped, false)
})

test('ゼロコピー deferred: release は置き換わり時まで遅延', async () => {
  const compositor = new Compositor(
    { width: 800, height: 600, sabRelease: 'deferred' })
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const win = await client.createToplevel(
    { width: 4, height: 3, title: 'zc', shared: true })
  const releases = []
  win.bufferIds.forEach((id, i) =>
    client.on(id, 'release', () => releases.push(i)))
  win.draw(solidPixels(4, 3, [255, 0, 0, 255]))
  await tick()
  const surface = compositor.surfaces[0]
  assert.equal(surface.pixels, null)
  assert.ok(surface.bufferRef != null)
  assert.deepEqual(releases, [])
  win.draw(solidPixels(4, 3, [0, 0, 255, 255]))
  await tick()
  assert.deepEqual(releases, [0])
})

test('コピー経路: 非 SAB バッファは即 release', async () => {
  const { client, win, surface } = await setupWindow(4, 3)
  assert.ok(surface.pixels != null)
  assert.equal(surface.bufferRef, null)
  const releases = []
  win.bufferIds.forEach((id, i) =>
    client.on(id, 'release', () => releases.push(i)))
  win.draw(solidPixels(4, 3, [0, 255, 0, 255]))
  await tick()
  assert.equal(releases.length, 1)
})

test('カーソル半透明: 下地と alpha 合成される', async () => {
  const { compositor, win, surface } = await setupWindow(100, 80)
  // 下地を青として getImageData が返すスタブ
  compositor.ctx.backing = [0, 0, 255, 255]
  compositor.ctx.getImageData = function (x, y, w, h) {
    const data = new Uint8ClampedArray(w * h * 4)
    for (let i = 0; i < w * h; i++) data.set(this.backing, i * 4)
    return { data, width: w, height: h }
  }
  win.setCursor(solidPixels(8, 8, [255, 0, 0, 128]), 8, 8, 0, 0)
  await tick()
  compositor.ctx.images.length = 0
  compositor.pointerMotion(surface.x + 30, surface.y + 30)
  await tick()
  const cursorImg = compositor.ctx.images.find(
    (i) => i.image.width === 8 && i.image.height === 8)
  assert.ok(cursorImg != null)
  const [r, g, b, a] = cursorImg.image.data.subarray(0, 4)
  // 赤 50% over 青 → (128, 0, 127) 前後
  assert.ok(Math.abs(r - 128) <= 1, `r=${r}`)
  assert.equal(g, 0)
  assert.ok(Math.abs(b - 127) <= 1, `b=${b}`)
  assert.equal(a, 255)
})

test('keymap 輸送: MessagePort 経由で実体が届く', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const { port1, port2 } = new MessageChannel()
  attachMessagePort(compositor, port1)
  const client = new WaylandClient(messagePortClientEndpoint(port2))
  const win = await client.createToplevel({ width: 10, height: 10 })
  win.draw(solidPixels(10, 10, [255, 0, 0, 255]))
  await tick()
  assert.ok(client.keymap != null)
  assert.ok(client.keymap.includes('xkb_keymap'))
  assert.ok(client.keymap.includes('[ a, A ]'))
  assert.equal(compositor.surfaces[0].mapped, true)
  port1.close()
  port2.close()
})

test('keymap 輸送: SAB チャネル予約バッファ経由で実体が届く', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const channel = createSabChannel()
  assert.equal(channel.serverBuffers.length, 1)
  const attached = attachSabChannel(compositor, channel)
  const endpoint = sabClientEndpoint(channel)
  const client = new WaylandClient(endpoint)
  await client.getRegistry()
  const seatId = client.bind('wl_seat')
  client.request(seatId, 'get_keyboard')
  await tick()
  assert.ok(client.keymap != null)
  assert.ok(client.keymap.includes('xkb_keymap'))
  assert.ok(client.keymap.includes('[ a, A ]'))
  attached.close()
})

// --- タスクバー / アニメーション / 複数 output / 半透明合成 ---

import { TASKBAR_HEIGHT } from '../src/display/compositor.js'

test('タスクバー: 全ウィンドウ一覧の表示とクリック切替', async () => {
  const { compositor, win, surface } = await setupWindow(100, 80, 'task-win')
  // 最小化前から全 toplevel が載る
  assert.ok(compositor.taskbarRect() != null)
  assert.equal(compositor.taskbarItems().length, 1)
  assert.equal(compositor.taskbarItems()[0].minimized, false)
  win.setMinimized()
  await tick()
  const bar = compositor.taskbarRect()
  assert.equal(bar.height, TASKBAR_HEIGHT)
  assert.equal(bar.y, 600 - TASKBAR_HEIGHT)
  const items = compositor.taskbarItems()
  assert.equal(items.length, 1)
  assert.equal(items[0].surface, surface)
  assert.equal(items[0].label, 'task-win')
  // タスクバーが描画されている（バー＋項目の fill とラベル）
  assert.ok(compositor.ctx.fills.some(
    ([x, y, w, h]) => y === bar.y && w === 800 && h === TASKBAR_HEIGHT))
  assert.ok(compositor.ctx.texts.some(([t]) => t === 'task-win'))
  // 項目クリックで復元
  const rect = items[0].rect
  compositor.pointerMotion(rect.x + 5, rect.y + 5)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
  await tick()
  assert.equal(surface.minimized, false)
  assert.equal(surface.mapped, true)
  // 復元後も一覧には残る
  assert.ok(compositor.taskbarRect() != null)
  assert.equal(compositor.taskbarItems()[0].minimized, false)
})

test('タスクバー: アクティブ表示とクリックで前面化/最小化切替', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const clientA = new WaylandClient(loopbackEndpoint(compositor))
  const clientB = new WaylandClient(loopbackEndpoint(compositor))
  const winA = await clientA.createToplevel(
    { width: 80, height: 60, title: 'win-a' })
  const winB = await clientB.createToplevel(
    { width: 80, height: 60, title: 'win-b' })
  winA.draw(solidPixels(80, 60, [255, 0, 0, 255]))
  winB.draw(solidPixels(80, 60, [0, 0, 255, 255]))
  await tick()
  const [surfaceA, surfaceB] = compositor.taskbarSurfaces()
  // 表示順は作成順で安定し、ラベルも並ぶ
  assert.deepEqual(compositor.taskbarItems().map((i) => i.label),
    ['win-a', 'win-b'])
  const clickItem = async (surface) => {
    const item = compositor.taskbarItems()
      .find((i) => i.surface === surface)
    compositor.pointerMotion(item.rect.x + 5, item.rect.y + 5)
    compositor.pointerButton(0x110, true)
    compositor.pointerButton(0x110, false)
    await tick()
  }
  // B を前面化＋フォーカスするとアクティブ表示が B になる
  await clickItem(surfaceB)
  assert.equal(compositor.surfaces.at(-1), surfaceB)
  assert.equal(compositor.keyboardFocus, surfaceB)
  assert.deepEqual(compositor.taskbarItems().map((i) => i.active),
    [false, true])
  // アクティブな B の再クリックで最小化、項目は残り非アクティブ
  await clickItem(surfaceB)
  assert.equal(surfaceB.minimized, true)
  assert.equal(surfaceB.mapped, false)
  const itemB = compositor.taskbarItems()
    .find((i) => i.surface === surfaceB)
  assert.equal(itemB.minimized, true)
  assert.equal(itemB.active, false)
  // 最小化中の再クリックで復元＋アクティブ
  await clickItem(surfaceB)
  assert.equal(surfaceB.minimized, false)
  assert.equal(surfaceB.mapped, true)
  assert.equal(compositor.taskbarItems()
    .find((i) => i.surface === surfaceB).active, true)
  // 非アクティブな A クリックは前面化のみ（最小化しない）
  await clickItem(surfaceA)
  assert.equal(surfaceA.minimized, false)
  assert.equal(compositor.surfaces.at(-1), surfaceA)
  assert.deepEqual(compositor.taskbarItems().map((i) => i.active),
    [true, false])
  // 描画: アクティブ項目のアクセントと両ラベルが出る
  compositor.ctx.fills.length = 0
  compositor.ctx.texts.length = 0
  compositor._fullRender = true
  compositor.render()
  assert.ok(compositor.ctx.texts.some(([t]) => t === 'win-a'))
  assert.ok(compositor.ctx.texts.some(([t]) => t === 'win-b'))
  const itemA = compositor.taskbarItems()
    .find((i) => i.surface === surfaceA)
  assert.ok(compositor.ctx.fills.some(([x, y, w, h]) =>
    x === itemA.rect.x && h === 3 &&
    y === itemA.rect.y + itemA.rect.height - 3))
})

test('タスクバー: taskbar:false では表示されない', async () => {
  const compositor = new Compositor(
    { width: 800, height: 600, taskbar: false })
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const win = await client.createToplevel({ width: 50, height: 40 })
  win.draw(solidPixels(50, 40, [255, 0, 0, 255]))
  await tick()
  win.setMinimized()
  await tick()
  assert.equal(compositor.taskbarRect(), null)
  assert.deepEqual(compositor.taskbarItems(), [])
  assert.equal(compositor.minimizedSurfaces().length, 1)
})

test('アニメーション: 最小化の遷移と手動進行、無効時は即時', async () => {
  const compositor = new Compositor({
    width: 800, height: 600,
    animations: true, animationDuration: 1000
  })
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const win = await client.createToplevel(
    { width: 100, height: 80, title: 'anim' })
  win.draw(solidPixels(100, 80, [255, 0, 0, 255]))
  await tick()
  const surface = compositor.surfaces[0]
  win.setMinimized()
  await tick()
  assert.equal(surface.minimized, true)
  assert.ok(surface._animation != null)
  const start = surface._animation.startTime
  // 中間地点: 元矩形とタスクバー項目の間の矩形で描画される
  compositor.ctx.images.length = 0
  const active = compositor.advanceAnimations(start + 500)
  assert.equal(active, 1)
  await tick()
  const mid = compositor.ctx.images.find(
    (i) => i.image.height < 104 && i.image.height > 24)
  assert.ok(mid != null, '中間サイズの描画がある')
  // fade で alpha が薄くなっている
  assert.ok(mid.image.data[3] < 255)
  // 完了で解除され、以後は描画されない
  assert.equal(compositor.advanceAnimations(start + 1000), 0)
  assert.equal(surface._animation, null)
  compositor.ctx.images.length = 0
  compositor.present()
  assert.equal(
    compositor.ctx.images.filter((i) => i.image.width >= 20).length, 0)

  // 復元アニメーション
  compositor.restoreSurface(surface)
  await tick()
  assert.ok(surface._animation != null)
  assert.equal(
    compositor.advanceAnimations(surface._animation.startTime + 1000), 0)
  assert.equal(surface.mapped, true)

  // 無効時（既定）はアニメーション状態を持たない
  const plain = await setupWindow(50, 40)
  plain.win.setMinimized()
  await tick()
  assert.equal(plain.surface._animation, null)
})

test('アニメーション: 遷移中の再描画に実 content 追従', async () => {
  const compositor = new Compositor({
    width: 800, height: 600,
    animations: true, animationDuration: 1000
  })
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const win = await client.createToplevel(
    { width: 100, height: 80, title: 'live' })
  win.draw(solidPixels(100, 80, [255, 0, 0, 255])) // 赤で開始
  await tick()
  const surface = compositor.surfaces[0]
  win.setMinimized()
  await tick()
  assert.ok(surface._animation != null)
  const start = surface._animation.startTime
  // 遷移中にクライアントが緑へ再描画（最小化中 commit）
  win.draw(solidPixels(100, 80, [0, 255, 0, 255]))
  await tick()
  assert.equal(surface.mapped, false) // 最小化中は map しない
  compositor.ctx.images.length = 0
  assert.equal(compositor.advanceAnimations(start + 500), 1)
  await tick()
  const mid = compositor.ctx.images.find(
    (i) => i.image.height < 104 && i.image.height > 24)
  assert.ok(mid != null, '中間サイズの描画がある')
  // 開始時の赤ではなく最新 content の緑で補間描画される
  assert.equal(mid.image.data[0], 0)
  assert.equal(mid.image.data[1], 255)
  assert.equal(mid.image.data[2], 0)
  assert.ok(mid.image.data[3] < 255) // fade は維持
  // 寸法が変わる再描画にも追従する（復元アニメーション中）
  assert.equal(compositor.advanceAnimations(start + 1000), 0)
  compositor.restoreSurface(surface)
  await tick()
  assert.ok(surface._animation != null)
  const start2 = surface._animation.startTime
  win.resize(50, 40)
  win.draw(solidPixels(50, 40, [0, 0, 255, 255])) // 青・半分寸法
  await tick()
  compositor.ctx.images.length = 0
  assert.equal(compositor.advanceAnimations(start2 + 500), 1)
  await tick()
  const mid2 = compositor.ctx.images.at(-1)
  assert.ok(mid2 != null)
  assert.equal(mid2.image.data[2], 255)
  assert.equal(surface._animation.snapshot.width, 50)
  assert.equal(surface._animation.snapshot.height, 40)
  assert.equal(compositor.advanceAnimations(start2 + 1000), 0)
})

test('複数 output: global・geometry/mode・enter/leave 対応付け', async () => {
  const compositor = new Compositor({
    width: 800, height: 600,
    outputs: [
      { x: 0, y: 0, width: 400, height: 600, name: 'left' },
      { x: 400, y: 0, width: 400, height: 300, name: 'right',
        scale: 2, refresh: 120000 }
    ]
  })
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  await client.getRegistry()
  const outputGlobals = client.globalsList
    .filter((g) => g.interface === 'wl_output')
  assert.equal(outputGlobals.length, 2)
  const leftId = client.bind('wl_output', outputGlobals[0].name)
  const rightId = client.bind('wl_output', outputGlobals[1].name)
  const geometries = []
  const modes = []
  const names = []
  for (const id of [leftId, rightId]) {
    client.on(id, 'geometry', (...args) => geometries.push(args))
    client.on(id, 'mode', (...args) => modes.push(args))
    client.on(id, 'name', (name) => names.push(name))
  }
  await client.roundtrip()
  assert.deepEqual(names, ['left', 'right'])
  assert.equal(geometries[0][0], 0)
  assert.equal(geometries[1][0], 400)
  assert.deepEqual(modes[0].slice(1, 3), [400, 600])
  assert.deepEqual(modes[1].slice(1, 4), [400, 300, 120000])

  // 左 output 上のウィンドウは left にだけ enter する
  const win = await client.createToplevel({ width: 100, height: 80 })
  const enters = []
  const leaves = []
  win.onSurfaceEnter((id) => enters.push(id))
  win.onSurfaceLeave((id) => leaves.push(id))
  win.draw(solidPixels(100, 80, [255, 0, 0, 255]))
  await tick()
  const surface = compositor.surfaces[0]
  assert.ok(surface.x < 400)
  // createToplevel が bind した output（先頭）にも enter する
  assert.ok(enters.includes(leftId))
  assert.ok(!enters.includes(rightId))

  // 右 output へ移動すると right へ enter、left から leave
  compositor.pointerMotion(surface.x + 10, surface.y - 10)
  compositor.pointerButton(0x110, true)
  compositor.pointerMotion(500, surface.y - 10)
  compositor.pointerButton(0x110, false)
  await tick()
  assert.ok(surface.x >= 400)
  assert.ok(enters.includes(rightId))
  assert.ok(leaves.includes(leftId))

  // 最大化は属する output（右 400x300）の寸法になる
  autoResize(win)
  win.setMaximized()
  await tick()
  assert.equal(surface.x, 400)
  assert.equal(surface.width, 400)
  assert.equal(surface.height, 300 - TITLE_BAR_HEIGHT)
})

test('半透明合成: surface content が下のウィンドウと alpha 合成', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  // 下地読み戻し: 直前に putImageData された内容を返す簡易 backing
  const backing = new Map()
  compositor.ctx.putImageData = function (image, x, y) {
    this.images.push({ image, x, y })
    for (let row = 0; row < image.height; row++) {
      for (let col = 0; col < image.width; col++) {
        const src = (row * image.width + col) * 4
        backing.set(`${x + col},${y + row}`,
          [...image.data.subarray(src, src + 4)])
      }
    }
  }
  compositor.ctx.getImageData = function (x, y, w, h) {
    const data = new Uint8ClampedArray(w * h * 4)
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        const px = backing.get(`${x + col},${y + row}`) ??
          [0x20, 0x28, 0x30, 255]
        data.set(px, (row * w + col) * 4)
      }
    }
    return { data, width: w, height: h }
  }
  const clientA = new WaylandClient(loopbackEndpoint(compositor))
  const clientB = new WaylandClient(loopbackEndpoint(compositor))
  const winA = await clientA.createToplevel({ width: 60, height: 60 })
  const winB = await clientB.createToplevel({ width: 60, height: 60 })
  winA.draw(solidPixels(60, 60, [0, 0, 255, 255])) // 青（下）
  await tick()
  const surfaceB = compositor.surfaces[1]
  compositor.ctx.images.length = 0
  winB.draw(solidPixels(60, 60, [255, 0, 0, 128])) // 赤50%（上）
  await tick()
  const overlap = compositor.ctx.images.find(
    (i) => i.x === surfaceB.x && i.y === surfaceB.y)
  assert.ok(overlap != null)
  const [r, g, b, a] = overlap.image.data.subarray(0, 4)
  // 重なり領域は赤50% over 青、非重なりは赤50% over 背景。
  // 先頭ピクセルは B の左上（A と重なるか背景かは配置次第）なので
  // alpha が 255 に合成され、赤成分が中間値であることを確認する
  assert.equal(a, 255)
  assert.ok(r > 100 && r < 160, `r=${r}`)
  assert.ok(g < 40, `g=${g}`)
  void b
})

test('damage 連動変換: 部分 damage はその範囲だけ更新（SAB/コピー両経路）', async () => {
  for (const shared of [true, false]) {
    const compositor = new Compositor({ width: 800, height: 600 })
    compositor.ctx = stubCtx()
    const client = new WaylandClient(loopbackEndpoint(compositor))
    const win = await client.createToplevel(
      { width: 10, height: 10, title: 'dmg', shared })
    win.draw(solidPixels(10, 10, [255, 0, 0, 255])) // 全面赤
    await tick()
    const surface = compositor.surfaces[0]
    // バッファ全体は緑に書き換わるが damage は中央 2x2 のみ。
    // damage 外は前フレーム（赤）が保持されるのが damage 連動変換。
    win.draw(solidPixels(10, 10, [0, 255, 0, 255]),
      { x: 4, y: 4, width: 2, height: 2 })
    await tick()
    const px = (x, y) => [...surface.pixels.subarray(
      (y * 10 + x) * 4, (y * 10 + x) * 4 + 4)]
    assert.deepEqual(px(0, 0), [255, 0, 0, 255], `shared=${shared} 角`)
    assert.deepEqual(px(4, 4), [0, 255, 0, 255], `shared=${shared} 中央`)
    assert.deepEqual(px(9, 9), [255, 0, 0, 255], `shared=${shared} 対角`)
    // 露出再描画でも同じ内容（スナップショットが正しい）
    compositor.ctx.images.length = 0
    surface.damageRects = null
    compositor.present()
    const image = compositor.ctx.images[compositor.ctx.images.length - 1].image
    assert.deepEqual([...image.data.subarray(0, 4)], [255, 0, 0, 255])
    const center = (4 * 10 + 4) * 4
    assert.deepEqual([...image.data.subarray(center, center + 4)],
      [0, 255, 0, 255])
  }
})

test('不正メッセージ: コンポジタは落ちず接続だけ閉じる', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const sent = []
  const connection = compositor.connect((bytes) => sent.push(bytes))
  let error = null
  connection.onError = (e) => { error = e }
  // wl_display.sync は 'n'（12 バイト）だが size=8 で送る
  const bad = new Uint8Array(8)
  const view = new DataView(bad.buffer)
  view.setUint32(0, 1, true)
  view.setUint16(4, 0, true)
  view.setUint16(6, 8, true)
  connection.receive(bad) // 例外が伝播しないこと
  assert.equal(connection.closed, true)
  assert.ok(error != null && /too short/.test(error.message))
  assert.ok(sent.length > 0) // wl_display.error が返る
})

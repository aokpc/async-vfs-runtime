// Python 実行用表示チャネルのホスト側組み立て。
// Wayland SAB チャネル（cv2/tkinter シム/PySide6 シム用 wl_shm pool）と、
// 本家 tkinter 用 X11 SAB チャネルプール（x11-bridge/x11-pump）を
// まとめて発行し、ProcessManager spec.display 形式で返す。
//
// tkinter: 'shim'（既定、現行シム。日本語グリフ内蔵）| 'native'
// （本家 Tcl/Tk 9.0。X コアフォントのみで日本語不可、資産約 5MB を
// 遅延取得）。既定を shim にするのは日本語表示の後退を避けるため。
// 切替は呼び出し側が spec.env.AVFS_TKINTER か options.tkinter で
// 明示する（worker 側でも同じ優先順位で解決する）。
import { createSabChannel, attachSabChannel } from './transport.js'
import { createX11Channels } from './x11-bridge.js'
import { attachX11Pump } from './x11-pump.js'
import { resolveTkinterMode } from './tkinter-mode.js'

export { TKINTER_MODES, resolveTkinterMode } from './tkinter-mode.js'

/**
 * compositor / xwaylandShim へ接続済みの Python 表示チャネルを作る。
 * 戻り値: { spec, tkinter, close() }
 * spec はそのまま ProcessManager.spawn の spec.display に渡す。
 * close() はプロセス終了後に呼ぶ（Wayland 接続と X11 pump を閉じる）。
 */
export function createPythonDisplay(compositor, xwaylandShim, opts = {}) {
  const tkinter = resolveTkinterMode(opts)
  const poolSab = new SharedArrayBuffer(16 * 1024 * 1024)
  const channel = createSabChannel({
    buffers: [{ handle: 1, sab: poolSab }]
  })
  const attached = attachSabChannel(compositor, channel)
  // X11 チャネルプールは native 時のみ確保する（4 本 × 約 3MB SAB）。
  // connect() は Worker が C でブロック中に走るため spawn 前に配布する。
  let pump = null
  let x11Channels = null
  if (tkinter === 'native') {
    if (xwaylandShim == null) {
      throw new Error('tkinter native requires an XWayland shim')
    }
    x11Channels = createX11Channels(opts.x11ChannelCount ?? 4)
    pump = attachX11Pump(xwaylandShim, x11Channels, {
      log: opts.log
    })
  }
  return {
    tkinter,
    spec: {
      channel,
      buffers: channel.buffers,
      workerDisplay: {
        c2s: channel.c2s, s2c: channel.s2c, poolSab, poolHandle: 1,
        tkinter,
        ...(x11Channels != null ? { x11Channels } : {})
      }
    },
    close() {
      pump?.close()
      attached.close()
    }
  }
}

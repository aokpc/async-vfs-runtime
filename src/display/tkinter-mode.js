// tkinter 実装の切替解決（ホスト/worker 共通）。
// 'shim'（既定）: 現行シム src/display/python-shim/tkinter.py。
//   日本語グリフ内蔵、追加資産なし。
// 'native': 本家 Tcl/Tk 9.0（_tkinter side module + XWayland シム）。
//   ttk/Tcl まで本家だが X コアフォントのみで日本語不可、
//   資産約 5MB を遅延取得する。
// 既定を shim にするのは日本語表示の後退を避けるため。切替は
// options.tkinter > env.AVFS_TKINTER > display.tkinter の順で明示する。
export const TKINTER_MODES = ['shim', 'native']

export function resolveTkinterMode({ env, options, display } = {}) {
  const mode = options?.tkinter ?? env?.AVFS_TKINTER ??
    display?.tkinter ?? 'shim'
  return TKINTER_MODES.includes(mode) ? mode : 'shim'
}

# 本家 tkinter 資産

- `_tkinter.cpython-314-wasm32-emscripten.so`（約 3.7MB）:
  CPython 3.14 `_tkinter` + Tcl/Tk 9.0.5 + libX11/libxcb 系を
  Emscripten 5.0.3 で静的リンクした Pyodide side module。
- `tk-assets.zip`（約 1.5MB）: Tcl/Tk ライブラリと CPython
  `Lib/tkinter` パッケージ。

ビルド手順・ソース棚卸し・ライセンス要約は
`forks/tkinter/`（build-tkinter.sh、SOURCES.md、BUILDLOG.md）。
Tcl/Tk は Tcl/Tk license（BSD 系）、X.Org ライブラリは MIT 系。
`AVFS_TKINTER=native` 指定時のみ遅延取得される（既定はシム）。

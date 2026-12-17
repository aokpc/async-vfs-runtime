// 初期FSへのテスト用スクリプト一式と使い方mdの配置。
// 既存ファイルは上書きしない（不足分のみ書き込む）ため、
// 既存ユーザーのFSでも安全に毎回呼べる。削除したファイルは
// 次回起動時に再配置される。

const README = `# async-vfs-runtime shell 使い方

ブラウザ上で Node.js / Python / C(clang) / Java / Linux ELF を
同一の非同期FS基盤で実行できるデモです。ファイルはOPFS
（不可時はIndexedDB）へ永続化され、リロード後も残ります。

## まず試す

    ls
    cat README.md
    ls examples
    node examples/node/hello.js
    python examples/python/hello.py

## shellコマンド一覧

組み込み:
    help / pwd / cd <dir> / ls [dir] / cat <file...>
    echo <text...> / mkdir <dir> / touch <file>
    rm [-r] <path...> / clear / history

実行:
    node -e '<code>'            Node.jsコードを直接実行
    node <file.js> [args...]    Node.jsファイルを実行
    python -c '<code>'          Pythonコードを直接実行
    python <file.py> [args...]  Pythonファイルを実行（初回はCDNからPyodide取得）
    java <file.java> [args...]  Javaソースファイルを実行
    java-gui [<file.java>]      Java GUIをWorker実行でoverlayへ表示
    clang <args...>             Cをwasm32-wasiへコンパイル
    clang++ <args...>           C++をwasm32-wasiへコンパイル
    wasi <file.wasm> [args...]  生成したwasmを実行
    elf <file.elf> [args...]    Linux x86-64 ELFを実行
    elf hello.elf               同梱サンプルELF
    elf fs-test.elf             同梱サンプルELF（FS読み書き）
    elf wayland-client.elf      Wayland GUIサンプルELF
    elf x11-client.elf          X11 GUIサンプルELF
    elf net-test.elf            AF_INET localhost TCP/UDPサンプルELF

表示:
    wayland                     Wayland canvas overlayの表示切替
    wayland-demo                Waylandデモwindowを開く

構文:
    ; で複数コマンド（例: echo hi > memo.txt; cat memo.txt）
    > >> で出力リダイレクト
    Ctrl+C で実行中プロセスを中断
    ↑↓ でコマンド履歴
    実行中に入力した行は標準入力へ送られます

## テスト用スクリプト（examples/）

Node:
    node examples/node/hello.js
    node examples/node/fs-test.js
        共有FSへの書き込み・追記・読み戻しを確認します。
        生成物は examples/node/fs-test.txt です。
    node examples/node/append.js A
    node examples/node/append.js B
        同一ファイル examples/node/append.log へ20行ずつ追記します。

Python:
    python examples/python/hello.py
    python examples/python/cv2_imshow.py
        cv2.imshowシムでグラデーション画像を表示します。
        overlayのcanvasをクリックしてキーを押すと終了します。
    python examples/python/tkinter_gui.py
        tkinterシムのCanvas/Button/Entry。OKボタンで終了します。
    tkinter native / tkinter shim
        tkinterの実装切替。既定はshim（日本語可）。nativeは
        本家Tcl/Tk 9.0（日本語フォント不可、資産約5MBを初回取得）で、
        以後のpython実行に適用されます。
    python examples/python/pyside6_gui.py
        PySide6シムのQWidget/QPushButton。Quitボタンで終了します。
    python examples/python/pygame_demo.py
        pygame-ce本家（Pyodide公式パッケージ）の跳ねるボール。
        クリックで色が変わり、qキーかwindowを閉じると終了します。
        初回はpygame-ce wheel（約1.5MB）をCDNから取得します。
    python examples/python/threading_demo.py
        threadingシム（JSPI協調実行）のデモ。複数スレッドの
        インターリーブ、Lock、Event/Condition、
        ThreadPoolExecutor、time.sleepの協調切り替えを確認します。
    node examples/node/net_echo.js
    python examples/python/socket_echo.py
        SAB localhost TCP/UDP（127.0.0.1のみ）のechoデモ。
        Node net/dgram、Python socket、C/WASIスタブから使えます。
        外部ネットワークへは接続できません。

C:
    clang examples/c/main.c -o main.wasm
    wasi main.wasm
    cat c-output.txt
        clangはwasm32-wasiターゲットのみです（x86-64 ELF出力なし）。

Java:
    java examples/java/Hello.java
    java-gui
    java-gui examples/java/Gui.java
        Java GUIはWorker実行でoverlayへ表示されます。引数なしは
        同梱AWT/Swingデモ、ファイル指定で任意のGUIプログラムを
        起動できます。Ctrl+Cで強制終了できます。

ELF:
    elf hello.elf
    elf fs-test.elf
    elf wayland-client.elf
    elf x11-client.elf
        Wayland/X11 windowがoverlayへ自動表示されます。canvasを
        クリックしてマウス移動・クリック・キー入力すると終了します。
        詳細は examples/elf/README.md を参照してください。

## Wayland overlayの操作

- 画面右上の「Wayland」ボタン、または wayland コマンドで
  canvas overlayの表示/非表示を切り替えます。
- Python cv2/tk/PySide6/pygame、C/WASI、ELF、Java GUI等が新規windowを
  開くと自動で表示されます。
- 手動で閉じた後は、既存windowの描画だけでは再表示されず、
  新規windowが開いたときに再表示されます。
- 非表示中もクライアントの描画ループは止まりません
  （レンダリングだけを止めます）。
- windowはタイトルバーでドラッグ移動、端でリサイズ、
  最小化/最大化/閉じるボタンが使えます。最小化したwindowは
  canvas下部のタスクバーから復元できます。

## 制限事項

- 対話モード（node / python単体）は未対応です。-e / -c か
  ファイルを指定してください。
- パイプ（|）は未対応です。; と > >> は使えます。
- clangはwasm32-wasiのみで、x86-64 ELFは生成できません。
  ELFは外部でビルドした既存バイナリの実行のみです。
- Java GUIの描画再現は最小範囲です（グラブ・セレクション・
  カーソル・クリップボード・IMEは未転送）。
- Python本体（Pyodide）はCDNから取得します。初回実行は
  時間がかかります。
- cv2はimshow系シムのみで、画像処理関数は含まれません。
  実OpenCVを使う場合は opencv_imshow 経由の利用を参照
  してください（docs/wayland.md）。
- SharedArrayBufferが必須です。未対応環境では実行できません。
`

const NODE_HELLO = `// Node.js 動作確認
console.log('hello-node', 40 + 2)
console.log('argv:', process.argv.slice(2).join(' ') || '(なし)')
console.log('cwd:', process.cwd())
`

const NODE_FS_TEST = `// 共有FSへの書き込み・追記・読み戻し確認
const fs = require('fs')
const path = __dirname + '/fs-test.txt'
fs.writeFileSync(path, 'line1\\n')
fs.appendFileSync(path, 'line2\\n')
fs.appendFileSync(path, 'line3\\n')
const text = fs.readFileSync(path, 'utf8')
console.log('fs-test read back:')
process.stdout.write(text)
console.log('bytes:', Buffer.byteLength(text))
`

const NODE_APPEND = `// 同一ファイルへの追記確認。引数のラベルで20行追記する
const fs = require('fs')
const label = process.argv[2] || 'X'
const path = __dirname + '/append.log'
for (let i = 0; i < 20; i++) {
  fs.appendFileSync(path, label + i + '\\n')
}
console.log('appended 20 lines as', label, '->', path)
`

const NODE_NET_ECHO = `// SAB localhost TCP/UDP（127.0.0.1のみ）のechoデモ
const net = require('net')
const dgram = require('dgram')
const server = net.createServer((conn) => {
  conn.on('data', (data) => conn.write(data))
  conn.on('end', () => conn.end())
})
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  const client = net.connect(port, '127.0.0.1', () => {
    client.end('hello-tcp')
  })
  let received = ''
  client.on('data', (data) => { received += data })
  client.on('end', () => {
    console.log('tcp echo:', received)
    server.close()
    const udp = dgram.createSocket('udp4')
    udp.on('message', (msg) => {
      console.log('udp echo:', String(msg))
      udp.close()
    })
    udp.bind(0, '127.0.0.1', () => {
      const udpPort = udp.address().port
      const sender = dgram.createSocket('udp4')
      sender.send('hello-udp', udpPort, '127.0.0.1', () => sender.close())
    })
  })
})
`

const PYTHON_HELLO = `# Python 動作確認
import sys

print("hello-python", 40 + 2)
print("version:", sys.version.split()[0])
print("argv:", sys.argv[1:] or "(なし)")
`

const PYTHON_SOCKET_ECHO = `# SAB localhost TCP/UDP（127.0.0.1のみ）のechoデモ
import socket
import threading

listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
listener.bind(("127.0.0.1", 0))
listener.listen(1)
port = listener.getsockname()[1]

def serve():
    conn, _ = listener.accept()
    data = conn.recv(65536)
    conn.sendall(data)
    conn.close()
    listener.close()

thread = threading.Thread(target=serve)
thread.start()
client = socket.create_connection(("127.0.0.1", port))
client.sendall(b"hello-tcp")
print("tcp echo:", client.recv(65536).decode())
client.close()
thread.join()

udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
udp.bind(("127.0.0.1", 0))
udp_port = udp.getsockname()[1]
sender = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sender.sendto(b"hello-udp", ("127.0.0.1", udp_port))
data, _ = udp.recvfrom(65536)
print("udp echo:", data.decode())
sender.close()
udp.close()
`

const PYTHON_CV2 = `# cv2.imshow シムでグラデーション画像を表示する。
# overlayのcanvasをクリックしてキーを押すと終了する。
import cv2

w, h = 320, 240
raw = bytearray(w * h * 3)
for y in range(h):
    for x in range(w):
        p = (y * w + x) * 3
        raw[p] = x * 255 // w        # B
        raw[p + 1] = y * 255 // h    # G
        raw[p + 2] = 128             # R
cv2.imshow("gradient", bytes(raw), shape=(h, w, 3))
print("imshow shown: canvasをクリックしてキーを押してください", flush=True)
key = cv2.waitKey(0)
print("key:", key)
cv2.destroyAllWindows()
`

const PYTHON_TKINTER = `# tkinter シムのGUI例。OKボタンで終了する。
import tkinter as tk

root = tk.Tk()
root.title("tkinter example")
root.geometry("320x240")
canvas = tk.Canvas(root, width=320, height=150, bg="white")
canvas.pack(fill="both", expand=True)
canvas.create_rectangle(10, 10, 110, 80, fill="red", outline="black")
canvas.create_oval(140, 10, 240, 80, fill="blue")
canvas.create_text(160, 120, text="HELLO", fill="black")
entry = tk.Entry(root)
entry.pack(fill="x")
entry.insert(0, "abc")


def on_click():
    print("button-clicked entry=" + entry.get(), flush=True)
    root.destroy()


tk.Button(root, text="OK", command=on_click).pack(fill="x")
print("tk-ready", flush=True)
root.mainloop()
print("tk-done")
`

const PYTHON_PYSIDE6 = `# PySide6 シムのGUI例。Quitボタンで終了する。
import sys

from PySide6.QtWidgets import (
    QApplication, QLabel, QPushButton, QVBoxLayout, QWidget,
)

app = QApplication(sys.argv)
win = QWidget()
win.setWindowTitle("PySide6 example")
layout = QVBoxLayout(win)
label = QLabel("count: 0")
layout.addWidget(label)
count = [0]


def on_increment():
    count[0] += 1
    label.setText("count: " + str(count[0]))
    print("count:", count[0], flush=True)


increment = QPushButton("Increment")
increment.clicked.connect(on_increment)
layout.addWidget(increment)
quit_button = QPushButton("Quit")
quit_button.clicked.connect(app.quit)
layout.addWidget(quit_button)
win.resize(320, 200)
win.show()
print("pyside6-ready", flush=True)
sys.exit(app.exec())
`

const PYTHON_PYGAME = `# pygame-ce 本家のGUI例。跳ねるボールを表示する。
# クリックでボールの色が変わり、qキーかwindowを閉じると終了する。
import pygame

pygame.init()
screen = pygame.display.set_mode((480, 320))
pygame.display.set_caption("pygame demo")
font = pygame.font.Font(None, 28)
clock = pygame.time.Clock()
pos = [80.0, 80.0]
vel = [3.0, 2.2]
colors = [(255, 80, 80), (80, 255, 80), (80, 120, 255), (255, 220, 80)]
color_index = 0
running = True
frames = 0
while running and frames < 3600:
    for event in pygame.event.get():
        if event.type == pygame.QUIT:
            running = False
        elif event.type == pygame.KEYDOWN and event.key == pygame.K_q:
            running = False
        elif event.type == pygame.MOUSEBUTTONDOWN:
            color_index = (color_index + 1) % len(colors)
            print("click", event.pos, flush=True)
    pos[0] += vel[0]
    pos[1] += vel[1]
    if pos[0] < 24 or pos[0] > 456:
        vel[0] = -vel[0]
    if pos[1] < 24 or pos[1] > 296:
        vel[1] = -vel[1]
    screen.fill((24, 24, 40))
    pygame.draw.circle(
        screen, colors[color_index], (int(pos[0]), int(pos[1])), 24)
    screen.blit(font.render("pygame-ce: click / q to quit", True,
                            (255, 255, 255)), (16, 12))
    pygame.display.flip()
    clock.tick(60)
    frames += 1
pygame.quit()
print("pygame-done", frames, flush=True)
`

const PYTHON_THREADING = `# Python threading シム（JSPI協調実行）のデモ。
# 1スレッド=1 promising stackで、sleepやLock等の待機点で
# 他スレッドへ切り替わる（プリエンプションは無い）。
import threading
import time
from concurrent.futures import ThreadPoolExecutor

print("=== 1. 複数スレッドのインターリーブ ===")


def worker(name, count):
    for i in range(count):
        print(name, i, flush=True)
        time.sleep(0.05)


threads = [threading.Thread(target=worker, args=(name, 4))
           for name in ("A", "B")]
for t in threads:
    t.start()
for t in threads:
    t.join()
print("interleave done")

print("=== 2. Lockで共有カウンタを守る ===")
counter = 0
lock = threading.Lock()


def increment(n):
    global counter
    for _ in range(n):
        with lock:
            counter += 1
        time.sleep(0)  # 協調的に他スレッドへ譲る


threads = [threading.Thread(target=increment, args=(100,))
           for _ in range(2)]
for t in threads:
    t.start()
for t in threads:
    t.join()
print("counter:", counter)  # 200 になる

print("=== 3. Event / Condition（生産者・消費者） ===")
ready = threading.Event()
items = []
cond = threading.Condition()


def producer():
    for i in range(3):
        time.sleep(0.05)
        with cond:
            items.append(i)
            cond.notify()
    ready.set()


def consumer():
    got = []
    while len(got) < 3:
        with cond:
            while not items:
                cond.wait()
            got.append(items.pop(0))
    print("consumed:", got)


p = threading.Thread(target=producer)
c = threading.Thread(target=consumer)
c.start()
p.start()
p.join()
c.join()
print("event set:", ready.is_set())

print("=== 4. ThreadPoolExecutor ===")


def square(n):
    time.sleep(0.02)
    return n * n


with ThreadPoolExecutor(max_workers=3) as pool:
    results = list(pool.map(square, range(1, 6)))
print("squares:", results, "sum:", sum(results))

print("threading-demo done")
`

const C_MAIN = `/* clang -> wasi 実行の確認用。
   clang examples/c/main.c -o main.wasm
   wasi main.wasm
*/
#include <stdio.h>

int main(void) {
  printf("hello-c %d\\n", 40 + 2);
  const char *path = "/home/user/workspace/c-output.txt";
  FILE *f = fopen(path, "w");
  if (f) {
    fprintf(f, "written by C program\\n");
    fclose(f);
    printf("wrote %s\\n", path);
  }
  return 0;
}
`

const JAVA_HELLO = `public class Hello {
  public static void main(String[] args) {
    System.out.println("hello-java-" + (40 + 2));
  }
}
`

const JAVA_GUI = `// AWT/Swing GUIの例。実行: java-gui examples/java/Gui.java
// Worker実行でWayland overlayへ表示され、Ctrl+Cで強制終了できます。
import java.awt.*;
import javax.swing.*;

public class Gui {
  public static void main(String[] args) {
    SwingUtilities.invokeLater(() -> {
      JFrame frame = new JFrame("Java GUI example");
      JButton button = new JButton("Click");
      button.addActionListener(e -> System.out.println("clicked"));
      frame.add(button, BorderLayout.CENTER);
      frame.setSize(320, 200);
      frame.setDefaultCloseOperation(JFrame.DISPOSE_ON_CLOSE);
      frame.setVisible(true);
    });
  }
}
`

const ELF_README = `# ELFサンプル

Linux x86-64 ELFはblink fork（x86エミュレータ）で実行します。
同梱サンプルは名前で直接実行できます。

    elf hello.elf
    elf fs-test.elf
    elf wayland-client.elf
    elf x11-client.elf
    elf net-test.elf

- hello.elf: 標準出力へ挨拶を出す最小サンプル
- fs-test.elf: 共有FSへの読み書きを確認するサンプル
- wayland-client.elf: Wayland GUIサンプル。windowがoverlayへ
  自動表示され、canvasをクリックしてマウス移動・クリック・
  キー入力すると終了します。ソースは assets/elf/wayland-client.c
- x11-client.elf: X11 GUIサンプル。同様にoverlayへ自動表示され、
  マウス移動・クリック・キー入力で終了します。
  ソースは assets/elf/x11-client.c
- net-test.elf: AF_INET localhost（127.0.0.1のみ）TCP echo +
  UDP送受信サンプル。Node/Pythonプロセスとも通信できます。
  ソースは assets/elf/net-test.c

自分のELFファイルは、FSへ置いてパス指定で実行できます。

    elf <file.elf> [args...]

制限:
- clangはwasm32-wasiのみで、x86-64 ELFは生成できません。
  ELFは外部でビルドした既存バイナリの実行のみです。
`

export const SEED_FILES = [
  ['README.md', README],
  ['examples/node/hello.js', NODE_HELLO],
  ['examples/node/fs-test.js', NODE_FS_TEST],
  ['examples/node/append.js', NODE_APPEND],
  ['examples/node/net_echo.js', NODE_NET_ECHO],
  ['examples/python/hello.py', PYTHON_HELLO],
  ['examples/python/cv2_imshow.py', PYTHON_CV2],
  ['examples/python/tkinter_gui.py', PYTHON_TKINTER],
  ['examples/python/pyside6_gui.py', PYTHON_PYSIDE6],
  ['examples/python/pygame_demo.py', PYTHON_PYGAME],
  ['examples/python/threading_demo.py', PYTHON_THREADING],
  ['examples/python/socket_echo.py', PYTHON_SOCKET_ECHO],
  ['examples/c/main.c', C_MAIN],
  ['examples/java/Hello.java', JAVA_HELLO],
  ['examples/java/Gui.java', JAVA_GUI],
  ['examples/elf/README.md', ELF_README]
]

/**
 * 初期ファイルのうち不足分だけをhome配下へ配置する。
 * 既存ファイルは上書きしない。配置した相対パス一覧を返す。
 */
export async function seedInitialFs(fs, home) {
  const placed = []
  const dirs = new Set()
  for (const [rel] of SEED_FILES) {
    const parts = rel.split('/').slice(0, -1)
    let dir = home
    for (const part of parts) {
      dir += '/' + part
      dirs.add(dir)
    }
  }
  for (const dir of [...dirs].sort()) {
    if (!await fs.exists(dir)) {
      try { await fs.mkdir(dir) } catch { /* 競合時は無視 */ }
    }
  }
  const encoder = new TextEncoder()
  for (const [rel, content] of SEED_FILES) {
    const path = home + '/' + rel
    if (await fs.exists(path)) continue
    await fs.writeFile(path, encoder.encode(content))
    placed.push(rel)
  }
  return placed
}

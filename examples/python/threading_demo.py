# Python threading シム（JSPI協調実行）のデモ。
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

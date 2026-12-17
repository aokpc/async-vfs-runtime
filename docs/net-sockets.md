# SAB localhost TCP / UDP

ブラウザ上で同一オリジン内のプロセス同士が TCP / UDP で通信できる
基盤。アドレスは **127.0.0.1 のみ**（`localhost` / `0.0.0.0` /
未指定は 127.0.0.1 として扱い、それ以外は `EADDRNOTAVAIL`）。
外部ネットワークへの接続は対象外（ブラウザから生 TCP/UDP は開けない）。

## 構成

- ホスト側 `SocketRegistry`（`src/net/sockets.js`、main thread）が
  接続管理を持つ: TCP listen ポート表、UDP bind ポート表、accept
  待ちキュー（backlog 既定 16）、データ中継ポンプ。
  ProcessManager が 1 つ保持し、全プロセスで 1 つの localhost
  名前空間を共有する。
- ゲスト（Worker）は起動時にソケットスロット群を事前配布される。
  1 スロット = TCP 用 SAB リング対（tx/rx 各 64KiB）+ UDP 用
  データグラムリング対（tx/rx 各 64KiB）。SAB は実行中のゲストへ
  後から渡せないため（spawn pipe と同じ制約）、同時ソケット数は
  スロット数（既定 8）が上限。close で返却され再利用される。
- 制御（bind/listen/connect/accept/close）は SAB 同期 RPC
  （`createSyncChannel` + `syncCall`）。データ面はリング直接読み書き。
- 発行条件: ProcessManager の `spec.net`（既定は wasi / elf / node /
  python で有効、`false` で無効）。ゲスト側は init の
  `netSab` / `netSlots` から `NetClient` を作る（`guest.netClient`）。
- プロセス終了時は manager が `releaseProcess(pid)` で全スロットを
  解放し、TCP 相手へ EOF、listen/bind ポートを解放する。

## TCP

ストリーム型。接続ペアの中継はホストポンプが
送信側 tx リング → 受信側 rx リングへコピーする。

- フロー制御はリング容量そのもの。受信側が読まなければ rx が満杯に
  なりポンプが止まり、送信側 tx が満杯になって `write` がブロック
  （`writeAvailable` は 0）する。
- `connect` は listen 中ポートが無ければ即 `ECONNREFUSED`。
  backlog 満杯も `ECONNREFUSED`。接続は accept 前に確立し、
  accept 前に書いたデータは tx リングに溜まって accept 後に流れる。
- `accept` はブロッキング（RPC 内で待つ）と `nohang` の両対応。
- 切断・半閉鎖はリングの `writerClosed` / `readerClosed` で伝播。
  `shutdownWrite` 後、相手は残りを読んで EOF。`shutdownRead` 後、
  相手 write は `EPIPE`。
- `close` 時、ホストは tx の残りを相手 rx へ同期的に流してから
  ポンプを止める（相手 rx が満杯で入らない分は捨てる。RST 相当）。
  これにより close 直後のスロット再利用がポンプと競合しない。
- ポート 0 はエフェメラル割当（49152〜）。使用中ポートへの
  listen は `EADDRINUSE`。

## UDP

データグラム型。**順序固定**（送信順に届く）。境界保持のみ保証し、
再送・輻輳制御・順序入れ替えは無い。

- データグラムは長さプレフィックス付きレコード
  （`[u32 len][u16 srcPort][u16 dstPort][payload]`）でリングに順に
  詰め、ホストポンプが宛先ポートの rx へ中継する。
- 宛先不在・受信リング満杯時はドロップ（`registry.stats.udpDropped`
  で数える）。
- 送信リング満杯時の挙動は選択可能: `block`（空くまで待つ、既定）/
  `drop`（捨てて 0 を返す）/ `error`（`EAGAIN`）。
- 最大ペイロードはリング容量−8（既定 65528）。超過は `EMSGSIZE`。
- 未 bind のまま send するとエフェメラルポートが自動割当される。

## 接続先

- Node.js: `net` / `dgram`（`src/runtimes/node.js`）。
  非ブロッキング API を `nohang` accept + リングポーリングで実装。
- Python: `socket` シム（`src/display/python-shim/socket.py`）。
  ブロッキング API をそのまま橋渡し。表示チャネル無しでも常時設置。
  `options.shimSources` を供給する側は一覧へ `socket.py` の追加が必要
  （無い場合は fetch フォールバック、失敗時は警告して stock へ）。
- C/WASI: `avfs_net` 拡張 + `src/guest/socket.{h,c}` スタブ
  （再コンパイル + スタブリンク必須。termios/spawn 拡張と同型）。
  ソケットは WASI fd として `read`/`write`/`close`/`poll` でも使える。
- ELF（blink）: AF_INET は未対応（下記制限）。

## 制限

- 127.0.0.1 のみ。IPv6・外部接続・DNS・ブロードキャスト/
  マルチキャストは無い。
- 同時ソケット数はプロセスあたりスロット数（既定 8）まで。
  超過は `EMFILE`。
- TCP の再送・輻輳制御・Nagle・keepalive・OOB は無い（SAB リング
  なので欠落自体が起きない）。`SO_REUSEADDR` 等のオプションは
  受理のみで意味を持たない場合がある。
- close 時に相手 rx へ入りきらない未中継分は捨てる（RST 相当）。
- ホストポンプがコピーを挟むため、スループットはリング容量と
  ポンプの起床頻度に依存する。ゼロコピーではない。
- ELF（blink）AF_INET は未実装。blink fork の C 層へ
  socket/bind/listen/accept/connect/send/recv のホスト委譲
  （hostspawn 同型）を追加する必要がある。AF_UNIX は実装済み
  （Wayland 接続に使用中）。

## 検証

`test/net.test.js`: プロセス間 TCP echo + 半閉鎖、
ECONNREFUSED / EADDRINUSE / 非 localhost 拒否、リング満杯時の
writeAvailable 停止と再開、UDP 境界保持・順序固定・宛先不在
ドロップ、送信リング満杯、相手プロセス終了で EOF。

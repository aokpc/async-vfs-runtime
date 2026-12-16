# 同一非同期FS基盤＋同時実行 設計

- 対象: staticode（browser-ide）の Node.js / C（clang・WASI実行）/ Python / Linux ELF 実行環境
- 日付: 2026-12-15
- 状態: 設計提案。実装は未着手。
- 調査時点の注意: 作業ツリーには SAB 遅延FS、Python subprocess、Jupyter 等の未commit変更がある。本書の「現状」は commit `cbb2319` に、その未commit変更（特に `src/shell/lazy-fs-channel.ts` / `lazy-fs-host.ts` / `src/workers/node-lazy-fs.ts`）を含めて読んだもの。並行作業と競合しないよう、本書はリポジトリ外（goal files）に置く。

## 1. 結論

推奨は、実行系ごとにスナップショットをコピーする現行方式を、次へ置き換えることである。

1. **単一の VFS デーモン Worker** が全マウント（`/home`、`/tmp`、`/mnt/*`、読み取り専用 sysroot / rootfs / site-packages 等）を所有し、inode・open file description・ロック・watch・キャッシュを一元管理する。
2. ゲスト側は共通クライアントを2形態で使う。
   - **AsyncFsClient**（MessagePort RPC）: Node の callback / promises API、シェル、エディタ、git、LSP 等、本来非同期な利用者。
   - **SyncFsClient**（プロセス専用 SharedArrayBuffer + `Atomics.wait`）: Node の `*Sync`、C/WASI、Python、ELF のように同期 syscall 前提の利用者。デーモン内部は非同期 I/O のまま、待つのはそのゲスト Worker だけ。
3. **ProcessManager** が 1プロセス＝1 Worker（warm pool 付き）で起動・終了・fd・パイプ・シグナル・子プロセスを管理する。`withToolLock` による実行系単位の直列化は廃止し、同時実行数の上限はメモリ予算による admission control だけにする。
4. 書き込みは close 時・終了時の差分書き戻しではなく、**write syscall ごとにデーモンへ write-through** する。これにより、別プロセス・別ターミナル・エディタから即座に見え、古いスナップショットによる上書きと `deleteMissing` 型の誤削除が構造的に消える。

重要な前提として、「同一非同期FS基盤」はゲスト API まで非同期化することではない。C の `fread`、Python の `open`、ELF の `read(2)`、Node の `readFileSync` は同期 API であり、ブラウザの非同期ストレージへつなぐ方法は本質的に次のいずれかしかない。

- Worker を `Atomics.wait` で止めて同期 RPC する（現行 stdin / 遅延FSと同じ前提、cross-origin isolation が必要）。
- JSPI / Asyncify で wasm スタックを suspend する。
- OPFS の `FileSystemSyncAccessHandle` のような同期ストレージ API を使う（専用 Worker 内のみ、OPFS ファイルのみ、排他ロック付き）。

本設計は第1案を主経路とし、JSPI は将来の最適化、OPFS はデーモン内部バックエンドの候補として扱う。理由は、対象4実行系すべてに同じ方式が効き、Safari を含む現行の SAB 前提（coi-serviceworker）から大きく外れないためである。

## 2. 現状調査

### 2.1 ホスト側 FS

- `src/core/vfs.ts`: ZenFS をメインスレッドで構成。`/home` = IndexedDB（永続）、`/tmp` = InMemory、`/mnt/<name>` = File System Access の実フォルダ（WebAccess、直接編集）、`/workspace` は `/home/user/workspace` へのリンク。VSCode FS provider とシェルが同じ ZenFS を共有する。
- 利用は主に `zenfsPromises`（非同期）だが、所有者はメインスレッドであり、実行 Worker からは直接触れない。

### 2.2 実行系ごとの FS と同時実行

| 実行系 | 実体 | ゲスト FS | 入力の渡し方 | 出力の戻し方 | 同時実行 |
|---|---|---|---|---|---|
| Node.js | 独自 Node API 互換層（`src/workers/node.worker.ts`、約3000行） | memfs `Volume`（実行ごとに新規） | `collectTree` スナップショット（node_modules 込み、上限 20000ファイル/256MB） | 書き込み時同期（`WriteSyncReporter`、200msデバウンス）＋終了時差分書き戻し | 通常は単一 Worker＋`withToolLock` で直列。実行中なら専用 Worker を追加生成して並行（http サーバ・child_process 対策）。fork / worker_threads も専用 Worker＋スナップショット複製 |
| C コンパイル | YoWASP clang / wasm-ld（CDN 遅延ロード） | YoWASP のツリーオブジェクト | `collectTree`（2000ファイル/64MB）をネストツリーへ変換 | 完了時に出力ツリー全体が返り、差分だけ書き戻し。実行中の逐次同期は不可 | clang Worker 1つ、`withToolLock` で直列 |
| C 実行（`./a.out`） | `@bjorn3/browser_wasi_shim` | shim の `Directory` / `File` ツリー（preopen `.`） | `collectTree` スナップショット | 書き込みフックで書き込み時同期＋終了時 `flattenDirectory` 差分書き戻し（削除含む） | wasm Worker 1つ、直列 |
| Python | Pyodide 314（Python 3.14、CDN） | Emscripten MEMFS（Worker 内に常駐） | `collectTree` を `syncIn` で投入。site-packages は世代管理で全体同期 | `trackingDelegate` で書き込み時同期＋終了時 `syncOut` 差分書き戻し。pip 時は site-packages 全体を読み戻す | Python Worker 1つ、直列。ただし実行中の再入（subprocess の子 python）は専用 Worker で並行。Jupyter カーネルも同じ Worker・同じロックを共有 |
| Linux ELF | blink（`@specy/x86`、CDN）ユーザーモードエミュレーション | `TreeFileSystem`（`FileTree` 上の自前 capability 実装、ゲスト `/project` にマウント） | `collectTree`＋rootfs 全体（上限 20000ファイル/512MB、毎回収集） | 書き込み時同期＋終了時差分書き戻し（削除含む） | ELF Worker 1つ・エミュレータ1つ、直列 |

共通構造は `src/shell/tools.ts` に集約されている。

- `ToolWorker`: 実行系ごとに Worker 1つ、リクエストは FIFO 直列（`active` は常に最大1件）。Ctrl+C は Worker terminate、待機中は新 Worker で続行。アイドル10分で Worker を落として常駐メモリを解放。
- `withToolLock`: 収集→実行→書き戻しの全体を実行系単位で FIFO 直列化する。理由は明記されている通り、複数ターミナルで交錯すると古いスナップショットで書き戻してしまうため。つまり直列化は性能上の選択ではなく、スナップショット方式の正しさのための必須条件である。
- `collectTree` / `digestTree` / `writeBackTree`: 実行前にツリー全体を読み、ハッシュを取り、終了後に差分だけ書く。除外ディレクトリは `.git` / `node_modules` / `__pycache__`（Node のみ node_modules 許可）。収集範囲は設定 `browser-ide.fs.collectRoot`（cwd / home / workspace）。
- `WriteSyncReporter`（`src/workers/fs-sync.ts`）: 書き込み・削除・リネームを検出時点で postMessage し、ホストが ZenFS へ適用する。ただし内容はファイル全体の複製であり、適用は最終書き込み優先。逆方向（エディタ編集→ゲスト）は無く、実行中に編集したファイルはゲストの書き込みで上書きされ得る。
- シェルのパイプラインは逐次実行で、前段の stdout を最大32MBまでキャプチャして次段へ渡す。バックグラウンド実行（`&` / jobs / fg / bg）は無い。
- 子プロセス（Node `child_process`、Python `subprocess`）はホスト委譲で別 Worker に起動するが、FS はその時点のスナップショット複製である。子の書き込みは親のゲスト FS に戻らず、次回実行時に初めて見える（DESIGN.md に明記）。worker_threads も同様にスナップショット＋終了時マージ。

### 2.3 進行中の SAB 遅延FS（未commit）

`lazy-fs-channel.ts` / `lazy-fs-host.ts` は、スナップショット範囲外へのアクセスを SAB 同期 RPC でメインスレッドの ZenFS へ依頼する仕組みで、Node / WASI / ELF に接続済み（Python / clang は未接続）。方向性は本設計と一致するが、基盤として使うには次の限界がある。

- 操作が `stat` / `readdir` / `read` / `write` / `mkdir` / `unlink` / `rmdir` / `rename` のパス単位で、open handle・offset・append・truncate の意味論を持たない。アダプタ側はファイル全体を読み込んでキャッシュし、close 時に全体を書き戻す。
- ホスト側 `read` は `readFile` で全体を読んでから切り出す。`write` の途中書き込みは全体の read-modify-write になる。大きいファイル・ランダムアクセス・追記に弱い。
- キャッシュに無効化が無い（negative cache 含む）。実行中の他者変更は見えず、同時実行時の競合は最終書き込み優先のまま。
- `stat` は kind / size / mtime / mode のみで、inode・リンク・symlink・所有者・時刻の精度が無い。`readdir` は全件一括で、大きいディレクトリで SAB 容量（256KB）に当たる。
- ホストがメインスレッドのため、同時実行プロセスが増えるほど UI スレッドが FS サーバとして律速になる。`Atomics.waitAsync` が無い環境では5msポーリング。
- ELF は blink のマウント境界（`/project`）の外へ出るパスが capability に届かないため、遅延対象は収集ルート内の除外ディレクトリに限られる。

結論として、遅延FSは「範囲外も読める」ための追加経路としては有効だが、スナップショット＋書き戻しという骨格は残るため、同時実行の正しさ（古い全体像で上書きしない、子の変更が親に見える、パイプライン並行）は解決しない。本設計は遅延FSのチャネル方式を一般化し、スナップショット自体を廃止する。

### 2.4 外部事例と制約

- **Pyodide**: 既定は Emscripten MEMFS。IDBFS は `FS.syncfs` による非同期の全体同期、NativeFS（File System Access）も明示 `syncfs` が必要で、どちらも「常駐メモリ FS＋節目で同期」型であり、同時実行プロセス間の共有にはならない。参考: https://pyodide.org/en/latest/usage/file-system.html
- **Emscripten**: 同期 I/O 前提のため FS は同期インターフェースを持ち、永続化先の非同期性は IDBFS の syncfs や WasmFS+OPFS（pthread＋proxy worker で `Atomics.wait`）で吸収する。つまり「非同期ストレージ＋同期ファサード＋別スレッドで待つ」は既存の定石である。参考: https://emscripten.org/docs/api_reference/Filesystem-API.html
- **OPFS 同期ハンドル**: `FileSystemSyncAccessHandle` は専用 Worker 内の OPFS ファイル専用で、排他ロックを取る。ゲスト Worker が直接掴むと同時実行と衝突するが、デーモン Worker が一元所有して多重化するなら有効なバックエンドになる。実フォルダ（`/mnt`）には使えない。参考: https://developer.mozilla.org/en-US/docs/Web/API/FileSystemSyncAccessHandle
- **ZenFS**: `@zenfs/dom` に IndexedDB / WebAccess（File System Access・OPFS）バックエンドがある。非同期ストアはキャッシュ＋事前ロードで同期 API を装う構造のため、Worker 内で所有しても「キャッシュに無いものは読めない」問題は残る。デーモン化する場合は ZenFS の上に inode / バージョン / ロック層を自前で持つか、バックエンドを直接叩くかを選ぶ必要がある。参考: https://zenfs.dev/dom/
- **CheerpX / WebContainers 型**: Linux 全体や Node 本体を wasm 化し、FS もその OS 層が所有する方式は同時実行・プロセス意味論が強いが、ライセンス・配布・既存4実行系との統合（同一 FS を clang / Python / ELF / Node で共有）の観点で、本プロジェクトの置き換え先にはならない。参考になるのは「FS 所有者を1つにし、全プロセスがそこへ syscall する」という形だけである。参考: https://cheerpx.io/docs/guides/File-System-support
- **JSPI**: wasm スタックを Promise で suspend できるため、将来は SAB ブロッキングなしに非同期 FS へつなげる可能性がある。ただし対象ブラウザ（Safari 旧版含む）で前提にはできず、Pyodide / blink / YoWASP 側の対応も別途必要。主経路にはしない。

## 3. 目標アーキテクチャ

```text
┌─ メインスレッド ─────────────────────────────────────────────┐
│ VSCode workbench / エディタ / ターミナル UI                    │
│ ProcessManager（起動・pool・fd表・パイプ・シグナル・jobs）     │
│ AsyncFsClient ──────────────┐                               │
└─────────────────────────────┼───────────────────────────────┘
                              │ MessagePort RPC（非同期）
┌─ VFS デーモン Worker ───────▼───────────────────────────────┐
│ マウント表 / inode表 / open file description / ロック / watch │
│ ページキャッシュ（読み取り専用・不変データ中心）               │
│ バックエンド: IndexedDB(/home) InMemory(/tmp)                 │
│               WebAccess(/mnt/*)  読み取り専用層(sysroot等)     │
│               overlay(rootfs: 下層ro + 上層rw)                │
└──────▲──────────────▲──────────────▲──────────────▲─────────┘
       │ SAB同期RPC    │ SAB同期RPC    │ MessagePort+SAB │ SAB同期RPC
┌──────┴─────┐ ┌──────┴─────┐ ┌──────┴─────┐ ┌──────┴─────┐
│ Node Worker │ │ Python     │ │ clang/WASI │ │ ELF Worker │
│ fs: 非同期= │ │ Worker     │ │ Worker     │ │ blink      │
│  MessagePort│ │ Emscripten │ │ WASI fd層  │ │ capability │
│ fsSync=SAB  │ │ カスタムFS │ │ =SyncClient│ │ =SyncClient│
└─────────────┘ └─────────────┘ └─────────────┘ └─────────────┘
   1プロセス = 1 Worker。同じ実行系でも複数並行に存在できる。
```

### 3.1 VFS デーモン

- 専用 Worker 1つが全マウントを所有する。メインスレッドも利用者の1つに過ぎず、エディタ保存・シェル組み込み・git・LSP も AsyncFsClient 経由になる（移行は段階的でよい。3.5参照）。
- デーモンは単一スレッドのイベントループで動くが、バックエンド I/O は非同期のため、複数プロセスの要求はインターリーブして処理できる。メタデータ変更は inode / ディレクトリ単位の直列化キューで順序を保証する（`await` を挟むと単一スレッドでも競合するため）。
- デーモン自身は SAB でブロックしない。同期ゲストは自分の Worker で `Atomics.wait` し、デーモンは `Atomics.waitAsync`（無ければ短間隔ポーリング、ただしデーモン内なので UI には影響しない）で要求を受ける。

### 3.2 共通プロトコル（パス単位ではなく inode / handle 単位）

現行遅延FSとの最大の違いは、ファイル全体の受け渡しをやめ、POSIX に近い操作列にすることである。

```ts
type InodeId = number
interface Stat { ino: InodeId; kind: 'file'|'directory'|'symlink'; size: number;
                 mode: number; mtimeMs: number; ctimeMs: number; nlink: number;
                 version: number }  // version は書き込みごとに増える

type FsOp =
  | { op: 'lookup'; path: string }                    // -> Stat | ENOENT
  | { op: 'stat'|'lstat'; path: string }
  | { op: 'readdir'; path: string; cursor: number; limit: number }
  | { op: 'open'; path: string; flags: OpenFlags; mode?: number }  // -> handleId
  | { op: 'pread'; handle: number; offset: number; length: number }
  | { op: 'pwrite'; handle: number; offset: number; data: Uint8Array }
  | { op: 'truncate'; handle?: number; path?: string; length: number }
  | { op: 'fsync'; handle: number }
  | { op: 'close'; handle: number }
  | { op: 'mkdir'|'unlink'|'rmdir'; path: string }
  | { op: 'rename'; from: string; to: string }
  | { op: 'link'|'symlink'; target: string; path: string }
  | { op: 'readlink'; path: string }
  | { op: 'chmod'|'utimes'; path: string; ... }
  | { op: 'lock'; handle: number; kind: 'shared'|'exclusive'; wait: boolean }
  | { op: 'watch'; path: string; recursive: boolean }  // 非同期チャネルのみ
  // 一括系（モジュール解決・import・include の高速化）
  | { op: 'statMany'; paths: string[] }
  | { op: 'readFile'; path: string }                  // 小ファイル専用、上限付き
```

- **handle は open file description** を指し、offset・append フラグ・アクセスモードをデーモン側で保持する。`dup` / fork / 子プロセス継承は同じ description を共有する（offset 共有が POSIX 通りになる）。
- パス解決（symlink 追跡、`..`、マウント跨ぎ、ACL 判定）はデーモン側で一元化する。アダプタ側のパス変換（現行 wasm / ELF / clang の offset 変換）は不要になる。
- エラーは errno 文字列（`ENOENT` / `EACCES` / `EISDIR` / `ENOTDIR` / `EEXIST` / `EXDEV` / `ENOSPC` 等）で返し、各アダプタが自言語の例外へ写す。
- データ転送: 同期チャネルはプロセス専用 SAB（要求スロット＋データ領域、チャンク 256KB 目安）。非同期チャネルは MessagePort＋transferable `ArrayBuffer`。大きい読み書きは `pread` / `pwrite` の繰り返しでストリーミングし、全体をメモリに載せない。
- 一括系は性能用であり、意味論は通常操作の合成と同一にする。Node の require 解決、Python import、clang の include 探索は stat の嵐になるため、`statMany` と `readFile`（上限付き）が効く。

### 3.3 キャッシュと一貫性

同時実行で壊れないための約束を先に固定する。

- **書き込みは write-through**: `pwrite` が返った時点でデーモンの状態（およびバックエンドへの書き込みキュー）に反映され、他プロセスの次の `pread` / `stat` から見える。close 時・終了時の全体書き戻しは存在しない。
- **読み取りキャッシュは不変データだけ**: sysroot、rootfs 下層、site-packages、ツールチェーン資産など、内容アドレス（ハッシュ）で同一性が保証できるものはゲスト側に永続キャッシュしてよい。書き換え可能な通常ファイルは、原則として毎回デーモンへ問い合わせる。デーモン側のメモリキャッシュがヒットすれば、SAB コピー1回分のコストで済む。
  - 例外として、open 中のファイルのページキャッシュは「その handle 経由の読み書き」については使えるが、他プロセスの書き込みで古くなる。リース方式（書き込み時に読み手へ無効化を送り、応答を待つ）は、計算中で応答できない同期ゲストが書き手を止めてしまうため採らない。必要になったら `version` 付き検証（読み取り前に version だけ確認する軽量 RPC）を追加する。
- **append は原子的**: append フラグ付き description の `pwrite` は、inode ロックの下で EOF 位置を決めて書く。複数プロセスのログ追記が混ざらない。
- **rename は原子的**（同一マウント内）。マウント跨ぎは `EXDEV` を返し、クライアント側コピーに落とす（現行シェルの move と同じ）。
- **開いたまま unlink / rename**: inode 参照カウントで保持し、最後の close まで実体を残す。パス中心バックエンド（ZenFS）では、デーモンが inode 表で「名前を失った inode」を管理し、実体は退避名へ rename して保持する。
- **flock / fcntl ロック**: デーモンが advisory lock を保持し、所有プロセス終了で解放する。SQLite 等のロック前提プログラム（ELF / Python）にはこれが要る。
- **watch**: デーモンが変更イベント（path、種別、version）を購読者へ配る。エディタの外部変更検出、LSP の再読み込み、Node `fs.watch`、プレビューのライブリロードはこれに統一し、現行の `/mnt` ポーリング（3秒）と vfs 変更通知を置き換える。実フォルダ（`/mnt`）の外部変更だけは、ブラウザ API に通知が無いためデーモン内ポーリングを残す。
- **fsync の意味**: バックエンドへ flush し、watch 購読者へ確定を通知する。IndexedDB ではトランザクション完了、WebAccess では writable stream の close 完了を待つ。

### 3.4 ProcessManager と同時実行

- プロセス表: `pid`、親 pid、実行系、argv、cwd、env、fd 表（0/1/2＋継承分）、状態（running / stopped / exited）、終了コード、セッション（対話ターミナル、Jupyter カーネル、http サーバ等の長寿命）。
- **1プロセス＝1 Worker**。同じ実行系の複数プロセスは別 Worker で並行に走る。warm pool は実行系ごとに保持し、上限はメモリ予算で決める。目安（設定可能にする）:
  - Node: 最大8（Worker 自体は軽い）
  - WASI（C 実行）: 最大8
  - ELF: 最大4（blink エミュレータ＋ゲストメモリ）
  - Python: 最大3（Pyodide 常駐が重い）
  - clang: 最大2（YoWASP 資産＋コンパイルメモリ）
  - 全体上限は `navigator.hardwareConcurrency` と実測メモリで調整し、超過分はキューで待つ（対話プロセス優先、バックグラウンドは後回し）。
- Worker の再利用可否は実行系で異なる。
  - Node / WASI / ELF: ゲスト状態を捨てて再利用できる（FS が外部化されるため、memfs / Directory / TreeFileSystem の残留問題が消える）。
  - Python: インタプリタ状態（`sys.modules`、グローバル）が残るため、通常実行は「1回使って破棄」か、明示リセット（モジュール・グローバル・cwd・env の復元）が検証できた場合のみ再利用。REPL / Jupyter カーネルはセッション固定で再利用するのが正しい意味論。
  - clang: YoWASP の command API は状態を持たない想定だが、資産ロード済み Worker の再利用は現行通り可能。
- **fd とパイプ**: stdin / stdout / stderr は SAB リングバッファ（現行 stdin チャネルの一般化）で、backpressure 付き。パイプラインは全段を同時起動し、段間をパイプでつなぐ（現行の逐次キャプチャを廃止）。ファイルへのリダイレクトはデーモンの handle を直接 fd に割り当てる。
- **バックグラウンド実行**: シェルに `&`、jobs、fg、bg、wait を追加する。対話入力はフォアグラウンドのプロセスグループだけが受け取る。
- **シグナル**: 割り込みフラグ（SAB）＋猶予後の Worker terminate を基本とし、Node `process.on('SIGINT')`、Python `KeyboardInterrupt`、ELF のシグナル配送（blink 対応範囲）へ写す。SIGPIPE はパイプ閉鎖で生成する。
- **子プロセス**: Node `child_process`、Python `subprocess`、シェル外部コマンドはすべて ProcessManager の spawn に統一する。fd 継承、cwd / env、IPC チャネル（fork 用 MessagePort）を spawn 時に渡す。子の FS 変更は同一デーモン経由なので親から即座に見え、現行の「次回実行時に見える」制約が消える。同期版（`spawnSync` / `subprocess.run`）は親 Worker が SAB で待つ現行方式を維持するが、待つ間も子とデーモンは進むためデッドロックしない。
- **worker_threads**: 入れ子 Worker にも専用 SAB チャネルを発行し、同じデーモンへ直接つなぐ。スナップショット複製と終了時マージは不要になる。

### 3.5 移行期の所有権

最終形はデーモンがマウントを所有することだが、一度に移す必要はない。

- 第1段階ではデーモンを「プロトコル＋キャッシュ＋ロック層」として立て、バックエンド実体はメインスレッド ZenFS のまま、デーモンから MessagePort で中継する。ゲスト側アダプタはこの時点で完成形にできる。
- 第2段階で IndexedDB / InMemory / WebAccess の所有をデーモン Worker へ移し、メインスレッド（エディタ・シェル・git・LSP）は AsyncFsClient の利用者になる。WebAccess の `FileSystemDirectoryHandle` は Worker へ structured clone 可能だが、権限再取得の UX と VSCode FS provider の応答遅延は実測で確認する。
- どちらの段階でもゲスト側プロトコルは不変であり、アダプタの書き直しは発生しない。

## 4. 実行系アダプタ

### 4.1 Node.js

- memfs を廃止し、`fs` 実装を自前で持つ。
  - callback / `fs.promises`: AsyncFsClient（MessagePort）。真に非同期になり、イベントループを塞がない。現行 memfs の「同期処理を callback で包む」形より Node 本来の意味論に近い。
  - `*Sync`: SyncFsClient（SAB）。
  - `createReadStream` / `createWriteStream`: 非同期 `pread` / `pwrite`＋backpressure。
  - `fs.watch`: デーモン watch。
- モジュール解決（require / import）は `statMany`＋`readFile` 一括系を使い、node_modules の小ファイル大量アクセスを往復回数で潰さない。不変とみなせる範囲（lockfile で固定された node_modules）は内容ハッシュ付きキャッシュを許可する。
- `process.cwd` / `chdir` はプロセス状態として保持し、相対パス解決はクライアント側で絶対化してからデーモンへ送る（デーモンは絶対パスのみ扱う）。

### 4.2 C コンパイル（clang / wasm-ld）

ここが最大の制約である。YoWASP の command API は「ツリーを渡してツリーを受け取る」形で、実行中の FS アクセスを差し込む口が無い。選択肢は2つ。

- **案A（移行期）**: スナップショットをデーモンの manifest（パス＋version＋ハッシュ）で表し、変更のあった入力だけを転送する。出力はデーモンへ直接書き、入力 version を記録して「コンパイル中にソースが変わった」ことを検出できるようにする。同時コンパイルは別 Worker で可能になるが、include 探索の範囲は manifest 内に限られる。
- **案B（本命）**: YoWASP 資産から clang / lld の wasm バイナリを直接 WASI 実行し、preopen を SyncFsClient にする（4.3 の WASI アダプタをそのまま使う）。sysroot は読み取り専用マウントとして見せる。これができれば clang も他と同じ「同一 FS 上の1プロセス」になる。
  - 要調査: YoWASP bundle が個別 wasm と sysroot を取り出せる形か、clang ドライバが子プロセス（cc1 / lld）をどう起動するか（wasm 内で完結するか、ホスト委譲が要るか）、`-shared` の2段階変換（emscripten 互換サイドモジュール生成）がこの形でも維持できるか。

### 4.3 C 実行（WASI）

- `@bjorn3/browser_wasi_shim` の `Directory` / `File` ツリーを、SyncFsClient を背後に持つ自前 `Fd` / inode 実装へ置き換える。preopen は cwd ではなく `/`（または許可されたマウント群）とし、絶対パス・`..`・symlink はデーモンが解決する。
- `path_open` / `fd_read` / `fd_write` / `fd_seek` / `fd_readdir`（cursor 付き）/ `path_filestat_get` 等をプロトコル操作へ写す。`poll_oneoff` は stdin・パイプ・タイマーの待ち合わせに使う。
- shim を fork するか、WASI import を自前実装するかは、shim の拡張点次第。現行でも `SyncPreopenDirectory` として継承で差し込んでいるため、継承方式の延長で到達できる可能性が高い。

### 4.4 Python（Pyodide）

- Emscripten FS にカスタムファイルシステム型を登録し、`/home`、`/mnt`、`/tmp` にマウントする。node_ops / stream_ops から SyncFsClient を呼ぶ。MEMFS は stdlib・site-packages 等の読み取り専用層と `/dev` 用に残す。
- site-packages は全体同期をやめ、デーモン上の実ディレクトリをそのままマウントする。pip（micropip）の書き込みも write-through で永続化され、終了時読み戻しが不要になる。
- 要調査（PoC 必須）: 現在の Pyodide ビルドで `py.FS.filesystems` へ自前 FS 型を登録できるか、`FS.mount` の options でクライアントを渡せるか、trackingDelegate と競合しないか。登録できない場合は Pyodide ビルド側のパッチか、`PROXYFS` 相当の仕組みの流用を検討する。Python 側の import hook / `os` 関数差し替えは C 拡張モジュール（ctypes 経由含む）のファイルアクセスを捕捉できないため、本命にはしない。
- REPL / Jupyter カーネルはセッション固定 Worker とし、FS は他プロセスと共有する。セル実行中の他プロセス書き込みが見えるのは正しい意味論である。

### 4.5 Linux ELF（blink）

- `TreeFileSystem` を SyncFsClient アダプタへ置き換える。capability の `open` / `pread` / `pwrite` / `stat` / `list` / `rename` / `remove` はプロトコルへほぼ直接写せる。
- 残る制約はマウント境界である。現行 `@specy/x86` は `/project` へのマウントと、rootfs を `systemFiles` へ全体投入する形であり、ゲストが `/home/user/...` のような実パスで開くことはできない。目標形では次が要る。
  - `/` に overlay（下層: rootfs 読み取り専用、上層: デーモン上の書き込み層）をマウントし、`/home`、`/tmp`、`/mnt` をその中へ重ねる。
  - `mkdir` / `symlink` / `readlink` / `chmod` / `utimes` / より完全な `stat`（mode、mtime、nlink）を capability へ追加する。
  - 要調査: `@specy/x86` の公開 API で複数マウント・任意パス capability が可能か。不可能なら、blink の JS 層を fork / パッチして syscall のパス解決を capability へ委ねるか、ゲストパス変換（`/home/user` → `/project` 配下への写像）をアダプタ側で吸収する妥協案を取る。
- ELF 内の fork / exec: blink がゲスト内で処理する範囲は同一エミュレータ内の話であり、FS handle はデーモン側 description として共有される。exec 先が wasm / Node スクリプト / shebang の場合は、syscall フックで検出して ProcessManager へ委譲できれば理想だが、capability API の範囲外であり後段課題とする。

### 4.6 シェル・エディタ・git・LSP

- シェル組み込み（ls / cat / cp / mv 等）とリダイレクトは AsyncFsClient を使う。外部コマンドは ProcessManager spawn。
- VSCode FS provider は AsyncFsClient の薄い写像になる。watch はデーモンイベントへ統一。
- isomorphic-git の fs アダプタは AsyncFsClient で実装する。`.git` へのアクセス可否は ACL（5章）で決める。
- clangd / basedpyright のファイル供給は、初期投入コピーではなくデーモン watch＋必要時読み取りに寄せる（LSP Worker からも AsyncFsClient を使う）。

## 5. セキュリティと ACL

統一 FS は「全ゲストが全ファイルを見える」ことと同義ではない。デーモンがプロセスごとに capability を判定する。

- プロセス生成時に許可マウントと権限（読み取り / 書き込み）を発行する。既定は `/home/user` 読み書き、`/tmp` 読み書き、`/mnt/*` はマウント済みフォルダのみ、sysroot / rootfs 下層は読み取り専用。
- `.git` 配下、`~/.local` 配下（rootfs・site-packages・Arduino ライブラリ等のシステムデータ）の扱いは現行ポリシーを引き継ぐか、明示設定にするかを決める。現行は収集除外＋遅延FS書き込み拒否であり、統一後はデーモン ACL で同じ判定を一元化する。Node ツールが `.git` を読む需要（バージョン取得等）は読み取り許可で足りる場合が多い。
- symlink 経由の脱出はデーモンのパス解決で判定する（現行 `hasSymlinkAncestor` のようなアダプタ側検査は不要になる）。
- ゲストは信頼できるコード前提（現行 README の明記通り）であり、ACL は事故防止と整合性のためであって、敵対的コードへの防御ではない。ただし git トークン等の秘密は FS 上に置かない現行方針を維持する。

## 6. SAB 不可環境のフォールバック

- cross-origin isolation が取れない環境（Safari 旧版等）では同期 RPC が使えない。この場合の選択肢を明示する。
  - Node の非同期 API のみで動くプログラム、シェル、エディタは AsyncFsClient で通常動作する。
  - 同期ゲスト（C 実行、Python、ELF、Node `*Sync`）は、現行スナップショット方式へフォールバックする（直列実行・範囲制限付き）。そのため移行後もスナップショット経路は「互換モード」として残すか、切り捨てるかを製品判断として決める。
  - JSPI が使える環境では、wasm ゲスト（WASI / Pyodide / blink）だけでも非同期 FS へ直接つなぐ最適化が可能だが、実行系側対応が前提であり、初期実装には含めない。
- stdin の対話入力も SAB 前提である現行仕様と揃える。つまり「SAB がある環境では完全な同時実行、無い環境では従来相当」という段階付けになる。

## 7. 移行計画

各段階で単独に検証・出荷できる形にする。並行作業中の遅延FSは第1段階の前身として吸収する。

### 第0段階: PoC（不確実性の除去）

- Pyodide へカスタム Emscripten FS 型を登録し、`open` / `read` / `write` / `readdir` が SyncFsClient 経由で動くこと。
- blink `@specy/x86` のマウント境界の実測（任意パス capability、複数マウント、不足操作の一覧）。
- YoWASP 資産から clang / lld を WASI 直接実行できるか（案B の可否）。
- ZenFS バックエンドを Worker 内で所有した場合の IndexedDB / WebAccess 動作と、VSCode FS provider を RPC 化した場合の応答遅延。
- SAB 同期 RPC の往復コスト実測（stat、4KB read、256KB read、readdir 1000件）と、現行スナップショット方式との比較（node_modules require、Python import、clang include、ELF `ls -R`）。

### 第1段階: プロトコルとデーモン（中継型）

- `src/vfs/` に protocol、daemon Worker、SyncFsClient、AsyncFsClient、ロック、watch を実装。バックエンドはメインスレッド ZenFS への中継。
- 遅延FSチャネルを本プロトコルへ置き換え、WASI / ELF / Node アダプタを handle 単位へ移行。収集・書き戻しはまだ残す（範囲内はスナップショット、範囲外は新プロトコル）が、書き込みは write-through に寄せる。
- 検証: FS 適合テスト（open/pread/pwrite/append/rename/unlink-open/flock/watch）、2プロセス同時書き込み、大きいファイルのストリーミング。

### 第2段階: ProcessManager と同時実行

- `ToolWorker`＋`withToolLock` を ProcessManager＋pool へ置き換える。パイプライン同時起動、バックグラウンド実行、jobs。
- WASI / ELF / Node はスナップショット廃止（全面デーモン経由）。child_process / subprocess / worker_threads を spawn 統一へ。
- 検証: 複数ターミナルで同一実行系を同時実行、パイプライン並行（`yes | head` 型の早期終了含む）、親子でファイルを受け渡すプログラム、http サーバ＋別ターミナル作業の並行。

### 第3段階: Python と clang

- Python カスタム FS マウント、site-packages 全体同期の廃止、Jupyter / REPL セッション固定。
- clang は案A（manifest）で同時コンパイル可能にし、案B（WASI 直接実行）が可能なら移行する。
- 検証: pip install 後の即時 import（別プロセス）、ctypes `.so` 読み込み、同時コンパイル、コンパイル中ソース編集の検出。

### 第4段階: 所有権移行と後片付け

- マウント所有をデーモンへ移し、エディタ・シェル・git・LSP を AsyncFsClient 化。`/mnt` ポーリングをデーモン内へ。
- `collectTree` / `writeBackTree` / `FileTree` / `collectRoot` 設定を廃止（SAB 不可フォールバックを残す場合は互換モードとして隔離）。
- rootfs overlay 化（apt / dpkg の書き込みが上層へ、ELF 実行ごとの全体収集を廃止）。

## 8. 性能とメモリの予算

- 同期 RPC 往復は、デーモンキャッシュヒット時でサブミリ秒を目標にする。stat の嵐は一括系で潰す。実測で不足する場合は、読み取り専用範囲のゲスト側キャッシュ拡大、ディレクトリ一覧の先読み、モジュール解決結果のキャッシュで対処し、一貫性の約束は緩めない。
- スナップショット廃止により、実行開始時の全量コピー（Node 最大256MB、rootfs 最大512MB 級の読み込みと転送）と終了時差分計算が消える。代わりにアクセスした分だけ転送される。
- Worker 常駐メモリが同時実行数の上限を決める。pool 上限とアイドル破棄（現行10分）は維持し、メモリ逼迫時は新規 spawn をキューへ回す。Python / clang の warm pool は特に慎重に（各1〜2個）。
- デーモンのページキャッシュは上限付き LRU とし、不変データ優先。書き込みデータはキャッシュに溜めず write-through する。

## 9. リスクと未決事項

1. **Pyodide カスタム FS 登録の可否**（第0段階 PoC）。不可なら Python だけスナップショット＋遅延FSの併用が残り、同時実行時の Python だけ意味論が弱くなる。
2. **blink のマウント境界**。任意パス capability が不可なら ELF の見えるパス体系に妥協が残る（実パスでの open ができない、rootfs 全体投入が残る）。
3. **YoWASP clang の WASI 直接実行可否**。不可なら clang は manifest 方式が上限で、include 探索範囲と同時編集検出に制約が残る。
4. **ZenFS の Worker 所有と VSCode FS provider の遅延**。エディタ操作の応答が悪化する場合は、メインスレッドに読み取りキャッシュを持ち watch で無効化する。
5. **WebAccess（実フォルダ）の意味論差**: rename / symlink / mode / 時刻の保持がブラウザ API 依存で、IndexedDB と揃わない。デーモンが差を吸収し、できない操作は errno で正直に返す。
6. **`.git` / `.local` の ACL 既定値**と、SAB 不可フォールバックを残すかどうかは製品判断。
7. **同時実行数の既定上限**と、メモリ逼迫時の挙動（キュー / エラー / 古い Worker の破棄）。

## 10. ファイル対応表（実装時の目安）

| 現行 | 移行後 |
|---|---|
| `src/shell/lazy-fs-channel.ts` / `lazy-fs-host.ts` | `src/vfs/protocol.ts` / `src/vfs/daemon.worker.ts` / `src/vfs/sync-client.ts` / `src/vfs/async-client.ts` へ一般化 |
| `src/shell/tools.ts` の `ToolWorker` / `withToolLock` / `collectTree` / `writeBackTree` | `src/process/manager.ts`（pool・fd・パイプ・シグナル）へ置換、収集・書き戻しは廃止 |
| `src/workers/fs-sync.ts`（WriteSyncReporter） | 不要（write-through のため） |
| `src/workers/node-lazy-fs.ts`＋memfs | Node `fs` 実装（Async + Sync クライアント）へ置換 |
| `src/workers/wasm.worker.ts` の Directory ツリー | WASI fd 層（SyncFsClient）へ置換 |
| `src/workers/python.worker.ts` の syncIn / syncOut | Emscripten カスタム FS マウントへ置換 |
| `src/workers/elf.worker.ts` の TreeFileSystem | capability アダプタ（SyncFsClient）へ置換 |
| `src/core/vfs.ts`（メインスレッド ZenFS） | デーモン内バックエンド＋AsyncFsClient 利用者へ分割 |

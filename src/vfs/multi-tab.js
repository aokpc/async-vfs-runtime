// マルチタブ FS 共有（ホスト側）。
//
// 背景（実測 2026-12-15）: OPFS sync access handle を所有する
// デーモン Worker がいる間、別タブから getFile で読むと旧
// スナップショットが返り、書き込みが見えない。sync handle 自体も
// 排他で開けない。したがって「各タブが自分のデーモンを持つ」方式
// では同一 FS を共有できない。
//
// 本モジュールはリーダータブを1つ選び、リーダーだけが VFS
// デーモン Worker を起動する。フォロワータブの attach
// （MessagePort）は SharedWorker 経由でリーダータブへ転送され、
// リーダーのデーモンへ接続される。全タブが同一 FS 実体を共有する。
//
// リーダー選出と再選出:
// - Web Locks（navigator.locks）で排他ロックを保持したタブが
//   リーダーになる。リーダータブが閉じるとロックは自動解放され、
//   待機中フォロワーの1つが取得してデーモンを起動し直す
//   （OPFS 上のデータは引き継がれる）。
// - attachPort で渡されたポートは直接デーモンへ渡さず、ホスト内
//   中継（relay）を挟む。再選出時は中継先を新デーモンへ張り替える
//   ため、既存の AsyncFsClient はそのまま使い続けられる。
//   遷移中に未応答だった要求は EIO で失敗させる（再送はしない。
//   書き込みの二重実行を避けるため）。遷移中に送られた要求は
//   キューに溜めて新デーモン接続後に流す。
// - Web Locks が無い環境では SharedWorker の register 順＋
//   heartbeat 途絶検出で選出する（誤検出の可能性がある）。
//
// 使い方:
//   const host = new MultiTabFsHost({
//     sharedWorkerUrl: new URL('./multi-tab-shared.js', import.meta.url),
//     daemonWorkerUrl: new URL('../workers/vfs-daemon.worker.js', import.meta.url),
//     onRoleChange: (role) => { /* 'leader' | 'follower' */ }
//   })
//   const { role, backend } = await host.start()
//   const channel = new MessageChannel()
//   host.attachPort(channel.port2, grants) // 自タブ・他タブ共通の入口
//   const fs = new AsyncFsClient(channel.port1)
//
// 制限:
// - SAB 同期チャネルの attach 転送は未対応（MessagePort のみ）。
//   ゲスト Worker の同期 FS はリーダータブ内でのみ直接接続できる。
//   リーダー交代時、旧リーダータブ内のゲストは終了している前提。

function transferOf(msg) {
  const binary = msg?.binary
  return binary instanceof Uint8Array && binary.byteOffset === 0 &&
    binary.buffer.byteLength === binary.byteLength ? [binary.buffer] : []
}

export class MultiTabFsHost {
  #sharedWorkerUrl
  #daemonWorkerUrl
  #lockName
  #onRoleChange
  #shared = null
  #daemon = null
  #relays = new Set()
  #releaseLock = null
  #heartbeatTimer = null
  #stopped = false
  role = null
  backend = null

  constructor({ sharedWorkerUrl, daemonWorkerUrl,
    lockName = 'async-vfs-leader', onRoleChange = null }) {
    this.#sharedWorkerUrl = sharedWorkerUrl
    this.#daemonWorkerUrl = daemonWorkerUrl
    this.#lockName = lockName
    this.#onRoleChange = onRoleChange
  }

  async start() {
    if (typeof SharedWorker === 'undefined') {
      throw new Error('SharedWorker unavailable')
    }
    this.#shared = new SharedWorker(this.#sharedWorkerUrl, { type: 'module' })
    const port = this.#shared.port
    port.start()
    // フォロワーからの attach 転送を受ける（リーダーのときだけ有効）
    port.addEventListener('message', (e) => {
      if (e.data.type === 'forward-attach' && this.#daemon != null) {
        const attachPort = e.ports[0]
        this.#daemon.postMessage(
          { type: 'attach', port: attachPort, grants: e.data.grants },
          [attachPort])
      } else if (e.data.type === 'promote' && !this.#stopped) {
        // heartbeat フォールバック選出
        this.#becomeLeader().catch(() => {})
      }
    })

    const locks = globalThis.navigator?.locks
    if (locks != null) {
      port.postMessage({ type: 'register', elect: 'locks' })
      this.role = await this.#electWithLocks(locks)
    } else {
      this.role = await new Promise((resolve) => {
        const onMessage = (e) => {
          if (e.data.type === 'role') {
            port.removeEventListener('message', onMessage)
            resolve(e.data.role)
          }
        }
        port.addEventListener('message', onMessage)
        port.postMessage({ type: 'register', elect: 'shared' })
      })
      if (this.role === 'leader') await this.#becomeLeader()
      else this.#connectRelays()
    }
    return { role: this.role, backend: this.backend }
  }

  // Web Locks で選出する。取得できればリーダー、できなければ
  // フォロワーとして待機列に入り、解放時に昇格する。
  #electWithLocks(locks) {
    return new Promise((resolveRole) => {
      let decided = false
      const hold = () => new Promise((resolve) => {
        this.#releaseLock = resolve
      })
      locks.request(this.#lockName, { ifAvailable: true }, async (lock) => {
        if (lock == null) {
          if (!decided) {
            decided = true
            this.role = 'follower'
            this.#connectRelays()
            resolveRole('follower')
          }
          // 待機列: リーダー終了で取得できたら昇格する
          locks.request(this.#lockName, async () => {
            if (this.#stopped) return
            await this.#becomeLeader()
            await hold()
          }).catch(() => {})
          return
        }
        decided = true
        await this.#becomeLeader()
        resolveRole('leader')
        await hold()
      }).catch((e) => {
        if (!decided) resolveRole(Promise.reject(e))
      })
    })
  }

  async #becomeLeader() {
    this.role = 'leader'
    this.#daemon = new Worker(this.#daemonWorkerUrl, { type: 'module' })
    this.backend = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('daemon ready timeout')), 30000)
      this.#daemon.addEventListener('message', (e) => {
        if (e.data.type === 'ready') {
          clearTimeout(timer)
          resolve(e.data.backend)
        }
      })
    })
    // SharedWorker へリーダー交代を通知し、保留 attach を受ける
    this.#shared.port.postMessage({ type: 'claim-leader' })
    if (globalThis.navigator?.locks == null) {
      // heartbeat フォールバック用
      clearInterval(this.#heartbeatTimer)
      this.#heartbeatTimer = setInterval(() => {
        this.#shared?.port.postMessage({ type: 'heartbeat' })
      }, 1000)
    }
    this.#connectRelays()
    this.#onRoleChange?.('leader')
  }

  /** MessagePort を共有 FS へ attach する（リーダー/フォロワー共通）。 */
  attachPort(port, grants) {
    const relay = {
      callerPort: port, grants, targetPort: null,
      queue: [], pendingIds: new Set()
    }
    this.#relays.add(relay)
    port.addEventListener('message', (e) => {
      const msg = e.data
      if (relay.targetPort != null) {
        if (msg?.id != null) relay.pendingIds.add(msg.id)
        relay.targetPort.postMessage(msg, transferOf(msg))
      } else {
        relay.queue.push(msg)
      }
    })
    port.start?.()
    if (this.role != null) this.#connectRelay(relay)
  }

  #connectRelays() {
    for (const relay of this.#relays) this.#connectRelay(relay)
  }

  // 中継先を現在のデーモン経路へ張り替える。
  #connectRelay(relay) {
    if (relay.targetPort != null) {
      // 旧経路の未応答要求は EIO で失敗させる（再送しない）
      for (const id of relay.pendingIds) {
        relay.callerPort.postMessage({
          id, ok: false,
          error: { code: 'EIO', message: 'EIO: leader tab changed' },
          binary: null
        })
      }
      relay.pendingIds.clear()
      try { relay.targetPort.close() } catch { /* 既に閉じている */ }
      relay.targetPort = null
    }
    const channel = new MessageChannel()
    relay.targetPort = channel.port1
    channel.port1.addEventListener('message', (e) => {
      const msg = e.data
      if (msg?.id != null) relay.pendingIds.delete(msg.id)
      relay.callerPort.postMessage(msg, transferOf(msg))
    })
    channel.port1.start()
    if (this.role === 'leader' && this.#daemon != null) {
      this.#daemon.postMessage(
        { type: 'attach', port: channel.port2, grants: relay.grants },
        [channel.port2])
    } else {
      this.#shared.port.postMessage(
        { type: 'attach', grants: relay.grants }, [channel.port2])
    }
    for (const msg of relay.queue.splice(0)) {
      if (msg?.id != null) relay.pendingIds.add(msg.id)
      relay.targetPort.postMessage(msg, transferOf(msg))
    }
  }

  /** ホストを終了する（ロック解放で他タブが昇格する）。 */
  stop() {
    this.#stopped = true
    clearInterval(this.#heartbeatTimer)
    this.#daemon?.terminate()
    this.#daemon = null
    this.#releaseLock?.()
    this.#releaseLock = null
    try { this.#shared?.port.close() } catch { /* noop */ }
  }
}

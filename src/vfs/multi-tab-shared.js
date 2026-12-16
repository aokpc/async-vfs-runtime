// マルチタブ共有用 SharedWorker。
// リーダータブ（VFS デーモン Worker の所有者）へ、フォロワータブ
// からの attach（MessagePort）を転送する。全タブが同一 FS 実体を
// 共有する（OPFS sync handle の所有者はリーダーのデーモン1つ）。
//
// リーダー選出:
// - 主経路はホスト側の Web Locks（multi-tab.js）。ロックを取得した
//   タブが 'claim-leader' を送り、ここでは leaderPort を差し替えて
//   保留中 attach を流す。リーダータブが閉じるとロックが解放され、
//   待機中フォロワーが取得して claim する（再選出）。
// - Web Locks が無い環境では register 順でリーダーを決め、
//   リーダーの heartbeat が途絶えたら（5秒）最古のフォロワーへ
//   'promote' を送るフォールバック選出を行う。タブの凍結・
//   バックグラウンド throttling で誤検出の可能性があるため、
//   ロックが使える環境では使わない。

let leaderPort = null
let leaderHeartbeatAt = 0
const ports = new Set()
const pending = []

function flushPending() {
  if (leaderPort == null) return
  for (const item of pending.splice(0)) {
    leaderPort.postMessage(
      { type: 'forward-attach', grants: item.grants }, [item.port])
  }
}

function claimLeader(port) {
  leaderPort = port
  leaderHeartbeatAt = Date.now()
  flushPending()
}

// heartbeat フォールバック選出（Web Locks 無し環境のみ使う）。
setInterval(() => {
  if (leaderPort == null) return
  if (Date.now() - leaderHeartbeatAt < 5000) return
  const next = [...ports].find((p) => p !== leaderPort)
  leaderPort = null
  next?.postMessage({ type: 'promote' })
}, 1000)

self.addEventListener('connect', (event) => {
  const port = event.ports[0]
  ports.add(port)
  port.addEventListener('message', (e) => {
    const msg = e.data
    if (msg.type === 'register') {
      if (msg.elect === 'shared') {
        // Web Locks 無し: register 順で決める
        if (leaderPort == null) {
          claimLeader(port)
          port.postMessage({ type: 'role', role: 'leader' })
        } else {
          port.postMessage({ type: 'role', role: 'follower' })
        }
      } else {
        port.postMessage({ type: 'registered' })
      }
    } else if (msg.type === 'claim-leader') {
      claimLeader(port)
    } else if (msg.type === 'heartbeat') {
      if (port === leaderPort) leaderHeartbeatAt = Date.now()
    } else if (msg.type === 'attach') {
      const item = { port: e.ports[0], grants: msg.grants }
      if (leaderPort != null && leaderPort !== port) {
        leaderPort.postMessage(
          { type: 'forward-attach', grants: item.grants }, [item.port])
      } else if (leaderPort === port) {
        // リーダー自身の attach はホスト側で直接処理する想定だが、
        // ここへ来た場合は自分へ戻す
        port.postMessage(
          { type: 'forward-attach', grants: item.grants }, [item.port])
      } else {
        pending.push(item)
      }
    }
  })
  port.start()
})

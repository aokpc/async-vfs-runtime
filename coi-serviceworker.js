/* GitHub Pages等、COOP/COEPヘッダを設定できない静的配信で
   cross-origin isolation（SharedArrayBuffer有効化）を後付けする
   Service Worker。code-static（browser-ide）の
   public/coi-serviceworker.js のCOI付与方式を最小構成に絞ったもの
   （coi-serviceworker https://github.com/gzuidhof/coi-serviceworker, MIT の方式）。
   キャッシュは持たず、全リクエストをネットワークへ通してヘッダだけ付ける。 */
if (typeof window === 'undefined') {
  const swSelf = self
  // Safari（WebKit）はCOEP credentialless未対応のためrequire-corpにする
  const IS_WEBKIT =
    /AppleWebKit/.test(swSelf.navigator.userAgent) &&
    !/Chrome|Chromium|Edg\//.test(swSelf.navigator.userAgent)
  const COEP_VALUE = IS_WEBKIT ? 'require-corp' : 'credentialless'

  swSelf.addEventListener('install', (event) => {
    event.waitUntil(swSelf.skipWaiting())
  })
  swSelf.addEventListener('activate', (event) => {
    event.waitUntil(swSelf.clients.claim())
  })

  function withCoiHeaders(response, request) {
    if (response.status === 0 || [204, 205, 304].includes(response.status)) {
      return response
    }
    const headers = new Headers(response.headers)
    headers.set(
      'Cross-Origin-Embedder-Policy',
      request && request.destination === 'iframe' ? 'require-corp' : COEP_VALUE)
    // COOPはトップレベルナビゲーション時のみ（iframeに付けるとブロックされる）
    if (!request || request.destination === 'document') {
      headers.set('Cross-Origin-Opener-Policy', 'same-origin')
    } else {
      headers.delete('Cross-Origin-Opener-Policy')
    }
    headers.set('Cross-Origin-Resource-Policy', 'cross-origin')
    if (!headers.has('Access-Control-Allow-Origin')) {
      headers.set('Access-Control-Allow-Origin', '*')
    }
    headers.delete('Content-Encoding')
    headers.delete('Content-Length')
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  }

  swSelf.addEventListener('fetch', (event) => {
    const request = event.request
    const url = new URL(request.url)
    if (request.method !== 'GET') return
    if (!url.protocol.startsWith('http')) return
    // クロスオリジンは素通し（credentialless下ではブラウザが処理する。
    // SWがfetchして返すとopaqueレスポンスのCORP判定で弾かれる）
    if (url.origin !== swSelf.location.origin) {
      // require-corp（Safari）下ではno-cors資源がCORP無しでブロックされる
      // ため、CORSモードで取り直してCORPを付けて返す救済を行う
      if (COEP_VALUE === 'require-corp' && request.mode === 'no-cors') {
        event.respondWith((async () => {
          try {
            const response = await fetch(request.url, {
              mode: 'cors', credentials: 'omit', redirect: 'follow'
            })
            return withCoiHeaders(response, request)
          } catch {
            return withCoiHeaders(
              new Response('cross-origin resource blocked (no CORS/CORP)',
                { status: 504 }),
              request)
          }
        })())
      }
      return
    }
    event.respondWith((async () => {
      try {
        let response = await fetch(request, { cache: 'no-cache' })
        if (response.status === 304) {
          response = await fetch(request.url,
            { cache: 'reload', credentials: 'same-origin' })
        }
        return withCoiHeaders(response, request)
      } catch (e) {
        return withCoiHeaders(
          new Response('service worker fetch failed', { status: 504 }),
          request)
      }
    })())
  })
} else {
  // ページ側: 登録し、cross-origin isolationが効くまで一度だけリロード
  ;(async () => {
    if (!window.isSecureContext || !('serviceWorker' in navigator)) {
      console.warn('coi-serviceworker: secure context / serviceWorker が必要です')
      return
    }
    const scriptUrl = document.currentScript?.src
    if (!scriptUrl) return
    const RELOAD_FLAG = 'async-vfs-coi-reloaded'
    try {
      if (window.crossOriginIsolated) {
        sessionStorage.removeItem(RELOAD_FLAG)
      }
      await navigator.serviceWorker.register(scriptUrl,
        { updateViaCache: 'none' })
      if (!window.crossOriginIsolated) {
        const attempts = Number(sessionStorage.getItem(RELOAD_FLAG) || 0)
        if (attempts < 3) {
          sessionStorage.setItem(RELOAD_FLAG, String(attempts + 1))
          setTimeout(() => window.location.reload(), 100)
        } else {
          console.warn('coi-serviceworker: isolationが有効化されませんでした')
          window.dispatchEvent(new Event('coi-failed'))
        }
      }
    } catch (e) {
      console.warn('coi-serviceworker: 登録失敗', e)
      window.dispatchEvent(new Event('coi-failed'))
    }
  })()
}

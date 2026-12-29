/**
 * dsh-direct-download — client half.
 *
 * Contributes a "直链下载" action to DSH's shared file context menu.
 * Clicking it navigates a hidden iframe to the authenticated same-origin
 * /api/direct-download route. Android WebView's DownloadListener sees
 * Content-Disposition: attachment and hands the stream to the system
 * DownloadManager — no RPC byte cap, no Blob/base64 bridge in the WebView.
 */
(function () {
  if (!window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== 'function') {
    console.warn('[dsh-direct-download] client module loader is not available')
    return
  }
  window.__ModuleLoader__.load({
    id: 'dsh-direct-download',
    factory: () => {
      const module = { exports: {} }
      const exports = module.exports

      const inject = []
      function apply(ctx) {
        ctx.inject(['contextMenus'], (scope) => {
          const menus = scope.contextMenus
          if (!menus || typeof menus.register !== 'function') return
          scope.effect(() => menus.register({
            id: 'dsh-direct-download.file',
            target: 'file',
            order: 400,
            resolve: ({ sessionId, path }, signal) => {
              signal.throwIfAborted()
              if (typeof sessionId !== 'string' || !sessionId || typeof path !== 'string' || !path) return []
              return [{
                id: 'directDownload',
                label: '直链下载',
                failureLabel: '无法发起直链下载，请重试',
                run: () => {
                  const url = new URL('/api/direct-download', document.baseURI)
                  url.searchParams.set('sessionId', sessionId)
                  url.searchParams.set('path', path)
                  const frame = document.createElement('iframe')
                  frame.setAttribute('aria-hidden', 'true')
                  frame.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;border:0;pointer-events:none;'
                  frame.src = url.href
                  document.body.appendChild(frame)
                  setTimeout(() => frame.remove(), 60000)
                  menus.notify?.('已开始直链下载', true)
                },
              }]
            },
          }), 'dsh-direct-download: file menu')
        })
      }

      exports.apply = apply
      exports.inject = inject
      return module.exports
    },
  })
})()

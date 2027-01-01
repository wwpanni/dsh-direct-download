/**
 * dsh-direct-download — client half.
 *
 * Features (switchable from the plugin's console page in the DSH plugin
 * manager, stored per profile by the host half):
 *
 *   「直链下载」 — a file context-menu entry that streams the original file
 *     through the authenticated same-origin /api/direct-download route. The
 *     browser's own download manager (or Android WebView's DownloadListener →
 *     system DownloadManager) handles it: no 32 MiB RPC cap, no Blob/base64.
 *
 * A plugin manager page entry renders the feature console.
 */
(function () {
  if (!window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== 'function') {
    console.warn('[dsh-direct-download] client module loader is not available')
    return
  }
  window.__ModuleLoader__.load({
    id: 'dsh-direct-download',
    factory: (require) => {
      const module = { exports: {} }
      const exports = module.exports
      const React = require('react')
      const h = React.createElement
      const { useState, useEffect } = React

      const DOWNLOAD_ROUTE = 'api/direct-download'
      const SETTINGS_ROUTE = 'api/dsh-direct-download/settings'
      const DEFAULT_SETTINGS = { directDownload: true }

      // ---------------------------------------------------------------- URL
      function urlFor(relative) {
        return new URL(relative, document.baseURI).href
      }

      // ------------------------------------------------- settings client cache
      let settings = { ...DEFAULT_SETTINGS }
      let settingsLoaded = false
      let settingsPromise = null
      const settingsListeners = new Set()

      function publishSettings(next, loaded) {
        settings = { ...settings, ...next }
        if (loaded !== undefined) settingsLoaded = loaded
        for (const listener of [...settingsListeners]) {
          try { listener(settings) } catch { /* ignore subscriber errors */ }
        }
      }

      function ensureSettings() {
        if (settingsLoaded) return Promise.resolve(settings)
        if (settingsPromise !== null) return settingsPromise
        settingsPromise = (async () => {
          try {
            const res = await fetch(urlFor(SETTINGS_ROUTE), {
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
            })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const data = await res.json()
            if (data && data.ok && data.settings) publishSettings(data.settings, true)
            else publishSettings({}, true)
          } catch {
            // Keep defaults: the feature stays usable when settings cannot be read.
            publishSettings({}, true)
          } finally {
            settingsPromise = null
          }
          return settings
        })()
        return settingsPromise
      }

      async function saveSettings(patch) {
        const res = await fetch(urlFor(SETTINGS_ROUTE), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(patch),
        })
        let data = null
        try { data = await res.json() } catch { /* non-JSON error */ }
        if (!res.ok || !data || !data.ok || !data.settings) {
          throw new Error((data && data.error) || `保存失败（HTTP ${res.status}）`)
        }
        publishSettings(data.settings, true)
        return data.settings
      }

      function useSettings() {
        const [state, setState] = useState(() => ({ ...settings }))
        useEffect(() => {
          setState({ ...settings })
          const unsubscribe = (() => {
            const listener = (next) => setState({ ...next })
            settingsListeners.add(listener)
            return () => settingsListeners.delete(listener)
          })()
          void ensureSettings().then(() => { setState({ ...settings }) })
          return unsubscribe
        }, [])
        return state
      }

      // -------------------------------------------------------- settings console
      function SettingsConsole(props) {
        const state = useSettings()
        const [phase, setPhase] = useState('idle')
        const [error, setError] = useState('')

        if (props && props.view === 'summary') {
          return h('span', null, '直链下载')
        }

        const rows = [
          {
            key: 'directDownload',
            title: '直链下载',
            description: '在文件「⋯」菜单里添加「直链下载」：通过受登录保护的流式 HTTP 路由下载原文件，没有 32 MiB 上限，支持断点续传。',
          },
        ]

        const toggle = async (key, value) => {
          setError('')
          setPhase('saving')
          try {
            await saveSettings({ [key]: value })
            setPhase('saved')
            setTimeout(() => {
              setPhase((current) => (current === 'saved' ? 'idle' : current))
            }, 1600)
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause))
            setPhase('error')
          }
        }

        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '4px 0' } },
          h('div', null,
            h('div', { style: { fontSize: '16px', fontWeight: 600, lineHeight: '24px' } }, 'dsh-direct-download 控制台'),
            h('div', { style: { marginTop: '4px', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary, #888)' } },
              '选择要启用的功能；修改后立即生效，不需要重启。')),
          ...rows.map(row => h('div', {
            key: row.key,
            style: {
              display: 'flex', alignItems: 'flex-start', gap: '12px', padding: '12px',
              border: '0.5px solid var(--dsw-alias-border-l4, rgba(127,127,127,.25))',
              borderRadius: '12px',
            },
          },
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { fontSize: '14px', fontWeight: 500, lineHeight: '20px' } }, row.title),
            h('div', { style: { marginTop: '2px', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary, #888)' } }, row.description)),
          h('input', {
            type: 'checkbox',
            role: 'switch',
            checked: Boolean(state[row.key]),
            disabled: phase === 'saving',
            'aria-label': `启用${row.title}`,
            style: { width: '18px', height: '18px', marginTop: '2px', cursor: 'pointer', accentColor: 'var(--dsw-alias-state-business-primary, #4f6ef7)', flex: 'none' },
            onChange: (event) => { void toggle(row.key, event.target.checked) },
          }))),
          phase === 'error'
            ? h('div', { role: 'alert', style: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary, #d93025)' } }, error)
            : phase === 'saving'
              ? h('div', { style: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary, #888)' } }, '保存中…')
              : phase === 'saved'
                ? h('div', { style: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary, #888)' } }, '已保存')
                : null)
      }

      // ------------------------------------------------------------ plugin entry
      const inject = []
      function apply(ctx) {
        void ensureSettings()

        // File context menu: 直链下载 (switchable).
        ctx.inject(['contextMenus'], (scope) => {
          const menus = scope.contextMenus
          if (!menus || typeof menus.register !== 'function') return
          scope.effect(() => menus.register({
            id: 'dsh-direct-download.file',
            target: 'file',
            order: 400,
            resolve: ({ sessionId, path }, signal) => {
              signal.throwIfAborted()
              if (!settings.directDownload) return []
              if (typeof sessionId !== 'string' || !sessionId || typeof path !== 'string' || !path) return []
              return [{
                id: 'directDownload',
                label: '直链下载',
                failureLabel: '无法发起直链下载，请重试',
                run: () => {
                  const url = new URL(DOWNLOAD_ROUTE, document.baseURI)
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

        // Plugin manager page: feature console.
        ctx.inject(['slots'], (scope) => {
          const slots = scope.slots
          if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
          slots.inject('plugins.bundle.config', () => slots.register({
            name: 'plugins.bundle.config',
            key: 'dsh-direct-download',
          }, SettingsConsole))
        })
      }

      exports.apply = apply
      exports.inject = inject
      return module.exports
    },
  })
})()

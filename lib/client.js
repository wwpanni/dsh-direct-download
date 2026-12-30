/**
 * dsh-direct-download — client half.
 *
 * Features (both switchable from the plugin's console page in the DSH plugin
 * manager, stored per profile by the host half):
 *
 *  1. 「直链下载」 — a file context-menu entry that streams the original file
 *     through the authenticated same-origin /api/direct-download route. The
 *     browser's own download manager (or Android WebView's DownloadListener →
 *     system DownloadManager) handles it: no 32 MiB RPC cap, no Blob/base64.
 *  2. 「编辑消息」 — a pencil button beside each durable user message. Editing
 *     opens a ChatGPT-style dialog, then asks the host to fork a rewind child
 *     immediately before the message, send the edited text, and archive the
 *     source Session; the child is opened in its place.
 *
 * A third entry in the plugin manager page renders the feature console.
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
      const EDIT_ROUTE = 'api/dsh-direct-download/edit'
      const DEFAULT_SETTINGS = { directDownload: true, messageEdit: true }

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
            // Keep defaults: both features stay usable when settings cannot be read.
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

      // -------------------------------------------------------------- toasts
      function toast(text, tone) {
        try {
          const node = document.createElement('div')
          node.textContent = text
          node.setAttribute('role', 'status')
          node.style.cssText = [
            'position:fixed', 'left:50%', 'bottom:32px', 'transform:translateX(-50%)',
            'z-index:2147483600', 'max-width:min(88vw,420px)', 'padding:10px 14px',
            'border-radius:10px', 'font-size:13px', 'line-height:18px',
            'box-shadow:0 8px 24px rgba(0,0,0,.25)', 'pointer-events:none',
            'background:var(--dsw-alias-bg-elevated,#1f1f1f)', 'color:var(--dsw-alias-label-primary,#fff)',
            ...(tone === 'error' ? ['border:1px solid var(--dsw-alias-state-error-primary,#e5484d)'] : []),
          ].join(';')
          document.body.appendChild(node)
          setTimeout(() => node.remove(), 3200)
        } catch { /* ignore */ }
      }

      // ---------------------------------------------------- edit message dialog
      function openEditDialog(options) {
        const { sessionId, messageId, initialText, hasNonText, onDone } = options
        const overlay = document.createElement('div')
        overlay.setAttribute('role', 'dialog')
        overlay.setAttribute('aria-modal', 'true')
        overlay.setAttribute('aria-label', '编辑消息')
        overlay.style.cssText = [
          'position:fixed', 'inset:0', 'z-index:2147483500', 'display:flex',
          'align-items:center', 'justify-content:center', 'padding:16px',
          'box-sizing:border-box', 'background:rgba(0,0,0,.45)',
        ].join(';')

        const card = document.createElement('div')
        card.style.cssText = [
          'width:min(560px,100%)', 'max-height:calc(100vh - 32px)', 'overflow:auto',
          'box-sizing:border-box', 'padding:20px', 'border-radius:16px',
          'background:var(--dsw-specific-menu,#fff)',
          'color:var(--dsw-alias-label-primary,#1a1a1a)',
          'border:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25))',
          'box-shadow:0 18px 50px rgba(0,0,0,.28)', 'font-family:inherit',
        ].join(';')

        const title = document.createElement('h2')
        title.textContent = '编辑消息'
        title.style.cssText = 'margin:0 0 8px;font-size:17px;font-weight:600;line-height:24px;'

        const hint = document.createElement('p')
        hint.textContent = '编辑此消息后，原来的回复将被替换，模型会按新内容重新回复。'
        hint.style.cssText = 'margin:0 0 12px;font-size:13px;line-height:19px;color:var(--dsw-alias-label-secondary,#666);'

        const cardChildren = [title, hint]
        if (hasNonText) {
          const extra = document.createElement('p')
          extra.textContent = '原消息里的图片或附件不会带入新消息。'
          extra.style.cssText = 'margin:0 0 12px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#888);'
          cardChildren.push(extra)
        }

        const textarea = document.createElement('textarea')
        textarea.value = initialText
        textarea.setAttribute('aria-label', '消息内容')
        textarea.rows = 6
        textarea.spellcheck = false
        textarea.style.cssText = [
          'display:block', 'width:100%', 'box-sizing:border-box', 'min-height:132px',
          'max-height:50vh', 'resize:vertical', 'padding:10px 12px', 'border-radius:10px',
          'border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35))',
          'background:var(--dsw-alias-bg-base,transparent)',
          'color:var(--dsw-alias-label-primary,inherit)',
          'font:inherit', 'font-size:14px', 'line-height:20px', 'outline:none',
        ].join(';')

        const errorLine = document.createElement('p')
        errorLine.setAttribute('role', 'alert')
        errorLine.style.cssText = 'margin:8px 0 0;min-height:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#d93025);'

        const footer = document.createElement('div')
        footer.style.cssText = 'display:flex;justify-content:flex-end;gap:10px;margin-top:16px;'

        const cancelButton = document.createElement('button')
        cancelButton.type = 'button'
        cancelButton.textContent = '取消'
        cancelButton.style.cssText = [
          'height:36px', 'padding:0 16px', 'border-radius:999px', 'cursor:pointer',
          'border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35))',
          'background:transparent', 'color:var(--dsw-alias-label-primary,inherit)',
          'font:inherit', 'font-size:14px',
        ].join(';')

        const sendButton = document.createElement('button')
        sendButton.type = 'button'
        sendButton.textContent = '发送'
        sendButton.style.cssText = [
          'height:36px', 'padding:0 20px', 'border-radius:999px', 'cursor:pointer',
          'border:none', 'background:#e5484d', 'color:#fff', 'font:inherit',
          'font-size:14px', 'font-weight:500',
        ].join(';')

        footer.append(cancelButton, sendButton)
        card.append(...cardChildren, textarea, errorLine, footer)
        overlay.append(card)

        let sending = false
        let closed = false

        function showError(message) {
          errorLine.textContent = message || ''
        }

        function teardown() {
          if (closed) return
          closed = true
          document.removeEventListener('keydown', onKeyDown, true)
          overlay.remove()
        }

        function close() {
          if (sending) return
          teardown()
        }

        function onKeyDown(event) {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            close()
            return
          }
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault()
            event.stopPropagation()
            void submit()
          }
        }

        async function submit() {
          if (sending) return
          const text = textarea.value
          if (text.trim() === '') {
            showError('消息内容不能为空')
            textarea.focus()
            return
          }
          sending = true
          showError('')
          textarea.disabled = true
          cancelButton.disabled = true
          sendButton.disabled = true
          sendButton.textContent = '发送中…'
          try {
            const res = await fetch(urlFor(EDIT_ROUTE), {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ sessionId, messageId, text }),
            })
            let data = null
            try { data = await res.json() } catch { /* non-JSON error body */ }
            if (!res.ok || !data || !data.ok || typeof data.sessionId !== 'string') {
              throw new Error((data && data.error) || `编辑失败（HTTP ${res.status}）`)
            }
            sending = false
            teardown()
            try { await onDone(data.sessionId) } catch { /* handled in onDone */ }
          } catch (error) {
            sending = false
            textarea.disabled = false
            cancelButton.disabled = false
            sendButton.disabled = false
            sendButton.textContent = '发送'
            showError(error instanceof Error ? error.message : String(error))
          }
        }

        cancelButton.addEventListener('click', close)
        sendButton.addEventListener('click', () => { void submit() })
        overlay.addEventListener('mousedown', (event) => {
          if (event.target === overlay) close()
        })
        document.addEventListener('keydown', onKeyDown, true)
        document.body.appendChild(overlay)
        textarea.focus()
        try { textarea.setSelectionRange(textarea.value.length, textarea.value.length) } catch { /* ignore */ }
      }

      // -------------------------------------------------- edit-message button
      function EditMessageButton({ sessionId, messageId, content, onEdited }) {
        const blocks = Array.isArray(content) ? content : []
        const text = blocks
          .filter(block => block && block.type === 'text' && typeof block.text === 'string')
          .map(block => block.text)
          .join('')
        const hasNonText = blocks.some(block => block && block.type !== 'text')
        return h('button', {
          type: 'button',
          title: '编辑消息',
          'aria-label': '编辑消息',
          'data-dsh-direct-download': 'edit',
          style: {
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            width: 'calc(28px + var(--dsh-content-font-delta, 0px))',
            height: 'calc(28px + var(--dsh-content-font-delta, 0px))',
            padding: '6px', border: 'none', borderRadius: 'var(--dsw-radius-sm, 6px)',
            background: 'transparent', color: 'var(--dsw-alias-label-tertiary, #888)',
            cursor: 'pointer', flex: 'none',
          },
          onClick: (event) => {
            event.preventDefault()
            event.stopPropagation()
            openEditDialog({ sessionId, messageId, initialText: text, hasNonText, onDone: onEdited })
          },
        }, h('svg', {
          width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M12 20h9' }),
        h('path', { d: 'M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z' })))
      }

      function UserMessageEditAction(props) {
        const { useChat } = props
        if (typeof useChat !== 'function') return null
        return h(UserMessageEditActionInner, props)
      }

      function UserMessageEditActionInner({ sessionId, messageId, useChat, onEdited }) {
        const current = useSettings()
        const content = useChat((snapshot) => {
          try {
            if (!snapshot || !snapshot.nodes || typeof snapshot.nodes.values !== 'function') return undefined
            for (const node of snapshot.nodes.values()) {
              if (node && node.kind === 'user' && node.data && node.data.messageId === messageId) {
                return node.data.content
              }
            }
          } catch { /* snapshot can change under us */ }
          return undefined
        })
        if (!current.messageEdit) return null
        if (!Array.isArray(content)) return null
        return h(EditMessageButton, { sessionId, messageId, content, onEdited })
      }

      // -------------------------------------------------------- settings console
      function SettingsConsole(props) {
        const state = useSettings()
        const [phase, setPhase] = useState('idle')
        const [error, setError] = useState('')

        if (props && props.view === 'summary') {
          return h('span', null, '直链下载 · 消息编辑')
        }

        const rows = [
          {
            key: 'directDownload',
            title: '直链下载',
            description: '在文件「⋯」菜单里添加「直链下载」：通过受登录保护的流式 HTTP 路由下载原文件，没有 32 MiB 上限，支持断点续传。',
          },
          {
            key: 'messageEdit',
            title: '消息编辑',
            description: '在已发送的用户消息旁添加编辑按钮：修改后创建新的 rewind 分支重新回复，并归档原会话。需要 DSH 0.4.x。',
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

        const openEditedChild = async (childSessionId) => {
          try { await ctx.get('sessions')?.refresh?.() } catch { /* list refresh is best-effort */ }
          try {
            const uiWorkspace = ctx.get('uiWorkspace')
            if (uiWorkspace && typeof uiWorkspace.openSession === 'function') {
              uiWorkspace.openSession(childSessionId)
            } else {
              toast('编辑成功，但无法自动打开新会话，请刷新页面后从会话列表打开。', 'error')
            }
          } catch {
            toast('编辑成功，但打开新会话失败，请刷新页面后从会话列表打开。', 'error')
          }
        }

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

        // User message action row: 编辑消息 (switchable).
        ctx.inject(['slots'], (scope) => {
          const slots = scope.slots
          if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
          const EditAction = (props) => h(UserMessageEditAction, { ...props, onEdited: openEditedChild })
          slots.inject('conversation.chat.user-actions', () => slots.register({
            name: 'conversation.chat.user-actions',
            id: 'dsh-direct-download-edit',
            order: 50,
          }, EditAction))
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

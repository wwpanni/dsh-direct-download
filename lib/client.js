/**
 * dsh-direct-download — client half.
 *
 * Features:
 *  1. 「直链下载」 — a file context-menu entry that streams the original file
 *     through the authenticated same-origin /api/direct-download route.
 *  2. 「工作区文件」 — a right-sidebar tab with a lazy file tree, Git status
 *     decorations, search, upload, rename/delete and an editable text file tab.
 *  3. 「Git」 — a right-sidebar tab with source-control changes (stage, unstage,
 *     discard, commit), a commit graph and commit diffs.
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
      const { useState, useEffect, useMemo, useRef } = React
      // The shell's baseline module table provides the shared icon artwork.
      // A missing module degrades to the plugin's own simple glyphs.
      let primitives = null
      try {
        primitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
      } catch {
        primitives = null
      }
      const PrimitiveFileTypeIcon = primitives && primitives.FileTypeIcon
      const PrimitiveGuideArtworkFiles = primitives && primitives.GuideArtworkFiles
      const PrimitiveMarkdownText = primitives && primitives.MarkdownText

      const DOWNLOAD_ROUTE = 'api/direct-download'
      const SETTINGS_ROUTE = 'api/dsh-direct-download/settings'
      const SIDEBAR_API_ROUTE = 'api/dsh-direct-download/api'
      const UPLOAD_ROUTE = 'api/dsh-direct-download/upload'
      const DEFAULT_SETTINGS = {
        directDownload: true,
        sidebarFiles: true,
        sidebarGit: true,
        sidebarManager: true,
        hiddenSidebarEntries: [],
      }

      const FILES_TAB_ID = 'dsh-direct-download.files'
      const FILES_KIND = 'dd-files'
      const GIT_TAB_ID = 'dsh-direct-download.git'
      const GIT_KIND = 'dd-git'
      const EDITOR_TAB_ID = 'dsh-direct-download.editor'
      const EDITOR_KIND = 'dd-editor'

      const TEXT_EXTENSIONS = new Set([
        'txt', 'md', 'markdown', 'json', 'jsonl', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
        'css', 'scss', 'less', 'html', 'htm', 'xml', 'yml', 'yaml', 'toml', 'ini', 'conf',
        'sh', 'bash', 'zsh', 'ps1', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp',
        'hpp', 'cs', 'php', 'sql', 'graphql', 'gql', 'vue', 'svelte', 'env', 'gitignore',
        'dockerfile', 'makefile', 'csv', 'tsv', 'log', 'lock', 'properties', 'gradle', 'bat',
      ])
      const TEXT_NAMES = new Set(['dockerfile', 'makefile', 'license', 'readme', 'gitignore', 'env'])

      // ---------------------------------------------------------------- URL/API
      function urlFor(relative) {
        return new URL(relative, document.baseURI).href
      }

      function normPath(path) {
        return String(path ?? '').replace(/\\/g, '/')
      }

      function parentDir(path) {
        const normalized = normPath(path).replace(/\/+$/, '')
        const index = normalized.lastIndexOf('/')
        return index <= 0 ? '/' : normalized.slice(0, index)
      }

      function joinAbs(dir, rel) {
        const base = normPath(dir).replace(/\/+$/, '')
        return `${base}/${String(rel).replace(/^\/+/, '')}`
      }

      function relativeToRoot(path, root) {
        const p = normPath(path)
        const r = normPath(root).replace(/\/+$/, '')
        return p.startsWith(`${r}/`) ? p.slice(r.length + 1) : p
      }

      function decodeSegment(segment) {
        try { return decodeURIComponent(segment) } catch { return segment }
      }

      function encodeSegment(segment) {
        return encodeURIComponent(segment).replace(/%3A/gi, ':')
      }

      function fileAddress(sessionId, absPath) {
        const normalized = normPath(absPath)
        return `dsh-resource://file/session/${encodeSegment(sessionId)}/${normalized.split('/').map(encodeSegment).join('/')}`
      }

      function parseFileAddress(address) {
        const match = /^dsh-resource:\/\/file\/session\/([^/]+)\/(.*)$/.exec(String(address || ''))
        if (match === null) return undefined
        const rest = match[2].split(/[?#]/, 1)[0]
        return {
          sessionId: decodeSegment(match[1]),
          path: rest.split('/').map(decodeSegment).join('/'),
        }
      }

      function fileAddressTitle(address) {
        const parsed = parseFileAddress(address)
        if (parsed === undefined) return '文件'
        const parts = parsed.path.split('/')
        return parts[parts.length - 1] || '文件'
      }

      function isTextPath(path) {
        const name = normPath(path).split('/').pop() || ''
        const lower = name.toLowerCase()
        if (TEXT_NAMES.has(lower)) return true
        const dot = lower.lastIndexOf('.')
        if (dot < 0) return false
        return TEXT_EXTENSIONS.has(lower.slice(dot + 1))
      }

      function formatKindOf(path) {
        const name = normPath(path).split('/').pop() || ''
        const lower = name.toLowerCase()
        const dot = lower.lastIndexOf('.')
        const ext = dot < 0 ? '' : lower.slice(dot + 1)
        if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'markdown'
        if (ext === 'html' || ext === 'htm') return 'html'
        if (ext === 'json') return 'json'
        return 'text'
      }

      const MARKDOWN_LABELS = {
        code: {
          copyLabel: '复制',
          copiedLabel: '已复制',
          toolbarLabels: {
            codeLabel: '代码',
            wrapLabel: '自动换行',
            unwrapLabel: '取消自动换行',
          },
        },
        footnotes: '脚注',
      }

      function normalizeFilePath(value) {
        const text = String(value || '').replace(/\\/g, '/')
        const driveMatch = /^[A-Za-z]:/.exec(text)
        const drive = driveMatch === null ? '' : driveMatch[0]
        const leading = drive !== '' || text.startsWith('/')
        const rest = drive !== '' ? text.slice(2) : text
        const parts = []
        for (const part of rest.split('/')) {
          if (part === '' || part === '.') continue
          if (part === '..') {
            if (parts.length > 0) parts.pop()
            continue
          }
          parts.push(part)
        }
        if (drive !== '') return `${drive}/${parts.join('/')}`
        return `${leading ? '/' : ''}${parts.join('/')}`
      }

      /** Resolve a Markdown image destination against the previewed file's path. */
      function markdownImageUrl(destination, baseFilePath) {
        const suffix = String(destination || '').search(/[?#]/u)
        let value = suffix === -1 ? String(destination || '') : String(destination).slice(0, suffix)
        try { value = decodeURIComponent(value) } catch { return undefined }
        if (value === '') return undefined
        if (/^[A-Za-z]:[\\/]/.test(value) === false && /^[A-Za-z][A-Za-z\d+.-]*:/.test(value)) return undefined
        const absolute = value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
        let full
        if (absolute) {
          full = value
        } else {
          if (typeof baseFilePath !== 'string' || baseFilePath === '') return undefined
          full = `${parentDir(baseFilePath)}/${value}`
        }
        const normalized = normalizeFilePath(full)
        if (normalized === '') return undefined
        return new URL(`api/file?path=${encodeURIComponent(normalized)}`, document.baseURI).href
      }

      function messageOf(error) {
        if (error instanceof Error) return error.message
        return String(error ?? '操作失败')
      }

      async function callApi(method, payload, signal) {
        const res = await fetch(urlFor(`${SIDEBAR_API_ROUTE}/${encodeURIComponent(method)}`), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(payload ?? {}),
          ...(signal === undefined ? {} : { signal }),
        })
        let data = null
        try { data = await res.json() } catch { /* non-JSON error */ }
        if (!res.ok || !data || data.ok !== true) {
          const error = new Error((data && data.error && data.error.message) || `请求失败（HTTP ${res.status}）`)
          error.code = data && data.error ? data.error.code : undefined
          error.status = res.status
          throw error
        }
        return data.value
      }

      function triggerDownload(sessionId, path) {
        const url = new URL(DOWNLOAD_ROUTE, document.baseURI)
        url.searchParams.set('sessionId', sessionId)
        url.searchParams.set('path', path)
        const anchor = document.createElement('a')
        anchor.href = url.href
        anchor.rel = 'noopener'
        anchor.style.display = 'none'
        document.body.appendChild(anchor)
        anchor.click()
        setTimeout(() => anchor.remove(), 1000)
      }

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

      // ---------------------------------------------------------- CSS
      const SIDEBAR_CSS = `
.dd-root{display:flex;flex-direction:column;height:100%;min-height:0;min-width:0;font-size:13px;line-height:18px;color:var(--dsw-alias-label-primary,#ddd);overflow:hidden}
.dd-header{display:flex;align-items:center;gap:6px;flex:none;min-width:0;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.22))}
.dd-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,#999);font-size:12px}
.dd-subheader{flex:none;padding:4px 8px;font-size:11px;color:var(--dsw-alias-label-tertiary,#888);border-bottom:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.16));overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:4px;flex:none;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.16))}
.dd-btn{flex:none;height:24px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.dd-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dd-btn:disabled{opacity:.45;cursor:default}
.dd-btn-active{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18));border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.45))}
.dd-btn-primary{background:var(--dsw-alias-state-business-primary,#4f6ef7);border-color:transparent;color:#fff}
.dd-btn-primary:hover:not(:disabled){background:var(--dsw-alias-state-business-primary-hover,#5f7dff)}
.dd-btn-danger{background:var(--dsw-alias-state-error-primary,#e5484d);border-color:transparent;color:#fff}
.dd-search{flex:1 1 110px;min-width:80px;height:24px;box-sizing:border-box;border-radius:6px;border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));background:transparent;color:inherit;font:inherit;font-size:12px;padding:0 8px;outline:none}
.dd-search:focus{border-color:var(--dsw-alias-state-business-primary,#4f6ef7)}
.dd-check{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--dsw-alias-label-tertiary,#999);cursor:pointer;white-space:nowrap;user-select:none}
.dd-tree{flex:1;min-height:0;overflow:auto;padding:2px 0 12px}
.dd-row{display:flex;align-items:center;gap:3px;height:24px;padding-right:8px;cursor:pointer;white-space:nowrap;user-select:none;min-width:0}
.dd-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.dd-row.dd-selected{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.2))}
.dd-row.dd-hidden .dd-name{opacity:.55}
.dd-row.dd-row-changed .dd-name{color:#d29922}
.dd-chev{flex:none;width:12px;text-align:center;font-size:10px;color:var(--dsw-alias-label-tertiary,#888);line-height:1}
.dd-ico{flex:none;width:14px;height:14px;color:var(--dsw-alias-label-tertiary,#999)}
.dd-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.dd-badge{flex:none;font-size:10px;font-weight:700;line-height:14px;padding:0 3px;border-radius:3px;font-family:var(--ds-font-family-code,ui-monospace,monospace)}
.dd-git-M,.dd-git-R,.dd-git-C,.dd-git-T{color:#d29922}
.dd-git-A,.dd-git-untracked{color:#3fb950}
.dd-git-D,.dd-git-U,.dd-git-conflict{color:#f85149}
.dd-dir-changed{color:#d29922}
.dd-empty{padding:14px 12px;color:var(--dsw-alias-label-tertiary,#888);font-size:12px;line-height:18px}
.dd-inline{padding-top:4px;padding-bottom:4px}
.dd-error{padding:6px 10px;color:var(--dsw-alias-state-error-primary,#f85149);font-size:12px;line-height:18px;white-space:pre-wrap;word-break:break-word}
.dd-result-count{padding:5px 10px;font-size:11px;color:var(--dsw-alias-label-tertiary,#888)}
.dd-result-path{flex:none;max-width:45%;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;margin-left:6px}
.dd-menu{position:fixed;z-index:2147483500;min-width:168px;max-width:260px;padding:4px;border-radius:9px;background:var(--dsw-specific-menu,#242424);border:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));box-shadow:0 12px 32px rgba(0,0,0,.35)}
.dd-menu-item{display:block;width:100%;box-sizing:border-box;padding:6px 10px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary,#eee);font:inherit;font-size:12px;text-align:left;cursor:pointer;white-space:nowrap}
.dd-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
.dd-menu-item.dd-danger{color:#f85149}
.dd-overlay{position:fixed;inset:0;z-index:2147483550;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;background:rgba(0,0,0,.45)}
.dd-dialog{width:min(400px,100%);box-sizing:border-box;padding:16px;border-radius:12px;background:var(--dsw-specific-menu,#242424);border:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));box-shadow:0 18px 50px rgba(0,0,0,.4);color:var(--dsw-alias-label-primary,#eee)}
.dd-dialog-title{font-size:14px;font-weight:600;line-height:20px;margin-bottom:10px}
.dd-dialog-message{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#bbb);white-space:pre-wrap;word-break:break-word;margin-bottom:12px}
.dd-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
.dd-input{display:block;width:100%;box-sizing:border-box;height:32px;padding:0 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));background:var(--dsw-alias-bg-base,transparent);color:inherit;font:inherit;font-size:13px;outline:none}
.dd-input:focus{border-color:var(--dsw-alias-state-business-primary,#4f6ef7)}
.dd-editor-root{display:flex;flex-direction:column;height:100%;min-height:0}
.dd-editor-root .dd-header{flex-wrap:wrap}
.dd-editor-root .dd-path{flex:1 1 120px}
.dd-editor-text{flex:1;min-height:0;width:100%;box-sizing:border-box;padding:8px 10px 24px;border:0;outline:none;resize:none;background:transparent;color:inherit;font:12px/1.55 var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);white-space:pre;overflow:auto;tab-size:2}
.dd-editor-status{flex:none;padding:2px 8px;font-size:11px;color:var(--dsw-alias-label-tertiary,#888);border-top:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.18))}
.dd-mode-switch{display:inline-flex;gap:2px;flex:none}
.dd-mode-switch .dd-btn{height:22px;padding:0 7px;font-size:11px}
.dd-editor-preview{flex:1;min-height:0;overflow:auto;box-sizing:border-box;padding:10px 16px 24px}
.dd-editor-preview.dd-html-preview{padding:0}
.dd-preview-iframe{display:block;width:100%;height:100%;min-height:100%;border:0;background:#fff}
.dd-preview-json{margin:0;font:12px/1.5 var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);white-space:pre;color:inherit}
.dd-markdown-preview{font-size:14px;line-height:1.7;color:var(--dsw-alias-label-primary,inherit);word-break:break-word}
.dd-markdown-preview h1,.dd-markdown-preview h2,.dd-markdown-preview h3,.dd-markdown-preview h4,.dd-markdown-preview h5,.dd-markdown-preview h6{margin:1.1em 0 .5em;line-height:1.3;font-weight:600}
.dd-markdown-preview h1{font-size:1.5em}
.dd-markdown-preview h2{font-size:1.3em}
.dd-markdown-preview h3{font-size:1.15em}
.dd-markdown-preview h4,.dd-markdown-preview h5,.dd-markdown-preview h6{font-size:1em}
.dd-markdown-preview p{margin:.6em 0}
.dd-markdown-preview ul,.dd-markdown-preview ol{margin:.5em 0;padding-left:1.5em}
.dd-markdown-preview code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:.92em}
.dd-markdown-preview pre{overflow:auto;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.dd-markdown-preview table{border-collapse:collapse;margin:.7em 0;font-size:13px}
.dd-markdown-preview th,.dd-markdown-preview td{border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));padding:4px 8px}
.dd-markdown-preview blockquote{margin:.6em 0;padding-left:10px;border-left:3px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));color:var(--dsw-alias-label-secondary,#aaa)}
.dd-markdown-preview img{max-width:100%;height:auto}
.dd-markdown-preview a{color:var(--dsw-alias-state-business-primary,#4f6ef7)}
.dd-git-root{display:flex;flex-direction:column;height:100%;min-height:0}
.dd-git-scroll{flex:1;min-height:0;overflow:auto;padding-bottom:8px}
.dd-aheadbehind{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary,#999);white-space:nowrap}
.dd-select{flex:none;max-width:118px;height:24px;border-radius:6px;border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));background:var(--dsw-alias-bg-base,transparent);color:inherit;font:inherit;font-size:11px;outline:none;cursor:pointer}
.dd-tab-title{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%;overflow:hidden;white-space:nowrap}
.dd-tab-title>span:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-git-glyph{display:inline-flex;align-items:center;color:var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, #3fb950))}
.dd-group{border-bottom:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.15))}
.dd-group-head{display:flex;align-items:center;gap:6px;padding:5px 8px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06));font-size:11px;color:var(--dsw-alias-label-secondary,#aaa)}
.dd-group-title{flex:1;min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-link{border:0;background:transparent;padding:0;color:var(--dsw-alias-state-business-primary,#5b8def);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}
.dd-link:hover{text-decoration:underline}
.dd-change-row{display:flex;align-items:center;gap:5px;min-height:24px;padding:0 6px 0 8px;cursor:pointer;font-size:12px;min-width:0}
.dd-change-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.dd-change-selected{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.2)) !important}
.dd-change-status{flex:none;width:14px;text-align:center;font-size:11px;font-weight:700}
.dd-change-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left;unicode-bidi:plaintext}
.dd-counts{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary,#999);white-space:nowrap}
.dd-change-actions{flex:none;display:inline-flex;gap:2px}
.dd-mini{width:20px;height:20px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary,#999);font:inherit;font-size:13px;line-height:18px;cursor:pointer}
.dd-mini:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.2));color:var(--dsw-alias-label-primary,#fff)}
.dd-mini-danger:hover{color:#f85149}
.dd-commit{flex:none;padding:8px;border-top:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.2));display:flex;flex-direction:column;gap:6px}
.dd-commit-input{width:100%;box-sizing:border-box;min-height:54px;max-height:140px;resize:vertical;padding:6px 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));background:var(--dsw-alias-bg-base,transparent);color:inherit;font:inherit;font-size:12px;line-height:17px;outline:none}
.dd-commit-input:focus{border-color:var(--dsw-alias-state-business-primary,#4f6ef7)}
.dd-commit-actions{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dd-hint{flex:1;min-width:0;font-size:11px;color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-diff-panel{flex:0 0 46%;min-height:120px;display:flex;flex-direction:column;border-top:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));background:var(--dsw-alias-bg-base,transparent);min-width:0}
.dd-diff-head{flex:none;display:flex;align-items:center;gap:6px;padding:4px 8px;border-bottom:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.15))}
.dd-diff-title{flex:1;min-width:0;font-size:11px;color:var(--dsw-alias-label-secondary,#aaa);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-diff{flex:1;min-height:0;overflow:auto;padding:4px 0;font:11px/1.45 var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);white-space:pre;tab-size:2}
.dd-diff-line{display:block;padding:0 8px;min-height:15px}
.dd-diff-add{color:#3fb950;background:rgba(63,185,80,.12)}
.dd-diff-del{color:#f85149;background:rgba(248,81,73,.12)}
.dd-diff-hunk{color:#79c0ff}
.dd-diff-meta{color:var(--dsw-alias-label-tertiary,#888)}
.dd-history{display:flex;flex-direction:column}
.dd-graph-row{display:flex;align-items:center;gap:6px;height:32px;padding:0 8px 0 4px;cursor:pointer;min-width:0}
.dd-graph-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.dd-graph{flex:none;overflow:visible}
.dd-graph-main{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center}
.dd-graph-subject{font-size:12px;line-height:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-graph-meta{font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-git-empty{display:flex;flex-direction:column;align-items:flex-start;gap:10px;padding:18px 14px}
.dd-guide{display:flex;flex-direction:column;min-height:100%;box-sizing:border-box;padding:12px;gap:10px}
.dd-guide-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:none}
.dd-guide-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#888)}
.dd-guide-cards{display:flex;flex-direction:column;gap:8px;min-width:0}
.dd-guide-card{display:flex;align-items:center;gap:12px;width:100%;box-sizing:border-box;min-height:54px;padding:12px 14px;border-radius:12px;border:0.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.25));background:var(--dsw-specific-menu,#1f1f1f);color:var(--dsw-alias-label-primary,inherit);font:inherit;text-align:left;cursor:pointer}
.dd-guide-card:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.4))}
.dd-guide-icon,.dd-manage-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary,#bbb)}
.dd-guide-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.dd-guide-title{font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary,#eee);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-guide-desc{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-guide-empty{padding:24px 12px;text-align:center;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#888)}
.dd-manage-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#aaa);margin-bottom:8px}
.dd-manage-list{max-height:46vh;overflow:auto;display:flex;flex-direction:column;gap:2px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.18))}
.dd-manage-row{display:flex;align-items:center;gap:8px;padding:6px 4px;border-radius:6px;cursor:pointer}
.dd-manage-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.dd-manage-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.dd-manage-title{font-size:13px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-manage-desc{font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
`

      // ------------------------------------------------- UI primitives
      function FolderIcon({ size = 14, className = 'dd-ico' }) {
        return h('svg', { className, width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' }))
      }

      function FileIcon({ size = 14, className = 'dd-ico' }) {
        return h('svg', { className, width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z' }),
          h('path', { d: 'M14 2v6h6' }))
      }

      /** The reference project's green commit glyph (one dot between two rails). */
      function GitCommitIcon({ size = 16, className }) {
        return h('svg', { width: size, height: size, className, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
          h('path', { d: 'M1.5 8h3.6M10.9 8h3.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
          h('circle', { cx: 8, cy: 8, r: 2.3, stroke: 'currentColor', strokeWidth: 1.5 }))
      }

      function FolderEntryIcon({ size = 14 }) {
        if (PrimitiveFileTypeIcon) return h(PrimitiveFileTypeIcon, { kind: 'folder', size })
        return h(FolderIcon, { size })
      }

      function FileEntryIcon({ name, size = 14 }) {
        if (PrimitiveFileTypeIcon && typeof name === 'string' && name !== '') {
          return h(PrimitiveFileTypeIcon, { path: name, size })
        }
        return h(FileIcon, { size })
      }

      function FilesGuideIcon({ size = 24, className }) {
        if (PrimitiveGuideArtworkFiles) return h(PrimitiveGuideArtworkFiles, { size, className })
        return h(FolderEntryIcon, { size })
      }

      function GitGuideIcon({ size = 24, className }) {
        return h('span', { className: 'dd-git-glyph' }, h(GitCommitIcon, { size, className }))
      }

      function FilesTabTitle() {
        return h('span', { className: 'dd-tab-title' },
          h(FolderEntryIcon, { size: 14 }),
          h('span', null, '工作区文件'))
      }

      function GitTabTitle() {
        return h('span', { className: 'dd-tab-title' },
          h('span', { className: 'dd-git-glyph' }, h(GitCommitIcon, { size: 14 })),
          h('span', null, 'Git'))
      }

      function EditorTabTitle({ useTabInfo }) {
        const info = typeof useTabInfo === 'function' ? useTabInfo() : null
        const address = info && info.tab && info.tab.navigation ? info.tab.navigation.address : ''
        const name = fileAddressTitle(address)
        return h('span', { className: 'dd-tab-title' },
          h(FileEntryIcon, { name, size: 14 }),
          h('span', null, name))
      }

      function CubeIcon({ size = 22, className }) {
        return h('svg', { width: size, height: size, className, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4Z' }),
          h('path', { d: 'M4 7.4 12 12l8-4.6M12 12v9.2' }))
      }

      function guideEntryTitle(entry) {
        try {
          return entry && typeof entry.title === 'function' ? entry.title() : (entry && entry.id ? String(entry.id) : '')
        } catch {
          return entry && entry.id ? String(entry.id) : ''
        }
      }

      function guideEntryDescription(entry) {
        try {
          return entry && typeof entry.description === 'function' ? entry.description() : ''
        } catch {
          return ''
        }
      }

      /**
       * Replacement for the native right-sidebar start page. It renders the
       * same guide cards (icons and descriptions included) from
       * `sidebarRightTabs.guide()`, filters the user's hidden entries, and
       * offers a manager for showing/hiding every registered entry.
       */
      function GuidePage(props) {
        const sidebarTabs = props.sidebarTabs
        const useTabInfo = props.useTabInfo
        const info = typeof useTabInfo === 'function' ? useTabInfo() : null
        const actions = info && info.tab ? info.tab.actions : null
        const currentSettings = useSettings()
        const [, setRevision] = useState(0)
        const [managerOpen, setManagerOpen] = useState(false)
        const [busy, setBusy] = useState(false)
        const [error, setError] = useState('')

        useEffect(() => {
          if (!sidebarTabs || typeof sidebarTabs.subscribe !== 'function') return undefined
          return sidebarTabs.subscribe(() => setRevision((value) => value + 1))
        }, [sidebarTabs])

        const entries = sidebarTabs && typeof sidebarTabs.guide === 'function' ? sidebarTabs.guide() : []
        const hiddenList = Array.isArray(currentSettings.hiddenSidebarEntries)
          ? currentSettings.hiddenSidebarEntries
          : []
        const hiddenSet = new Set(hiddenList)
        const keyOf = (entry) => `${entry.kind}:${entry.id}`
        const visible = entries.filter((entry) => !hiddenSet.has(keyOf(entry)))
        const showDescriptions = visible.length <= 4

        function openEntry(entry) {
          if (actions === null) return
          try {
            actions.openTab(entry.kind, { replaceTab: true })
            actions.close()
          } catch (cause) {
            toast(messageOf(cause), 'error')
          }
        }

        async function persist(next) {
          if (busy) return
          setBusy(true)
          setError('')
          try {
            await saveSettings({ hiddenSidebarEntries: next })
          } catch (cause) {
            setError(messageOf(cause))
          } finally {
            setBusy(false)
          }
        }

        function toggleEntry(entry, shown) {
          const key = keyOf(entry)
          const next = shown
            ? hiddenList.filter((value) => value !== key)
            : Array.from(new Set([...hiddenList, key]))
          void persist(next)
        }

        function renderEntryIcon(entry, size) {
          if (entry && typeof entry.icon === 'function') {
            try { return h(entry.icon, { size }) } catch { /* fall through */ }
          }
          return h(CubeIcon, { size })
        }

        return h('div', { className: 'dd-guide', 'data-dsh-sidebar-manager': '' },
          h('div', { className: 'dd-guide-bar' },
            h('span', { className: 'dd-guide-label' }, '侧边栏入口'),
            h('button', {
              type: 'button',
              className: 'dd-btn dd-guide-manage',
              onClick: () => { setError(''); setManagerOpen(true) },
            }, '管理')),
          visible.length === 0
            ? h('div', { className: 'dd-guide-empty' }, '没有可显示的侧边栏入口。点击「管理」可以重新打开已隐藏的入口。')
            : h('div', { className: 'dd-guide-cards' }, visible.map((entry) => {
                const title = guideEntryTitle(entry)
                const description = showDescriptions ? guideEntryDescription(entry) : ''
                return h('button', {
                  key: keyOf(entry),
                  type: 'button',
                  className: 'dd-guide-card',
                  title,
                  'data-guide-kind': entry.kind,
                  'data-guide-entry': entry.id,
                  onClick: () => openEntry(entry),
                },
                h('span', { className: 'dd-guide-icon' }, renderEntryIcon(entry, 22)),
                h('span', { className: 'dd-guide-text' },
                  h('span', { className: 'dd-guide-title' }, title),
                  description !== '' ? h('span', { className: 'dd-guide-desc' }, description) : null))
              })),
          managerOpen ? h(Modal, { title: '侧边栏管理', onClose: () => setManagerOpen(false) },
            h('div', { className: 'dd-manage-note' }, '勾选要显示在侧边栏启动页里的入口；隐藏的入口不会出现在启动页，仍可通过标签栏“＋”或已打开的标签访问。'),
            h('div', { className: 'dd-manage-list' },
              entries.length === 0
                ? h('div', { className: 'dd-empty' }, '当前没有可管理的侧边栏入口。')
                : entries.map((entry) => {
                    const key = keyOf(entry)
                    const title = guideEntryTitle(entry)
                    const description = guideEntryDescription(entry)
                    return h('label', {
                      key,
                      className: 'dd-manage-row',
                      'data-guide-kind': entry.kind,
                      'data-guide-entry': entry.id,
                    },
                      h('input', {
                        type: 'checkbox',
                        checked: !hiddenSet.has(key),
                        disabled: busy,
                        onChange: (event) => toggleEntry(entry, event.target.checked),
                      }),
                      h('span', { className: 'dd-manage-icon' }, renderEntryIcon(entry, 18)),
                      h('span', { className: 'dd-manage-text' },
                        h('span', { className: 'dd-manage-title' }, title),
                        description !== '' ? h('span', { className: 'dd-manage-desc' }, description) : null))
                  })),
            error !== '' ? h('div', { className: 'dd-error' }, error) : null,
            h('div', { className: 'dd-dialog-actions' },
              h('button', {
                type: 'button',
                className: 'dd-btn',
                disabled: busy,
                onClick: () => void persist([]),
              }, '全部显示'),
              h('button', {
                type: 'button',
                className: 'dd-btn dd-btn-primary',
                disabled: busy,
                onClick: () => setManagerOpen(false),
              }, '完成'))) : null)
      }

      function Modal({ title, onClose, children }) {
        useEffect(() => {
          function onKeyDown(event) {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              onClose()
            }
          }
          document.addEventListener('keydown', onKeyDown, true)
          return () => document.removeEventListener('keydown', onKeyDown, true)
        }, [onClose])
        return h('div', {
          className: 'dd-overlay',
          onMouseDown: (event) => { if (event.target === event.currentTarget) onClose() },
        }, h('div', { className: 'dd-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title || '' },
          title ? h('div', { className: 'dd-dialog-title' }, title) : null,
          children))
      }

      function PromptDialog({ title, initialValue, placeholder, confirmLabel, onCancel, onSubmit }) {
        const [value, setValue] = useState(initialValue || '')
        const inputRef = useRef(null)
        useEffect(() => {
          const element = inputRef.current
          if (element === null) return
          element.focus()
          try { element.select() } catch { /* ignore */ }
        }, [])
        const submit = () => {
          const text = value.trim()
          if (text === '') return
          onSubmit(text)
        }
        return h(Modal, { title, onClose: onCancel },
          h('input', {
            ref: inputRef,
            className: 'dd-input',
            value,
            placeholder: placeholder || '',
            onChange: (event) => setValue(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                submit()
              }
            },
          }),
          h('div', { className: 'dd-dialog-actions' },
            h('button', { type: 'button', className: 'dd-btn', onClick: onCancel }, '取消'),
            h('button', { type: 'button', className: 'dd-btn dd-btn-primary', disabled: value.trim() === '', onClick: submit }, confirmLabel || '确定')))
      }

      function ConfirmDialog({ title, message, confirmLabel, danger, onCancel, onConfirm }) {
        return h(Modal, { title, onClose: onCancel },
          h('div', { className: 'dd-dialog-message' }, message),
          h('div', { className: 'dd-dialog-actions' },
            h('button', { type: 'button', className: 'dd-btn', onClick: onCancel }, '取消'),
            h('button', { type: 'button', className: 'dd-btn ' + (danger ? 'dd-btn-danger' : 'dd-btn-primary'), onClick: onConfirm }, confirmLabel || '确定')))
      }

      function DiffView({ diff }) {
        const lines = String(diff || '').split('\n')
        const limit = 1500
        const shown = lines.length > limit ? lines.slice(0, limit) : lines
        return h('div', { className: 'dd-diff' },
          shown.map((line, index) => {
            let className = 'dd-diff-line'
            if (line.startsWith('@@')) className += ' dd-diff-hunk'
            else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('new file') || line.startsWith('deleted file') || line.startsWith('similarity') || line.startsWith('rename ')) className += ' dd-diff-meta'
            else if (line.startsWith('+')) className += ' dd-diff-add'
            else if (line.startsWith('-')) className += ' dd-diff-del'
            return h('span', { key: index, className }, line === '' ? ' ' : line)
          }),
          lines.length > limit ? h('div', { className: 'dd-empty' }, `差异过长，仅显示前 ${limit} 行。`) : null)
      }

      // ------------------------------------------------- files tab
      function FilesTab(props) {
        const sessionId = props.sessionId
        const useTabInfo = props.useTabInfo
        const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
        const actions = tabInfo && tabInfo.tab ? tabInfo.tab.actions : null
        const sidRef = useRef(sessionId)
        sidRef.current = sessionId

        const [session, setSession] = useState(null)
        const [levels, setLevels] = useState({})
        const [expanded, setExpanded] = useState({})
        const [showHidden, setShowHidden] = useState(false)
        const [git, setGit] = useState({ isRepo: false, root: null, entries: [], map: {}, dirs: {} })
        const [query, setQuery] = useState('')
        const [search, setSearch] = useState({ loading: false, results: [], error: '', truncated: false, query: '' })
        const [error, setError] = useState('')
        const [menu, setMenu] = useState(null)
        const [prompt, setPrompt] = useState(null)
        const [confirm, setConfirm] = useState(null)

        async function fetchLevel(rawPath) {
          const sid = sessionId
          const path = normPath(rawPath)
          if (path === '') return
          setLevels((prev) => ({ ...prev, [path]: { ...(prev[path] || {}), loading: true, error: '' } }))
          try {
            const value = await callApi('fs.list', { sessionId: sid, path })
            if (sidRef.current !== sid) return
            const entries = (value.entries || []).map((entry) => ({ ...entry, path: normPath(entry.path) }))
            setLevels((prev) => ({ ...prev, [path]: { loading: false, error: '', entries, truncated: value.truncated } }))
          } catch (cause) {
            if (sidRef.current !== sid) return
            setLevels((prev) => ({ ...prev, [path]: { loading: false, error: messageOf(cause), entries: [] } }))
          }
        }

        async function refreshGit() {
          const sid = sessionId
          try {
            const status = await callApi('git.status', { sessionId: sid })
            if (sidRef.current !== sid) return
            const map = {}
            const dirs = {}
            if (status.isRepo) {
              const repoRoot = normPath(status.root)
              for (const entry of status.entries || []) {
                const abs = normPath(joinAbs(repoRoot, entry.path))
                map[abs] = entry
                let dir = parentDir(abs)
                while (dir === repoRoot || dir.startsWith(`${repoRoot}/`)) {
                  dirs[dir] = true
                  if (dir === repoRoot) break
                  dir = parentDir(dir)
                }
              }
            }
            setGit({
              isRepo: Boolean(status.isRepo),
              root: status.root ? normPath(status.root) : null,
              branch: status.branch,
              detached: status.detached,
              upstream: status.upstream,
              ahead: status.ahead,
              behind: status.behind,
              entries: status.entries || [],
              map,
              dirs,
            })
          } catch {
            if (sidRef.current === sid) setGit({ isRepo: false, root: null, entries: [], map: {}, dirs: {} })
          }
        }

        async function refreshAll() {
          if (session === null) return
          const paths = [session.root, ...Object.keys(expanded)]
          await Promise.all(paths.map((path) => fetchLevel(path)))
          await refreshGit()
          if (query.trim() !== '') await runSearch(query)
        }

        async function runSearch(rawQuery) {
          const sid = sessionId
          const text = rawQuery.trim()
          if (text === '') {
            setSearch({ loading: false, results: [], error: '', truncated: false, query: '' })
            return
          }
          setSearch((prev) => ({ ...prev, loading: true, error: '' }))
          try {
            const value = await callApi('fs.search', { sessionId: sid, query: text, includeHidden: showHidden })
            if (sidRef.current !== sid) return
            setSearch({
              loading: false,
              results: (value.matches || []).filter((match) => !match.isDir).map((match) => ({ ...match, path: normPath(match.path) })),
              error: '',
              truncated: Boolean(value.truncated),
              query: text,
            })
          } catch (cause) {
            if (sidRef.current !== sid) return
            setSearch({ loading: false, results: [], error: messageOf(cause), truncated: false, query: text })
          }
        }

        useEffect(() => {
          setSession(null)
          setLevels({})
          setExpanded({})
          setGit({ isRepo: false, root: null, entries: [], map: {}, dirs: {} })
          setQuery('')
          setSearch({ loading: false, results: [], error: '', truncated: false, query: '' })
          setError('')
          setMenu(null)
          setPrompt(null)
          setConfirm(null)
          let cancelled = false
          ;(async () => {
            try {
              const info = await callApi('session.root', { sessionId })
              if (cancelled) return
              const normalized = {
                root: normPath(info.root),
                isRepo: Boolean(info.isRepo),
                repoRoot: info.repoRoot ? normPath(info.repoRoot) : null,
              }
              setSession(normalized)
              void fetchLevel(normalized.root)
              void refreshGit()
            } catch (cause) {
              if (!cancelled) setError(messageOf(cause))
            }
          })()
          return () => { cancelled = true }
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [sessionId])

        useEffect(() => {
          const text = query.trim()
          if (text === '') {
            setSearch({ loading: false, results: [], error: '', truncated: false, query: '' })
            return undefined
          }
          const timer = setTimeout(() => { void runSearch(text) }, 300)
          return () => clearTimeout(timer)
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [query, sessionId, showHidden])

        useEffect(() => {
          if (menu === null) return undefined
          const closeAll = () => setMenu(null)
          const onMouseDown = (event) => {
            const target = event.target
            if (target && typeof target.closest === 'function' && target.closest('.dd-menu') !== null) return
            closeAll()
          }
          window.addEventListener('mousedown', onMouseDown)
          window.addEventListener('blur', closeAll)
          return () => {
            window.removeEventListener('mousedown', onMouseDown)
            window.removeEventListener('blur', closeAll)
          }
        }, [menu])

        function toggleDir(path) {
          const open = expanded[path] !== true
          setExpanded((prev) => {
            const next = { ...prev }
            if (open) next[path] = true
            else delete next[path]
            return next
          })
          if (open && (!levels[path] || levels[path].error)) void fetchLevel(path)
        }

        function openFile(entry) {
          const path = normPath(entry.path)
          if (actions === null) {
            toast('无法打开文件：当前侧边栏不支持打开标签页', 'error')
            return
          }
          try {
            const address = fileAddress(sessionId, path)
            actions.openResource(address)
          } catch (cause) {
            toast(`无法打开文件：${messageOf(cause)}`, 'error')
          }
        }

        function openMenu(event, target) {
          event.preventDefault()
          event.stopPropagation()
          const x = Math.max(8, Math.min(event.clientX, window.innerWidth - 200))
          const y = Math.max(8, Math.min(event.clientY, window.innerHeight - 280))
          setMenu({ x, y, target })
        }

        async function uploadFiles(fileList, dirPath) {
          const files = Array.from(fileList || [])
          if (files.length === 0) return
          let uploaded = 0
          try {
            for (const file of files) {
              const relativePath = file.webkitRelativePath && file.webkitRelativePath !== '' ? file.webkitRelativePath : file.name
              const url = new URL(UPLOAD_ROUTE, document.baseURI)
              url.searchParams.set('sessionId', sessionId)
              url.searchParams.set('dir', dirPath)
              url.searchParams.set('relativePath', relativePath)
              const res = await fetch(url.href, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/octet-stream' },
                body: file,
              })
              let data = null
              try { data = await res.json() } catch { /* non-JSON error */ }
              if (!res.ok || !data || data.ok !== true) {
                throw new Error((data && data.error && data.error.message) || `上传失败（HTTP ${res.status}）`)
              }
              uploaded += 1
            }
            setError('')
            toast(`已上传 ${uploaded} 个文件`, 'info')
          } catch (cause) {
            setError(messageOf(cause))
          } finally {
            if (uploaded > 0) {
              await fetchLevel(dirPath)
              void refreshGit()
            }
          }
        }

        function pickFiles(dirPath) {
          const input = document.createElement('input')
          input.type = 'file'
          input.multiple = true
          input.style.display = 'none'
          input.addEventListener('change', () => {
            const files = Array.from(input.files || [])
            input.remove()
            if (files.length > 0) void uploadFiles(files, dirPath)
          })
          document.body.appendChild(input)
          input.click()
        }

        function forgetPath(path) {
          setExpanded((prev) => {
            const next = {}
            for (const [key, value] of Object.entries(prev)) {
              if (key !== path && !key.startsWith(`${path}/`)) next[key] = value
            }
            return next
          })
          setLevels((prev) => {
            const next = {}
            for (const [key, value] of Object.entries(prev)) {
              if (key !== path && !key.startsWith(`${path}/`)) next[key] = value
            }
            return next
          })
        }

        function askNewFile(dirPath) {
          setPrompt({
            title: '新建文件',
            initialValue: '',
            placeholder: '文件名',
            confirmLabel: '创建',
            onCancel: () => setPrompt(null),
            onSubmit: async (name) => {
              setPrompt(null)
              try {
                const value = await callApi('fs.createFile', { sessionId, path: dirPath, name })
                await fetchLevel(dirPath)
                void refreshGit()
                if (isTextPath(value.path)) openFile({ path: value.path })
              } catch (cause) {
                setError(messageOf(cause))
              }
            },
          })
        }

        function askNewFolder(dirPath) {
          setPrompt({
            title: '新建文件夹',
            initialValue: '',
            placeholder: '文件夹名',
            confirmLabel: '创建',
            onCancel: () => setPrompt(null),
            onSubmit: async (name) => {
              setPrompt(null)
              try {
                await callApi('fs.mkdir', { sessionId, path: dirPath, name })
                await fetchLevel(dirPath)
              } catch (cause) {
                setError(messageOf(cause))
              }
            },
          })
        }

        function askRename(target) {
          setPrompt({
            title: '重命名',
            initialValue: target.name,
            placeholder: '新名称',
            confirmLabel: '重命名',
            onCancel: () => setPrompt(null),
            onSubmit: async (name) => {
              setPrompt(null)
              try {
                await callApi('fs.rename', { sessionId, path: target.path, name })
                forgetPath(target.path)
                await fetchLevel(parentDir(target.path))
                void refreshGit()
              } catch (cause) {
                setError(messageOf(cause))
              }
            },
          })
        }

        function askDelete(target) {
          setConfirm({
            title: '删除',
            message: `确定永久删除 ${target.isDir ? '目录' : '文件'} “${target.name}” 吗？此操作无法撤销。`,
            confirmLabel: '删除',
            danger: true,
            onCancel: () => setConfirm(null),
            onConfirm: async () => {
              setConfirm(null)
              try {
                await callApi('fs.remove', { sessionId, path: target.path })
                forgetPath(target.path)
                await fetchLevel(parentDir(target.path))
                void refreshGit()
              } catch (cause) {
                setError(messageOf(cause))
              }
            },
          })
        }

        function statusFor(entry) {
          if (!git.isRepo || session === null) return null
          if (entry.isDir) {
            return git.dirs[normPath(entry.path)] ? { label: '', className: 'dd-dir-changed', title: '目录中包含 Git 更改' } : null
          }
          const st = git.map[normPath(entry.path)]
          if (st === undefined) return null
          const xy = st.xy || ''
          if (xy === '??') return { label: 'U', className: 'dd-git-untracked', title: '未跟踪' }
          if (xy.includes('U') || xy === 'AA' || xy === 'DD') return { label: '!', className: 'dd-git-conflict', title: '冲突' }
          if (xy.includes('D')) return { label: 'D', className: 'dd-git-D', title: '已删除' }
          if (xy.includes('A')) return { label: 'A', className: 'dd-git-A', title: '已新增' }
          if (xy.includes('R') || xy.includes('C')) return { label: 'R', className: 'dd-git-R', title: '重命名或复制' }
          if (xy.includes('M') || xy.includes('T')) return { label: 'M', className: 'dd-git-M', title: '已修改' }
          return null
        }

        function renderLevel(path, depth) {
          const level = levels[path]
          if (level === undefined) {
            return [h('div', { key: `${path}:loading`, className: 'dd-empty dd-inline', style: { paddingLeft: `${12 + depth * 14}px` } }, '加载中…')]
          }
          if (level.loading && (!level.entries || level.entries.length === 0)) {
            return [h('div', { key: `${path}:loading`, className: 'dd-empty dd-inline', style: { paddingLeft: `${12 + depth * 14}px` } }, '加载中…')]
          }
          if (level.error) {
            return [h('div', { key: `${path}:error`, className: 'dd-error', style: { paddingLeft: `${12 + depth * 14}px` } }, level.error)]
          }
          const entries = (level.entries || []).filter((entry) => showHidden || !entry.hidden)
          if (entries.length === 0) {
            return [h('div', { key: `${path}:empty`, className: 'dd-empty dd-inline', style: { paddingLeft: `${12 + depth * 14}px` } }, '空目录')]
          }
          const rows = []
          for (const entry of entries) {
            const isOpen = entry.isDir === true && expanded[entry.path] === true
            const status = statusFor(entry)
            rows.push(h('div', {
              key: entry.path,
              className: 'dd-row' + (entry.hidden ? ' dd-hidden' : '') + (status !== null && entry.isDir ? ' dd-row-changed' : ''),
              style: { paddingLeft: `${8 + depth * 14}px` },
              title: entry.path,
              onClick: () => { if (entry.isDir) toggleDir(entry.path); else openFile(entry) },
              onContextMenu: (event) => openMenu(event, { isDir: entry.isDir, isRoot: false, path: entry.path, name: entry.name }),
              onDragOver: entry.isDir ? (event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy' } : undefined,
              onDrop: entry.isDir ? (event) => {
                event.preventDefault()
                event.stopPropagation()
                if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length > 0) {
                  void uploadFiles(event.dataTransfer.files, entry.path)
                }
              } : undefined,
            },
            h('span', { className: 'dd-chev' }, entry.isDir ? (isOpen ? '▾' : '▸') : ''),
            entry.isDir ? h(FolderEntryIcon, { size: 14 }) : h(FileEntryIcon, { name: entry.name, size: 14 }),
            h('span', { className: 'dd-name' }, entry.name),
            status !== null && !entry.isDir ? h('span', { className: `dd-badge ${status.className}`, title: status.title }, status.label) : null))
            if (isOpen) rows.push(...renderLevel(entry.path, depth + 1))
          }
          return rows
        }

        function renderSearchResults() {
          if (search.loading) return h('div', { className: 'dd-empty' }, '搜索中…')
          if (search.error) return h('div', { className: 'dd-error' }, search.error)
          const results = search.results || []
          if (results.length === 0) return h('div', { className: 'dd-empty' }, search.query ? `未找到匹配 “${search.query}” 的文件` : '')
          return h('div', null,
            h('div', { className: 'dd-result-count' }, `找到 ${results.length} 个文件${search.truncated ? '（结果已截断）' : ''}`),
            results.map((result) => h('div', {
              key: result.path,
              className: 'dd-row dd-result-row',
              title: result.path,
              onClick: () => openFile(result),
            }, h(FileEntryIcon, { name: result.name, size: 14 }), h('span', { className: 'dd-name' }, result.name),
            h('span', { className: 'dd-result-path' }, relativeToRoot(result.path, session ? session.root : '')))))
        }

        function menuItems(target) {
          const items = []
          if (target.isDir || target.isRoot) {
            items.push({ label: '新建文件', run: () => askNewFile(target.path) })
            items.push({ label: '新建文件夹', run: () => askNewFolder(target.path) })
            items.push({ label: '上传文件', run: () => pickFiles(target.path) })
            items.push({ label: '刷新', run: () => { void fetchLevel(target.path); void refreshGit() } })
            if (!target.isRoot) {
              items.push({ label: '重命名', run: () => askRename(target) })
              items.push({ label: '删除', danger: true, run: () => askDelete(target) })
            }
          } else {
            items.push({ label: '打开', run: () => openFile(target) })
            items.push({ label: '下载', run: () => triggerDownload(sessionId, target.path) })
            items.push({ label: '重命名', run: () => askRename(target) })
            items.push({ label: '删除', danger: true, run: () => askDelete(target) })
          }
          return items
        }

        if (session === null) {
          return h('div', { className: 'dd-root' },
            error !== '' ? h('div', { className: 'dd-error' }, error) : h('div', { className: 'dd-empty' }, '加载中…'))
        }

        return h('div', { className: 'dd-root' },
          h('div', { className: 'dd-header' },
            h('div', { className: 'dd-path', title: session.root }, session.root),
            h('button', { type: 'button', className: 'dd-btn', onClick: () => void refreshAll(), title: '刷新文件树' }, '刷新')),
          session.isRepo ? h('div', { className: 'dd-subheader' }, `Git 仓库：${session.repoRoot || session.root}`) : null,
          h('div', { className: 'dd-toolbar' },
            h('button', { type: 'button', className: 'dd-btn', onClick: () => askNewFile(session.root) }, '新建文件'),
            h('button', { type: 'button', className: 'dd-btn', onClick: () => askNewFolder(session.root) }, '新建文件夹'),
            h('button', { type: 'button', className: 'dd-btn', onClick: () => pickFiles(session.root) }, '上传'),
            h('label', { className: 'dd-check' },
              h('input', { type: 'checkbox', checked: showHidden, onChange: (event) => setShowHidden(event.target.checked) }),
              '隐藏文件'),
            h('input', {
              className: 'dd-search',
              placeholder: '搜索文件…',
              value: query,
              onChange: (event) => setQuery(event.target.value),
            })),
          error !== '' ? h('div', { className: 'dd-error' }, error) : null,
          h('div', {
            className: 'dd-tree',
            onContextMenu: (event) => openMenu(event, { isDir: true, isRoot: true, path: session.root, name: '.' }),
            onDragOver: (event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy' },
            onDrop: (event) => {
              event.preventDefault()
              if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length > 0) {
                void uploadFiles(event.dataTransfer.files, session.root)
              }
            },
          }, query.trim() !== '' ? renderSearchResults() : renderLevel(session.root, 0)),
          menu !== null ? h('div', { className: 'dd-menu', role: 'menu', style: { left: `${menu.x}px`, top: `${menu.y}px` } },
            menuItems(menu.target).map((item, index) => h('button', {
              key: index,
              type: 'button',
              className: 'dd-menu-item' + (item.danger ? ' dd-danger' : ''),
              onClick: (event) => {
                event.stopPropagation()
                setMenu(null)
                item.run()
              },
            }, item.label))) : null,
          prompt !== null ? h(PromptDialog, {
            title: prompt.title,
            initialValue: prompt.initialValue,
            placeholder: prompt.placeholder,
            confirmLabel: prompt.confirmLabel,
            onCancel: prompt.onCancel,
            onSubmit: prompt.onSubmit,
          }) : null,
          confirm !== null ? h(ConfirmDialog, {
            title: confirm.title,
            message: confirm.message,
            confirmLabel: confirm.confirmLabel,
            danger: confirm.danger,
            onCancel: confirm.onCancel,
            onConfirm: confirm.onConfirm,
          }) : null)
      }

      // ------------------------------------------------- editor tab
      function EditorTab(props) {
        const sessionId = props.sessionId
        const useTabInfo = props.useTabInfo
        const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
        const address = tabInfo && tabInfo.tab && tabInfo.tab.navigation ? tabInfo.tab.navigation.address : ''
        const parsed = parseFileAddress(address)
        const sid = parsed ? parsed.sessionId : sessionId
        const path = parsed ? parsed.path : ''
        const formatKind = formatKindOf(path)
        const previewable = formatKind !== 'text'
        const [loading, setLoading] = useState(true)
        const [loadError, setLoadError] = useState('')
        const [text, setText] = useState('')
        const [original, setOriginal] = useState('')
        const [meta, setMeta] = useState(null)
        const [saving, setSaving] = useState(false)
        const [saveError, setSaveError] = useState('')
        const [conflict, setConflict] = useState(false)
        const [confirmReload, setConfirmReload] = useState(false)
        const [mode, setMode] = useState(() => (formatKindOf(path) === 'text' ? 'edit' : 'view'))
        const pathImages = useMemo(() => ({ resolve: (value) => markdownImageUrl(value, path) }), [path])

        async function loadFile() {
          if (path === '') {
            setLoadError('无法解析文件地址')
            setLoading(false)
            return
          }
          setLoading(true)
          setLoadError('')
          setSaveError('')
          setConflict(false)
          try {
            const value = await callApi('fs.read', { sessionId: sid, path })
            setMeta(value)
            setText(value.text)
            setOriginal(value.text)
            setLoading(false)
          } catch (cause) {
            setLoadError(messageOf(cause))
            setLoading(false)
          }
        }

        useEffect(() => {
          setLoading(true)
          setLoadError('')
          setSaveError('')
          setConflict(false)
          setConfirmReload(false)
          setMode(formatKindOf(path) === 'text' ? 'edit' : 'view')
          void loadFile()
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [sid, path])

        async function save(force) {
          if (saving || path === '') return
          setSaving(true)
          setSaveError('')
          setConflict(false)
          try {
            const payload = { sessionId: sid, path, text }
            if (!force && meta !== null && typeof meta.mtimeMs === 'number') payload.baseMtimeMs = meta.mtimeMs
            const value = await callApi('fs.write', payload)
            setMeta((prev) => ({ ...(prev || {}), ...value }))
            setOriginal(text)
          } catch (cause) {
            setSaveError(messageOf(cause))
            if (cause && cause.code === 'conflict') setConflict(true)
          } finally {
            setSaving(false)
          }
        }

        function renderPreview() {
          if (formatKind === 'markdown') {
            return h('div', { className: 'dd-editor-preview dd-markdown-preview', 'data-preview': 'markdown' },
              PrimitiveMarkdownText
                ? h(PrimitiveMarkdownText, { text, labels: MARKDOWN_LABELS, pathImages })
                : h('pre', { className: 'dd-preview-json' }, text))
          }
          if (formatKind === 'html') {
            return h('div', { className: 'dd-editor-preview dd-html-preview', 'data-preview': 'html' },
              h('iframe', {
                className: 'dd-preview-iframe',
                title: path,
                sandbox: 'allow-scripts',
                srcDoc: text,
              }))
          }
          let pretty = text
          let note = ''
          try {
            pretty = JSON.stringify(JSON.parse(text), null, 2)
          } catch {
            note = 'JSON 解析失败，显示原始文本'
          }
          return h('div', { className: 'dd-editor-preview', 'data-preview': 'json' },
            note !== '' ? h('div', { className: 'dd-error' }, note) : null,
            h('pre', { className: 'dd-preview-json' }, pretty))
        }

        const dirty = text !== original
        const editable = meta !== null && meta.binary !== true && meta.truncated !== true

        return h('div', { className: 'dd-root dd-editor-root' },
          h('div', { className: 'dd-header' },
            h('div', { className: 'dd-path', title: path }, path || '文件'),
            previewable ? h('span', { className: 'dd-mode-switch' },
              h('button', {
                type: 'button',
                className: 'dd-btn' + (mode === 'view' ? ' dd-btn-active' : ''),
                onClick: () => setMode('view'),
              }, '预览'),
              h('button', {
                type: 'button',
                className: 'dd-btn' + (mode === 'edit' ? ' dd-btn-active' : ''),
                onClick: () => setMode('edit'),
              }, '编辑')) : null,
            h('button', {
              type: 'button',
              className: 'dd-btn dd-btn-primary',
              disabled: !editable || !dirty || saving,
              onClick: () => void save(false),
              title: '保存（Ctrl/Cmd+S）',
            }, saving ? '保存中…' : '保存'),
            h('button', {
              type: 'button',
              className: 'dd-btn',
              onClick: () => { if (dirty) setConfirmReload(true); else void loadFile() },
            }, '刷新'),
            h('button', { type: 'button', className: 'dd-btn', onClick: () => triggerDownload(sid, path) }, '下载')),
          loadError !== '' ? h('div', { className: 'dd-error' }, loadError) : null,
          loading ? h('div', { className: 'dd-empty' }, '加载中…') : null,
          !loading && meta !== null && !editable ? h('div', { className: 'dd-empty' },
            meta.binary === true ? '二进制文件，无法在文本编辑器中打开。' : '文件过大（超过 2 MiB），请下载后查看。') : null,
          !loading && editable && previewable && mode === 'view' ? renderPreview() : null,
          !loading && editable && (!previewable || mode === 'edit') ? h('textarea', {
            className: 'dd-editor-text',
            value: text,
            spellCheck: false,
            wrap: 'off',
            disabled: saving,
            onChange: (event) => setText(event.target.value),
            onKeyDown: (event) => {
              if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
                event.preventDefault()
                void save(false)
              }
            },
          }) : null,
          !loading && editable ? h('div', { className: 'dd-editor-status' }, dirty ? '已修改，未保存' : '已保存') : null,
          saveError !== '' ? h('div', { className: 'dd-error' },
            saveError,
            conflict ? h('button', {
              type: 'button',
              className: 'dd-btn dd-btn-danger',
              style: { marginLeft: '8px' },
              onClick: () => void save(true),
            }, '强制覆盖') : null) : null,
          confirmReload ? h(ConfirmDialog, {
            title: '重新加载',
            message: '当前修改尚未保存，重新加载将丢弃这些修改。',
            confirmLabel: '丢弃并重新加载',
            danger: true,
            onCancel: () => setConfirmReload(false),
            onConfirm: () => { setConfirmReload(false); void loadFile() },
          }) : null)
      }

      // ------------------------------------------------- git graph layout
      // The commit graph lane layout below is adapted from dsh-better-sidebar
      // (src/client/changes/graph-layout.ts, MIT, Copyright (c) 2026 dsh-external).
      const GRAPH_PALETTE = ['#4f9cf9', '#e5a84b', '#56b6c2', '#c678dd', '#98c379', '#e06c75', '#d19a66', '#61afef']
      const CORNER_RADIUS = 4
      const STROKE_INSET = 0.75

      function edgePath(segment, laneX, rowHeight) {
        const x1 = laneX(segment.fromLane)
        const x2 = laneX(segment.toLane)
        const y1 = segment.fromY * rowHeight
        const y2 = segment.toY * rowHeight
        if (x1 === x2 || y1 === y2) return `M ${x1} ${y1} L ${x2} ${y2}`
        const dx = Math.sign(x2 - x1)
        const dy = Math.sign(y2 - y1)
        const r = Math.min(CORNER_RADIUS, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2)
        if (segment.join || segment.toY === 0.5) {
          const yb = y2 - STROKE_INSET
          const rj = Math.min(r, Math.abs(yb - y1) / 2)
          return `M ${x1} ${y1} L ${x1} ${yb - dy * rj} Q ${x1} ${yb} ${x1 + dx * rj} ${yb} L ${x2} ${yb}`
        }
        if (segment.fromY === 0.5) {
          return `M ${x1} ${y1} L ${x2 - dx * r} ${y1} Q ${x2} ${y1} ${x2} ${y1 + dy * r} L ${x2} ${y2}`
        }
        const ym = (y1 + y2) / 2
        return `M ${x1} ${y1} L ${x1} ${ym - dy * r} Q ${x1} ${ym} ${x1 + dx * r} ${ym} L ${x2 - dx * r} ${ym} Q ${x2} ${ym} ${x2} ${ym + dy * r} L ${x2} ${y2}`
      }

      function layoutGraph(nodes) {
        const lanes = []
        const targets = new Map()
        const rows = []
        let nextColor = 0
        for (const node of nodes) {
          let freeCursor = 0
          const freeLane = (exclude) => {
            while (lanes[freeCursor] !== undefined || freeCursor === exclude) freeCursor += 1
            return freeCursor++
          }
          const incoming = targets.get(node.hashFull)
          const lane = incoming ? incoming.lane : freeLane(-1)
          const colorIndex = incoming ? incoming.colorIndex : nextColor++
          const segments = []
          let laneCount = Math.max(lanes.length, lane + 1)
          for (const reservation of lanes) {
            if (reservation === undefined) continue
            segments.push({
              fromLane: reservation.lane,
              toLane: reservation.lane,
              fromY: 0,
              toY: reservation === incoming ? 0.5 : 1,
              colorIndex: reservation.colorIndex,
              join: false,
            })
          }
          if (incoming) {
            targets.delete(node.hashFull)
            lanes[lane] = undefined
          }
          const parents = new Set(node.parents || [])
          let firstParent = true
          for (const hash of parents) {
            let reservation = targets.get(hash)
            const opening = reservation === undefined
            if (reservation === undefined) {
              const parentLane = firstParent ? lane : freeLane(lane)
              reservation = {
                hash,
                lane: parentLane,
                colorIndex: firstParent ? colorIndex : nextColor++,
              }
              lanes[parentLane] = reservation
              targets.set(hash, reservation)
            }
            segments.push({
              fromLane: lane,
              toLane: reservation.lane,
              fromY: 0.5,
              toY: 1,
              colorIndex: opening ? reservation.colorIndex : colorIndex,
              join: !opening,
            })
            laneCount = Math.max(laneCount, reservation.lane + 1)
            firstParent = false
          }
          rows.push({ hashFull: node.hashFull, lane, colorIndex, laneCount, segments })
          while (lanes.length > 0 && lanes[lanes.length - 1] === undefined) lanes.pop()
        }
        return rows
      }

      function GraphCell({ row }) {
        const height = 32
        const spacing = 12
        const laneX = (lane) => 8 + lane * spacing
        const width = Math.max(spacing, row.laneCount * spacing + 10)
        const color = GRAPH_PALETTE[row.colorIndex % GRAPH_PALETTE.length]
        return h('svg', { className: 'dd-graph', width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': true },
          row.segments.map((segment, index) => h('path', {
            key: index,
            d: edgePath(segment, laneX, height),
            fill: 'none',
            stroke: GRAPH_PALETTE[segment.colorIndex % GRAPH_PALETTE.length],
            strokeWidth: 1.5,
            strokeLinecap: 'round',
          })),
          h('circle', { cx: laneX(row.lane), cy: height / 2, r: 3, fill: color, stroke: 'var(--dsw-alias-bg-base, #1a1a1a)', strokeWidth: 1 }))
      }

      // ------------------------------------------------- git tab
      function statusClassFor(xy, groupId) {
        if (groupId === 'untracked') return 'dd-git-untracked'
        const text = String(xy || '')
        if (text.includes('U') || text === 'AA' || text === 'DD') return 'dd-git-conflict'
        const char = groupId === 'staged' ? text[0] : text[1]
        if (char === 'A') return 'dd-git-A'
        if (char === 'D') return 'dd-git-D'
        if (char === 'R' || char === 'C') return 'dd-git-R'
        if (char === 'M' || char === 'T') return 'dd-git-M'
        return ''
      }

      function statusLabelFor(xy, groupId) {
        if (groupId === 'untracked') return 'U'
        const text = String(xy || '')
        if (text.includes('U') || text === 'AA' || text === 'DD') return '!'
        const char = groupId === 'staged' ? text[0] : text[1]
        if (char === undefined || char === ' ') return '•'
        return char
      }

      function GitTab(props) {
        const sessionId = props.sessionId
        const useTabInfo = props.useTabInfo
        const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
        const actions = tabInfo && tabInfo.tab ? tabInfo.tab.actions : null
        const sidRef = useRef(sessionId)
        sidRef.current = sessionId

        const [status, setStatus] = useState(null)
        const [entries, setEntries] = useState([])
        const [repositories, setRepositories] = useState([])
        const [repo, setRepo] = useState(null)
        const [loading, setLoading] = useState(true)
        const [error, setError] = useState('')
        const [actionError, setActionError] = useState('')
        const [message, setMessage] = useState('')
        const [committing, setCommitting] = useState(false)
        const [view, setView] = useState('changes')
        const [selected, setSelected] = useState(null)
        const [diff, setDiff] = useState({ loading: false, text: '', error: '', title: '', info: '' })
        const [confirm, setConfirm] = useState(null)

        async function loadStatus(repoArg, useCurrentRepo = true) {
          const sid = sessionId
          const targetRepo = repoArg !== undefined ? repoArg : (useCurrentRepo ? repo : null)
          setLoading(true)
          setError('')
          try {
            const request = { sessionId: sid }
            if (targetRepo) request.repo = targetRepo
            const st = await callApi('git.status', request)
            if (sidRef.current !== sid) return
            setRepositories(Array.isArray(st.repositories) ? st.repositories : [])
            setStatus(st)
            if (st.isRepo) {
              const currentRepo = st.root || targetRepo || null
              setRepo(currentRepo)
              const logRequest = { sessionId: sid, count: 60, skip: 0 }
              if (currentRepo) logRequest.repo = currentRepo
              const logRes = await callApi('git.log', logRequest)
              if (sidRef.current !== sid) return
              setEntries(logRes.entries || [])
            } else {
              setRepo(null)
              setEntries([])
              if (Array.isArray(st.repositories) && st.repositories.length > 0) {
                const first = st.repositories[0].root
                setRepo(first)
                await loadStatus(first)
              }
            }
          } catch (cause) {
            if (sidRef.current === sid) setError(messageOf(cause))
          } finally {
            if (sidRef.current === sid) setLoading(false)
          }
        }

        useEffect(() => {
          setStatus(null)
          setEntries([])
          setRepositories([])
          setRepo(null)
          setSelected(null)
          setDiff({ loading: false, text: '', error: '', title: '', info: '' })
          setMessage('')
          setActionError('')
          setError('')
          setConfirm(null)
          void loadStatus(undefined, false)
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [sessionId])

        async function runGit(method, payload, okMessage) {
          setActionError('')
          try {
            const request = { sessionId, ...(payload || {}) }
            if (repo) request.repo = repo
            await callApi(method, request)
            if (okMessage) toast(okMessage, 'info')
            await loadStatus()
          } catch (cause) {
            setActionError(messageOf(cause))
          }
        }

        async function commit() {
          if (committing || message.trim() === '') return
          setCommitting(true)
          setActionError('')
          try {
            await callApi('git.commit', { sessionId, ...(repo ? { repo } : {}), message })
            setMessage('')
            toast('提交成功', 'info')
            await loadStatus()
          } catch (cause) {
            setActionError(messageOf(cause))
          } finally {
            setCommitting(false)
          }
        }

        async function showDiff(entry, staged, groupId) {
          const key = `${groupId}:${entry.path}`
          setSelected(key)
          if (groupId === 'untracked') {
            setDiff({ loading: false, text: '', error: '', title: entry.path, info: '未跟踪文件：暂存后才能查看差异。' })
            return
          }
          setDiff({ loading: true, text: '', error: '', title: entry.path, info: '' })
          try {
            const result = await callApi('git.diff', { sessionId, ...(repo ? { repo } : {}), path: entry.path, staged })
            setDiff({ loading: false, text: result.diff || '', error: '', title: entry.path, info: (result.diff || '') === '' ? '没有差异' : '' })
          } catch (cause) {
            setDiff({ loading: false, text: '', error: messageOf(cause), title: entry.path, info: '' })
          }
        }

        async function showCommit(entry) {
          const key = `commit:${entry.hashFull}`
          setSelected(key)
          setDiff({ loading: true, text: '', error: '', title: entry.subject, info: '' })
          try {
            const result = await callApi('git.commit-diff', { sessionId, ...(repo ? { repo } : {}), hash: entry.hashFull })
            setDiff({ loading: false, text: result.diff || '', error: '', title: entry.subject, info: (result.diff || '') === '' ? '该提交没有文件差异' : '' })
          } catch (cause) {
            setDiff({ loading: false, text: '', error: messageOf(cause), title: entry.subject, info: '' })
          }
        }

        function askDiscard(entry) {
          setConfirm({
            title: '丢弃更改',
            message: `确定丢弃 “${entry.path}” 的未提交修改吗？此操作无法撤销。`,
            confirmLabel: '丢弃',
            danger: true,
            onCancel: () => setConfirm(null),
            onConfirm: () => {
              setConfirm(null)
              void runGit('git.discard', { path: entry.path }, '已丢弃更改')
            },
          })
        }

        function switchRepo(value) {
          setRepo(value)
          setSelected(null)
          setDiff({ loading: false, text: '', error: '', title: '', info: '' })
          void loadStatus(value)
        }

        function openChangedFile(entry) {
          if (actions === null || status === null || !status.root) return
          try {
            const address = fileAddress(sessionId, joinAbs(status.root, entry.path))
            actions.openResource(address)
          } catch (cause) {
            setActionError(messageOf(cause))
          }
        }

        const groups = useMemo(() => {
          const staged = []
          const unstaged = []
          const untracked = []
          const conflicts = []
          for (const entry of status && status.isRepo ? status.entries || [] : []) {
            const xy = entry.xy || ''
            const conflict = entry.unmerged === true || xy.includes('U') || xy === 'AA' || xy === 'DD'
            if (conflict) { conflicts.push(entry); continue }
            if (xy === '??') { untracked.push(entry); continue }
            if (xy[0] && xy[0] !== ' ' && xy[0] !== '?') staged.push(entry)
            if (xy[1] && xy[1] !== ' ') unstaged.push(entry)
          }
          return [
            { id: 'conflicts', title: '冲突', entries: conflicts, staged: false },
            { id: 'staged', title: '已暂存', entries: staged, staged: true },
            { id: 'unstaged', title: '更改', entries: unstaged, staged: false },
            { id: 'untracked', title: '未跟踪', entries: untracked, staged: false },
          ].filter((group) => group.entries.length > 0)
        }, [status])

        const stagedCount = useMemo(() => {
          const group = groups.find((candidate) => candidate.id === 'staged')
          return group ? group.entries.length : 0
        }, [groups])

        const graphRows = useMemo(
          () => layoutGraph(entries.map((entry) => ({ hashFull: entry.hashFull, parents: entry.parents || [] }))),
          [entries])

        function renderChangeRow(group, entry) {
          const key = `${group.id}:${entry.path}`
          const xy = entry.xy || ''
          const counts = group.id === 'staged' ? entry.staged : (entry.unstaged || entry.staged)
          const discardable = group.id === 'unstaged' && !xy.includes('?') && !xy.includes('U') && xy !== 'AA' && xy !== 'DD'
          const label = statusLabelFor(xy, group.id)
          const cls = statusClassFor(xy, group.id)
          return h('div', {
            key,
            className: 'dd-change-row' + (selected === key ? ' dd-change-selected' : ''),
            title: entry.path,
            onClick: () => void showDiff(entry, group.id === 'staged', group.id),
          },
          h('span', { className: `dd-change-status ${cls}` }, label),
          h('span', { className: 'dd-change-path' }, entry.path),
          counts !== undefined ? h('span', { className: 'dd-counts' },
            counts.binary === true ? 'bin' : `${counts.additions > 0 ? `+${counts.additions}` : ''}${counts.deletions > 0 ? ` −${counts.deletions}` : ''}`) : null,
          h('span', { className: 'dd-change-actions' },
            h('button', {
              type: 'button',
              className: 'dd-mini',
              title: isTextPath(entry.path) ? '打开文件' : '打开预览',
              onClick: (event) => { event.stopPropagation(); openChangedFile(entry) },
            }, '↗'),
            group.id === 'staged'
              ? h('button', {
                type: 'button',
                className: 'dd-mini',
                title: '取消暂存',
                onClick: (event) => { event.stopPropagation(); void runGit('git.unstage', { path: entry.path }) },
              }, '−')
              : h('button', {
                type: 'button',
                className: 'dd-mini',
                title: '暂存',
                onClick: (event) => { event.stopPropagation(); void runGit('git.stage', { path: entry.path }) },
              }, '+'),
            discardable ? h('button', {
              type: 'button',
              className: 'dd-mini dd-mini-danger',
              title: '丢弃更改',
              onClick: (event) => { event.stopPropagation(); askDiscard(entry) },
            }, '↩') : null))
        }

        function renderDiffPanel() {
          return h('div', { className: 'dd-diff-panel' },
            h('div', { className: 'dd-diff-head' },
              h('span', { className: 'dd-diff-title', title: diff.title }, diff.title || '差异'),
              h('button', {
                type: 'button',
                className: 'dd-link',
                onClick: () => { setSelected(null); setDiff({ loading: false, text: '', error: '', title: '', info: '' }) },
              }, '关闭')),
            diff.loading
              ? h('div', { className: 'dd-empty' }, '加载差异…')
              : diff.error !== ''
                ? h('div', { className: 'dd-error' }, diff.error)
                : diff.info !== ''
                  ? h('div', { className: 'dd-empty' }, diff.info)
                  : h(DiffView, { diff: diff.text }))
        }

        function renderHistory() {
          if (entries.length === 0) return h('div', { className: 'dd-empty' }, '暂无提交记录')
          return h('div', { className: 'dd-history' }, entries.map((entry, index) => {
            const row = graphRows[index]
            const key = `commit:${entry.hashFull}`
            const refs = entry.refNames && entry.refNames.length > 0 ? ` · ${entry.refNames.join(', ')}` : ''
            return h('div', {
              key,
              className: 'dd-graph-row' + (selected === key ? ' dd-change-selected' : ''),
              title: entry.subject,
              onClick: () => void showCommit(entry),
            },
            row ? h(GraphCell, { row }) : null,
            h('div', { className: 'dd-graph-main' },
              h('div', { className: 'dd-graph-subject' }, entry.subject),
              h('div', { className: 'dd-graph-meta' }, `${entry.author} · ${entry.date}${refs}`)))
          }))
        }

        function renderChanges() {
          if (groups.length === 0) {
            return h('div', { className: 'dd-git-scroll' },
              h('div', { className: 'dd-empty' }, '工作区干净，没有待提交的更改。'))
          }
          return h('div', { className: 'dd-git-scroll' },
            groups.map((group) => h('div', { key: group.id, className: 'dd-group' },
              h('div', { className: 'dd-group-head' },
                h('span', { className: 'dd-group-title' }, `${group.title}（${group.entries.length}）`),
                group.id === 'staged' ? h('button', {
                  type: 'button',
                  className: 'dd-link',
                  onClick: () => void runGit('git.unstage', {}, '已取消全部暂存'),
                }, '全部取消暂存') : null,
                group.id === 'unstaged' || group.id === 'untracked' ? h('button', {
                  type: 'button',
                  className: 'dd-link',
                  onClick: () => void runGit('git.stage', {}, '已暂存全部更改'),
                }, '全部暂存') : null),
              group.entries.map((entry) => renderChangeRow(group, entry)))),
            h('div', { className: 'dd-commit' },
              h('textarea', {
                className: 'dd-commit-input',
                placeholder: '提交信息（Ctrl+Enter 提交）',
                rows: 3,
                value: message,
                onChange: (event) => setMessage(event.target.value),
                onKeyDown: (event) => {
                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                    event.preventDefault()
                    void commit()
                  }
                },
              }),
              h('div', { className: 'dd-commit-actions' },
                h('span', { className: 'dd-hint' }, stagedCount > 0 ? `已暂存 ${stagedCount} 个文件` : '先暂存要提交的更改'),
                h('button', {
                  type: 'button',
                  className: 'dd-btn dd-btn-primary',
                  disabled: committing || message.trim() === '' || stagedCount === 0,
                  onClick: () => void commit(),
                }, committing ? '提交中…' : '提交'))))
        }

        if (loading && status === null) {
          return h('div', { className: 'dd-root dd-git-root' }, h('div', { className: 'dd-empty' }, '加载 Git 状态…'))
        }
        if (error !== '' && status === null) {
          return h('div', { className: 'dd-root dd-git-root' },
            h('div', { className: 'dd-error' }, error),
            h('div', { className: 'dd-empty' }, h('button', { type: 'button', className: 'dd-btn', onClick: () => void loadStatus() }, '重试')))
        }
        if (status !== null && status.isRepo !== true) {
          return h('div', { className: 'dd-root dd-git-root' },
            h('div', { className: 'dd-header' },
              h('div', { className: 'dd-path' }, 'Git'),
              h('button', { type: 'button', className: 'dd-btn', onClick: () => void loadStatus(), title: '刷新' }, '刷新')),
            h('div', { className: 'dd-git-empty' },
              h('div', { className: 'dd-empty', style: { padding: '0' } }, '当前工作区还不是 Git 仓库。'),
              h('button', {
                type: 'button',
                className: 'dd-btn dd-btn-primary',
                onClick: () => void runGit('git.init', {}, '已初始化 Git 仓库'),
              }, '初始化 Git 仓库')),
            actionError !== '' ? h('div', { className: 'dd-error' }, actionError) : null)
        }

        const branchLabel = status && status.isRepo
          ? (status.branch ? `⎇ ${status.branch}` : (status.detached ? '⎇ (detached)' : '⎇ (no branch)'))
          : 'Git'
        return h('div', { className: 'dd-root dd-git-root' },
          h('div', { className: 'dd-header' },
            repositories.length > 1 ? h('select', {
              className: 'dd-select',
              value: repo || '',
              title: '切换 Git 仓库',
              onChange: (event) => switchRepo(event.target.value),
            }, repositories.map((entry) => h('option', { key: entry.root, value: entry.root }, entry.name || entry.root))) : null,
            h('div', { className: 'dd-path', title: status && status.root ? status.root : '' }, branchLabel),
            status && status.isRepo && typeof status.ahead === 'number'
              ? h('span', { className: 'dd-aheadbehind' }, `↑${status.ahead} ↓${status.behind}`) : null,
            h('button', {
              type: 'button',
              className: 'dd-btn' + (view === 'changes' ? ' dd-btn-active' : ''),
              onClick: () => setView('changes'),
            }, '更改'),
            h('button', {
              type: 'button',
              className: 'dd-btn' + (view === 'history' ? ' dd-btn-active' : ''),
              onClick: () => setView('history'),
            }, '历史'),
            h('button', { type: 'button', className: 'dd-btn', onClick: () => void loadStatus(), title: '刷新' }, '刷新')),
          actionError !== '' ? h('div', { className: 'dd-error' }, actionError) : null,
          view === 'changes' ? renderChanges() : h('div', { className: 'dd-git-scroll' }, renderHistory()),
          selected !== null ? renderDiffPanel() : null,
          confirm !== null ? h(ConfirmDialog, {
            title: confirm.title,
            message: confirm.message,
            confirmLabel: confirm.confirmLabel,
            danger: confirm.danger,
            onCancel: confirm.onCancel,
            onConfirm: confirm.onConfirm,
          }) : null)
      }

      // -------------------------------------------------------- settings console
      function SettingsConsole(props) {
        const state = useSettings()
        const [phase, setPhase] = useState('idle')
        const [error, setError] = useState('')

        if (props && props.view === 'summary') {
          return h('span', null, '直链下载 · 工作区文件 · Git · 侧边栏管理')
        }

        const rows = [
          {
            key: 'directDownload',
            title: '直链下载',
            description: '在文件「⋯」菜单里添加「直链下载」：通过受登录保护的流式 HTTP 路由下载原文件，没有 32 MiB 上限，支持断点续传。',
          },
          {
            key: 'sidebarFiles',
            title: '工作区文件',
            description: '在右侧栏的引导页里添加「工作区文件」标签：文件树、搜索、上传、下载、新建/重命名/删除、文本编辑保存，并显示 Git 状态标记。',
          },
          {
            key: 'sidebarGit',
            title: 'Git',
            description: '在右侧栏的引导页里添加「Git」标签：查看更改、暂存/取消暂存、丢弃、提交、提交历史与差异。',
          },
          {
            key: 'sidebarManager',
            title: '侧边栏管理',
            description: '把右侧栏的启动页换成可管理的版本：点页面上的「管理」可以显示/隐藏各插件的侧边栏入口；关闭后恢复 DSH 原生启动页。',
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
              '侧边栏的「工作区文件」和「Git」标签在右侧栏的引导页中打开。')),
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

        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-dsh-direct-download', '')
          style.textContent = SIDEBAR_CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'dsh-direct-download: styles')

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

        // Right sidebar: Files, Git and the editable file viewer (the latter
        // stays registered because the Git tab can open text files too).
        ctx.inject(['sidebarRightTabs', 'slots', 'sidebarRight'], (scope) => {
          const tabs = scope.sidebarRightTabs
          const slots = scope.slots
          const right = scope.sidebarRight
          if (!tabs || typeof tabs.register !== 'function' || !slots
            || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
          const registrations = { files: null, git: null, editor: null, guide: null }
          const kinds = { files: FILES_KIND, git: GIT_KIND }
          const closeTabsOfKind = (kind) => {
            try {
              if (!right || !right.openTabs || typeof right.openTabs.getSnapshot !== 'function') return
              const onScreen = right.mounted && typeof right.mounted.getSnapshot === 'function'
                ? right.mounted.getSnapshot()
                : undefined
              for (const tab of right.openTabs.getSnapshot() || []) {
                if (tab.kind !== kind) continue
                try {
                  if (typeof right.closeIn === 'function') {
                    right.closeIn(tab.sessionId, tab.tabId)
                  } else if (onScreen !== undefined && tab.sessionId === onScreen && typeof right.close === 'function') {
                    right.close(tab.tabId)
                  }
                } catch { /* tab already gone */ }
              }
            } catch { /* best-effort cleanup */ }
          }
          const startTab = (key, definition, Body, Title) => {
            if (registrations[key] !== null) return
            const tabDispose = scope.effect(() => tabs.register(definition), `dsh-direct-download: tab ${definition.id}`)
            const bodyDispose = scope.effect(() => slots.inject('sidebar.right.pane.tab', () => slots.register({
              name: 'sidebar.right.pane.tab',
              key: definition.id,
            }, Body)), `dsh-direct-download: tab body ${definition.id}`)
            const titleDispose = Title === undefined
              ? null
              : scope.effect(() => slots.inject('sidebar.right.pane.tab.title', () => slots.register({
                name: 'sidebar.right.pane.tab.title',
                key: definition.id,
              }, Title)), `dsh-direct-download: tab title ${definition.id}`)
            registrations[key] = () => {
              registrations[key] = null
              try { titleDispose?.() } catch { /* already disposed */ }
              try { bodyDispose() } catch { /* already disposed */ }
              try { tabDispose() } catch { /* already disposed */ }
            }
          }
          const stopTab = (key) => {
            if (kinds[key] !== undefined) closeTabsOfKind(kinds[key])
            const dispose = registrations[key]
            if (typeof dispose === 'function') dispose()
          }
          const startGuide = () => {
            if (registrations.guide !== null) return
            const dispose = scope.effect(() => slots.inject('sidebar.right.tab.guide', () => slots.register({
              name: 'sidebar.right.tab.guide',
              select: () => ({}),
              inject: (sessionId) => ({ sessionId, sidebarTabs: tabs }),
            }, GuidePage)), 'dsh-direct-download: sidebar guide manager')
            registrations.guide = () => {
              registrations.guide = null
              try { dispose() } catch { /* already disposed */ }
            }
          }
          const stopGuide = () => {
            const dispose = registrations.guide
            if (typeof dispose === 'function') dispose()
          }
          const filesDefinition = {
            id: FILES_TAB_ID,
            kind: FILES_KIND,
            keepMounted: true,
            title: () => '工作区文件',
            guide: [{
              id: 'files',
              order: 20,
              title: () => '工作区文件',
              description: () => '浏览、搜索、上传并编辑工作区文件',
              icon: FilesGuideIcon,
            }],
          }
          const gitDefinition = {
            id: GIT_TAB_ID,
            kind: GIT_KIND,
            keepMounted: true,
            title: () => 'Git',
            guide: [{
              id: 'git',
              order: 30,
              title: () => 'Git',
              description: () => '查看更改、暂存、提交与历史',
              icon: GitGuideIcon,
            }],
          }
          const editorDefinition = {
            id: EDITOR_TAB_ID,
            kind: EDITOR_KIND,
            patterns: ['dsh-resource://file/**'],
            priority: 'extension',
            canOpen: (address) => {
              const parsed = parseFileAddress(address)
              return parsed !== undefined && isTextPath(parsed.path)
            },
            title: (address) => fileAddressTitle(address),
          }
          const reconcile = () => {
            if (settings.sidebarFiles) startTab('files', filesDefinition, FilesTab, FilesTabTitle)
            else stopTab('files')
            if (settings.sidebarGit) startTab('git', gitDefinition, GitTab, GitTabTitle)
            else stopTab('git')
            startTab('editor', editorDefinition, EditorTab, EditorTabTitle)
            if (settings.sidebarManager !== false) startGuide()
            else stopGuide()
          }
          scope.effect(() => {
            settingsListeners.add(reconcile)
            reconcile()
            return () => {
              settingsListeners.delete(reconcile)
              stopTab('files')
              stopTab('git')
              stopTab('editor')
              stopGuide()
            }
          }, 'dsh-direct-download: sidebar tab switches')
          void ensureSettings()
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

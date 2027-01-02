/**
 * dsh-toolbox — client half.
 *
 * Features:
 *  1. 「直链下载」 — a file context-menu entry that streams the original file
 *     through the authenticated same-origin /api/direct-download route.
 *  2. 「工作区文件管理」 — a right-sidebar tab with a lazy file tree, Git status
 *     decorations, search, upload, rename/delete and an editable text file tab.
 *  3. 「Git」 — a right-sidebar tab with source-control changes (stage, unstage,
 *     discard, commit), a commit graph and commit diffs.
 *
 * A plugin manager page entry renders the feature console.
 */
(function () {
  if (!window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== 'function') {
    console.warn('[dsh-toolbox] client module loader is not available')
    return
  }
  window.__ModuleLoader__.load({
    id: 'dsh-toolbox',
    factory: (require) => {
      const module = { exports: {} }
      const exports = module.exports
      const React = require('react')
      const h = React.createElement
      const { useState, useEffect, useLayoutEffect, useMemo, useRef } = React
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
      const primitiveLanguageForPath = primitives && typeof primitives.languageForPath === 'function'
        ? primitives.languageForPath
        : null
      const primitiveCodeExtensions = (() => {
        try {
          const list = primitives && primitives.CODE_HIGHLIGHT_EXTENSIONS
          return Array.isArray(list) ? new Set(list.map((ext) => String(ext).toLowerCase())) : null
        } catch {
          return null
        }
      })()
      const useCodeHighlighterSafe = primitives && typeof primitives.useCodeHighlighter === 'function'
        ? primitives.useCodeHighlighter
        : () => () => undefined
      const HIGHLIGHT_MAX_CHARS = 200000
      const SYNC_HIGHLIGHT_MAX_CHARS = 30000
      const ASYNC_HIGHLIGHT_DELAY_MS = 80
      const CODE_LINE_HEIGHT = 18.6
      const CODE_VIRTUAL_LINES = 160
      const CODE_VIRTUAL_OVERSCAN = 4

      const DOWNLOAD_ROUTE = 'api/direct-download'
      const SETTINGS_ROUTE = 'api/dsh-direct-download/settings'
      const SIDEBAR_API_ROUTE = 'api/dsh-direct-download/api'
      const UPLOAD_ROUTE = 'api/dsh-direct-download/upload'
      const DEFAULT_SETTINGS = {
        directDownload: true,
        sidebarFiles: true,
        extendedPreview: true,
        sidebarGit: true,
        sidebarManager: true,
        hiddenSidebarEntries: [],
        sidebarEntryOrder: [],
        effortSlider: true,
      }

      const FILES_TAB_ID = 'dsh-toolbox.files'
      const FILES_KIND = 'dd-files'
      const GIT_TAB_ID = 'dsh-toolbox.git'
      const GIT_KIND = 'dd-git'
      const EDITOR_TAB_ID = 'dsh-toolbox.editor'
      const EDITOR_KIND = 'dd-editor'

      const TEXT_EXTENSIONS = new Set([
        'txt', 'md', 'markdown', 'json', 'jsonl', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
        'css', 'scss', 'less', 'html', 'htm', 'xml', 'yml', 'yaml', 'toml', 'ini', 'conf',
        'sh', 'bash', 'zsh', 'ps1', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp',
        'hpp', 'cs', 'php', 'sql', 'graphql', 'gql', 'vue', 'svelte', 'env', 'gitignore',
        'dockerfile', 'makefile', 'csv', 'tsv', 'log', 'lock', 'properties', 'gradle', 'bat',
      ])
      const TEXT_NAMES = new Set(['dockerfile', 'makefile', 'license', 'readme', 'gitignore', 'env'])
      const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv'])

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
        const ext = lower.slice(dot + 1)
        if (TEXT_EXTENSIONS.has(ext)) return true
        return ext !== 'svg' && primitiveCodeExtensions !== null && primitiveCodeExtensions.has(ext)
      }

      function codeLanguageForPath(path) {
        if (primitiveLanguageForPath !== null) {
          try {
            const language = primitiveLanguageForPath(path)
            if (typeof language === 'string' && language !== '') return language
          } catch { /* fall through */ }
        }
        const name = normPath(path).split('/').pop() || ''
        const lower = name.toLowerCase()
        if (lower === 'dockerfile') return 'dockerfile'
        if (lower === 'makefile') return 'make'
        return undefined
      }

      function isVideoPath(path) {
        const name = normPath(path).split('/').pop() || ''
        const dot = name.toLowerCase().lastIndexOf('.')
        return dot >= 0 && VIDEO_EXTENSIONS.has(name.toLowerCase().slice(dot + 1))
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

      function escapeHtmlText(value) {
        return String(value)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
      }

      function highlightStyleToCss(style) {
        if (style === null || typeof style !== 'object') return ''
        const parts = []
        for (const [key, raw] of Object.entries(style)) {
          if (raw === null || raw === undefined || raw === '') continue
          const prop = key.startsWith('--') ? key : key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)
          if (!/^[a-zA-Z-]+$/.test(prop) && !/^--[a-zA-Z0-9-]+$/.test(prop)) continue
          const value = String(raw).replace(/[;{}<>"]/g, '').trim()
          if (value !== '') parts.push(`${prop}:${value}`)
        }
        return parts.join(';')
      }

      function highlightSpansToHtml(spans, ensureTrailingNewline = false, forceBlocks = false) {
        if (forceBlocks || spans.length > 80) {
          let html = ''
          let lastLineEmpty = true
          for (let lineIndex = 0; lineIndex < spans.length; lineIndex += 1) {
            const line = spans[lineIndex]
            let lineHtml = ''
            let lineHasText = false
            if (Array.isArray(line)) {
              for (let spanIndex = 0; spanIndex < line.length; spanIndex += 1) {
                const span = line[spanIndex]
                if (span === null || typeof span !== 'object') continue
                const text = typeof span.text === 'string' ? span.text : ''
                if (text === '') continue
                lineHasText = true
                const css = highlightStyleToCss(span.style)
                lineHtml += css === ''
                  ? escapeHtmlText(text)
                  : `<span style="${escapeHtmlText(css)}">${escapeHtmlText(text)}</span>`
              }
            }
            html += `<div class="dd-hl-line">${lineHtml}</div>`
            lastLineEmpty = !lineHasText
          }
          if (ensureTrailingNewline && !lastLineEmpty) {
            html += '<div class="dd-hl-line"></div>'
          }
          return html
        }
        let html = ''
        let lastChar = ''
        for (let lineIndex = 0; lineIndex < spans.length; lineIndex += 1) {
          const line = spans[lineIndex]
          if (Array.isArray(line)) {
            for (let spanIndex = 0; spanIndex < line.length; spanIndex += 1) {
              const span = line[spanIndex]
              if (span === null || typeof span !== 'object') continue
              const text = typeof span.text === 'string' ? span.text : ''
              if (text === '') continue
              lastChar = text[text.length - 1]
              const css = highlightStyleToCss(span.style)
              html += css === ''
                ? escapeHtmlText(text)
                : `<span style="${escapeHtmlText(css)}">${escapeHtmlText(text)}</span>`
            }
          }
          if (lineIndex < spans.length - 1) {
            lastChar = '\n'
            html += '\n'
          }
        }
        if (ensureTrailingNewline && lastChar !== '\n') {
          html += '\n'
        }
        return html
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

      function triggerDownload(sessionId, path, options = {}) {
        const url = new URL(DOWNLOAD_ROUTE, document.baseURI)
        url.searchParams.set('sessionId', sessionId)
        url.searchParams.set('path', path)
        if (options.archive === true) url.searchParams.set('archive', '1')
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
.dd-preview-json,.dd-preview-code{margin:0;font:12px/1.5 var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);white-space:pre;color:inherit}
.dd-code-viewer{flex:1;min-height:0;display:flex;flex-direction:column}
.dd-code-stage{position:relative;flex:1;min-height:0;display:flex}
.dd-code-layer{position:absolute;inset:0;margin:0;box-sizing:border-box;padding:8px 10px 24px;border:0;outline:none;background:transparent;color:inherit;font:12px/1.55 var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);white-space:pre;overflow:hidden;pointer-events:none;tab-size:2}
.dd-code-input{position:relative;z-index:1;color:transparent;-webkit-text-fill-color:transparent;caret-color:var(--dsw-alias-label-primary,#eee)}
.dd-code-input::selection{background:rgba(79,110,247,.35);color:transparent;-webkit-text-fill-color:transparent}
.dd-code-layer-virtual{padding:0}
.dd-hl-virtual{position:absolute;left:0;top:0;box-sizing:border-box;min-width:100%;white-space:pre}
.dd-code-layer-virtual .dd-hl-line{content-visibility:visible;contain-intrinsic-size:auto}
.dd-hl-line{display:block;content-visibility:auto;contain-intrinsic-size:auto 18.6px;min-height:18.6px}
.dd-editor-video-wrap{flex:1;min-height:0;display:flex;flex-direction:column;background:#000;overflow:hidden}
.dd-editor-video{flex:1;min-height:0;width:100%;max-width:100%;max-height:100%;object-fit:contain;background:#000;display:block}
.dd-editor-video-wrap .dd-error{flex:none;background:#000;color:var(--dsw-alias-label-secondary,#bbb)}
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
.dd-manage-row{display:flex;align-items:center;gap:6px;padding:6px 4px;border-radius:6px}
.dd-manage-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.dd-manage-label{display:flex;align-items:center;gap:8px;flex:1;min-width:0;cursor:pointer}
.dd-manage-actions{display:inline-flex;align-items:center;gap:2px;flex:none}
.dd-manage-actions .dd-mini:disabled{opacity:.3;cursor:default}
.dd-manage-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.dd-manage-title{font-size:13px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-manage-desc{font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-git-wrap{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0}
.dd-git-scroll{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column}
.dd-scm-section{display:flex;flex-direction:column;min-width:0;flex:none}
.dd-scm-section+.dd-scm-section{border-top:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25))}
.dd-scm-head{display:flex;align-items:center;gap:6px;min-height:28px;padding:0 8px;flex:none;min-width:0}
.dd-scm-toggle{display:inline-flex;align-items:center;gap:4px;flex:none;border:0;background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;font-weight:600;line-height:20px;cursor:pointer;padding:2px 4px;border-radius:5px;max-width:100%}
.dd-scm-toggle:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.dd-scm-chev{display:inline-flex;width:11px;justify-content:center;color:var(--dsw-alias-label-tertiary,#888);font-size:10px;transition:transform .12s ease;flex:none}
.dd-scm-chev[data-open="true"]{transform:rotate(90deg)}
.dd-scm-actions{margin-left:auto;display:flex;align-items:center;gap:4px;flex:none}
.dd-scm-message{padding:2px 8px 8px;display:flex;gap:6px;align-items:flex-end;flex:none}
.dd-scm-message-input{flex:1;min-width:0;min-height:34px;max-height:130px;resize:vertical;box-sizing:border-box;padding:6px 10px;border-radius:9px;border:0.5px solid var(--dsw-alias-border-l4,rgba(127,127,127,.32));background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;line-height:18px;outline:none}
.dd-scm-message-input:focus{border-color:var(--dsw-alias-state-business-primary,#4f6ef7)}
.dd-scm-message-input::placeholder{color:var(--dsw-alias-label-tertiary,#888)}
.dd-scm-message-input:disabled{opacity:.55}
.dd-scm-group{display:flex;flex-direction:column;min-width:0}
.dd-scm-group-head{display:flex;align-items:center;gap:5px;min-height:26px;padding:0 8px 0 10px;position:sticky;top:0;z-index:2;background:var(--dsw-alias-bg-base,transparent);min-width:0}
.dd-scm-group-head .dd-scm-toggle{font-weight:500;font-size:12px}
.dd-count-pill{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-width:18px;height:18px;padding:0 4px;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.15));color:var(--dsw-alias-label-secondary,#aaa);font-size:10px;line-height:1;flex:none;font-variant-numeric:tabular-nums}
.dd-plusminus{display:inline-flex;align-items:center;gap:3px;flex:none;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums}
.dd-plus{color:#3fb950}
.dd-minus{color:#f85149}
.dd-scm-group-actions{display:inline-flex;align-items:center;gap:4px;flex:none;opacity:0;transition:opacity .12s ease}
.dd-scm-group-head:hover .dd-scm-group-actions,.dd-scm-group-head:focus-within .dd-scm-group-actions{opacity:1}
@media (hover:none){.dd-scm-group-actions{opacity:1}}
.dd-mini-link{border:0;background:transparent;padding:0 2px;color:var(--dsw-alias-label-tertiary,#999);font:inherit;font-size:11px;line-height:18px;cursor:pointer;white-space:nowrap}
.dd-mini-link:hover{color:var(--dsw-alias-label-primary,#fff)}
.dd-mini-link.dd-danger-link:hover{color:#f85149}
.dd-change-tree{display:flex;flex-direction:column;padding-bottom:3px}
.dd-tree-row{display:flex;align-items:center;gap:4px;min-height:24px;padding-right:8px;min-width:0;cursor:pointer;font-size:12px;line-height:18px}
.dd-tree-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10))}
.dd-tree-row.dd-tree-selected{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
.dd-tree-dir{color:var(--dsw-alias-label-secondary,#aaa)}
.dd-tree-chev{flex:none;width:11px;display:inline-flex;justify-content:center;color:var(--dsw-alias-label-tertiary,#888);font-size:9px;transition:transform .12s ease}
.dd-tree-chev[data-open="true"]{transform:rotate(90deg)}
.dd-tree-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-tree-status{flex:none;width:14px;text-align:center;font-size:11px;font-weight:700}
.dd-tree-counts{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary,#888);white-space:nowrap;font-variant-numeric:tabular-nums}
.dd-row-actions{display:inline-flex;gap:1px;flex:none;opacity:0;transition:opacity .12s ease}
.dd-tree-row:hover .dd-row-actions,.dd-tree-row:focus-within .dd-row-actions{opacity:1}
@media (hover:none){.dd-row-actions{opacity:1}}
.dd-tree-status.dd-git-A,.dd-tree-status.dd-git-untracked{color:#3fb950}
.dd-tree-status.dd-git-D,.dd-tree-status.dd-git-conflict{color:#f85149}
.dd-tree-status.dd-git-M,.dd-tree-status.dd-git-R,.dd-tree-status.dd-git-T{color:#d29922}
.dd-git-footer{flex:none;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));background:var(--dsw-alias-bg-base,transparent);min-width:0}
.dd-git-footer-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:28px;padding:0 8px;font-size:11px;color:var(--dsw-alias-label-secondary,#999)}
.dd-branch-label{display:inline-flex;align-items:center;gap:4px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-upstream{color:var(--dsw-alias-label-tertiary,#888);white-space:nowrap;flex:none}
.dd-graph-wrap{display:flex;flex-direction:column;min-width:0}
.dd-graph-line{display:flex;align-items:center;gap:5px;min-width:0}
.dd-graph-line .dd-graph-subject{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:16px}
.dd-graph-row{display:flex;align-items:center;gap:6px;height:30px;padding:0 8px 0 4px;cursor:pointer;min-width:0}
.dd-graph-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10))}
.dd-graph-row.dd-tree-selected{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
.dd-ref{display:inline-flex;align-items:center;gap:2px;flex:none;height:17px;box-sizing:border-box;padding:0 5px;border-radius:4px;border:1px solid currentColor;font-size:10px;line-height:15px;font-weight:600;white-space:nowrap;max-width:140px;overflow:hidden;text-overflow:ellipsis}
.dd-ref-tag{color:var(--dsw-alias-label-secondary,#aaa);border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.4))}
.dd-ref-branch{color:#4f9cf9}
.dd-git-pane{flex:none;display:flex;flex-direction:column;min-height:130px;border-top:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));background:var(--dsw-alias-bg-base,transparent);min-width:0}
.dd-pane-resizer{flex:none;height:6px;cursor:ns-resize;display:flex;align-items:center;justify-content:center;touch-action:none}
.dd-pane-resizer::before{content:"";display:block;width:40px;height:3px;border-radius:2px;background:var(--dsw-alias-border-l2,rgba(127,127,127,.35))}
.dd-pane-head{flex:none;display:flex;align-items:center;gap:4px;min-height:32px;padding:0 8px 0 4px;border-bottom:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.18));min-width:0}
.dd-pane-tabs{display:flex;align-items:center;gap:2px;flex:1;min-width:0;overflow:hidden}
.dd-pane-tab{border:0;background:transparent;color:var(--dsw-alias-label-tertiary,#999);font:inherit;font-size:12px;line-height:20px;height:32px;padding:0 8px;cursor:pointer;white-space:nowrap;border-bottom:2px solid transparent}
.dd-pane-tab:hover{color:var(--dsw-alias-label-primary,inherit)}
.dd-pane-tab.dd-pane-tab-active{color:var(--dsw-alias-label-primary,inherit);border-bottom-color:var(--dsw-alias-state-business-primary,#4f6ef7);font-weight:600}
.dd-pane-close{flex:none;border:0;background:transparent;color:var(--dsw-alias-label-tertiary,#999);font:inherit;font-size:14px;line-height:20px;width:24px;height:24px;border-radius:5px;cursor:pointer}
.dd-pane-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}
.dd-pane-body{flex:1;min-height:0;overflow:auto;min-width:0}
.dd-pane-body .dd-diff{border-top:0}
.dd-commit-details{padding:8px 12px 14px;display:flex;flex-direction:column;gap:6px;min-width:0}
.dd-detail-subject{font-size:13px;line-height:19px;font-weight:600;color:var(--dsw-alias-label-primary,inherit);word-break:break-word}
.dd-detail-meta{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:11px;line-height:17px;color:var(--dsw-alias-label-tertiary,#999)}
.dd-detail-meta-item{display:inline-flex;align-items:center;gap:4px;min-width:0;overflow-wrap:anywhere}
.dd-detail-hash{display:flex;align-items:center;gap:6px;min-width:0}
.dd-detail-hash code{flex:1;min-width:0;overflow-wrap:anywhere;font:11px/16px var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));border-radius:4px;padding:3px 6px;color:var(--dsw-alias-label-secondary,#bbb)}
.dd-detail-copy{flex:none;border:0;background:transparent;padding:0 2px;color:var(--dsw-alias-label-tertiary,#999);font:inherit;font-size:11px;cursor:pointer}
.dd-detail-copy:hover{color:var(--dsw-alias-label-primary,#fff)}
.dd-detail-line{display:flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0;font-size:11px;line-height:17px}
.dd-detail-label{color:var(--dsw-alias-label-tertiary,#888);flex:none}
.dd-parent-chip{display:inline-flex;align-items:center;height:17px;padding:0 5px;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.15));color:var(--dsw-alias-label-secondary,#bbb);font:11px/15px var(--ds-font-family-code,ui-monospace,monospace);cursor:default}
.dd-detail-files-head{display:flex;align-items:center;gap:6px;margin-top:4px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.18));font-size:11px;color:var(--dsw-alias-label-secondary,#aaa)}
.dd-detail-files-head .dd-plusminus{margin-left:auto}
.dd-detail-file{display:flex;align-items:center;gap:5px;min-height:23px;padding:0 2px;font-size:11px;line-height:16px;border-radius:4px;cursor:pointer;color:var(--dsw-alias-label-secondary,#bbb);min-width:0}
.dd-detail-file:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10))}
.dd-detail-file .dd-tree-name{font-family:var(--ds-font-family-code,ui-monospace,monospace)}
.dd-commit-message{margin:0;padding:8px 12px;font:12px/1.55 var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary,inherit);user-select:text}
.dd-effort-menu{display:flex;flex-direction:column;gap:5px;padding:4px 8px 9px;min-width:0;box-sizing:border-box}
.dd-effort-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#aaa)}
.dd-effort-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dd-effort-value{flex:none;color:var(--dsw-alias-label-primary,#eee);font-weight:500;white-space:nowrap}
.dd-effort-track{position:relative;height:28px;border-radius:14px;background:var(--dsw-alias-border-l1,rgba(127,127,127,.25));cursor:grab;touch-action:none;user-select:none;outline:none;isolation:isolate}
.dd-effort-track:active{cursor:grabbing}
.dd-effort-track:focus-visible{box-shadow:0 0 0 2px var(--dsw-alias-state-business-primary,#4f6ef7)}
.dd-effort-track.dd-effort-top{box-shadow:0 0 12px rgba(139,92,246,.55)}
.dd-effort-track.dd-effort-top:focus-visible{box-shadow:0 0 0 2px var(--dsw-alias-state-business-primary,#4f6ef7),0 0 12px rgba(139,92,246,.55)}
.dd-effort-track.dd-effort-top .dd-effort-knob{box-shadow:0 2px 6px rgba(0,0,0,.3),0 0 8px rgba(192,132,252,.7)}
.dd-effort-track.dd-effort-locked{cursor:default}
.dd-effort-lane{position:absolute;inset:0;overflow:visible;border-radius:14px}
.dd-effort-fill{position:absolute;inset:0 auto 0 0;overflow:hidden;border-radius:14px;background:linear-gradient(90deg,var(--dsw-alias-state-business-primary,#4f6ef7),#8b5cf6);pointer-events:none}
.dd-effort-shine{position:absolute;inset:0;background:linear-gradient(100deg,transparent 18%,rgba(255,255,255,.34) 50%,transparent 82%);transform:translateX(100%);animation:dd-effort-sweep 2.4s linear infinite;pointer-events:none}
@keyframes dd-effort-sweep{0%{transform:translateX(100%)}100%{transform:translateX(-100%)}}
.dd-effort-stars{position:absolute;inset:0;overflow:hidden;pointer-events:none;opacity:var(--dd-energy,0);transition:opacity .18s ease}
.dd-effort-star{position:absolute;border-radius:50%;background:#fff;box-shadow:0 0 4px rgba(224,231,255,1);animation:dd-effort-star-twinkle var(--d,1.8s) ease-in-out var(--delay,0s) infinite}
@keyframes dd-effort-star-twinkle{0%,100%{opacity:.3;transform:translate3d(0,0,0) scale(.7)}50%{opacity:1;transform:translate3d(var(--dx,0px),var(--dy,0px),0) scale(1.15)}}
.dd-effort-aura{position:absolute;top:-14px;z-index:0;width:56px;height:56px;border-radius:50%;background:radial-gradient(circle,rgba(139,92,246,.55) 0%,rgba(139,92,246,.2) 42%,rgba(139,92,246,0) 72%);opacity:var(--dd-energy,0);pointer-events:none;transition:opacity .18s ease}
.dd-effort-knob{position:absolute;top:0;z-index:2;width:28px;height:28px;box-sizing:border-box;border-radius:50%;background:#fff;border:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));box-shadow:0 2px 6px rgba(0,0,0,.3);pointer-events:none}
.dd-effort-sparks{position:absolute;top:0;z-index:3;width:28px;height:28px;opacity:var(--dd-energy,0);pointer-events:none;transition:opacity .18s ease}
.dd-effort-spark{position:absolute;border-radius:50%;background:#fff;box-shadow:0 0 4px rgba(192,132,252,.95);animation:dd-effort-spark-twinkle var(--d,1.8s) ease-in-out var(--delay,0s) infinite}
@keyframes dd-effort-spark-twinkle{0%,100%{opacity:0;transform:translate3d(0,0,0) scale(.5)}50%{opacity:1;transform:translate3d(var(--dx,0px),var(--dy,0px),0) scale(1.15)}}
.dd-effort-tick{position:absolute;top:50%;z-index:1;width:2px;height:8px;margin-top:-4px;transform:translateX(-50%);border-radius:1px;background:rgba(255,255,255,.32);pointer-events:none}
.dd-effort-tick-on{background:rgba(255,255,255,.72)}
.dd-effort-scale{position:relative;height:15px;margin:0 2px}
.dd-effort-scale-label{position:absolute;top:0;transform:translateX(-50%);max-width:64px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;line-height:15px;color:var(--dsw-alias-label-tertiary,#888)}
.dd-effort-scale-label:first-child{transform:none}
.dd-effort-scale-label:last-child{transform:translateX(-100%)}
.dd-effort-scale-active{color:var(--dsw-alias-label-primary,#eee);font-weight:500}
.dd-effort-error{font-size:11px;line-height:16px;color:var(--dsw-alias-state-error-primary,#f85149);word-break:break-word}
[role="menu"][data-dd-effort-menu="1"] [data-slot="conversation.input.model.options"] button:disabled{opacity:1}
@media (prefers-reduced-motion: reduce){.dd-effort-shine{display:none}.dd-effort-star,.dd-effort-spark{animation:none}}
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
          h('span', null, '工作区文件管理'))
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

      /** Apply the user's manual card order, keeping unknown/new entries last in registry order. */
      function orderGuideEntries(entries, orderKeys) {
        const order = new Map()
        for (let index = 0; index < orderKeys.length; index += 1) {
          const key = orderKeys[index]
          if (typeof key === 'string' && !order.has(key)) order.set(key, index)
        }
        return entries
          .map((entry, index) => ({ entry, index, key: `${entry.kind}:${entry.id}` }))
          .sort((left, right) => {
            const leftIndex = order.has(left.key) ? order.get(left.key) : Number.MAX_SAFE_INTEGER
            const rightIndex = order.has(right.key) ? order.get(right.key) : Number.MAX_SAFE_INTEGER
            if (leftIndex !== rightIndex) return leftIndex - rightIndex
            return left.index - right.index
          })
          .map((item) => item.entry)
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

        const registryEntries = sidebarTabs && typeof sidebarTabs.guide === 'function' ? sidebarTabs.guide() : []
        const orderKeys = Array.isArray(currentSettings.sidebarEntryOrder)
          ? currentSettings.sidebarEntryOrder
          : []
        const entries = orderGuideEntries(registryEntries, orderKeys)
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

        async function persist(patch) {
          if (busy) return
          setBusy(true)
          setError('')
          try {
            await saveSettings(patch)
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
          void persist({ hiddenSidebarEntries: next })
        }

        function moveEntry(entry, delta) {
          if (busy) return
          const keys = entries.map(keyOf)
          const index = keys.indexOf(keyOf(entry))
          const target = index + delta
          if (index < 0 || target < 0 || target >= keys.length) return
          const next = keys.slice()
          const [moved] = next.splice(index, 1)
          next.splice(target, 0, moved)
          void persist({ sidebarEntryOrder: next })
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
            h('div', { className: 'dd-manage-note' }, '勾选要显示的入口，并用 ↑ / ↓ 调整启动页里的排列顺序；隐藏的入口不会出现在启动页，仍可通过标签栏“＋”或已打开的标签访问。'),
            h('div', { className: 'dd-manage-list' },
              entries.length === 0
                ? h('div', { className: 'dd-empty' }, '当前没有可管理的侧边栏入口。')
                : entries.map((entry, index) => {
                    const key = keyOf(entry)
                    const title = guideEntryTitle(entry)
                    const description = guideEntryDescription(entry)
                    return h('div', {
                      key,
                      className: 'dd-manage-row',
                      'data-guide-kind': entry.kind,
                      'data-guide-entry': entry.id,
                    },
                      h('label', { className: 'dd-manage-label' },
                        h('input', {
                          type: 'checkbox',
                          checked: !hiddenSet.has(key),
                          disabled: busy,
                          onChange: (event) => toggleEntry(entry, event.target.checked),
                        }),
                        h('span', { className: 'dd-manage-icon' }, renderEntryIcon(entry, 18)),
                        h('span', { className: 'dd-manage-text' },
                          h('span', { className: 'dd-manage-title' }, title),
                          description !== '' ? h('span', { className: 'dd-manage-desc' }, description) : null)),
                      h('span', { className: 'dd-manage-actions' },
                        h('button', {
                          type: 'button',
                          className: 'dd-mini',
                          title: '上移',
                          disabled: busy || index === 0,
                          onClick: (event) => { event.preventDefault(); event.stopPropagation(); moveEntry(entry, -1) },
                        }, '↑'),
                        h('button', {
                          type: 'button',
                          className: 'dd-mini',
                          title: '下移',
                          disabled: busy || index === entries.length - 1,
                          onClick: (event) => { event.preventDefault(); event.stopPropagation(); moveEntry(entry, 1) },
                        }, '↓')))
                  })),
            error !== '' ? h('div', { className: 'dd-error' }, error) : null,
            h('div', { className: 'dd-dialog-actions' },
              h('button', {
                type: 'button',
                className: 'dd-btn',
                disabled: busy,
                onClick: () => void persist({ hiddenSidebarEntries: [] }),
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
        const currentSettings = useSettings()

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
            if (currentSettings.directDownload !== false) {
              items.push({ label: '文件夹打包下载', run: () => triggerDownload(sessionId, target.path, { archive: true }) })
            }
            items.push({ label: '刷新', run: () => { void fetchLevel(target.path); void refreshGit() } })
            if (!target.isRoot) {
              items.push({ label: '重命名', run: () => askRename(target) })
              items.push({ label: '删除', danger: true, run: () => askDelete(target) })
            }
          } else {
            items.push({ label: '打开', run: () => openFile(target) })
            if (currentSettings.directDownload !== false) {
              items.push({ label: '直链下载', run: () => triggerDownload(sessionId, target.path) })
            }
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
        const video = isVideoPath(path)
        const language = useMemo(() => codeLanguageForPath(path), [path])
        const highlighter = useCodeHighlighterSafe(language)
        const formatKind = formatKindOf(path)
        const previewable = !video && (formatKind !== 'text' || language !== undefined)
        const [loading, setLoading] = useState(!video)
        const [loadError, setLoadError] = useState('')
        const [text, setText] = useState('')
        const [original, setOriginal] = useState('')
        const [meta, setMeta] = useState(null)
        const [saving, setSaving] = useState(false)
        const [saveError, setSaveError] = useState('')
        const [conflict, setConflict] = useState(false)
        const [confirmReload, setConfirmReload] = useState(false)
        const [mode, setMode] = useState(() => (!video && formatKindOf(path) !== 'text' ? 'view' : 'edit'))
        const [mediaError, setMediaError] = useState('')
        const [videoNonce, setVideoNonce] = useState(0)
        const [asyncHighlight, setAsyncHighlight] = useState(null)
        const [codeScroll, setCodeScroll] = useState({ top: 0, left: 0 })
        const codeInputRef = useRef(null)
        const codeScrollFrameRef = useRef(0)
        const codeScrollTargetRef = useRef({ top: 0, left: 0 })
        const pathImages = useMemo(() => ({ resolve: (value) => markdownImageUrl(value, path) }), [path])
        const videoSrc = useMemo(() => {
          if (!video || sid === '' || path === '') return ''
          const url = new URL(DOWNLOAD_ROUTE, document.baseURI)
          url.searchParams.set('sessionId', sid)
          url.searchParams.set('path', path)
          url.searchParams.set('inline', '1')
          if (videoNonce > 0) url.searchParams.set('v', String(videoNonce))
          return url.href
        }, [video, sid, path, videoNonce])
        const jsonPreview = useMemo(() => {
          if (formatKind !== 'json') return { source: text, note: '' }
          try {
            const parsed = JSON.parse(text)
            // Preserve already-formatted JSON verbatim so preview and edit can
            // share the same highlighted DOM; only minified JSON is pretty-printed.
            const pretty = !text.includes('\n') && text.length <= 4096
            return { source: pretty ? JSON.stringify(parsed, null, 2) : text, note: '' }
          } catch {
            return { source: text, note: 'JSON 解析失败，显示原始文本' }
          }
        }, [formatKind, text])
        const syncHighlightAllowed = !video && text.length <= SYNC_HIGHLIGHT_MAX_CHARS
        const syncRawSpans = useMemo(() => {
          if (!syncHighlightAllowed || language === undefined || text.length > HIGHLIGHT_MAX_CHARS) return undefined
          try {
            const spans = highlighter(text)
            return Array.isArray(spans) ? spans : undefined
          } catch {
            return undefined
          }
        }, [syncHighlightAllowed, language, highlighter, text])
        const syncPreviewSpans = useMemo(() => {
          if (!syncHighlightAllowed || video || formatKind === 'markdown' || formatKind === 'html') return undefined
          if (jsonPreview.source === text) return syncRawSpans
          if (language === undefined || jsonPreview.source.length > HIGHLIGHT_MAX_CHARS) return undefined
          try {
            const spans = highlighter(jsonPreview.source)
            return Array.isArray(spans) ? spans : undefined
          } catch {
            return undefined
          }
        }, [syncHighlightAllowed, video, formatKind, language, highlighter, jsonPreview.source, text, syncRawSpans])
        const codeMode = formatKind === 'json' || (formatKind === 'text' && language !== undefined)
        const asyncHighlightNeeded = !video && language !== undefined
          && text.length > SYNC_HIGHLIGHT_MAX_CHARS && text.length <= HIGHLIGHT_MAX_CHARS
        const asyncHighlightNeededNow = asyncHighlightNeeded && (codeMode || mode === 'edit')
        useEffect(() => {
          if (!asyncHighlightNeededNow) return undefined
          let cancelled = false
          const delay = text === original ? 0 : ASYNC_HIGHLIGHT_DELAY_MS
          const timer = setTimeout(() => {
            if (cancelled) return
            try {
              const spans = highlighter(text)
              if (!cancelled && Array.isArray(spans)) setAsyncHighlight({ text, language, spans })
            } catch { /* keep plain-text fallback */ }
          }, delay)
          return () => {
            cancelled = true
            clearTimeout(timer)
          }
        }, [asyncHighlightNeededNow, highlighter, language, text])
        const asyncActive = asyncHighlightNeeded && asyncHighlight !== null
          && asyncHighlight.text === text && asyncHighlight.language === language
        const rawSpans = syncHighlightAllowed ? syncRawSpans : (asyncActive ? asyncHighlight.spans : undefined)
        const previewSpans = syncHighlightAllowed ? syncPreviewSpans : rawSpans
        const activeSource = mode === 'view' && codeMode ? jsonPreview.source : text
        const activeSpans = mode === 'view' && codeMode
          ? previewSpans
          : ((mode === 'edit' || codeMode) ? rawSpans : undefined)
        const highlightActive = activeSpans !== undefined && activeSpans.length > 0
        const activeLineCount = activeSpans === undefined ? 0 : activeSpans.length
        const virtualFirstLine = Math.max(0, Math.floor(codeScroll.top / CODE_LINE_HEIGHT) - CODE_VIRTUAL_OVERSCAN)
        const virtualLastLine = Math.min(activeLineCount, virtualFirstLine + CODE_VIRTUAL_LINES)
        const virtualHtml = useMemo(() => {
          if (!highlightActive) return null
          const slice = activeSpans.slice(virtualFirstLine, virtualLastLine)
          const ensureTrailing = virtualLastLine >= activeLineCount && activeSource.endsWith('\n')
          return highlightSpansToHtml(slice, ensureTrailing, true)
        }, [highlightActive, activeSpans, virtualFirstLine, virtualLastLine, activeLineCount, activeSource])
        const dirty = text !== original
        const editable = meta !== null && meta.binary !== true && meta.truncated !== true

        async function loadFile() {
          if (path === '') {
            setLoadError('无法解析文件地址')
            setLoading(false)
            return
          }
          if (video) {
            setLoading(false)
            setLoadError('')
            setSaveError('')
            setConflict(false)
            setMediaError('')
            setMeta(null)
            setText('')
            setOriginal('')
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
          setMode(!video && formatKindOf(path) !== 'text' ? 'view' : 'edit')
          setMediaError('')
          setAsyncHighlight(null)
          setCodeScroll({ top: 0, left: 0 })
          void loadFile()
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [sid, path])

        useEffect(() => {
          if (!highlightActive) return
          const input = codeInputRef.current
          if (!input) return
          setCodeScroll((previous) => (
            previous.top === input.scrollTop && previous.left === input.scrollLeft
              ? previous
              : { top: input.scrollTop, left: input.scrollLeft }
          ))
        }, [highlightActive, activeSource, activeSpans])

        useEffect(() => () => {
          if (codeScrollFrameRef.current) {
            cancelAnimationFrame(codeScrollFrameRef.current)
            codeScrollFrameRef.current = 0
          }
        }, [])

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
          return h('div', { className: 'dd-editor-preview', 'data-preview': 'code' },
            h('pre', { className: 'dd-preview-code' }, text))
        }

        function handleCodeScroll(event) {
          if (!highlightActive) return
          const input = event.currentTarget
          codeScrollTargetRef.current = { top: input.scrollTop, left: input.scrollLeft }
          if (codeScrollFrameRef.current) return
          codeScrollFrameRef.current = requestAnimationFrame(() => {
            codeScrollFrameRef.current = 0
            setCodeScroll(codeScrollTargetRef.current)
          })
        }

        function renderTextarea() {
          return h('textarea', {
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
          })
        }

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
            video ? null : h('button', {
              type: 'button',
              className: 'dd-btn dd-btn-primary',
              disabled: !editable || !dirty || saving,
              onClick: () => void save(false),
              title: '保存（Ctrl/Cmd+S）',
            }, saving ? '保存中…' : '保存'),
            h('button', {
              type: 'button',
              className: 'dd-btn',
              onClick: () => {
                if (video) {
                  setMediaError('')
                  setVideoNonce((value) => value + 1)
                  return
                }
                if (dirty) setConfirmReload(true); else void loadFile()
              },
            }, '刷新'),
            h('button', { type: 'button', className: 'dd-btn', onClick: () => triggerDownload(sid, path) }, '下载')),
          loadError !== '' ? h('div', { className: 'dd-error' }, loadError) : null,
          loading ? h('div', { className: 'dd-empty' }, '加载中…') : null,
          !loading && video ? h('div', { className: 'dd-editor-video-wrap' },
            videoSrc !== ''
              ? h('video', {
                key: videoSrc,
                className: 'dd-editor-video',
                src: videoSrc,
                controls: true,
                playsInline: true,
                preload: 'metadata',
                onLoadedData: () => setMediaError(''),
                onError: () => setMediaError('视频无法播放：当前设备可能不支持该视频编码或格式，请点「下载」后用系统播放器打开。'),
              }, '当前浏览器不支持内嵌播放视频。')
              : h('div', { className: 'dd-error' }, '无法生成视频地址'),
            mediaError !== '' ? h('div', { className: 'dd-error', role: 'status' }, mediaError) : null) : null,
          !loading && meta !== null && !editable ? h('div', { className: 'dd-empty' },
            meta.binary === true ? '二进制文件，无法在文本编辑器中打开。' : '文件过大（超过 2 MiB），请下载后查看。') : null,
          !loading && editable && (codeMode || (mode === 'edit' && language !== undefined))
            ? h('div', { className: 'dd-code-viewer' },
              formatKind === 'json' && mode === 'view' && jsonPreview.note !== ''
                ? h('div', { className: 'dd-error' }, jsonPreview.note)
                : null,
              h('div', { key: 'dd-code-stage', className: 'dd-code-stage' },
                highlightActive
                  ? h('pre', {
                    key: 'dd-code-pre',
                    className: 'dd-code-layer dd-code-layer-virtual',
                    'aria-hidden': 'true',
                  }, h('div', {
                    className: 'dd-hl-virtual',
                    style: {
                      transform: `translate(${-codeScroll.left}px, ${(8 + virtualFirstLine * CODE_LINE_HEIGHT - codeScroll.top).toFixed(2)}px)`,
                      paddingLeft: '10px',
                      paddingRight: '10px',
                    },
                    dangerouslySetInnerHTML: { __html: virtualHtml ?? '' },
                  }))
                  : null,
                h('textarea', {
                  ref: codeInputRef,
                  className: 'dd-editor-text' + (highlightActive ? ' dd-code-input' : ''),
                  value: activeSource,
                  spellCheck: false,
                  wrap: 'off',
                  disabled: saving,
                  onChange: (event) => {
                    if (mode === 'edit') setText(event.target.value)
                  },
                  onScroll: highlightActive ? handleCodeScroll : undefined,
                  onBeforeInput: (event) => {
                    if (mode !== 'edit') event.preventDefault()
                  },
                  onPaste: (event) => {
                    if (mode !== 'edit') event.preventDefault()
                  },
                  onDrop: (event) => {
                    if (mode !== 'edit') event.preventDefault()
                  },
                  onCut: (event) => {
                    if (mode !== 'edit') event.preventDefault()
                  },
                  onKeyDown: (event) => {
                    if (mode !== 'edit') {
                      const key = event.key
                      const editingKey = key === 'Backspace' || key === 'Delete' || key === 'Enter'
                        || (!event.ctrlKey && !event.metaKey && !event.altKey && key.length === 1)
                      if (editingKey) {
                        event.preventDefault()
                        return
                      }
                    }
                    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
                      event.preventDefault()
                      void save(false)
                    }
                  },
                })))
            : null,
          !loading && editable && !codeMode && previewable && mode === 'view' ? renderPreview() : null,
          !loading && editable && !codeMode && !(mode === 'edit' && language !== undefined)
            && (mode === 'edit' || !previewable)
            ? renderTextarea()
            : null,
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

      // ------------------------------------------------- git page helpers
      function BranchGlyph({ size = 11 }) {
        return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
          h('path', { d: 'M4 3.5v6a2.5 2.5 0 0 0 2.5 2.5H12', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
          h('circle', { cx: 4, cy: 2.5, r: 1.4, fill: 'currentColor' }),
          h('circle', { cx: 12, cy: 12, r: 1.4, fill: 'currentColor' }))
      }

      function UserIcon() {
        return h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
          h('circle', { cx: 8, cy: 5, r: 2.5, stroke: 'currentColor', strokeWidth: 1.3 }),
          h('path', { d: 'M2.8 14c.6-2.6 2.6-4 5.2-4s4.6 1.4 5.2 4', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }))
      }

      function ClockIcon() {
        return h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
          h('circle', { cx: 8, cy: 8, r: 5.5, stroke: 'currentColor', strokeWidth: 1.3 }),
          h('path', { d: 'M8 4.8V8l2.2 1.4', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }))
      }

      function parseDiffFiles(diff) {
        const files = []
        let current = null
        for (const line of String(diff || '').split('\n')) {
          if (line.startsWith('diff --git ')) {
            const match = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
            const path = match === null ? line.slice(11) : match[2]
            current = { path, additions: 0, deletions: 0 }
            files.push(current)
            continue
          }
          if (current === null) continue
          if (line.startsWith('+++') || line.startsWith('---')) continue
          if (line.startsWith('+')) current.additions += 1
          else if (line.startsWith('-')) current.deletions += 1
        }
        return files
      }

      function compareNames(a, b) {
        return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' })
      }

      function buildChangeTree(entries) {
        const root = { name: '', path: '', dirs: new Map(), files: [] }
        for (const entry of entries) {
          const segments = String(entry.path).split('/')
          let node = root
          let prefix = ''
          for (let index = 0; index < segments.length - 1; index += 1) {
            const segment = segments[index]
            prefix = prefix === '' ? segment : `${prefix}/${segment}`
            let child = node.dirs.get(segment)
            if (child === undefined) {
              child = { name: segment, path: prefix, dirs: new Map(), files: [] }
              node.dirs.set(segment, child)
            }
            node = child
          }
          node.files.push({ ...entry, name: segments[segments.length - 1] })
        }
        return root
      }

      function compactDirectory(node) {
        let name = node.name
        let current = node
        while (current.files.length === 0 && current.dirs.size === 1) {
          const child = [...current.dirs.values()][0]
          name = `${name}/${child.name}`
          current = child
        }
        return { name, path: current.path, dirs: current.dirs, files: current.files }
      }

      function PlusMinus({ additions = 0, deletions = 0 }) {
        if (additions <= 0 && deletions <= 0) return null
        return h('span', { className: 'dd-plusminus' },
          additions > 0 ? h('span', { className: 'dd-plus' }, `+${additions}`) : null,
          deletions > 0 ? h('span', { className: 'dd-minus' }, `−${deletions}`) : null)
      }

      function RefBadges({ names, color }) {
        if (!Array.isArray(names)) return null
        const visible = names.filter((name) => typeof name === 'string' && name !== ''
          && name !== 'HEAD' && !name.endsWith('/HEAD'))
        if (visible.length === 0) return null
        return h(React.Fragment, null, visible.map((name, index) => {
          const isTag = name.startsWith('tag: ')
          return h('span', {
            key: `${name}:${index}`,
            className: `dd-ref ${isTag ? 'dd-ref-tag' : 'dd-ref-branch'}`,
            title: name,
            style: isTag || !color ? undefined : { color, borderColor: color },
          }, isTag ? name : [
            h(BranchGlyph, { key: 'glyph', size: 10 }),
            h('span', { key: 'text' }, name),
          ])
        }))
      }

      function CommitDetailsCard({ info, files, onShowDiff }) {
        const fullHash = info.hashFull || ''
        const parents = Array.isArray(info.parents) ? info.parents : []
        const refs = Array.isArray(info.refs) ? info.refs : []
        const totalAdditions = files.reduce((sum, file) => sum + (file.additions || 0), 0)
        const totalDeletions = files.reduce((sum, file) => sum + (file.deletions || 0), 0)
        async function copyHash() {
          try {
            await navigator.clipboard.writeText(fullHash)
            toast('已复制提交哈希', 'info')
          } catch {
            toast('复制失败', 'error')
          }
        }
        return h('div', { className: 'dd-commit-details' },
          h('div', { className: 'dd-detail-subject' }, info.subject || ''),
          h('div', { className: 'dd-detail-meta' },
            info.author ? h('span', { className: 'dd-detail-meta-item' }, h(UserIcon), info.author) : null,
            info.date ? h('span', { className: 'dd-detail-meta-item' }, h(ClockIcon), info.date) : null),
          h('div', { className: 'dd-detail-hash' },
            h('code', null, fullHash),
            h('button', { type: 'button', className: 'dd-detail-copy', onClick: () => { void copyHash() } }, '复制')),
          parents.length > 0 ? h('div', { className: 'dd-detail-line' },
            h('span', { className: 'dd-detail-label' }, '父提交'),
            parents.map((parent, index) => h('span', { key: index, className: 'dd-parent-chip' }, String(parent).slice(0, 8)))) : null,
          refs.length > 0 ? h('div', { className: 'dd-detail-line' },
            h('span', { className: 'dd-detail-label' }, '引用'),
            h(RefBadges, { names: refs })) : null,
          h('div', { className: 'dd-detail-files-head' },
            h('span', null, `${files.length} 个文件`),
            h(PlusMinus, { additions: totalAdditions, deletions: totalDeletions })),
          files.map((file, index) => h('div', {
            key: `${file.path}:${index}`,
            className: 'dd-detail-file',
            title: file.path,
            onClick: () => { if (onShowDiff) onShowDiff() },
          },
          h(FileEntryIcon, { name: file.path.split('/').pop() || file.path, size: 14 }),
          h('span', { className: 'dd-tree-name' }, file.path),
          h(PlusMinus, { additions: file.additions, deletions: file.deletions }))))
      }

      // ------------------------------------------------- git tab
      function GitTab(props) {
        const sessionId = props.sessionId
        const useTabInfo = props.useTabInfo
        const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
        const actions = tabInfo && tabInfo.tab ? tabInfo.tab.actions : null
        const visible = tabInfo && tabInfo.tab ? tabInfo.tab.visible !== false : true
        const sidRef = useRef(sessionId)
        sidRef.current = sessionId
        const previewSeq = useRef(0)
        const loadStatusRef = useRef(null)

        const [status, setStatus] = useState(null)
        const [entries, setEntries] = useState([])
        const [repositories, setRepositories] = useState([])
        const [repo, setRepo] = useState(null)
        const [loading, setLoading] = useState(true)
        const [error, setError] = useState('')
        const [actionError, setActionError] = useState('')
        const [message, setMessage] = useState('')
        const [committing, setCommitting] = useState(false)
        const [changesOpen, setChangesOpen] = useState(true)
        const [graphOpen, setGraphOpen] = useState(true)
        const [collapsed, setCollapsed] = useState(() => new Set())
        const [autoRefresh, setAutoRefresh] = useState(false)
        const [selected, setSelected] = useState(null)
        const [bottomTab, setBottomTab] = useState('diff')
        const [preview, setPreview] = useState({ loading: false, error: '', diff: '', info: null, message: '', files: [] })
        const [paneHeight, setPaneHeight] = useState(300)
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
              const logRequest = { sessionId: sid, count: 80, skip: 0 }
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
        loadStatusRef.current = loadStatus

        useEffect(() => {
          setStatus(null)
          setEntries([])
          setRepositories([])
          setRepo(null)
          setLoading(true)
          setError('')
          setActionError('')
          setMessage('')
          setCommitting(false)
          setChangesOpen(true)
          setGraphOpen(true)
          setCollapsed(new Set())
          setAutoRefresh(false)
          setSelected(null)
          setBottomTab('diff')
          setPreview({ loading: false, error: '', diff: '', info: null, message: '', files: [] })
          setPaneHeight(300)
          setConfirm(null)
          previewSeq.current += 1
          void loadStatus(undefined, false)
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [sessionId])

        useEffect(() => {
          if (!autoRefresh || !visible) return undefined
          const timer = setInterval(() => { void loadStatusRef.current?.() }, 8000)
          return () => clearInterval(timer)
        }, [autoRefresh, visible])

        function toggleCollapse(key) {
          setCollapsed((prev) => {
            const next = new Set(prev)
            if (next.has(key)) next.delete(key)
            else next.add(key)
            return next
          })
        }

        function switchRepo(value) {
          previewSeq.current += 1
          setRepo(value)
          setSelected(null)
          setBottomTab('diff')
          setPreview({ loading: false, error: '', diff: '', info: null, message: '', files: [] })
          void loadStatus(value)
        }

        function closePreview() {
          previewSeq.current += 1
          setSelected(null)
          setPreview({ loading: false, error: '', diff: '', info: null, message: '', files: [] })
        }

        function startResize(event) {
          event.preventDefault()
          const startY = event.clientY
          const startHeight = paneHeight
          function onMove(moveEvent) {
            const maximum = Math.max(180, window.innerHeight * 0.7)
            setPaneHeight(Math.max(130, Math.min(maximum, startHeight + (startY - moveEvent.clientY))))
          }
          function onUp() {
            window.removeEventListener('mousemove', onMove)
            window.removeEventListener('mouseup', onUp)
          }
          window.addEventListener('mousemove', onMove)
          window.addEventListener('mouseup', onUp)
        }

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
          if (committing) return
          if (message.trim() === '') return
          if (stagedCount === 0) {
            setActionError('请先暂存要提交的更改')
            return
          }
          if (conflictCount > 0) {
            setActionError('有冲突文件，请先解决冲突')
            return
          }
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

        async function selectFile(group, entry) {
          const key = `${group.id}:${entry.path}`
          const untracked = (entry.xy || '') === '??'
          setSelected({ kind: 'file', key, groupId: group.id, path: entry.path, staged: group.staged, untracked })
          setBottomTab('diff')
          const seq = ++previewSeq.current
          if (untracked) {
            setPreview({ loading: false, error: '', diff: '', info: null, message: '', files: [] })
            return
          }
          setPreview({ loading: true, error: '', diff: '', info: null, message: '', files: [] })
          try {
            const result = await callApi('git.diff', { sessionId, ...(repo ? { repo } : {}), path: entry.path, staged: group.staged })
            if (seq !== previewSeq.current) return
            setPreview({ loading: false, error: '', diff: result.diff || '', info: null, message: '', files: [] })
          } catch (cause) {
            if (seq !== previewSeq.current) return
            setPreview({ loading: false, error: messageOf(cause), diff: '', info: null, message: '', files: [] })
          }
        }

        async function selectCommit(entry) {
          const key = `commit:${entry.hashFull}`
          setSelected({ kind: 'commit', key, entry })
          setBottomTab('details')
          const seq = ++previewSeq.current
          setPreview({ loading: true, error: '', diff: '', info: null, message: '', files: [] })
          try {
            const [diffRes, infoRes] = await Promise.all([
              callApi('git.commit-diff', { sessionId, ...(repo ? { repo } : {}), hash: entry.hashFull }),
              callApi('git.commit-info', { sessionId, ...(repo ? { repo } : {}), hash: entry.hashFull }).catch(() => null),
            ])
            if (seq !== previewSeq.current) return
            const diffText = diffRes.diff || ''
            const info = infoRes || {
              hash: entry.hash,
              hashFull: entry.hashFull,
              parents: entry.parents || [],
              author: entry.author || '',
              date: entry.date || '',
              subject: entry.subject || '',
              refs: entry.refNames || [],
              message: entry.subject || '',
            }
            setPreview({ loading: false, error: '', diff: diffText, info, message: info.message || '', files: parseDiffFiles(diffText) })
          } catch (cause) {
            if (seq !== previewSeq.current) return
            setPreview({ loading: false, error: messageOf(cause), diff: '', info: null, message: '', files: [] })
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
          const conflicts = []
          const staged = []
          const changes = []
          for (const entry of status && status.isRepo ? status.entries || [] : []) {
            const xy = entry.xy || ''
            const conflict = entry.unmerged === true || xy.includes('U') || xy === 'AA' || xy === 'DD'
            if (conflict) {
              conflicts.push(entry)
              continue
            }
            if (xy === '??') {
              changes.push(entry)
              continue
            }
            if (xy[0] && xy[0] !== ' ' && xy[0] !== '?') staged.push(entry)
            if (xy[1] && xy[1] !== ' ') changes.push(entry)
          }
          const build = (id, title, list, stagedGroup, merge) => {
            if (list.length === 0) return null
            let additions = 0
            let deletions = 0
            for (const entry of list) {
              const counts = merge ? (entry.staged || entry.unstaged) : (stagedGroup ? entry.staged : entry.unstaged)
              if (counts && counts.binary !== true) {
                additions += counts.additions || 0
                deletions += counts.deletions || 0
              }
            }
            return {
              id,
              title,
              staged: stagedGroup,
              merge: Boolean(merge),
              entries: list,
              tree: buildChangeTree(list),
              totals: { additions, deletions },
            }
          }
          return [
            build('merge', '冲突更改', conflicts, false, true),
            build('staged', '暂存的更改', staged, true, false),
            build('changes', '更改', changes, false, false),
          ].filter(Boolean)
        }, [status])

        const graphRows = useMemo(
          () => layoutGraph(entries.map((entry) => ({ hashFull: entry.hashFull, parents: entry.parents || [] }))),
          [entries])

        const stagedGroup = groups.find((group) => group.id === 'staged')
        const conflictGroup = groups.find((group) => group.id === 'merge')
        const changesGroup = groups.find((group) => group.id === 'changes')
        const stagedCount = stagedGroup ? stagedGroup.entries.length : 0
        const conflictCount = conflictGroup ? conflictGroup.entries.length : 0
        const changesCount = changesGroup ? changesGroup.entries.length : 0
        const branchLabel = status && status.isRepo
          ? (status.branch || (status.detached ? '(detached)' : '无分支'))
          : ''
        const markers = `${changesCount > 0 ? '*' : ''}${stagedCount > 0 ? '+' : ''}${conflictCount > 0 ? '!' : ''}`
        const canCommit = !committing && !loading && stagedCount > 0 && conflictCount === 0 && message.trim() !== ''
        const messagePlaceholder = `提交信息（Ctrl/Cmd+Enter 提交到 "${branchLabel || '当前分支'}"）`

        function renderFile(group, entry, depth) {
          const key = `${group.id}:${entry.path}`
          const xy = entry.xy || ''
          const counts = group.merge ? (entry.staged || entry.unstaged) : (group.staged ? entry.staged : entry.unstaged)
          const isUntracked = xy === '??'
          const isConflict = group.merge || xy.includes('U') || xy === 'AA' || xy === 'DD'
          const label = isConflict ? '!' : (isUntracked ? 'U' : statusLabelFor(xy, group.id))
          const cls = isConflict ? 'dd-git-conflict' : (isUntracked ? 'dd-git-untracked' : statusClassFor(xy, group.id))
          const discardable = group.id === 'changes' && xy !== '??' && !isConflict
          const isSelected = selected !== null && selected.kind === 'file' && selected.key === key
          const name = entry.name || String(entry.path).split('/').pop() || entry.path
          return h('div', {
            key: `file:${key}`,
            className: 'dd-tree-row' + (isSelected ? ' dd-tree-selected' : ''),
            style: { paddingLeft: `${8 + depth * 13}px` },
            title: entry.path,
            onClick: () => { void selectFile(group, entry) },
          },
          h('span', { className: 'dd-tree-chev' }),
          h(FileEntryIcon, { name, size: 14 }),
          h('span', { className: 'dd-tree-name' }, name),
          h('span', { className: `dd-tree-status ${cls}` }, label),
          counts && counts.binary !== true ? h('span', { className: 'dd-tree-counts' },
            `${counts.additions > 0 ? `+${counts.additions}` : ''}${counts.deletions > 0 ? ` −${counts.deletions}` : ''}`) : null,
          h('span', { className: 'dd-row-actions' },
            h('button', {
              type: 'button',
              className: 'dd-mini',
              title: '打开文件',
              onClick: (event) => { event.stopPropagation(); openChangedFile(entry) },
            }, '↗'),
            group.staged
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

        function renderDir(group, node, depth) {
          const compact = compactDirectory(node)
          const key = `dir:${group.id}:${compact.path}`
          const open = !collapsed.has(key)
          const rows = [h('div', {
            key,
            className: 'dd-tree-row dd-tree-dir',
            style: { paddingLeft: `${8 + depth * 13}px` },
            title: compact.name,
            onClick: () => toggleCollapse(key),
          },
          h('span', { className: 'dd-tree-chev', 'data-open': open ? 'true' : 'false' }, '▸'),
          h(FolderEntryIcon, { size: 14 }),
          h('span', { className: 'dd-tree-name' }, compact.name))]
          if (!open) return rows
          const childDirs = [...compact.dirs.values()].sort((a, b) => compareNames(a.name, b.name))
          const childFiles = [...compact.files].sort((a, b) => compareNames(a.name, b.name))
          for (const child of childDirs) rows.push(...renderDir(group, child, depth + 1))
          for (const file of childFiles) rows.push(renderFile(group, file, depth + 1))
          return rows
        }

        function renderTree(group) {
          const rows = []
          const dirs = [...group.tree.dirs.values()].sort((a, b) => compareNames(a.name, b.name))
          const files = [...group.tree.files].sort((a, b) => compareNames(a.name, b.name))
          for (const dir of dirs) rows.push(...renderDir(group, dir, 0))
          for (const file of files) rows.push(renderFile(group, file, 0))
          return h('div', { className: 'dd-change-tree' }, rows)
        }

        function renderGroup(group) {
          const key = `group:${group.id}`
          const open = !collapsed.has(key)
          return h('div', { key: group.id, className: 'dd-scm-group' },
            h('div', { className: 'dd-scm-group-head' },
              h('button', {
                type: 'button',
                className: 'dd-scm-toggle',
                onClick: () => toggleCollapse(key),
              },
              h('span', { className: 'dd-scm-chev', 'data-open': open ? 'true' : 'false' }, '▸'),
              group.title,
              h('span', { className: 'dd-count-pill' }, String(group.entries.length)),
              h(PlusMinus, { additions: group.totals.additions, deletions: group.totals.deletions })),
              h('div', { className: 'dd-scm-group-actions' },
                group.id === 'staged'
                  ? h('button', {
                    type: 'button',
                    className: 'dd-mini-link',
                    disabled: committing,
                    onClick: () => { void runGit('git.unstage', {}, '已取消全部暂存') },
                  }, '全部取消暂存')
                  : h('button', {
                    type: 'button',
                    className: 'dd-mini-link',
                    disabled: committing,
                    onClick: () => { void runGit('git.stage', {}, '已暂存全部更改') },
                  }, '全部暂存'))),
            open ? renderTree(group) : null)
        }

        function renderHistory() {
          if (entries.length === 0) return h('div', { className: 'dd-empty' }, '暂无提交记录')
          return h('div', { className: 'dd-history' }, entries.map((entry, index) => {
            const row = graphRows[index]
            const key = `commit:${entry.hashFull}`
            const isSelected = selected !== null && selected.kind === 'commit' && selected.key === key
            const color = row ? GRAPH_PALETTE[row.colorIndex % GRAPH_PALETTE.length] : '#4f9cf9'
            return h('div', {
              key,
              className: 'dd-graph-row' + (isSelected ? ' dd-tree-selected' : ''),
              title: entry.subject,
              onClick: () => { void selectCommit(entry) },
            },
            row ? h(GraphCell, { row }) : null,
            h('div', { className: 'dd-graph-main' },
              h('div', { className: 'dd-graph-line' },
                h(RefBadges, { names: entry.refNames || [], color }),
                h('span', { className: 'dd-graph-subject' }, entry.subject))))
          }))
        }

        function renderPane() {
          const isCommit = selected.kind === 'commit'
          const tabs = isCommit
            ? [{ id: 'details', label: '提交详情' }, { id: 'content', label: '内容' }, { id: 'diff', label: '差异' }]
            : [{ id: 'diff', label: '差异' }]
          const activeTab = isCommit ? bottomTab : 'diff'
          let body
          if (preview.loading) {
            body = h('div', { className: 'dd-empty' }, '加载中…')
          } else if (preview.error !== '') {
            body = h('div', { className: 'dd-error' }, preview.error)
          } else if (isCommit) {
            if (activeTab === 'details') {
              body = preview.info
                ? h(CommitDetailsCard, { info: preview.info, files: preview.files, onShowDiff: () => setBottomTab('diff') })
                : h('div', { className: 'dd-empty' }, '无提交信息')
            } else if (activeTab === 'content') {
              body = h('pre', { className: 'dd-commit-message' }, preview.message || (preview.info && preview.info.subject) || '')
            } else {
              body = preview.diff !== '' ? h(DiffView, { diff: preview.diff }) : h('div', { className: 'dd-empty' }, '该提交没有文件差异')
            }
          } else {
            body = preview.diff !== ''
              ? h(DiffView, { diff: preview.diff })
              : h('div', { className: 'dd-empty' }, selected.untracked ? '未跟踪文件：暂存后可查看差异。' : '没有差异')
          }
          return h('div', { className: 'dd-git-pane', style: { height: `${paneHeight}px`, maxHeight: '62%' } },
            h('div', { className: 'dd-pane-resizer', onMouseDown: startResize, title: '拖动调整预览高度' }),
            h('div', { className: 'dd-pane-head' },
              h('div', { className: 'dd-pane-tabs' }, tabs.map((tab) => h('button', {
                key: tab.id,
                type: 'button',
                className: 'dd-pane-tab' + (activeTab === tab.id ? ' dd-pane-tab-active' : ''),
                onClick: () => setBottomTab(tab.id),
              }, tab.label))),
              h('button', { type: 'button', className: 'dd-pane-close', title: '关闭预览', onClick: closePreview }, '✕')),
            h('div', { className: 'dd-pane-body' }, body))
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

        return h('div', { className: 'dd-root dd-git-root' },
          h('div', { className: 'dd-header' },
            repositories.length > 1 ? h('select', {
              className: 'dd-select',
              value: repo || '',
              title: '切换 Git 仓库',
              onChange: (event) => switchRepo(event.target.value),
            }, repositories.map((entry) => h('option', { key: entry.root, value: entry.root }, entry.name || entry.root))) : null,
            h('div', { className: 'dd-path', title: status && status.root ? status.root : '' }, 'Git'),
            h('button', { type: 'button', className: 'dd-btn', onClick: () => void loadStatus(), title: '刷新' }, '刷新')),
          actionError !== '' ? h('div', { className: 'dd-error' }, actionError) : null,
          h('div', { className: 'dd-git-scroll' },
            h('section', { className: 'dd-scm-section' },
              h('div', { className: 'dd-scm-head' },
                h('button', {
                  type: 'button',
                  className: 'dd-scm-toggle',
                  onClick: () => setChangesOpen(!changesOpen),
                },
                h('span', { className: 'dd-scm-chev', 'data-open': changesOpen ? 'true' : 'false' }, '▸'),
                '更改'),
                h('div', { className: 'dd-scm-actions' },
                  h('button', {
                    type: 'button',
                    className: 'dd-mini-link',
                    disabled: !canCommit,
                    onClick: () => { void commit() },
                    title: '提交',
                  }, committing ? '提交中…' : '提交'),
                  h('button', {
                    type: 'button',
                    className: 'dd-mini-link',
                    onClick: () => { void loadStatus() },
                    title: '刷新',
                  }, '刷新'))),
              changesOpen ? h('div', null,
                h('div', { className: 'dd-scm-message' },
                  h('textarea', {
                    className: 'dd-scm-message-input',
                    placeholder: messagePlaceholder,
                    rows: 1,
                    value: message,
                    disabled: committing,
                    "aria-label": messagePlaceholder,
                    onChange: (event) => setMessage(event.target.value),
                    onKeyDown: (event) => {
                      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                        event.preventDefault()
                        void commit()
                      }
                    },
                  }),
                  h('button', {
                    type: 'button',
                    className: 'dd-btn dd-btn-primary',
                    disabled: !canCommit,
                    onClick: () => { void commit() },
                  }, committing ? '提交中…' : '提交')),
                groups.length === 0
                  ? h('div', { className: 'dd-empty', style: { padding: '4px 12px 10px' } }, '工作区干净，没有待提交的更改。')
                  : groups.map((group) => renderGroup(group))) : null),
            h('section', { className: 'dd-scm-section' },
              h('div', { className: 'dd-scm-head' },
                h('button', {
                  type: 'button',
                  className: 'dd-scm-toggle',
                  onClick: () => setGraphOpen(!graphOpen),
                },
                h('span', { className: 'dd-scm-chev', 'data-open': graphOpen ? 'true' : 'false' }, '▸'),
                '提交图'),
                h('div', { className: 'dd-scm-actions' },
                  h('button', {
                    type: 'button',
                    className: 'dd-mini-link' + (autoRefresh ? ' dd-btn-active' : ''),
                    onClick: () => setAutoRefresh((value) => !value),
                    title: '自动刷新提交图',
                  }, autoRefresh ? '自动 · 开' : '自动'))),
              graphOpen ? h('div', { className: 'dd-graph-wrap' }, renderHistory()) : null)),
          h('div', { className: 'dd-git-footer' },
            h('div', { className: 'dd-git-footer-row' },
              h('span', { className: 'dd-branch-label' },
                h(BranchGlyph, { size: 12 }),
                `${branchLabel || '无分支'}${markers}`),
              h('span', { className: 'dd-upstream' }, status && status.isRepo && status.upstream
                ? `${status.upstream}${typeof status.ahead === 'number' ? ` · ${status.behind ?? 0}↓ ${status.ahead}↑` : ''}`
                : '无上游'))),
          selected !== null ? renderPane() : null,
          confirm !== null ? h(ConfirmDialog, {
            title: confirm.title,
            message: confirm.message,
            confirmLabel: confirm.confirmLabel,
            danger: confirm.danger,
            onCancel: confirm.onCancel,
            onConfirm: confirm.onConfirm,
          }) : null)
      }

      // ------------------------------------------------- model effort slider
      const EFFORT_EMPTY_SNAPSHOT = { current: null, groups: [] }
      const EFFORT_STARS = (() => {
        let seed = 0x9e3779b9
        const rand = () => {
          seed = (seed * 1664525 + 1013904223) >>> 0
          return seed / 4294967296
        }
        const stars = []
        for (let i = 0; i < 34; i += 1) {
          stars.push({
            left: `${(3 + rand() * 94).toFixed(2)}%`,
            top: `${(14 + rand() * 72).toFixed(2)}%`,
            size: `${(0.9 + rand() * 1.9).toFixed(2)}px`,
            dx: `${((rand() * 2 - 1) * 3).toFixed(2)}px`,
            dy: `${((rand() * 2 - 1) * 2).toFixed(2)}px`,
            delay: `${(-rand() * 2.6).toFixed(2)}s`,
            duration: `${(1.3 + rand() * 1.6).toFixed(2)}s`,
          })
        }
        return stars
      })()
      const EFFORT_SPARKS = (() => {
        let seed = 0x51f15e
        const rand = () => {
          seed = (seed * 1103515245 + 12345) >>> 0
          return seed / 4294967296
        }
        const sparks = []
        for (let i = 0; i < 20; i += 1) {
          const angle = (i / 20) * Math.PI * 2 + rand() * 0.6
          const radius = 15 + rand() * 10
          const size = 1.1 + rand() * 1.8
          const cx = 14 + Math.cos(angle) * radius
          const cy = 14 + Math.sin(angle) * radius * 0.82
          sparks.push({
            left: `${(cx - size / 2).toFixed(2)}px`,
            top: `${(cy - size / 2).toFixed(2)}px`,
            size: `${size.toFixed(2)}px`,
            dx: `${((rand() * 2 - 1) * 4).toFixed(2)}px`,
            dy: `${((rand() * 2 - 1) * 3).toFixed(2)}px`,
            delay: `${(-rand() * 2.2).toFixed(2)}s`,
            duration: `${(1.4 + rand() * 1.6).toFixed(2)}s`,
          })
        }
        return sparks
      })()

      function effortModelOf(state) {
        const current = state && state.current
        if (!current || typeof current.provider !== 'string' || typeof current.model !== 'string') return null
        const groups = state && Array.isArray(state.groups) ? state.groups : []
        for (const group of groups) {
          if (!group || group.id !== current.provider) continue
          const models = Array.isArray(group.models) ? group.models : []
          for (const model of models) {
            if (model && model.id === current.model) return model
          }
        }
        return null
      }

      function effortLevelsOf(state) {
        const model = effortModelOf(state)
        const efforts = model && model.reasoning && Array.isArray(model.reasoning.efforts) ? model.reasoning.efforts : []
        const levels = []
        for (const effort of efforts) {
          if (!effort || typeof effort.id !== 'string' || effort.id === '') continue
          levels.push({
            id: effort.id,
            name: typeof effort.name === 'string' && effort.name !== '' ? effort.name : effort.id,
          })
        }
        return levels
      }

      function currentEffortIdOf(state) {
        const current = state && state.current
        if (current && typeof current.reasoningEffort === 'string' && current.reasoningEffort !== '') return current.reasoningEffort
        const model = effortModelOf(state)
        const fallback = model && model.reasoning && model.reasoning.defaultEffort
        return typeof fallback === 'string' && fallback !== '' ? fallback : null
      }

      /**
       * Read the session's shared model directory (the same store the official
       * model menu uses) and keep the latest snapshot in React state. The
       * directory can be temporarily unavailable while the session scope is
       * attaching, so resolution retries a few times before giving up.
       */
      function useModelDirectory(modelDirectories, sessionId) {
        const [snapshot, setSnapshot] = useState(EFFORT_EMPTY_SNAPSHOT)
        const selectRef = useRef(null)
        useEffect(() => {
          let active = true
          let directory = null
          let unsubscribe = null
          let retryIndex = 0
          let retryTimer = null
          let lastLoadAt = 0
          const delays = [60, 240, 540, 960, 1500, 3000, 3000]
          function publish() {
            if (!active || directory === null) return
            try {
              const value = directory.store.getSnapshot()
              if (value && typeof value === 'object') setSnapshot(value)
            } catch { /* keep the previous snapshot */ }
          }
          function resolve() {
            if (!active) return null
            let fresh = null
            try {
              fresh = modelDirectories && typeof modelDirectories.directoryFor === 'function'
                ? modelDirectories.directoryFor(sessionId)
                : null
            } catch {
              fresh = null
            }
            if (!fresh || !fresh.store || typeof fresh.store.getSnapshot !== 'function') fresh = null
            if (fresh === directory) return directory
            if (unsubscribe !== null) {
              try { unsubscribe() } catch { /* ignore */ }
              unsubscribe = null
            }
            directory = fresh
            selectRef.current = directory !== null && typeof directory.select === 'function'
              ? (selection) => directory.select(selection)
              : null
            if (directory !== null) {
              retryIndex = 0
              try {
                unsubscribe = typeof directory.store.subscribe === 'function' ? directory.store.subscribe(publish) : null
              } catch {
                unsubscribe = null
              }
              publish()
              const now = Date.now()
              if (typeof directory.load === 'function' && now - lastLoadAt > 400) {
                lastLoadAt = now
                try { Promise.resolve(directory.load()).catch(() => { /* store surfaces errors */ }) } catch { /* ignore */ }
              }
            }
            return directory
          }
          function scheduleRetry() {
            if (!active || directory !== null || retryTimer !== null || retryIndex >= delays.length) return
            const delay = delays[retryIndex]
            retryIndex += 1
            retryTimer = setTimeout(() => {
              retryTimer = null
              if (resolve() === null) scheduleRetry()
            }, delay)
          }
          if (resolve() === null) scheduleRetry()
          return () => {
            active = false
            if (retryTimer !== null) clearTimeout(retryTimer)
            if (unsubscribe !== null) {
              try { unsubscribe() } catch { /* ignore */ }
            }
            selectRef.current = null
          }
        }, [modelDirectories, sessionId])
        return { snapshot, selectRef }
      }

      /**
       * Inline reasoning-effort slider rendered through the official
       * `conversation.input.model.options` slot, so it exists only while the
       * model menu is open. Drag previews; releasing commits through the same
       * per-session ModelDirectory the official menu uses.
       */
      function EffortSliderMenu(props) {
        const currentSettings = useSettings()
        const sessionId = props.sessionId
        const { snapshot, selectRef } = useModelDirectory(props.modelDirectories, sessionId)
        const levels = effortLevelsOf(snapshot)
        const currentId = currentEffortIdOf(snapshot)
        const currentIndexRaw = levels.findIndex((level) => level.id === currentId)
        const currentIndex = currentIndexRaw >= 0 ? currentIndexRaw : 0
        const [draftIndex, setDraftIndex] = useState(null)
        const [busy, setBusy] = useState(false)
        const [error, setError] = useState('')
        const draggingRef = useRef(false)
        const pendingIdRef = useRef(null)
        const pendingTimerRef = useRef(null)
        const trackRef = useRef(null)
        const rootRef = useRef(null)

        useEffect(() => {
          if (pendingIdRef.current !== null) {
            if (currentId === pendingIdRef.current) {
              pendingIdRef.current = null
              setDraftIndex(null)
            }
            return
          }
          if (!draggingRef.current) setDraftIndex(null)
        }, [currentId])

        useEffect(() => () => {
          if (pendingTimerRef.current !== null) {
            clearTimeout(pendingTimerRef.current)
            pendingTimerRef.current = null
          }
        }, [])

        // Replace the official effort row while the slider is enabled and the
        // model menu is open. The options slot renders as a flex child of the
        // same menu, so hiding the adjacent official row and ordering this
        // block right after the model row keeps the menu layout stable. All
        // changes are restored when the menu closes or the switch is turned off.
        useLayoutEffect(() => {
          const root = rootRef.current
          if (currentSettings.effortSlider === false || levels.length <= 1 || !root) return undefined
          const menu = root.closest('[role="menu"]')
          if (!menu) return undefined
          const directButtons = [...menu.children].filter((child) => (
            child.tagName === 'BUTTON' && child.getAttribute('role') === 'menuitem'
          ))
          const effortButton = directButtons.find((button) => {
            const label = button.querySelector('[class*="cellLabel"]')
            const text = (label ? label.textContent : button.textContent) || ''
            return /^(effort|推理等级)$/i.test(text.trim())
          }) || (directButtons.length > 1 ? directButtons[1] : null)
          if (!effortButton) return undefined

          const saved = []
          const remember = (node, prop, value) => {
            saved.push({ node, prop, value: node.style[prop] })
            node.style[prop] = value
          }
          const previousMarker = menu.getAttribute('data-dd-effort-menu')
          menu.setAttribute('data-dd-effort-menu', '1')
          remember(effortButton, 'display', 'none')
          remember(root, 'order', '1')

          const ownWrapper = root.parentElement
          const optionsWrapper = ownWrapper ? ownWrapper.parentElement : null
          if (optionsWrapper && ownWrapper && optionsWrapper.parentElement === menu) {
            const siblings = [...optionsWrapper.children]
            const index = siblings.indexOf(ownWrapper)
            if (index > 0) {
              const pushOrder = (node) => {
                if (!node || node.nodeType !== 1) return
                if (window.getComputedStyle(node).display === 'contents') {
                  for (const child of node.children) pushOrder(child)
                  return
                }
                remember(node, 'order', '2')
              }
              for (const sibling of siblings.slice(0, index)) pushOrder(sibling)
            }
          }

          return () => {
            for (let i = saved.length - 1; i >= 0; i -= 1) {
              const entry = saved[i]
              entry.node.style[entry.prop] = entry.value
            }
            if (previousMarker === null) menu.removeAttribute('data-dd-effort-menu')
            else menu.setAttribute('data-dd-effort-menu', previousMarker)
          }
        }, [currentSettings.effortSlider, levels.length, sessionId])

        if (currentSettings.effortSlider === false) return null
        // A model with zero or one effort level is not adjustable; keep the
        // native model menu untouched instead of showing an empty slider.
        if (levels.length <= 1) return null

        const locked = props.locked === true
        const interactionBlocked = locked || busy
        const displayIndex = draftIndex !== null && draftIndex >= 0 && draftIndex < levels.length
          ? draftIndex
          : currentIndex
        const displayLevel = levels[displayIndex]
        const pct = levels.length <= 1 ? 0 : displayIndex / (levels.length - 1)
        const atTop = displayIndex === levels.length - 1
        const energy = pct <= 0 ? 0 : Math.min(1, 0.4 + 0.6 * pct)
        const showEnergy = energy > 0.02

        function indexFromPointer(event) {
          const track = trackRef.current
          if (!track) return displayIndex
          const rect = track.getBoundingClientRect()
          const knob = 28
          const usable = Math.max(1, rect.width - knob)
          const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left - knob / 2) / usable))
          return Math.round(ratio * (levels.length - 1))
        }

        function commitIndex(index) {
          if (interactionBlocked || index < 0 || index >= levels.length) return
          const level = levels[index]
          const current = snapshot && snapshot.current
          if (!current || typeof current.provider !== 'string' || typeof current.model !== 'string') {
            setError('模型目录尚未就绪')
            setDraftIndex(null)
            return
          }
          if (currentEffortIdOf(snapshot) === level.id) {
            setDraftIndex(null)
            return
          }
          if (typeof selectRef.current !== 'function') {
            setError('模型目录不可用，无法写入档位')
            setDraftIndex(null)
            return
          }
          setBusy(true)
          setError('')
          setDraftIndex(index)
          pendingIdRef.current = level.id
          let result
          try {
            result = selectRef.current({
              provider: current.provider,
              model: current.model,
              reasoningEffort: level.id,
            })
          } catch (cause) {
            result = Promise.reject(cause)
          }
          Promise.resolve(result).then((outcome) => {
            if (outcome && outcome.ok === false) {
              const raw = outcome.error
              const message = typeof raw === 'string'
                ? raw
                : (raw && typeof raw.message === 'string' ? raw.message : '选择推理档位失败')
              throw new Error(message)
            }
            if (pendingTimerRef.current !== null) clearTimeout(pendingTimerRef.current)
            pendingTimerRef.current = setTimeout(() => {
              pendingTimerRef.current = null
              if (pendingIdRef.current === level.id) {
                pendingIdRef.current = null
                setDraftIndex(null)
              }
            }, 5000)
          }).catch((cause) => {
            pendingIdRef.current = null
            if (pendingTimerRef.current !== null) {
              clearTimeout(pendingTimerRef.current)
              pendingTimerRef.current = null
            }
            const message = messageOf(cause)
            setError(message)
            setDraftIndex(null)
            if (typeof props.reportFailure === 'function') {
              try { props.reportFailure(message) } catch { /* ignore */ }
            }
          }).finally(() => {
            setBusy(false)
          })
        }

        function onPointerDown(event) {
          if (interactionBlocked) return
          event.preventDefault()
          event.stopPropagation()
          const index = indexFromPointer(event)
          draggingRef.current = true
          setDraftIndex(index)
          try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
        }

        function onPointerMove(event) {
          if (!draggingRef.current || interactionBlocked) return
          event.preventDefault()
          event.stopPropagation()
          const index = indexFromPointer(event)
          setDraftIndex((previous) => (previous === index ? previous : index))
        }

        function onPointerUp(event) {
          if (!draggingRef.current) return
          event.preventDefault()
          event.stopPropagation()
          draggingRef.current = false
          try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* ignore */ }
          const index = indexFromPointer(event)
          setDraftIndex(index)
          commitIndex(index)
        }

        function onPointerCancel(event) {
          if (!draggingRef.current) return
          event.preventDefault()
          event.stopPropagation()
          draggingRef.current = false
          setDraftIndex(null)
        }

        function onKeyDown(event) {
          if (interactionBlocked) return
          let next = displayIndex
          if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') next -= 1
          else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') next += 1
          else if (event.key === 'Home') next = 0
          else if (event.key === 'End') next = levels.length - 1
          else return
          event.preventDefault()
          event.stopPropagation()
          next = Math.max(0, Math.min(levels.length - 1, next))
          if (next === displayIndex) return
          setDraftIndex(next)
          commitIndex(next)
        }

        const pctText = (pct * 100).toFixed(2)
        const fillWidth = `calc(14px + ${pctText}% - ${(pct * 28).toFixed(2)}px)`
        const knobLeft = `calc(${pctText}% - ${(pct * 28).toFixed(2)}px)`
        const auraLeft = `calc(${pctText}% - ${(pct * 28 + 14).toFixed(2)}px)`
        const tickLeft = (index) => {
          const fraction = levels.length <= 1 ? 0 : index / (levels.length - 1)
          return `calc(14px + ${(fraction * 100).toFixed(2)}% - ${(fraction * 28).toFixed(2)}px)`
        }
        return h('div', { ref: rootRef, className: 'dd-effort-menu', 'data-effort-slider': sessionId || '' },
          h('div', { className: 'dd-effort-head' },
            h('span', { className: 'dd-effort-title' }, '推理等级'),
            h('span', { className: 'dd-effort-value' }, displayLevel ? displayLevel.name : '—')),
          h('div', {
            ref: trackRef,
            className: 'dd-effort-track' + (locked ? ' dd-effort-locked' : '') + (atTop ? ' dd-effort-top' : ''),
            style: { '--dd-energy': energy.toFixed(3) },
            role: 'slider',
            tabIndex: locked ? -1 : 0,
            'aria-label': '推理等级',
            'aria-disabled': locked ? 'true' : undefined,
            'aria-valuemin': 0,
            'aria-valuemax': Math.max(0, levels.length - 1),
            'aria-valuenow': displayIndex,
            'aria-valuetext': displayLevel ? displayLevel.name : '',
            onPointerDown,
            onPointerMove,
            onPointerUp,
            onPointerCancel,
            onKeyDown,
            onClick: (event) => { event.preventDefault(); event.stopPropagation() },
          },
          h('div', { className: 'dd-effort-lane' },
            h('div', { className: 'dd-effort-fill', style: { width: fillWidth } },
              atTop ? h('div', { className: 'dd-effort-shine' }) : null,
              showEnergy ? h('div', { className: 'dd-effort-stars' },
                EFFORT_STARS.map((star, index) => h('span', {
                  key: index,
                  className: 'dd-effort-star',
                  style: {
                    left: star.left,
                    top: star.top,
                    width: star.size,
                    height: star.size,
                    '--dx': star.dx,
                    '--dy': star.dy,
                    '--delay': star.delay,
                    '--d': star.duration,
                  },
                }))) : null),
            showEnergy ? h('div', { className: 'dd-effort-aura', style: { left: auraLeft } }) : null,
            ...levels.map((level, index) => h('span', {
              key: level.id,
              className: 'dd-effort-tick' + (index <= displayIndex ? ' dd-effort-tick-on' : ''),
              style: { left: tickLeft(index) },
            })),
            h('div', { className: 'dd-effort-knob', style: { left: knobLeft } }),
            showEnergy ? h('div', { className: 'dd-effort-sparks', style: { left: knobLeft } },
              EFFORT_SPARKS.map((spark, index) => h('span', {
                key: index,
                className: 'dd-effort-spark',
                style: {
                  left: spark.left,
                  top: spark.top,
                  width: spark.size,
                  height: spark.size,
                  '--dx': spark.dx,
                  '--dy': spark.dy,
                  '--delay': spark.delay,
                  '--d': spark.duration,
                },
              }))) : null)),
          error !== '' ? h('div', { className: 'dd-effort-error', role: 'status' }, error) : null,
          levels.length > 1 ? h('div', { className: 'dd-effort-scale' },
            levels.map((level, index) => h('span', {
              key: level.id,
              className: 'dd-effort-scale-label' + (index === displayIndex ? ' dd-effort-scale-active' : ''),
              style: { left: `${(index / (levels.length - 1)) * 100}%` },
            }, level.name))) : null)
      }

      // -------------------------------------------------------- settings console
      function SettingsConsole(props) {
        const state = useSettings()
        const [phase, setPhase] = useState('idle')
        const [error, setError] = useState('')

        if (props && props.view === 'summary') {
          return h('span', null, '直链下载 · 工作区文件管理 · 扩展文件预览 · Git · 侧边栏管理 · 推理等级滑条')
        }

        const rows = [
          {
            key: 'directDownload',
            title: '直链下载',
            description: '在文件「⋯」菜单里添加「直链下载」：通过受登录保护的流式 HTTP 路由下载原文件，没有 32 MiB 上限，支持断点续传。',
          },
          {
            key: 'sidebarFiles',
            title: '工作区文件管理',
            description: '在右侧栏的引导页里添加「工作区文件管理」标签：文件树、搜索、上传、下载、新建/重命名/删除，并显示 Git 状态标记；文件打开后的预览与编辑由「扩展文件预览」开关控制。',
          },
          {
            key: 'extendedPreview',
            title: '扩展文件预览',
            description: '统一控制插件提供的文件预览与编辑：开启时优先用插件标签页打开文件，支持代码语法高亮（预览和编辑）、Markdown/HTML/JSON 预览以及 MP4 等视频播放；关闭后插件不再接管，文件全部交回 DSH 原生预览。',
          },
          {
            key: 'sidebarGit',
            title: 'Git',
            description: '在右侧栏的引导页里添加「Git」标签：查看更改、暂存/取消暂存、丢弃、提交、提交历史与差异。',
          },
          {
            key: 'sidebarManager',
            title: '侧边栏管理',
            description: '把右侧栏的启动页换成可管理的版本：点页面上的「管理」可以显示/隐藏各插件的侧边栏入口，并用 ↑/↓ 手动排序；关闭后恢复 DSH 原生启动页。',
          },
          {
            key: 'effortSlider',
            title: '推理等级滑条',
            description: '用一条推理等级滑条替代模型管理菜单中的官方「推理等级」行（只在打开模型菜单且模型有多个推理档位时出现）：拖动松手切换到对应档位；单档位或不支持调节的模型保持 DSH 原样。',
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
            h('div', { style: { fontSize: '16px', fontWeight: 600, lineHeight: '24px' } }, 'DSH 工具箱 控制台'),
            h('div', { style: { marginTop: '4px', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary, #888)' } },
              '侧边栏的「工作区文件管理」和「Git」标签在右侧栏的引导页中打开。')),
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
          style.setAttribute('data-dsh-toolbox', '')
          style.textContent = SIDEBAR_CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'dsh-toolbox: styles')

        // File context menu: 直链下载 (switchable).
        ctx.inject(['contextMenus'], (scope) => {
          const menus = scope.contextMenus
          if (!menus || typeof menus.register !== 'function') return
          scope.effect(() => menus.register({
            id: 'dsh-toolbox.file',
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
          }), 'dsh-toolbox: file menu')
        })

        // Right sidebar: Files, Git and the plugin file preview/editor tab.
        // The editor tab is controlled by the extendedPreview switch; when it
        // is off, files fall back to DSH's native document preview.
        ctx.inject(['sidebarRightTabs', 'slots', 'sidebarRight'], (scope) => {
          const tabs = scope.sidebarRightTabs
          const slots = scope.slots
          const right = scope.sidebarRight
          if (!tabs || typeof tabs.register !== 'function' || !slots
            || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
          const registrations = { files: null, git: null, editor: null, guide: null }
          const kinds = { files: FILES_KIND, git: GIT_KIND, editor: EDITOR_KIND }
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
            const tabDispose = scope.effect(() => tabs.register(definition), `dsh-toolbox: tab ${definition.id}`)
            const bodyDispose = scope.effect(() => slots.inject('sidebar.right.pane.tab', () => slots.register({
              name: 'sidebar.right.pane.tab',
              key: definition.id,
            }, Body)), `dsh-toolbox: tab body ${definition.id}`)
            const titleDispose = Title === undefined
              ? null
              : scope.effect(() => slots.inject('sidebar.right.pane.tab.title', () => slots.register({
                name: 'sidebar.right.pane.tab.title',
                key: definition.id,
              }, Title)), `dsh-toolbox: tab title ${definition.id}`)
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
            }, GuidePage)), 'dsh-toolbox: sidebar guide manager')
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
            title: () => '工作区文件管理',
            guide: [{
              id: 'files',
              order: 20,
              title: () => '工作区文件管理',
              description: () => '浏览、搜索、上传并管理工作区文件',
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
              if (settings.extendedPreview === false) return false
              const parsed = parseFileAddress(address)
              if (parsed === undefined) return false
              return isTextPath(parsed.path) || isVideoPath(parsed.path)
            },
            title: (address) => fileAddressTitle(address),
          }
          const reconcile = () => {
            if (settings.sidebarFiles) startTab('files', filesDefinition, FilesTab, FilesTabTitle)
            else stopTab('files')
            if (settings.sidebarGit) startTab('git', gitDefinition, GitTab, GitTabTitle)
            else stopTab('git')
            if (settings.extendedPreview !== false) startTab('editor', editorDefinition, EditorTab, EditorTabTitle)
            else stopTab('editor')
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
          }, 'dsh-toolbox: sidebar tab switches')
          void ensureSettings()
        })

        // Model management menu: an inline reasoning-effort slider. The slot
        // renders only while the model menu is open, so it never appears
        // anywhere else in the app.
        ctx.inject(['slots', 'sessions', 'modelDirectories', 'remote', 'remote:session'], (scope) => {
          const modelDirectories = scope.modelDirectories
          const slots = scope.slots
          if (!modelDirectories || typeof modelDirectories.directoryFor !== 'function' || !slots) return
          const EffortEntry = (props) => h(EffortSliderMenu, { ...props, modelDirectories })
          scope.effect(() => slots.inject('conversation.input.model.options', () => slots.register({
            name: 'conversation.input.model.options',
            id: 'dsh-toolbox.effort-slider',
            order: 60,
            label: () => '推理等级',
          }, EffortEntry)), 'dsh-toolbox: model menu effort slider')
        })

        // Plugin manager page: feature console.
        ctx.inject(['slots'], (scope) => {
          const slots = scope.slots
          if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
          slots.inject('plugins.bundle.config', () => slots.register({
            name: 'plugins.bundle.config',
            key: 'dsh-toolbox',
          }, SettingsConsole))
        })
      }

      exports.apply = apply
      exports.inject = inject
      return module.exports
    },
  })
})()

/**
 * dsh-direct-download — host half.
 *
 * Registers authenticated same-origin routes on DSH's webServer service:
 *
 *   GET|HEAD /api/direct-download?sessionId=…&path=…
 *       Streams a regular file from the local filesystem with
 *       Content-Disposition: attachment and HTTP Range support, bypassing the
 *       32 MiB in-memory `workspaceFiles/readBytes` cap used by DSH's built-in
 *       Download menu.
 *
 *   GET|HEAD|POST /api/dsh-direct-download/settings
 *       Reads/writes the per-profile feature switches
 *       ({ directDownload, messageEdit }).
 *
 *   POST /api/dsh-direct-download/edit { sessionId, messageId, text }
 *       ChatGPT-style message edit: forks the session immediately before the
 *       given user message as a `rewind` child (takes the source's place),
 *       sends the edited text to the child, and archives the source session.
 *
 * Security: every route uses webServer `auth: 'required'` and the handlers
 * require the owner principal; cross-site requests are refused. Paths are
 * checked after realpath against the requesting Session's authorized workspace
 * root(s), hidden segments are refused, and files are opened with O_NOFOLLOW.
 */
import { constants, createReadStream, closeSync, fstatSync, openSync, realpathSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'

export const name = 'dsh-direct-download'

const DOWNLOAD_ROUTE = '/api/direct-download'
const SETTINGS_ROUTE = '/api/dsh-direct-download/settings'
const EDIT_ROUTE = '/api/dsh-direct-download/edit'
const NUL = '\0'
const MAX_PATH_LENGTH = 4096
const MAX_EDIT_BODY_BYTES = 256 * 1024
const MAX_EDIT_TEXT_LENGTH = 200_000
const SETTINGS_FILENAME = 'dsh-direct-download.json'
const DEFAULT_SETTINGS = Object.freeze({ directDownload: true, messageEdit: true })

/** Optional extra download roots, opt-in only via env (never the shared parent). */
function extraRoots() {
  const env = process.env.DSH_DIRECT_DOWNLOAD_ROOTS
  if (env === undefined || env.trim() === '') return []
  return env.split(':').map(s => s.trim()).filter(Boolean)
}

const MIME = {
  '.apk': 'application/vnd.android.package-archive',
  '.zip': 'application/zip',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.exe': 'application/x-msdownload',
  '.dmg': 'application/x-apple-diskimage',
  '.iso': 'application/x-iso9660-image',
}

function mimeOf(fileName) {
  const dot = fileName.lastIndexOf('.')
  if (dot < 0) return 'application/octet-stream'
  return MIME[fileName.slice(dot).toLowerCase()] ?? 'application/octet-stream'
}

function contentDisposition(fileName) {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
  const utf8 = encodeURIComponent(fileName)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`
}

function isInside(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`)
}

function realRoot(root) {
  try { return realpathSync(root) } catch { return undefined }
}

/** Hidden files or directories (any segment starting with `.`) never leave the host. */
function hasHiddenSegment(pathFromRoot) {
  return pathFromRoot.split(sep).some(segment => segment.startsWith('.') && segment !== '.' && segment !== '..')
}

function fail(res, status, text) {
  if (res.headersSent) { res.destroy(); return }
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(text)
}

function json(res, status, body) {
  if (res.headersSent) { res.destroy(); return }
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(text),
  })
  res.end(text)
}

/** Admit only the owner principal and refuse cross-site browser requests. */
function admit(req, res, peer) {
  if (peer === undefined || peer.principal?.kind !== 'owner') {
    fail(res, 403, 'owner required')
    return false
  }
  const fetchSite = req.headers['sec-fetch-site']
  if (typeof fetchSite === 'string' && fetchSite === 'cross-site') {
    fail(res, 403, 'cross-site request rejected')
    return false
  }
  return true
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0
    let tooLarge = false
    const chunks = []
    req.on('data', (chunk) => {
      if (tooLarge) return
      size += chunk.length
      if (size > MAX_EDIT_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) {
        rejectBody(Object.assign(new Error('request body too large'), { status: 413 }))
        return
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolveBody(text.trim() === '' ? {} : JSON.parse(text))
      } catch {
        rejectBody(Object.assign(new Error('invalid JSON body'), { status: 400 }))
      }
    })
    req.on('error', rejectBody)
  })
}

function parseRange(header, size) {
  if (!header) return { kind: 'none' }
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim())
  if (!match || (match[1] === '' && match[2] === '')) return { kind: 'invalid' }
  let start
  let end
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' }
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Number(match[2])
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
      return { kind: 'unsatisfiable' }
    }
    end = Math.min(end, size - 1)
  }
  return { kind: 'partial', start, end }
}

/** Per-profile feature switches, stored beside the profile manifest. */
function settingsFilePath(ctx) {
  const profileDir = ctx.get?.('profileContext')?.dir
  const base = typeof profileDir === 'string' && profileDir !== ''
    ? profileDir
    : (process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  return join(base, SETTINGS_FILENAME)
}

function normalizeSettings(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    directDownload: typeof source.directDownload === 'boolean' ? source.directDownload : DEFAULT_SETTINGS.directDownload,
    messageEdit: typeof source.messageEdit === 'boolean' ? source.messageEdit : DEFAULT_SETTINGS.messageEdit,
  }
}

async function readSettings(ctx) {
  try {
    const text = await readFile(settingsFilePath(ctx), 'utf8')
    return normalizeSettings(JSON.parse(text))
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

async function writeSettings(ctx, next) {
  const file = settingsFilePath(ctx)
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

function errorStatus(code) {
  switch (code) {
    case 'session/not-found': return 404
    case 'session/fork-unavailable': return 409
    case 'session/agent-busy': return 409
    case 'gateway/bad-request': return 400
    case 'session/attachment-invalid': return 400
    case 'gateway/forbidden': return 403
    default: return 500
  }
}

function describeError(error, fallback) {
  const code = typeof error?.code === 'string' ? error.code : undefined
  const message = error instanceof Error && error.message !== '' ? error.message : (fallback ?? '操作失败')
  return { status: code === undefined ? 500 : errorStatus(code), code, message }
}

/**
 * Inspect whether one user message is the first human message of its Session.
 * Used when the first turn has no completed prefix for a `message-before` fork:
 * that case falls back to a brand-new Session started with the edited text.
 * @returns `{ available: false }` when no Session observation service exists.
 */
async function inspectTargetMessage(ctx, sessionId, messageId) {
  const query = ctx.get?.('sessionQuery')
  if (query === undefined || typeof query.observeSession !== 'function') return { available: false }
  let observation
  try {
    observation = await query.observeSession(sessionId)
  } catch {
    return { available: false }
  }
  try {
    const header = observation?.header
    const total = typeof observation?.persistedEventCount === 'number'
      ? observation.persistedEventCount
      : (typeof observation?.cursor === 'number' ? observation.cursor + 1 : undefined)
    let events = []
    if (typeof total === 'number' && typeof observation?.data?.readEvents === 'function') {
      events = await observation.data.readEvents(0, total)
    } else if (Array.isArray(observation?.events)) {
      events = observation.events
    }
    const targetIndex = events.findIndex(event => event?.type === 'user/message' && event?.data?.id === messageId)
    const firstHuman = targetIndex >= 0 && !events.slice(0, targetIndex).some(event =>
      event?.type === 'user/message' && event?.data?.source?.kind === 'user')
    return { available: true, found: targetIndex >= 0, firstHuman, header }
  } catch {
    return { available: false }
  } finally {
    try { observation?.[Symbol.dispose]?.() } catch { /* already disposed */ }
  }
}

async function handleDownload(ctx, req, res, peer) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD')
    fail(res, 405, 'method not allowed')
    return
  }
  if (!admit(req, res, peer)) return
  const settings = await readSettings(ctx)
  if (!settings.directDownload) {
    fail(res, 403, 'direct download is disabled')
    return
  }
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  const sessionId = url.searchParams.get('sessionId')
  const rawPath = url.searchParams.get('path')
  if (!sessionId || !rawPath || rawPath.length > MAX_PATH_LENGTH || rawPath.includes(NUL)) {
    fail(res, 400, 'missing or invalid sessionId/path')
    return
  }

  // Authorize the requesting Session and determine its workspace root(s).
  const scope = await ctx.get('workspaceFiles')?.scopeOf?.(sessionId)
  if (scope === undefined) {
    fail(res, 403, 'unknown session')
    return
  }
  let roots = []
  // 0.3.x: { workspaceRoot }; 0.4.x: { roots: [{ host, rootDir }] }
  if (typeof scope.workspaceRoot === 'string') roots.push(scope.workspaceRoot)
  if (Array.isArray(scope.roots)) {
    for (const binding of scope.roots) {
      if (binding?.host?.kind === 'local' && typeof binding.rootDir === 'string') {
        roots.push(binding.rootDir)
      }
    }
  }
  for (const root of extraRoots()) roots.push(root)
  const realRoots = [...new Set(roots.map(realRoot).filter(Boolean))]
  if (realRoots.length === 0) {
    fail(res, 403, 'no authorized root')
    return
  }

  let candidate = rawPath
  if (!isAbsolute(candidate)) candidate = resolve(realRoots[0], candidate)
  let real
  try {
    real = realpathSync(candidate)
  } catch {
    fail(res, 404, 'file not found')
    return
  }
  const matchedRoot = realRoots.find(root => isInside(real, root))
  if (matchedRoot === undefined) {
    fail(res, 403, 'path outside authorized roots')
    return
  }
  if (hasHiddenSegment(relative(matchedRoot, real))) {
    fail(res, 403, 'hidden path refused')
    return
  }
  let fd
  try {
    // O_NOFOLLOW closes the realpath→open swap window for the final component.
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    fail(res, 404, 'file not found')
    return
  }
  const info = fstatSync(fd)
  if (!info.isFile()) {
    closeSync(fd)
    fail(res, 403, 'not a regular file')
    return
  }

  const size = info.size
  const range = parseRange(req.headers.range, size)
  if (range.kind === 'invalid') {
    closeSync(fd)
    fail(res, 400, 'invalid range')
    return
  }
  if (range.kind === 'unsatisfiable') {
    closeSync(fd)
    res.writeHead(416, {
      'Content-Range': `bytes */${size}`,
      'Cache-Control': 'private, no-store',
    })
    res.end()
    return
  }

  const start = range.kind === 'partial' ? range.start : 0
  const end = range.kind === 'partial' ? range.end : Math.max(0, size - 1)
  const length = size === 0 ? 0 : end - start + 1
  const fileName = basename(real)
  const headers = {
    'Content-Type': mimeOf(fileName),
    'Content-Disposition': contentDisposition(fileName),
    'Content-Length': String(length),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Accel-Buffering': 'no',
  }
  if (range.kind === 'partial') headers['Content-Range'] = `bytes ${start}-${end}/${size}`
  res.writeHead(range.kind === 'partial' ? 206 : 200, headers)
  if (req.method === 'HEAD' || length === 0) {
    closeSync(fd)
    res.end()
    return
  }

  const stream = createReadStream('', { fd, start, end, autoClose: true, highWaterMark: 256 * 1024 })
  res.on('close', () => stream.destroy())
  stream.on('error', () => { if (!res.writableEnded) res.destroy() })
  stream.pipe(res)
}

async function handleSettings(ctx, req, res, peer) {
  if (!admit(req, res, peer)) return
  if (req.method === 'GET' || req.method === 'HEAD') {
    const settings = await readSettings(ctx)
    json(res, 200, { ok: true, settings, defaults: { ...DEFAULT_SETTINGS } })
    return
  }
  if (req.method === 'POST') {
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      json(res, error?.status ?? 400, { ok: false, error: error?.message ?? 'invalid body' })
      return
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      json(res, 400, { ok: false, error: 'invalid settings payload' })
      return
    }
    const current = await readSettings(ctx)
    const next = normalizeSettings({
      directDownload: typeof body.directDownload === 'boolean' ? body.directDownload : current.directDownload,
      messageEdit: typeof body.messageEdit === 'boolean' ? body.messageEdit : current.messageEdit,
    })
    try {
      await writeSettings(ctx, next)
    } catch (error) {
      ctx.logger?.warn?.('dsh-direct-download: settings write failed: %s', String(error))
      json(res, 500, { ok: false, error: `无法保存设置：${error?.message ?? error}` })
      return
    }
    json(res, 200, { ok: true, settings: next })
    return
  }
  res.setHeader('Allow', 'GET, HEAD, POST')
  fail(res, 405, 'method not allowed')
}

async function handleEdit(ctx, req, res, peer) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    fail(res, 405, 'method not allowed')
    return
  }
  if (!admit(req, res, peer)) return
  const settings = await readSettings(ctx)
  if (!settings.messageEdit) {
    json(res, 403, { ok: false, error: '消息编辑功能已关闭，请先在插件控制台开启' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    json(res, error?.status ?? 400, { ok: false, error: error?.message ?? 'invalid body' })
    return
  }
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
  const messageId = typeof body?.messageId === 'string' ? body.messageId : ''
  const text = typeof body?.text === 'string' ? body.text : ''
  if (sessionId === '' || sessionId.length > 200 || messageId === '' || messageId.length > 200) {
    json(res, 400, { ok: false, error: 'invalid sessionId/messageId' })
    return
  }
  if (text.trim() === '' || text.length > MAX_EDIT_TEXT_LENGTH || text.includes(NUL)) {
    json(res, 400, { ok: false, error: '消息内容不能为空或过长' })
    return
  }
  const controller = ctx.get('sessionController')
  if (controller === undefined
    || typeof controller.forkSession !== 'function'
    || typeof controller.prompt !== 'function') {
    json(res, 503, { ok: false, error: '当前 DSH 版本不支持消息编辑（缺少 sessionController）' })
    return
  }

  // 1. Fork a rewind child immediately before the original user message.
  let childId
  try {
    const forked = await controller.forkSession(sessionId, () => ({
      cut: { kind: 'message-before', messageId },
      meta: { origin: 'rewind', parentSession: sessionId },
    }))
    childId = forked?.sessionId
    if (typeof childId !== 'string' || childId === '') {
      throw new Error('fork did not return a session id')
    }
  } catch (error) {
    const info = describeError(error, '无法创建编辑分支')
    let handled = false
    if (info.code === 'session/fork-unavailable' && typeof controller.create === 'function') {
      // The very first user message of a Session has no completed prefix to
      // fork from. Editing it replaces the conversation with a fresh Session
      // seeded by the edited text instead of a rewind child.
      const inspected = await inspectTargetMessage(ctx, sessionId, messageId)
      if (inspected.available && inspected.found && inspected.firstHuman) {
        const createRequest = {}
        if (typeof inspected.header?.agentPreset === 'string' && inspected.header.agentPreset !== '') {
          createRequest.agentPreset = inspected.header.agentPreset
        }
        let workspaceId
        try {
          workspaceId = ctx.get('workspaceRegistry')?.resolveBySession?.(sessionId)?.id
        } catch { /* workspace lookup is optional */ }
        if (typeof workspaceId === 'string' && workspaceId !== '') createRequest.workspaceId = workspaceId
        else if (typeof inspected.header?.cwd === 'string' && inspected.header.cwd !== '') createRequest.cwd = inspected.header.cwd
        try {
          const created = await controller.create(createRequest)
          if (typeof created?.sessionId === 'string' && created.sessionId !== '') {
            childId = created.sessionId
            handled = true
          }
        } catch (createError) {
          const createInfo = describeError(createError, '无法创建新的会话')
          ctx.logger?.warn?.('dsh-direct-download: create fallback failed: %s %s', String(createInfo.code ?? ''), createInfo.message)
          json(res, createInfo.status, { ok: false, error: createInfo.message, ...(createInfo.code === undefined ? {} : { code: createInfo.code }) })
          return
        }
      }
    }
    if (!handled && childId === undefined) {
      ctx.logger?.warn?.('dsh-direct-download: fork failed: %s %s', String(info.code ?? ''), info.message)
      json(res, info.status, { ok: false, error: info.message, ...(info.code === undefined ? {} : { code: info.code }) })
      return
    }
  }

  // 2. Send the edited text to the child so the model answers from the new prefix.
  try {
    await controller.prompt({
      requestId: randomUUID(),
      sessionId: childId,
      mode: 'queue',
      content: [{ type: 'text', text }],
    }, AbortSignal.timeout(30_000))
  } catch (error) {
    const info = describeError(error, '无法发送编辑后的消息')
    ctx.logger?.warn?.('dsh-direct-download: prompt failed: %s %s', String(info.code ?? ''), info.message)
    json(res, info.status, {
      ok: false,
      error: info.message,
      ...(info.code === undefined ? {} : { code: info.code }),
      sessionId: childId,
    })
    return
  }

  // 3. Archive the source Session so the rewind child takes its place.
  let archived = false
  try {
    const registry = ctx.get('workspaceRegistry')
    if (registry !== undefined && typeof registry.archiveSession === 'function') {
      await registry.archiveSession(sessionId, { stopActivity: true })
      archived = true
    }
  } catch (error) {
    ctx.logger?.warn?.('dsh-direct-download: archive source failed: %s', String(error))
  }
  json(res, 200, { ok: true, sessionId: childId, archived })
}

export function apply(ctx) {
  const register = (scope, server) => {
    const routes = [
      [DOWNLOAD_ROUTE, (req, res, peer) => handleDownload(ctx, req, res, peer)],
      [SETTINGS_ROUTE, (req, res, peer) => handleSettings(ctx, req, res, peer)],
      [EDIT_ROUTE, (req, res, peer) => handleEdit(ctx, req, res, peer)],
    ]
    scope.effect(() => {
      const disposers = []
      for (const [routePath, handler] of routes) {
        disposers.push(server.register({ kind: 'exact', path: routePath, auth: 'required', handler }))
      }
      return () => {
        for (const dispose of disposers) {
          try { dispose?.() } catch { /* already disposed */ }
        }
      }
    }, 'dsh-direct-download: routes')
  }

  ctx.inject(['webServer'], (scope) => {
    const server = scope.webServer
    if (!server || typeof server.register !== 'function') return
    register(scope, server)
  })
}

/**
 * dsh-toolbox — host half.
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
 *       ({ directDownload, sidebarFiles, extendedPreview, sidebarGit,
 *          sidebarManager, effortSlider }).
 *
 * Security: every route uses webServer `auth: 'required'` and the handlers
 * require the owner principal; cross-site requests are refused. Paths are
 * checked after realpath against the requesting Session's authorized workspace
 * root(s), hidden segments are refused, and files are opened with O_NOFOLLOW.
 */
import { constants, createReadStream, closeSync, fstatSync, lstatSync, openSync, realpathSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { createSidebarApi, resolveSessionRoot } from './sidebar-api.js'

export const name = 'dsh-toolbox'

const DOWNLOAD_ROUTE = '/api/direct-download'
const SETTINGS_ROUTE = '/api/dsh-direct-download/settings'
const SIDEBAR_API_ROUTE = '/api/dsh-direct-download/api'
const UPLOAD_ROUTE = '/api/dsh-direct-download/upload'
const NUL = '\0'
const MAX_PATH_LENGTH = 4096
const MAX_BODY_BYTES = 256 * 1024
const MAX_ARCHIVE_FILES = 100000
// Legacy names are kept for compatibility with existing profiles, API clients,
// and the original install path. User-visible branding lives in the package
// name, plugin id, console and documentation.
const SETTINGS_FILENAME = 'dsh-direct-download.json'
const DEFAULT_SETTINGS = Object.freeze({
  directDownload: true,
  sidebarFiles: true,
  extendedPreview: true,
  sidebarGit: true,
  sidebarManager: true,
  hiddenSidebarEntries: [],
  sidebarEntryOrder: [],
  effortSlider: true,
})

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
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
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

function contentDisposition(fileName, inline = false) {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
  const utf8 = encodeURIComponent(fileName)
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${utf8}`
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
      if (size > MAX_BODY_BYTES) {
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
    sidebarFiles: typeof source.sidebarFiles === 'boolean' ? source.sidebarFiles : DEFAULT_SETTINGS.sidebarFiles,
    extendedPreview: typeof source.extendedPreview === 'boolean' ? source.extendedPreview : DEFAULT_SETTINGS.extendedPreview,
    sidebarGit: typeof source.sidebarGit === 'boolean' ? source.sidebarGit : DEFAULT_SETTINGS.sidebarGit,
    sidebarManager: typeof source.sidebarManager === 'boolean' ? source.sidebarManager : DEFAULT_SETTINGS.sidebarManager,
    hiddenSidebarEntries: Array.isArray(source.hiddenSidebarEntries)
      ? source.hiddenSidebarEntries
        .filter(value => typeof value === 'string' && value !== '' && value.length <= 300)
        .slice(0, 200)
      : [...DEFAULT_SETTINGS.hiddenSidebarEntries],
    sidebarEntryOrder: Array.isArray(source.sidebarEntryOrder)
      ? Array.from(new Set(source.sidebarEntryOrder
        .filter(value => typeof value === 'string' && value !== '' && value.length <= 300)))
        .slice(0, 200)
      : [...DEFAULT_SETTINGS.sidebarEntryOrder],
    effortSlider: typeof source.effortSlider === 'boolean' ? source.effortSlider : DEFAULT_SETTINGS.effortSlider,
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

async function collectArchiveEntries(folderReal, prefix) {
  const files = []
  if (prefix !== '') files.push(`${prefix}/`)
  const stack = [{ dir: folderReal, rel: '' }]
  let root = true
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch (error) {
      if (root) throw error
      continue
    }
    root = false
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const rel = current.rel === '' ? entry.name : `${current.rel}/${entry.name}`
      if (entry.isDirectory()) {
        files.push(prefix === '' ? `${rel}/` : `${prefix}/${rel}/`)
        stack.push({ dir: join(current.dir, entry.name), rel })
        if (files.length > MAX_ARCHIVE_FILES) {
          const error = new Error('too many files to archive')
          error.code = 'too-many-files'
          throw error
        }
        continue
      }
      if (!entry.isFile()) continue
      if (entry.name.includes('\n') || entry.name.includes('\r')) continue
      files.push(prefix === '' ? rel : `${prefix}/${rel}`)
      if (files.length > MAX_ARCHIVE_FILES) {
        const error = new Error('too many files to archive')
        error.code = 'too-many-files'
        throw error
      }
    }
  }
  return files
}

async function streamFolderArchive(ctx, req, res, folderReal) {
  const rawName = basename(folderReal)
  if (rawName.includes('\n') || rawName.includes('\r')) {
    fail(res, 400, 'folder name contains unsupported characters')
    return
  }
  const folderName = (rawName || 'folder').replace(/[\r\n]/g, '_')
  const archiveName = `${folderName}.zip`
  const zipCwd = rawName === '' ? folderReal : dirname(folderReal)
  const prefix = rawName === '' ? '' : `./${rawName}`
  let files
  try {
    files = await collectArchiveEntries(folderReal, prefix)
  } catch (error) {
    if (error?.code === 'too-many-files') {
      fail(res, 413, 'too many files to archive')
      return
    }
    fail(res, 500, 'failed to read folder')
    return
  }
  const headers = {
    'Content-Type': 'application/zip',
    'Content-Disposition': contentDisposition(archiveName, false),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Accel-Buffering': 'no',
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, headers)
    res.end()
    return
  }
  const child = spawn('zip', ['-q', '-y', '-', '-@'], {
    cwd: zipCwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  try {
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
  } catch {
    fail(res, 500, 'zip command is not available')
    return
  }
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    if (stderr.length < 2048) stderr += String(chunk)
  })
  child.on('error', () => {
    if (!res.writableEnded) res.destroy()
  })
  child.on('close', (code) => {
    if (code !== 0) {
      ctx.logger?.warn?.('dsh-toolbox: folder archive failed (%s): %s', code, stderr.trim())
      if (!res.writableEnded) res.destroy()
    }
  })
  res.on('close', () => {
    try { child.kill() } catch { /* ignore */ }
  })
  res.writeHead(200, headers)
  child.stdout.pipe(res)
  child.stdin.on('error', () => { /* child exited early */ })
  void (async () => {
    for (const file of files) {
      if (!child.stdin.write(`${file}\n`)) {
        await new Promise((resolve) => child.stdin.once('drain', resolve))
      }
    }
    child.stdin.end()
  })().catch(() => {
    try { child.kill() } catch { /* ignore */ }
  })
}

async function handleDownload(ctx, req, res, peer) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD')
    fail(res, 405, 'method not allowed')
    return
  }
  if (!admit(req, res, peer)) return
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  const inline = url.searchParams.get('inline') === '1' || url.searchParams.get('inline') === 'true'
  const archive = url.searchParams.get('archive') === '1' || url.searchParams.get('archive') === 'true'
  const settings = await readSettings(ctx)
  if (inline) {
    if (!settings.extendedPreview) {
      fail(res, 403, 'inline video playback is disabled')
      return
    }
  } else if (!settings.directDownload) {
    fail(res, 403, 'direct download is disabled')
    return
  }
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
  try {
    // The Session's committed working directory (which may be a worktree or a
    // subdirectory the Session moved into) is part of what the file manager
    // may download, exactly as the workspace scope roots are.
    roots.push(await resolveSessionRoot(ctx, sessionId))
  } catch { /* the scope roots still authorize the usual workspace */ }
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
  let targetInfo
  try {
    targetInfo = lstatSync(real)
  } catch {
    fail(res, 404, 'file not found')
    return
  }
  if (targetInfo.isDirectory()) {
    if (!archive) {
      fail(res, 403, 'not a regular file')
      return
    }
    if (inline) {
      fail(res, 400, 'inline is not supported for folders')
      return
    }
    await streamFolderArchive(ctx, req, res, real)
    return
  }
  if (archive) {
    fail(res, 400, 'not a directory')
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
    'Content-Disposition': contentDisposition(fileName, inline),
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
      sidebarFiles: typeof body.sidebarFiles === 'boolean' ? body.sidebarFiles : current.sidebarFiles,
      extendedPreview: typeof body.extendedPreview === 'boolean' ? body.extendedPreview : current.extendedPreview,
      sidebarGit: typeof body.sidebarGit === 'boolean' ? body.sidebarGit : current.sidebarGit,
      sidebarManager: typeof body.sidebarManager === 'boolean' ? body.sidebarManager : current.sidebarManager,
      hiddenSidebarEntries: Array.isArray(body.hiddenSidebarEntries)
        ? body.hiddenSidebarEntries
        : current.hiddenSidebarEntries,
      sidebarEntryOrder: Array.isArray(body.sidebarEntryOrder)
        ? body.sidebarEntryOrder
        : current.sidebarEntryOrder,
      effortSlider: typeof body.effortSlider === 'boolean' ? body.effortSlider : current.effortSlider,
    })
    try {
      await writeSettings(ctx, next)
    } catch (error) {
      ctx.logger?.warn?.('dsh-toolbox: settings write failed: %s', String(error))
      json(res, 500, { ok: false, error: `无法保存设置：${error?.message ?? error}` })
      return
    }
    json(res, 200, { ok: true, settings: next })
    return
  }
  res.setHeader('Allow', 'GET, HEAD, POST')
  fail(res, 405, 'method not allowed')
}

export function apply(ctx) {
  const sidebar = createSidebarApi(ctx, { admit, json, readSettings: () => readSettings(ctx) })
  const register = (scope, server) => {
    const routes = [
      { kind: 'exact', path: DOWNLOAD_ROUTE, handler: (req, res, peer) => handleDownload(ctx, req, res, peer) },
      { kind: 'exact', path: SETTINGS_ROUTE, handler: (req, res, peer) => handleSettings(ctx, req, res, peer) },
      { kind: 'prefix', path: SIDEBAR_API_ROUTE, handler: sidebar.api },
      { kind: 'exact', path: UPLOAD_ROUTE, handler: sidebar.upload },
    ]
    scope.effect(() => {
      const disposers = []
      for (const route of routes) {
        disposers.push(server.register({ kind: route.kind, path: route.path, auth: 'required', handler: route.handler }))
      }
      return () => {
        for (const dispose of disposers) {
          try { dispose?.() } catch { /* already disposed */ }
        }
      }
    }, 'dsh-toolbox: routes')
  }

  ctx.inject(['webServer'], (scope) => {
    const server = scope.webServer
    if (!server || typeof server.register !== 'function') return
    register(scope, server)
  })
}

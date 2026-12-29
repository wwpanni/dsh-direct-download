/**
 * dsh-direct-download — host half.
 *
 * Registers an authenticated same-origin route (`/api/direct-download`) on DSH's
 * webServer service. It streams a regular file from the local filesystem with
 * Content-Disposition: attachment and HTTP Range support, bypassing the 32 MiB
 * in-memory `workspaceFiles/readBytes` cap used by DSH's built-in Download menu.
 *
 * Security: webServer `auth: 'required'` admits only authenticated DSH peers and
 * the handler further requires the owner principal; the target must be a
 * regular file inside the requesting Session's authorized workspace root(s),
 * checked after realpath and with hidden path segments refused. Additional
 * roots are opt-in only via DSH_DIRECT_DOWNLOAD_ROOTS (never the shared parent
 * directory, which contains the DSH data directory).
 */
import { constants, createReadStream, fstatSync, openSync, closeSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'

export const name = 'dsh-direct-download'

const ROUTE = '/api/direct-download'
const NUL = '\0'
const MAX_PATH_LENGTH = 4096
const DEFAULT_EXTRA_ROOTS = []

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

function extraRoots() {
  const env = process.env.DSH_DIRECT_DOWNLOAD_ROOTS
  if (env !== undefined && env.trim() !== '') {
    return env.split(':').map(s => s.trim()).filter(Boolean)
  }
  return DEFAULT_EXTRA_ROOTS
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

/** Hidden files or directories (any segment starting with `.`) never leave the host. */
function hasHiddenSegment(pathFromRoot) {
  return pathFromRoot.split(sep).some(segment => segment.startsWith('.') && segment !== '.' && segment !== '..')
}

export function apply(ctx) {
  const handler = async (req, res, peer) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD')
      fail(res, 405, 'method not allowed')
      return
    }
    if (peer === undefined || peer.principal?.kind !== 'owner') {
      fail(res, 403, 'owner required')
      return
    }
    const fetchSite = req.headers['sec-fetch-site']
    if (typeof fetchSite === 'string' && fetchSite === 'cross-site') {
      fail(res, 403, 'cross-site request rejected')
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
    if (!isAbsolute(candidate)) {
      const base = realRoots[0]
      candidate = resolve(base, candidate)
    }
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
      fail(res, 400, 'invalid range')
      return
    }
    if (range.kind === 'unsatisfiable') {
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
      res.end()
      return
    }

    const stream = createReadStream('', { fd, start, end, autoClose: true, highWaterMark: 256 * 1024 })
    res.on('close', () => stream.destroy())
    stream.on('error', () => { if (!res.writableEnded) res.destroy() })
    stream.pipe(res)
  }

  ctx.inject(['webServer'], (scope) => {
    const server = scope.webServer
    if (!server || typeof server.register !== 'function') return
    scope.effect(() => server.register({
      kind: 'exact',
      path: ROUTE,
      auth: 'required',
      handler,
    }), 'dsh-direct-download: route')
  })
}

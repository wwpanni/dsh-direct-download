/**
 * Host half of the sidebar's File Manager and Git tabs.
 *
 * One authenticated JSON endpoint (`POST /api/dsh-direct-download/api/<method>`)
 * plus one raw upload route. Every operation resolves the requesting Session's
 * working directory and confines its paths to that directory; Git commands run
 * at the discovered repository root through `lib/git.js`.
 */
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import * as git from './git.js'

const API_PREFIX = '/api/dsh-direct-download/api'
const READ_LIMIT = 2 * 1024 * 1024
const WRITE_BODY_LIMIT = 16 * 1024 * 1024
const API_BODY_LIMIT = 2 * 1024 * 1024
const UPLOAD_LIMIT = 8 * 1024 * 1024 * 1024
const LIST_LIMIT = 5000
const SEARCH_RESULT_LIMIT = 300
const SEARCH_VISIT_LIMIT = 30_000
const SEARCH_DEPTH_LIMIT = 24
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'coverage', '.turbo', '.pnpm-store'])

export class ApiError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

function isInside(root, candidate) {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function assertName(name) {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..'
    || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new ApiError('bad-request', '名称必须是单个文件名，且不能包含 / 或 \\', 400)
  }
  return name
}

function requestPath(root, raw, { allowEmpty = false } = {}) {
  if (raw === undefined || raw === null) {
    if (allowEmpty) return root
    throw new ApiError('bad-request', '缺少路径', 400)
  }
  if (typeof raw !== 'string' || raw.includes('\0')) throw new ApiError('bad-request', '路径无效', 400)
  if (raw === '') {
    if (allowEmpty) return root
    throw new ApiError('bad-request', '路径不能为空', 400)
  }
  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(root, raw)
  if (!isInside(root, candidate)) throw new ApiError('forbidden', '路径超出当前会话的工作区', 403)
  return candidate
}

/** Resolve an existing entry's real parent (symlinks followed) plus its final canonical path. */
async function locate(root, raw, options = {}) {
  const abs = requestPath(root, raw, options)
  if (abs === root) return { abs, final: root, parentReal: root }
  let parentReal
  try {
    parentReal = await realpath(dirname(abs))
  } catch {
    throw new ApiError('not-found', `目录不存在：${dirname(abs)}`, 404)
  }
  if (!isInside(root, parentReal)) throw new ApiError('forbidden', '路径超出当前会话的工作区', 403)
  const final = join(parentReal, basename(abs))
  return { abs, final, parentReal }
}

async function lstatOrUndefined(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

async function statInside(root, file) {
  let real
  try {
    real = await realpath(file)
  } catch {
    throw new ApiError('not-found', '文件不存在', 404)
  }
  if (!isInside(root, real)) throw new ApiError('forbidden', '路径超出当前会话的工作区', 403)
  return real
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Resolve the directory a Session's file and Git routes are rooted at.
 * A live Session answers from the committed working directory; a detached
 * Session falls back to the stored header cwd and then the authorized root.
 */
export async function resolveSessionRoot(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '' || sessionId.includes('\0')) {
    throw new ApiError('bad-request', '缺少或无效的 sessionId', 400)
  }
  let cwd
  try {
    const sessions = ctx.get?.('sessions')
    const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
    if (session !== undefined) {
      const wd = ctx.get?.('workingDirectory')
      if (wd !== undefined && typeof wd.get === 'function') {
        try { cwd = wd.get(session) } catch { /* fall through to the header */ }
      }
      if ((typeof cwd !== 'string' || cwd === '') && typeof session?.header?.cwd === 'string') {
        cwd = session.header.cwd
      }
    }
  } catch { /* service unavailable: use the workspace scope below */ }
  if (typeof cwd !== 'string' || cwd === '') {
    try {
      const scope = await ctx.get?.('workspaceFiles')?.scopeOf?.(sessionId)
      const roots = []
      if (typeof scope?.workspaceRoot === 'string') roots.push(scope.workspaceRoot)
      if (Array.isArray(scope?.roots)) {
        for (const binding of scope.roots) {
          if (binding?.host?.kind === 'local' && typeof binding.rootDir === 'string') roots.push(binding.rootDir)
        }
      }
      if (roots.length > 0) cwd = roots[0]
    } catch { /* handled below */ }
  }
  if (typeof cwd !== 'string' || cwd === '') {
    throw new ApiError('workspace-unavailable', '无法确定当前会话的工作区目录', 404)
  }
  let real
  try {
    real = await realpath(cwd)
  } catch {
    throw new ApiError('workspace-unavailable', `工作区目录不存在或不可访问：${cwd}`, 404)
  }
  const info = await stat(real)
  if (!info.isDirectory()) throw new ApiError('workspace-unavailable', '工作区路径不是目录', 400)
  return real
}

function compareEntries(a, b) {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
  const la = a.name.toLowerCase()
  const lb = b.name.toLowerCase()
  if (la !== lb) return la < lb ? -1 : 1
  if (a.name === b.name) return 0
  return a.name < b.name ? -1 : 1
}

async function readJson(req, limit) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0
    let tooLarge = false
    const chunks = []
    req.on('data', (chunk) => {
      if (tooLarge) return
      size += chunk.length
      if (size > limit) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) {
        rejectBody(new ApiError('too-large', '请求内容过大', 413))
        return
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolveBody(text.trim() === '' ? {} : JSON.parse(text))
      } catch {
        rejectBody(new ApiError('bad-request', '请求体不是合法 JSON', 400))
      }
    })
    req.on('error', rejectBody)
  })
}

function writeApiError(ctx, res, json, error) {
  if (error instanceof ApiError) {
    json(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
    return
  }
  if (error instanceof git.GitError) {
    const status = error.code === 'git-missing' ? 503 : error.code === 'git-timeout' ? 504 : 400
    json(res, status, { ok: false, error: { code: error.code, message: error.message } })
    return
  }
  ctx.logger?.warn?.('dsh-direct-download: sidebar api failed: %s', errorMessage(error))
  json(res, 500, { ok: false, error: { code: 'internal', message: errorMessage(error) } })
}

async function isGitDir(dir) {
  try {
    const info = await lstat(join(dir, '.git'))
    return info.isDirectory() || info.isFile()
  } catch {
    return false
  }
}

/** Find git repositories below a container workspace (up to a bounded depth). */
async function discoverRepositories(root) {
  const found = []
  let visited = 0
  const SKIP = new Set(['node_modules', 'dist', 'build', '.next', '.git', '.turbo', '.cache', 'coverage', '.pnpm-store'])
  const walk = async (dir, depth) => {
    if (found.length >= 50 || visited >= 3000) return
    if (await isGitDir(dir)) {
      found.push({ root: dir, name: basename(dir) })
      return
    }
    if (depth >= 4) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= 50 || visited >= 3000) return
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (SKIP.has(entry.name)) continue
      visited += 1
      await walk(join(dir, entry.name), depth + 1)
    }
  }
  await walk(root, 0)
  found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return found
}

async function realDirectory(path) {
  try {
    const real = await realpath(path)
    const info = await stat(real)
    return info.isDirectory() ? real : undefined
  } catch {
    return undefined
  }
}

/** Extract the text of session events that may name a project or repository. */
function sessionEventText(event) {
  if (event === null || typeof event !== 'object') return ''
  const data = event.data
  if (event.type === 'tool/call') {
    return typeof data?.arguments === 'string' ? data.arguments.slice(0, 20_000) : ''
  }
  if (event.type === 'session/title') {
    return typeof data?.title === 'string' ? data.title : ''
  }
  if (event.type === 'user/message' || event.type === 'assistant/message') {
    const content = data?.content
    if (!Array.isArray(content)) return ''
    let text = ''
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        text += `${block.text}\n`
        if (text.length >= 20_000) break
      }
    }
    return text.slice(0, 20_000)
  }
  return ''
}

/**
 * Infer the repository a Session is working on. Exact absolute-path mentions
 * win (newest event first); otherwise the most-mentioned repository name in
 * the recent window wins. Returns undefined when the Session gives no signal.
 */
async function preferredRepository(ctx, sessionId, repositories) {
  if (!Array.isArray(repositories) || repositories.length === 0) return undefined
  if (repositories.length === 1) return repositories[0].root
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  let session
  try {
    session = ctx.get?.('sessions')?.get?.(sessionId)
  } catch {
    session = undefined
  }
  if (session === undefined || typeof session.readEvents !== 'function') return undefined
  let events = []
  try {
    const total = typeof session.seq === 'number' ? session.seq : undefined
    events = total !== undefined && total > 0
      ? await session.readEvents(Math.max(0, total - 800), total)
      : await session.readEvents()
  } catch {
    try {
      events = await session.readEvents()
    } catch {
      return undefined
    }
  }
  if (!Array.isArray(events) || events.length === 0) return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const text = sessionEventText(events[index])
    if (text === '') continue
    for (const repo of repositories) {
      if (text.includes(repo.root)) return repo.root
    }
  }
  const scores = new Map()
  const start = Math.max(0, events.length - 500)
  for (let index = start; index < events.length; index += 1) {
    const text = sessionEventText(events[index])
    if (text === '') continue
    for (const repo of repositories) {
      if (typeof repo.name === 'string' && repo.name.length >= 3 && text.includes(repo.name)) {
        scores.set(repo.root, (scores.get(repo.root) || 0) + 1)
      }
    }
  }
  let best
  for (const repo of repositories) {
    const score = scores.get(repo.root) || 0
    if (score > 0 && (best === undefined || score > best.score)) best = { root: repo.root, score }
  }
  return best?.root
}

/**
 * Resolve which repository a Git call targets: an explicit `repo` path, the
 * repository containing the session root, or the first repository discovered
 * below a container workspace (preferring the repository this Session has
 * been working on).
 */
async function resolveGitTarget(ctx, root, repoArg, sessionId) {
  const rootRepo = await git.repoRoot(root)
  const repositories = rootRepo !== undefined
    ? [{ root: rootRepo, name: basename(rootRepo) }]
    : await discoverRepositories(root)
  let cwd
  if (repoArg !== undefined && repoArg !== null && repoArg !== '') {
    if (typeof repoArg !== 'string' || repoArg.includes('\0')) {
      throw new ApiError('bad-request', '无效的仓库路径', 400)
    }
    const raw = isAbsolute(repoArg) ? resolve(repoArg) : resolve(root, repoArg)
    const real = await realDirectory(raw)
    if (real === undefined) throw new ApiError('bad-request', '仓库路径不存在', 400)
    const known = repositories.some(entry => entry.root === real)
    if (!known && !isInside(root, real)) {
      throw new ApiError('forbidden', '仓库路径超出当前会话的工作区', 403)
    }
    const repo = await git.repoRoot(real)
    if (repo === undefined) throw new ApiError('not-a-repository', '指定的路径不是 Git 仓库', 400)
    cwd = repo
  } else if (rootRepo !== undefined) {
    cwd = rootRepo
  } else {
    cwd = (await preferredRepository(ctx, sessionId, repositories)) ?? repositories[0]?.root ?? root
  }
  return { cwd, repositories }
}

async function repoFor(ctx, payload) {
  const root = await resolveSessionRoot(ctx, payload?.sessionId)
  const target = await resolveGitTarget(ctx, root, payload?.repo, payload?.sessionId)
  const repo = await git.repoRoot(target.cwd)
  if (repo === undefined) throw new ApiError('not-a-repository', '当前工作区不是 Git 仓库', 400)
  return { root, repo, repositories: target.repositories }
}

function optionalPath(payload) {
  const raw = payload?.path
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0')) throw new ApiError('bad-request', '路径无效', 400)
  return raw
}

async function listDirectory(root, raw) {
  const { final } = await locate(root, raw ?? '', { allowEmpty: true })
  const real = await statInside(root, final)
  const info = await stat(real)
  if (!info.isDirectory()) throw new ApiError('not-a-directory', '目标不是目录', 400)
  const dirents = await readdir(final, { withFileTypes: true })
  const entries = []
  const truncated = dirents.length > LIST_LIMIT
  for (const dirent of dirents.slice(0, LIST_LIMIT)) {
    const path = join(final, dirent.name)
    const hidden = dirent.name.startsWith('.')
    let isSymlink = dirent.isSymbolicLink()
    let isDir = dirent.isDirectory()
    let broken = false
    if (isSymlink) {
      try {
        const target = await stat(path)
        isDir = target.isDirectory()
      } catch {
        broken = true
        isDir = false
      }
    }
    entries.push({
      name: dirent.name,
      path,
      isDir,
      isSymlink,
      hidden,
      broken,
      kind: isDir ? 'directory' : isSymlink ? 'symlink' : dirent.isFile() ? 'file' : 'other',
    })
  }
  entries.sort(compareEntries)
  return { path: final, entries, truncated }
}

async function readTextFile(root, raw) {
  const { final } = await locate(root, raw)
  const real = await statInside(root, final)
  const info = await stat(real)
  if (!info.isFile()) throw new ApiError('not-a-file', '目标不是普通文件', 400)
  const size = info.size
  let buffer
  let truncated = false
  if (size > READ_LIMIT) {
    const handle = await open(real, 'r')
    try {
      buffer = Buffer.alloc(READ_LIMIT)
      const { bytesRead } = await handle.read(buffer, 0, READ_LIMIT, 0)
      buffer = buffer.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
    truncated = true
  } else {
    buffer = await readFile(real)
  }
  let binary = buffer.includes(0)
  let text = ''
  if (!binary) {
    try {
      text = new TextDecoder('utf-8', { fatal: !truncated }).decode(buffer)
    } catch {
      if (!truncated) binary = true
      else text = new TextDecoder('utf-8').decode(buffer)
    }
  }
  return {
    path: final,
    size,
    mtimeMs: info.mtimeMs,
    text: binary ? '' : text,
    binary,
    truncated,
  }
}

async function writeTextFile(root, payload) {
  if (typeof payload?.text !== 'string') throw new ApiError('bad-request', '缺少文件内容', 400)
  const { final, parentReal } = await locate(root, payload.path)
  const existing = await lstatOrUndefined(final)
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) throw new ApiError('forbidden', '拒绝写入符号链接', 403)
    if (!existing.isFile()) throw new ApiError('not-a-file', '目标不是普通文件', 400)
  }
  const baseMtimeMs = payload.baseMtimeMs
  if (baseMtimeMs !== undefined) {
    if (typeof baseMtimeMs !== 'number' || !Number.isFinite(baseMtimeMs)) {
      throw new ApiError('bad-request', 'baseMtimeMs 无效', 400)
    }
    if (existing === undefined || Math.abs(existing.mtimeMs - baseMtimeMs) > 1) {
      throw new ApiError('conflict', '文件已被其他程序修改，请刷新后再保存', 409)
    }
  }
  if (existing === undefined) {
    // A new file may only be created by the explicit create-file action.
    throw new ApiError('not-found', '文件不存在', 404)
  }
  const tmp = join(parentReal, `.${basename(final)}.dsh-dd-${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, payload.text, { encoding: 'utf8', flag: 'wx' })
    await rename(tmp, final)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
  const info = await stat(final)
  return { path: final, size: info.size, mtimeMs: info.mtimeMs }
}

async function createEntry(root, payload, { directory = false } = {}) {
  const { final: parent } = await locate(root, payload?.path, { allowEmpty: true })
  const info = await stat(await statInside(root, parent))
  if (!info.isDirectory()) throw new ApiError('not-a-directory', '父路径不是目录', 400)
  const name = assertName(payload?.name)
  const target = join(parent, name)
  if (await lstatOrUndefined(target) !== undefined) {
    throw new ApiError('conflict', '同名文件或目录已存在', 409)
  }
  if (directory) {
    await mkdir(target)
  } else {
    try {
      await writeFile(target, '', { encoding: 'utf8', flag: 'wx' })
    } catch (error) {
      if (error?.code === 'EEXIST') throw new ApiError('conflict', '同名文件或目录已存在', 409)
      throw error
    }
  }
  return { path: target }
}

async function renameEntry(root, payload) {
  const { final } = await locate(root, payload?.path)
  const source = await lstatOrUndefined(final)
  if (source === undefined) throw new ApiError('not-found', '源文件不存在', 404)
  if (final === root || source.isDirectory() && final === root) throw new ApiError('forbidden', '不能重命名工作区根目录', 403)
  const name = assertName(payload?.name)
  const target = join(dirname(final), name)
  if (target === final) return { path: final }
  if (await lstatOrUndefined(target) !== undefined) {
    throw new ApiError('conflict', '目标名称已存在', 409)
  }
  await rename(final, target)
  return { path: target }
}

async function removeEntry(root, payload) {
  const { final } = await locate(root, payload?.path)
  if (final === root) throw new ApiError('forbidden', '不能删除工作区根目录', 403)
  const info = await lstatOrUndefined(final)
  if (info === undefined) throw new ApiError('not-found', '文件或目录不存在', 404)
  if (info.isDirectory()) {
    await rm(final, { recursive: true, force: false })
  } else {
    await unlink(final)
  }
  return { path: final }
}

async function searchWorkspace(root, payload) {
  const query = typeof payload?.query === 'string' ? payload.query.trim().toLowerCase() : ''
  if (query === '') throw new ApiError('bad-request', '搜索内容不能为空', 400)
  if (query.length > 200) throw new ApiError('bad-request', '搜索内容过长', 400)
  const includeHidden = payload?.includeHidden === true
  const matches = []
  let visited = 0
  let truncated = false
  const walk = async (dir, depth) => {
    if (visited >= SEARCH_VISIT_LIMIT || matches.length >= SEARCH_RESULT_LIMIT) {
      truncated = true
      return
    }
    if (depth > SEARCH_DEPTH_LIMIT) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (visited >= SEARCH_VISIT_LIMIT || matches.length >= SEARCH_RESULT_LIMIT) {
        truncated = true
        return
      }
      visited += 1
      if (!includeHidden && entry.name.startsWith('.')) continue
      const abs = join(dir, entry.name)
      const rel = relative(root, abs).replaceAll(sep, '/')
      const lowered = entry.name.toLowerCase()
      if (lowered.includes(query) || rel.toLowerCase().includes(query)) {
        matches.push({
          name: entry.name,
          path: abs,
          isDir: entry.isDirectory(),
          hidden: entry.name.startsWith('.'),
        })
      }
      if (entry.isDirectory() && !entry.isSymbolicLink() && depth < SEARCH_DEPTH_LIMIT) {
        if (!SKIP_DIRS.has(entry.name)) await walk(abs, depth + 1)
      }
    }
  }
  await walk(root, 0)
  matches.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  })
  return { matches, truncated }
}

async function ensureUploadDir(root, baseReal, segments) {
  let current = baseReal
  for (const segment of segments) {
    assertName(segment)
    const next = join(current, segment)
    let info = await lstatOrUndefined(next)
    if (info === undefined) {
      await mkdir(next)
      info = await lstat(next)
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new ApiError('bad-request', '上传路径中的某一级不是普通目录', 400)
    }
    const realNext = await realpath(next)
    if (!isInside(root, realNext)) throw new ApiError('forbidden', '上传路径超出当前会话的工作区', 403)
    current = realNext
  }
  return current
}

async function handleUpload(ctx, req, res, peer, helpers) {
  const { admit, json, readSettings } = helpers
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    json(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
    return
  }
  if (!admit(req, res, peer)) return
  try {
    const settings = await readSettings()
    if (settings.sidebarFiles !== true) {
      throw new ApiError('feature-disabled', '工作区文件管理功能已关闭，请先在插件控制台开启', 403)
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const sessionId = url.searchParams.get('sessionId') ?? ''
    const root = await resolveSessionRoot(ctx, sessionId)
    const dirRaw = url.searchParams.get('dir') ?? ''
    const relativePath = url.searchParams.get('relativePath') ?? ''
    if (relativePath === '' || relativePath.startsWith('/') || relativePath.startsWith('\\') || relativePath.includes('\0')) {
      throw new ApiError('bad-request', 'relativePath 必须是上传目录下的相对路径', 400)
    }
    const segments = relativePath.split(/[\\/]/)
    if (segments.some(segment => segment === '' || segment === '.' || segment === '..') || segments.length > 64) {
      throw new ApiError('bad-request', 'relativePath 不合法', 400)
    }
    const base = requestPath(root, dirRaw, { allowEmpty: true })
    const realBase = await statInside(root, base)
    const baseInfo = await stat(realBase)
    if (!baseInfo.isDirectory()) throw new ApiError('not-a-directory', '上传目标不是目录', 400)
    const parent = await ensureUploadDir(root, realBase, segments.slice(0, -1))
    const fileName = assertName(segments[segments.length - 1])
    const target = join(parent, fileName)
    const existing = await lstatOrUndefined(target)
    if (existing !== undefined && existing.isDirectory()) {
      throw new ApiError('conflict', '目标位置已有同名目录', 409)
    }
    const lengthHeader = req.headers['content-length']
    if (typeof lengthHeader === 'string' && Number(lengthHeader) > UPLOAD_LIMIT) {
      throw new ApiError('too-large', '上传文件超过 8 GiB 上限', 413)
    }
    const tmp = join(parent, `.${fileName}.dsh-upload-${randomUUID()}.tmp`)
    const out = createWriteStream(tmp, { flags: 'wx' })
    let streamError
    out.on('error', (error) => { streamError = error })
    const closed = new Promise((resolveClosed) => { out.once('close', () => resolveClosed()) })
    let bytes = 0
    try {
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > UPLOAD_LIMIT) throw new ApiError('too-large', '上传文件超过 8 GiB 上限', 413)
        if (!out.write(chunk)) await new Promise((resolveDrain) => out.once('drain', resolveDrain))
        if (streamError !== undefined) throw streamError
      }
      await new Promise((resolveEnd, rejectEnd) => {
        out.end((error) => {
          if (error === undefined || error === null) resolveEnd()
          else rejectEnd(error)
        })
      })
      if (streamError !== undefined) throw streamError
      await rename(tmp, target)
      const info = await stat(target)
      json(res, 200, { ok: true, value: { path: target, size: info.size } })
    } catch (error) {
      out.destroy()
      await closed.catch(() => undefined)
      await unlink(tmp).catch(() => undefined)
      if (error instanceof ApiError || error instanceof git.GitError) {
        writeApiError(ctx, res, json, error)
      } else {
        ctx.logger?.warn?.('dsh-direct-download: upload failed: %s', errorMessage(error))
        json(res, 500, { ok: false, error: { code: 'upload-failed', message: errorMessage(error) } })
      }
    }
    return
  } catch (error) {
    writeApiError(ctx, res, json, error)
  }
}

export function createSidebarApi(ctx, helpers) {
  const { admit, json, readSettings } = helpers

  const handlers = {
    'session.root': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      const repo = await git.repoRoot(root)
      return { root, isRepo: repo !== undefined, repoRoot: repo ?? null }
    },
    'fs.list': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      const raw = payload?.path === undefined || payload?.path === null ? '' : payload.path
      return listDirectory(root, raw)
    },
    'fs.read': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      return readTextFile(root, payload?.path)
    },
    'fs.write': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      return writeTextFile(root, payload)
    },
    'fs.mkdir': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      return createEntry(root, payload, { directory: true })
    },
    'fs.createFile': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      return createEntry(root, payload, { directory: false })
    },
    'fs.rename': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      return renameEntry(root, payload)
    },
    'fs.remove': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      return removeEntry(root, payload)
    },
    'fs.search': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      return searchWorkspace(root, payload)
    },
    'git.status': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      const target = await resolveGitTarget(ctx, root, payload?.repo, payload?.sessionId)
      const status = await git.status(target.cwd)
      return { ...status, repositories: target.repositories }
    },
    'git.diff': async (payload) => {
      const { repo } = await repoFor(ctx, payload)
      return { diff: await git.diff(repo, optionalPath(payload), payload?.staged === true) }
    },
    'git.log': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      const target = await resolveGitTarget(ctx, root, payload?.repo, payload?.sessionId)
      const count = typeof payload?.count === 'number' ? payload.count : 50
      const skip = typeof payload?.skip === 'number' ? payload.skip : 0
      return { entries: await git.log(target.cwd, count, skip), repositories: target.repositories }
    },
    'git.commit-diff': async (payload) => {
      const { repo } = await repoFor(ctx, payload)
      if (typeof payload?.hash !== 'string' || payload.hash === '') throw new ApiError('bad-request', '缺少提交哈希', 400)
      return { diff: await git.commitDiff(repo, payload.hash) }
    },
    'git.commit-info': async (payload) => {
      const { repo } = await repoFor(ctx, payload)
      if (typeof payload?.hash !== 'string' || payload.hash === '') throw new ApiError('bad-request', '缺少提交哈希', 400)
      return git.commitInfo(repo, payload.hash)
    },
    'git.stage': async (payload) => {
      const { repo } = await repoFor(ctx, payload)
      await git.stage(repo, optionalPath(payload))
      return { ok: true }
    },
    'git.unstage': async (payload) => {
      const { repo } = await repoFor(ctx, payload)
      await git.unstage(repo, optionalPath(payload))
      return { ok: true }
    },
    'git.discard': async (payload) => {
      const { repo } = await repoFor(ctx, payload)
      const path = optionalPath(payload)
      if (path === undefined) throw new ApiError('bad-request', '缺少文件路径', 400)
      await git.discard(repo, path)
      return { ok: true }
    },
    'git.commit': async (payload) => {
      const { repo } = await repoFor(ctx, payload)
      if (typeof payload?.message !== 'string') throw new ApiError('bad-request', '缺少提交信息', 400)
      await git.commit(repo, payload.message)
      return { ok: true }
    },
    'git.init': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      await git.init(root)
      return { ok: true }
    },
    'git.branches': async (payload) => {
      const { repo } = await repoFor(ctx, payload)
      return git.branches(repo)
    },
    'git.checkout': async (payload) => {
      const { repo } = await repoFor(ctx, payload)
      if (typeof payload?.branch !== 'string') throw new ApiError('bad-request', '缺少分支名', 400)
      await git.checkout(repo, payload.branch)
      return { ok: true }
    },
    'git.repositories': async (payload) => {
      const root = await resolveSessionRoot(ctx, payload?.sessionId)
      const target = await resolveGitTarget(ctx, root, undefined, payload?.sessionId)
      return { repositories: target.repositories }
    },
  }

  async function api(req, res, peer) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      json(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
      return
    }
    if (!admit(req, res, peer)) return
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const method = url.pathname.startsWith(`${API_PREFIX}/`)
      ? decodeURIComponent(url.pathname.slice(API_PREFIX.length + 1))
      : ''
    if (method === '' || method.includes('/')) {
      json(res, 404, { ok: false, error: { code: 'not-found', message: '未知接口' } })
      return
    }
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined
    if (typeof handler !== 'function') {
      json(res, 404, { ok: false, error: { code: 'not-found', message: `未知接口：${method}` } })
      return
    }
    let payload
    try {
      payload = await readJson(req, method === 'fs.write' ? WRITE_BODY_LIMIT : API_BODY_LIMIT)
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new ApiError('bad-request', '请求体必须是 JSON 对象', 400)
      }
    } catch (error) {
      writeApiError(ctx, res, json, error)
      return
    }
    try {
      const settings = await readSettings()
      const feature = method.startsWith('fs.') ? 'sidebarFiles' : method.startsWith('git.') ? 'sidebarGit' : null
      if (feature !== null && settings[feature] !== true) {
        throw new ApiError('feature-disabled', feature === 'sidebarFiles'
          ? '工作区文件管理功能已关闭，请先在插件控制台开启'
          : 'Git 功能已关闭，请先在插件控制台开启', 403)
      }
      const value = await handler(payload)
      json(res, 200, { ok: true, value })
    } catch (error) {
      writeApiError(ctx, res, json, error)
    }
  }

  const upload = (req, res, peer) => handleUpload(ctx, req, res, peer, helpers)

  return { api, upload, API_PREFIX }
}

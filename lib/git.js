/**
 * Git plumbing for the sidebar's Source Control tab.
 *
 * Everything runs through the system `git` binary spawned per request (no
 * library, no state). Commands use porcelain / NUL-framed machine formats so
 * parsing never depends on locale or color config, and every caller-supplied
 * path or revision is separated from options with `--` / `--end-of-options`
 * and passed as an argv element (never a shell string).
 */
import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'

const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BUFFER = 64 * 1024 * 1024
const STATUS_LIMIT = 5000

export class GitError extends Error {
  constructor(message, code = 'git-error') {
    super(message)
    this.name = 'GitError'
    this.code = code
  }
}

function gitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    LANG: 'C',
  }
}

/** Run one git command in `cwd`; resolves with stdout, rejects with GitError. */
export function runGit(cwd, args, options = {}) {
  const timeout = options.timeout ?? GIT_TIMEOUT_MS
  const maxBuffer = options.maxBuffer ?? GIT_MAX_BUFFER
  return new Promise((resolve, reject) => {
    execFile('git', [
      '-C', cwd,
      '--no-pager',
      '-c', 'color.ui=false',
      '-c', 'core.quotePath=false',
      ...args,
    ], {
      encoding: 'utf8',
      timeout,
      maxBuffer,
      windowsHide: true,
      env: gitEnv(),
    }, (error, stdout, stderr) => {
      if (error === null) {
        resolve(stdout)
        return
      }
      if (error.code === 'ENOENT') {
        reject(new GitError('服务器未安装 git', 'git-missing'))
        return
      }
      const raw = (stderr || error.message || String(error)).trim()
      const message = raw.length > 4000 ? `${raw.slice(0, 4000)}…` : raw
      reject(new GitError(message || 'git 命令执行失败', error.killed ? 'git-timeout' : 'git-error'))
    })
  })
}

/**
 * Decoration `%D` -> display names. `HEAD -> main` yields both `HEAD` and
 * `main`; every other entry is already one name.
 */
export function decorationNames(decoration) {
  const names = []
  for (const raw of String(decoration ?? '').split(', ')) {
    const name = raw.trim()
    if (name === '') continue
    const arrow = name.indexOf(' -> ')
    if (arrow === -1) {
      names.push(name)
    } else {
      names.push(name.slice(0, arrow), name.slice(arrow + 4))
    }
  }
  return names
}

function parseNumstat(output) {
  const counts = new Map()
  const framed = output.includes('\0')
  const records = output.split(framed ? '\0' : '\n')
  let index = 0
  while (index < records.length) {
    const record = records[index]
    index += 1
    if (record === '') continue
    const firstTab = record.indexOf('\t')
    const secondTab = firstTab === -1 ? -1 : record.indexOf('\t', firstTab + 1)
    if (secondTab === -1) continue
    const added = record.slice(0, firstTab)
    const deleted = record.slice(firstTab + 1, secondTab)
    let path = record.slice(secondTab + 1)
    if (framed && path === '') {
      // Two NUL fields follow: origin, then the new name.
      const renamed = records[index + 1]
      index += 2
      if (renamed === undefined) continue
      path = renamed
    }
    if (path === '') continue
    if (added === '-' || deleted === '-') {
      counts.set(path, { binary: true })
      continue
    }
    const additions = Number(added)
    const deletions = Number(deleted)
    if (!Number.isFinite(additions) || !Number.isFinite(deletions)) continue
    counts.set(path, { additions, deletions })
  }
  return counts
}

/** Parse `git status --porcelain=v2 --branch --ahead-behind -z`. */
export function parseStatusPorcelainV2Z(output) {
  const result = { entries: [] }
  const fields = output.split('\0')
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (field === '') continue
    if (field.startsWith('# ')) {
      const line = field.slice(2)
      if (line.startsWith('branch.oid ')) {
        result.oid = line.slice(11).trim()
      } else if (line.startsWith('branch.head ')) {
        result.head = line.slice(12).trim()
      } else if (line.startsWith('branch.upstream ')) {
        result.upstream = line.slice(15).trim()
      } else if (line.startsWith('branch.ab ')) {
        const match = /^\+(\d+) -(\d+)$/.exec(line.slice(10).trim())
        if (match !== null) {
          result.ahead = Number(match[1])
          result.behind = Number(match[2])
        }
      }
      continue
    }
    if (field.startsWith('? ')) {
      result.entries.push({ xy: '??', path: field.slice(2) })
      continue
    }
    if (field.startsWith('1 ')) {
      const parts = field.split(' ')
      const path = parts.slice(8).join(' ')
      if (path !== '') result.entries.push({ xy: parts[1].replaceAll('.', ' '), path })
      continue
    }
    if (field.startsWith('2 ')) {
      const parts = field.split(' ')
      const path = parts.slice(9).join(' ')
      if (path !== '') result.entries.push({ xy: parts[1].replaceAll('.', ' '), path })
      // Rename/copy origin is the next NUL field.
      index += 1
      continue
    }
    if (field.startsWith('u ')) {
      const parts = field.split(' ')
      const path = parts.slice(10).join(' ')
      if (path !== '') result.entries.push({ xy: parts[1].replaceAll('.', ' '), path, unmerged: true })
      continue
    }
  }
  return result
}

function parseLogLines(output) {
  const rows = []
  for (const line of output.split('\n')) {
    if (line === '') continue
    const [hash, subject, author, date, hashFull, refsRaw, parents] = line.split('\x1f')
    if (hash === undefined || subject === undefined) continue
    const refs = refsRaw ?? ''
    rows.push({
      hash,
      subject,
      author: author ?? '',
      date: date ?? '',
      hashFull: hashFull ?? hash,
      refs,
      refNames: decorationNames(refs),
      parents: parents === undefined || parents === '' ? [] : parents.split(' ').filter(Boolean),
    })
  }
  return rows
}

/** Absolute worktree root of the repository containing `cwd`, or undefined. */
export async function repoRoot(cwd) {
  try {
    const out = await runGit(cwd, ['rev-parse', '--show-toplevel'], { timeout: 10_000, maxBuffer: 256 * 1024 })
    const root = out.trim()
    if (root === '') return undefined
    try { return await realpath(root) } catch { return root }
  } catch {
    return undefined
  }
}

/** Working-tree status plus branch metadata and per-path line counts. */
export async function status(cwd) {
  const root = await repoRoot(cwd)
  if (root === undefined) return { isRepo: false, entries: [] }
  const raw = await runGit(root, [
    'status',
    '--porcelain=v2',
    '--branch',
    '--ahead-behind',
    '-z',
    '--untracked-files=all',
  ], { maxBuffer: 64 * 1024 * 1024 })
  const parsed = parseStatusPorcelainV2Z(raw)
  const all = parsed.entries
  const truncated = all.length > STATUS_LIMIT
  const entries = truncated ? all.slice(0, STATUS_LIMIT) : all
  const head = parsed.head === '(detached)' ? undefined : parsed.head
  const detached = parsed.head === '(detached)'
  let stagedCounts = new Map()
  let unstagedCounts = new Map()
  if (entries.length > 0 && entries.length <= 2000) {
    const paths = entries.map(entry => entry.path)
    const [unstaged, staged] = await Promise.all([
      runGit(root, ['--literal-pathspecs', 'diff', '--numstat', '-z', '--', ...paths], { maxBuffer: 32 * 1024 * 1024 }).catch(() => ''),
      runGit(root, ['--literal-pathspecs', 'diff', '--cached', '--numstat', '-z', '--', ...paths], { maxBuffer: 32 * 1024 * 1024 }).catch(() => ''),
    ])
    stagedCounts = parseNumstat(staged)
    unstagedCounts = parseNumstat(unstaged)
  }
  return {
    isRepo: true,
    root,
    branch: detached ? undefined : head,
    detached,
    upstream: parsed.upstream,
    ahead: parsed.ahead,
    behind: parsed.behind,
    entries: entries.map((entry) => {
      const staged = stagedCounts.get(entry.path)
      const unstaged = unstagedCounts.get(entry.path)
      return {
        ...entry,
        ...(staged === undefined ? {} : { staged }),
        ...(unstaged === undefined ? {} : { unstaged }),
      }
    }),
    truncated,
  }
}

function assertRepoPath(path) {
  if (typeof path !== 'string' || path === '' || path.includes('\0')) {
    throw new GitError('无效的文件路径', 'bad-request')
  }
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(path)) {
    throw new GitError('无效的文件路径', 'bad-request')
  }
  if (path.split(/[\\/]/).some(segment => segment === '..')) {
    throw new GitError('路径不能包含 ..', 'bad-request')
  }
  return path.replace(/\\/g, '/')
}

function assertRevision(value) {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{4,64}$/.test(value)) {
    throw new GitError('无效的提交哈希', 'bad-request')
  }
  return value
}

export async function branches(cwd) {
  const root = await repoRoot(cwd)
  if (root === undefined) throw new GitError('当前工作区不是 Git 仓库', 'not-a-repository')
  const [currentRaw, listRaw] = await Promise.all([
    runGit(root, ['branch', '--show-current']).catch(() => ''),
    runGit(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
  ])
  const current = currentRaw.trim()
  const names = listRaw.split('\n').map(line => line.trim()).filter(Boolean)
  if (current !== '' && !names.includes(current)) names.unshift(current)
  return { current, names }
}

export async function diff(cwd, path, staged) {
  const root = await repoRoot(cwd)
  if (root === undefined) throw new GitError('当前工作区不是 Git 仓库', 'not-a-repository')
  const target = path === undefined ? undefined : assertRepoPath(path)
  const args = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-color', '-U3']
  if (staged) args.push('--cached')
  if (target !== undefined) args.push('--', target)
  return runGit(root, args)
}

export async function log(cwd, count = 50, skip = 0) {
  const root = await repoRoot(cwd)
  if (root === undefined) return []
  const safeCount = Number.isInteger(count) && count > 0 ? Math.min(count, 200) : 50
  const safeSkip = Number.isInteger(skip) && skip >= 0 ? skip : 0
  try {
    const raw = await runGit(root, [
      'log',
      '--all',
      '--topo-order',
      '-n', String(safeCount),
      '--skip', String(safeSkip),
      '--decorate=short',
      '--pretty=format:%h%x1f%s%x1f%an%x1f%ai%x1f%H%x1f%D%x1f%P',
    ], { maxBuffer: 32 * 1024 * 1024 })
    return parseLogLines(raw)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/does not have any commits yet|unknown revision|bad revision|not a git repository/i.test(message)) return []
    throw error
  }
}

export async function commitDiff(cwd, hash) {
  const root = await repoRoot(cwd)
  if (root === undefined) throw new GitError('当前工作区不是 Git 仓库', 'not-a-repository')
  const rev = assertRevision(hash)
  return runGit(root, [
    'show',
    '--no-ext-diff',
    '--no-color',
    '--format=',
    '-m',
    '--first-parent',
    '--end-of-options',
    rev,
  ])
}

/** One commit's metadata, including the full message body. */
export async function commitInfo(cwd, hash) {
  const root = await repoRoot(cwd)
  if (root === undefined) throw new GitError('当前工作区不是 Git 仓库', 'not-a-repository')
  const rev = assertRevision(hash)
  const raw = await runGit(root, [
    'show',
    '-s',
    '--no-color',
    '--format=%H%x00%P%x00%an%x00%ai%x00%s%x00%D%x00%B',
    '--end-of-options',
    rev,
  ])
  const fields = raw.replace(/\r?\n$/, '').split('\x00')
  const [hashFull = '', parents = '', author = '', date = '', subject = '', decoration = ''] = fields
  return {
    hash: hashFull.slice(0, 7),
    hashFull,
    parents: parents === '' ? [] : parents.split(' '),
    author,
    date,
    subject,
    refs: decorationNames(decoration),
    message: fields.slice(6).join('\x00'),
  }
}

export async function stage(cwd, path) {
  const root = await repoRoot(cwd)
  if (root === undefined) throw new GitError('当前工作区不是 Git 仓库', 'not-a-repository')
  if (path === undefined) {
    await runGit(root, ['add', '-A'])
    return
  }
  const target = assertRepoPath(path)
  await runGit(root, ['--literal-pathspecs', 'add', '-A', '--', target])
}

export async function unstage(cwd, path) {
  const root = await repoRoot(cwd)
  if (root === undefined) throw new GitError('当前工作区不是 Git 仓库', 'not-a-repository')
  const target = path === undefined ? undefined : assertRepoPath(path)
  const args = ['reset', '-q']
  if (target !== undefined) args.push('--', target)
  try {
    await runGit(root, args)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // Unborn HEAD: the index has no HEAD to reset against.
    if (/ambiguous argument 'HEAD'|Failed to resolve 'HEAD'|ambiguous argument .*HEAD/i.test(message)) {
      await runGit(root, ['rm', '--cached', '-r', '--ignore-unmatch', '--', target ?? '.'])
      return
    }
    throw error
  }
}

export async function discard(cwd, path) {
  const root = await repoRoot(cwd)
  if (root === undefined) throw new GitError('当前工作区不是 Git 仓库', 'not-a-repository')
  const target = assertRepoPath(path)
  await runGit(root, ['--literal-pathspecs', 'checkout', '--', target])
}

export async function commit(cwd, message) {
  const root = await repoRoot(cwd)
  if (root === undefined) throw new GitError('当前工作区不是 Git 仓库', 'not-a-repository')
  if (typeof message !== 'string' || message.trim() === '') throw new GitError('提交信息不能为空', 'bad-request')
  await runGit(root, ['commit', '-m', message])
}

export async function init(cwd) {
  await runGit(cwd, ['init'])
}

export async function checkout(cwd, branch) {
  const root = await repoRoot(cwd)
  if (root === undefined) throw new GitError('当前工作区不是 Git 仓库', 'not-a-repository')
  if (typeof branch !== 'string' || branch === '' || branch.includes('\0') || branch.startsWith('-')) {
    throw new GitError('无效的分支名', 'bad-request')
  }
  const list = await branches(root)
  if (!list.names.includes(branch)) throw new GitError(`分支不存在：${branch}`, 'bad-request')
  await runGit(root, ['switch', '--end-of-options', branch])
}

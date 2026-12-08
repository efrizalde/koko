import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function dirBytesJs(rootPath) {
  if (!existsSync(rootPath)) return 0
  let total = 0
  const stack = [rootPath]
  while (stack.length > 0) {
    const current = stack.pop()
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      continue
    }
    if (stat.isSymbolicLink()) continue
    if (stat.isFile()) {
      total += stat.size
      continue
    }
    if (!stat.isDirectory()) continue
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      stack.push(join(current, entry.name))
    }
  }
  return total
}

function dirBytes(rootPath) {
  if (!existsSync(rootPath)) return 0
  if (process.platform === 'win32') {
    const nilDest = join(tmpdir(), 'koko-dev-clean-null-target')
    const res = spawnSync(
      'robocopy',
      [rootPath, nilDest, '/L', '/E', '/NFL', '/NDL', '/NJH', '/XJ', '/BYTES'],
      { encoding: 'utf8', maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    if (res.status !== null && res.status < 8) {
      const match = (res.stdout ?? '').match(/^\s*Bytes\s*:\s*(\d+)/m)
      if (match) return Number(match[1])
    }
  } else {
    const res = spawnSync('du', ['-sk', rootPath], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (res.status === 0) {
      const match = (res.stdout ?? '').trim().match(/^(\d+)/)
      if (match) return Number(match[1]) * 1024
    }
  }
  return dirBytesJs(rootPath)
}

function formatSize(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function isAncestor(cwd, commit, ref) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', commit, ref], {
      cwd,
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

export function inspectDiskUsage(repoRoot) {
  const paths = [
    ['target', 'target/'],
    ['target/debug/incremental', 'target/debug/incremental'],
    ['target/debug/deps', 'target/debug/deps'],
    ['target/debug/build', 'target/debug/build'],
    ['target/release', 'target/release'],
    ['apps/gpuix/native/build', 'apps/gpuix/native/build'],
    ['apps/gpuix/node_modules', 'apps/gpuix/node_modules'],
    ['apps/mobile/node_modules', 'apps/mobile/node_modules'],
  ]
  return paths.map(([rel, label]) => {
    const full = resolve(repoRoot, rel)
    const exists = existsSync(full)
    return { path: label, fullPath: full, exists, bytes: exists ? dirBytes(full) : 0 }
  })
}

export function parseWorktreeList(raw) {
  const entries = []
  let current = null
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      current = { path: line.slice('worktree '.length).trim(), head: '', branch: '(detached)', prunable: false }
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim()
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '')
    } else if (current && line.startsWith('prunable')) {
      current.prunable = true
    } else if (line === '' && current) {
      entries.push(current)
      current = null
    }
  }
  if (current) entries.push(current)
  return entries
}

export function auditWorktrees(repoRoot) {
  const raw = runGit(repoRoot, ['worktree', 'list', '--porcelain'])
  const normalizedRoot = resolve(repoRoot).replace(/\\/g, '/').toLowerCase()
  const entries = parseWorktreeList(raw)

  return entries.map((entry, index) => {
    const entryNorm = resolve(entry.path).replace(/\\/g, '/').toLowerCase()
    const isMain = index === 0 || entryNorm === normalizedRoot
    const exists = existsSync(entry.path)
    let dirty = 0
    let commitDate = ''
    let subject = ''
    if (exists) {
      try {
        const status = runGit(entry.path, ['status', '--porcelain'])
        dirty = status.split(/\r?\n/).filter(Boolean).length
      } catch {
        dirty = -1
      }
    }
    if (entry.head) {
      try {
        const info = runGit(repoRoot, ['log', '-1', '--format=%cs\t%s', entry.head]).trim()
        const [d, ...rest] = info.split('\t')
        commitDate = d ?? ''
        subject = rest.join('\t')
      } catch {
        // Ignore missing object
      }
    }
    const inMain = entry.head ? isAncestor(repoRoot, entry.head, 'origin/main') : false
    const inDev = entry.head ? isAncestor(repoRoot, entry.head, 'origin/development') : false
    const hasTarget = exists && existsSync(join(entry.path, 'target'))
    const hasNodeModules =
      exists &&
      (existsSync(join(entry.path, 'apps', 'gpuix', 'node_modules')) ||
        existsSync(join(entry.path, 'apps', 'mobile', 'node_modules')))

    return {
      ...entry,
      isMain,
      exists,
      dirty,
      commitDate,
      subject,
      inMain,
      inDev,
      hasTarget,
      hasNodeModules,
      safeToPrune: !isMain && (!exists || (dirty === 0 && (inMain || inDev))),
    }
  })
}

function parseArgs(argv) {
  const opts = {
    apply: false,
    cleanIncremental: false,
    pruneMergedWorktrees: false,
    help: false,
  }
  for (const arg of argv) {
    if (arg === '--apply') opts.apply = true
    else if (arg === '--clean-incremental') opts.cleanIncremental = true
    else if (arg === '--prune-merged-worktrees') opts.pruneMergedWorktrees = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

function usage() {
  return [
    'Usage: node scripts/dev-clean.mjs [options]',
    '',
    'Audits Koko build caches and git worktrees. Dry-run by default.',
    '',
    'Options:',
    '  --clean-incremental          Plan (or with --apply, delete) target/debug/incremental',
    '  --prune-merged-worktrees     Plan (or with --apply, remove) clean worktrees already in origin/main or origin/development',
    '  --apply                      Execute the selected cleanup actions (never deletes dirty or unmerged worktrees)',
    '  --help, -h                   Show this help',
  ].join('\n')
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(usage())
    process.exit(0)
  }

  const repoRoot = process.cwd()
  const disk = inspectDiskUsage(repoRoot)
  const worktrees = auditWorktrees(repoRoot)

  console.log('=== Disk Usage ===')
  for (const item of disk) {
    const size = item.exists ? formatSize(item.bytes) : '(missing)'
    console.log(`  ${size.padStart(10)}  ${item.path}`)
  }

  console.log('')
  console.log(`=== Worktrees (${worktrees.length} total) ===`)
  for (const wt of worktrees) {
    if (wt.isMain) {
      console.log(`  [MAIN]      ${wt.branch} | ${wt.path}`)
      continue
    }
    const flags = [
      wt.exists ? `dirty=${wt.dirty}` : 'MISSING',
      `inMain=${wt.inMain}`,
      `inDev=${wt.inDev}`,
      wt.hasTarget ? 'has:target' : null,
      wt.hasNodeModules ? 'has:node_modules' : null,
      wt.safeToPrune ? 'SAFE_TO_PRUNE' : null,
    ].filter(Boolean)
    console.log(`  [${wt.commitDate || '----------'}] ${flags.join(' ')} | ${wt.branch} | ${wt.path}`)
    if (wt.subject) console.log(`      ${wt.subject}`)
  }

  const incremental = disk.find(d => d.path === 'target/debug/incremental')
  const prunableWorktrees = worktrees.filter(w => w.safeToPrune)
  const worktreesWithTarget = worktrees.filter(w => !w.isMain && w.hasTarget)
  const worktreesWithNm = worktrees.filter(w => !w.isMain && w.hasNodeModules)

  console.log('')
  console.log('=== Recommendations ===')
  if (incremental?.exists && incremental.bytes > 0) {
    console.log(`  - Reclaim ${formatSize(incremental.bytes)} safely: node scripts/dev-clean.mjs --clean-incremental --apply`)
  } else {
    console.log('  - target/debug/incremental is already clean.')
  }
  console.log(`  - Clean & merged worktrees eligible for pruning: ${prunableWorktrees.length}`)
  if (prunableWorktrees.length > 0) {
    console.log('    Run: node scripts/dev-clean.mjs --prune-merged-worktrees --apply')
  }
  if (worktreesWithTarget.length > 0) {
    console.log(`  - Non-main worktrees with own target/ (${worktreesWithTarget.length}): ${worktreesWithTarget.map(w => w.path).join(', ')}`)
  }
  if (worktreesWithNm.length > 0) {
    console.log(`  - Non-main worktrees with node_modules/ (${worktreesWithNm.length}): ${worktreesWithNm.map(w => w.path).join(', ')}`)
  }

  if (!opts.apply) {
    if (opts.cleanIncremental || opts.pruneMergedWorktrees) {
      console.log('')
      console.log('Dry run only — pass --apply to execute selected cleanup actions.')
    }
    return
  }

  console.log('')
  console.log('=== Applying Cleanup ===')
  if (opts.cleanIncremental) {
    if (incremental?.exists) {
      rmSync(incremental.fullPath, { recursive: true, force: true })
      console.log(`  Deleted ${incremental.fullPath} (${formatSize(incremental.bytes)})`)
    } else {
      console.log('  target/debug/incremental does not exist.')
    }
  }

  if (opts.pruneMergedWorktrees) {
    for (const wt of prunableWorktrees) {
      if (!wt.exists) continue
      runGit(repoRoot, ['worktree', 'remove', wt.path])
      console.log(`  Removed merged clean worktree: ${wt.path} (${wt.branch})`)
    }
    runGit(repoRoot, ['worktree', 'prune'])
    console.log('  Ran git worktree prune.')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (err) {
    console.error(err.message)
    process.exit(2)
  }
}

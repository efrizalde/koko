import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const all = { macos: true, rust: true, screen: true, release: true, gpuix: true, mobile: true }
const self = /^(\.github\/(workflows\/ci\.yml|actions\/setup-pnpm-apps\/)|scripts\/ci-paths\.(mjs|test\.mjs)$)/
const paths = {
  macos: /^apps\/gpuix\/(native\/(webview\.m|build-webview\.ts)|packaging\/notifications\.m|scripts\/(companion-flags|package-app)\.ts|src\/native\/(notifications|webview)[^/]*\.ts)$/,
  rust: /^(crates\/|fixtures\/|Cargo\.(toml|lock)$|rust(-toolchain|fmt)\.toml$|\.cargo\/|\.config\/nextest\.toml$|scripts\/report-flaky-tests\.mjs$)/,
  screen: /^crates\/(koko-screen\/|koko-protocol\/src\/screen\.rs$)/,
  release: /^(scripts\/|\.github\/|dist-workspace\.toml$|Cargo\.toml$|crates\/koko\/dist\.toml$|crates\/koko-drivers\/src\/cursor\/sdk\/|(pr-)?screenshots?-\d+\/)/,
  gpuix: /^(apps\/gpuix\/|packages\/|assets\/release-background\.png$|fixtures\/|crates\/koko-daemon\/src\/visuals\/)/,
  mobile: /^(apps\/mobile\/|packages\/)/,
}

export function affectedJobs(files) {
  if (files.some(file => self.test(file))) return { ...all }
  return Object.fromEntries(Object.entries(paths).map(([job, pattern]) => [job, files.some(file => pattern.test(file))]))
}

// Root Cargo.toml with its `[workspace.package]` version blanked, and Cargo.lock without the
// versions of the workspace's own packages (the ones with no `source`). Equal results mean a
// change only bumped the workspace version.
export function withoutWorkspaceVersion(file, text) {
  if (file === 'Cargo.toml') {
    workspaceVersion(text)
    return text.replace(/(^\[workspace\.package\][ \t]*\r?\n(?:(?!\[)[^\n]*\n)*?)version\s*=\s*"[^"]+"/m, '$1version = ""')
  }
  if (file === 'Cargo.lock') {
    return text.split(/(?=^\[\[package\]\]$)/m)
      .map(block => block.startsWith('[[package]]') && !/^source = /m.test(block) ? block.replace(/^version = "[^"]+"$/m, 'version = ""') : block)
      .join('')
  }
  throw new Error(`Not a workspace manifest: ${file}`)
}

export function workspaceVersion(manifest) {
  const section = manifest.split(/^\[workspace\.package\][ \t]*\r?$/m)[1]?.split(/^\[/m)[0]
  const version = section?.match(/^version\s*=\s*"([^"]+)"/m)?.[1]
  if (!version) throw new Error('Cannot read the workspace version')
  return version
}

const command = (bin, args) => execFileSync(bin, args, {
  encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
})

// A missing base (e.g. a multi-commit push in a shallow checkout) should still warm the cache.
export function versionOnlyPush(before, after, run = command) {
  try {
    const files = run('git', ['diff', '--no-renames', '--name-only', '-z', before, after, '--']).split('\0').filter(Boolean)
    return files.length > 0 && files.every(file => {
      if (!['Cargo.toml', 'Cargo.lock'].includes(file)) return false
      const normalized = sha => withoutWorkspaceVersion(file, run('git', ['show', sha + ':' + file]))
      return normalized(before) === normalized(after)
    })
  } catch {
    return false
  }
}

// Whether a pull request changes `file` (root Cargo.toml or Cargo.lock) only in the workspace version,
// comparing the base branch's tip with the pull request's head. Anything unclear counts as a change.
function versionOnly(file, event, repository, run) {
  if (!['Cargo.toml', 'Cargo.lock'].includes(file)) return false
  const shas = [event.pull_request?.base?.sha, event.pull_request?.head?.sha]
  if (!shas.every(sha => /^[0-9a-f]{40}$/.test(sha ?? ''))) return false
  try {
    const [base, head] = shas.map(sha => run('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repository}/contents/${file}?ref=${sha}`]))
    return base !== head && withoutWorkspaceVersion(file, base) === withoutWorkspaceVersion(file, head)
  } catch {
    return false
  }
}

export function selectJobs(eventName, event, repository, run = command) {
  if (eventName === 'workflow_dispatch') return { ...all }
  try {
    if (eventName === 'pull_request') {
      if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isSafeInteger(event.number) || event.number < 1) {
        throw new Error('Invalid pull request')
      }
      const files = JSON.parse(run('gh', ['api', '--paginate', '--slurp',
        `repos/${repository}/pulls/${event.number}/files?per_page=100`])).flat()
      // GitHub caps this endpoint at 3,000 files. Never filter a truncated list.
      if (files.length >= 3000) return { ...all }
      const names = files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean))
      // A version bump needs no jobs of its own here: its push to main runs the full suite that the
      // release gate requires (below). Everything else in the pull request is filtered as usual.
      return affectedJobs(names.filter(name => !versionOnly(name, event, repository, run)))
    }
    if (eventName !== 'push' || !['refs/heads/main', 'refs/heads/development'].includes(event.ref)) throw new Error('Unexpected CI event')
    const { before, after } = event
    if (![before, after].every(sha => /^[0-9a-f]{40}$/.test(sha) && !/^0+$/.test(sha))) {
      throw new Error('No usable push comparison')
    }
    // Checkout is shallow. Fetch just the old endpoint; diff needs no ancestry.
    try { run('git', ['cat-file', '-e', `${before}^{commit}`]) } catch {
      run('git', ['fetch', '--no-tags', '--depth=1', 'origin', before])
    }
    const oldVersion = workspaceVersion(run('git', ['show', `${before}:Cargo.toml`]))
    const newVersion = workspaceVersion(run('git', ['show', `${after}:Cargo.toml`]))
    // Stable publication needs the full suite at the exact main commit.
    if (event.ref === 'refs/heads/main' && oldVersion !== newVersion) return { ...all }
    // Include both names of a rename as deletion + addition. NUL separators
    // preserve filenames with whitespace; compare the whole push, not HEAD^.
    return affectedJobs(run('git', ['diff', '--name-only', '--no-renames', '-z', before, after, '--']).split('\0').filter(Boolean))
  } catch {
    console.warn('Could not determine all changed inputs; running the full CI suite.')
    return { ...all }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const jobs = selectJobs(process.env.GITHUB_EVENT_NAME, event, process.env.GITHUB_REPOSITORY)
  const output = Object.entries(jobs).map(([job, enabled]) => `${job}=${enabled}`).join('\n') + '\n'
  console.log(output.trimEnd())
  appendFileSync(process.env.GITHUB_OUTPUT, output)
}

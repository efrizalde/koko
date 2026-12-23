import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspaceVersion } from './ci-paths.mjs'

// Scoped version bump. A plain text replace of the old version string also
// rewrites any third party package that happens to share that version number
// (simd-adler32 0.3.10 became the nonexistent 0.3.11 in the 0.3.11 bump), so
// every file here is edited only at the workspace's own version fields.

const semver = /^\d+\.\d+\.\d+$/

export function bumpCargoToml(text, next) {
  const current = workspaceVersion(text)
  if (current === next) throw new Error(`Cargo.toml is already at ${next}`)
  return text.replace(
    /(^\[workspace\.package\][ \t]*\r?\n(?:(?!\[)[^\n]*\n)*?)version\s*=\s*"[^"]+"/m,
    `$1version = "${next}"`,
  )
}

// Workspace packages are the [[package]] blocks with no `source` line. Third
// party blocks keep their version even when it equals the old workspace one.
export function bumpCargoLock(text, current, next) {
  let bumped = 0
  const out = text.split(/(?=^\[\[package\]\]$)/m).map(block => {
    if (!block.startsWith('[[package]]') || /^source = /m.test(block)) return block
    if (!new RegExp(`^version = "${current.replaceAll('.', '\\.')}"$`, 'm').test(block)) return block
    bumped++
    return block.replace(/^version = "[^"]+"$/m, `version = "${next}"`)
  }).join('')
  if (!bumped) throw new Error(`No workspace package at ${current} found in Cargo.lock`)
  return out
}

// First "version" field only: the top level one in package.json, expo.version
// in app.json. Later version strings in the file are left alone.
export function bumpJsonVersion(text, current, next, file) {
  const pattern = new RegExp(`("version":\\s*")${current.replaceAll('.', '\\.')}(")`)
  if (!pattern.test(text)) throw new Error(`${file} has no version field at ${current}`)
  return text.replace(pattern, `$1${next}$2`)
}

export function bumpFiles(read, next) {
  if (!semver.test(next ?? '')) throw new Error('Usage: node scripts/bump-version.mjs <X.Y.Z>')
  const cargoToml = read('Cargo.toml')
  const current = workspaceVersion(cargoToml)
  return {
    current,
    files: {
      'Cargo.toml': bumpCargoToml(cargoToml, next),
      'Cargo.lock': bumpCargoLock(read('Cargo.lock'), current, next),
      'apps/mobile/package.json': bumpJsonVersion(read('apps/mobile/package.json'), current, next, 'apps/mobile/package.json'),
      'apps/mobile/app.json': bumpJsonVersion(read('apps/mobile/app.json'), current, next, 'apps/mobile/app.json'),
    },
  }
}

function main() {
  const next = process.argv[2]
  const { current, files } = bumpFiles(file => readFileSync(file, 'utf8'), next)
  for (const [file, text] of Object.entries(files)) writeFileSync(file, text)
  console.log(`Bumped ${current} to ${next} in ${Object.keys(files).join(', ')}`)
  try {
    execFileSync('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'], {
      encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'ignore', 'pipe'],
    })
  } catch (error) {
    console.error('cargo metadata --locked failed after the bump. Do not push. Cargo said:')
    console.error(error.stderr?.toString().trim() || error.message)
    process.exit(1)
  }
  console.log('cargo metadata --locked OK')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()

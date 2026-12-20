// Stamp a dated nightly version into this checkout before building.
//
// A daily nightly tags main as nightly-vX.Y.Z-nightly.YYYYMMDD.N without a
// version bump commit on main. Every build job runs this after checkout so
// the daemon, desktop bundle, installers, APK and updater manifest all carry
// the nightly version instead of the workspace version. Any other tag, or a
// plain branch checkout, is left untouched.
//
//   node scripts/stamp-nightly-version.mjs [tag]
//
// The tag defaults to GITHUB_REF_NAME. Only the version fields that a stable
// bump commit would change are rewritten, and each must currently hold the
// workspace version (or, for Cargo.lock, a workspace package version).
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspaceVersion } from './ci-paths.mjs'
import { nextPatch, releaseTag } from './release-tag.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function stampNightlyVersion(tag, base = root) {
  const release = releaseTag(tag)
  if (!release?.nightlyDate) return null
  const cargo = readFileSync(join(base, 'Cargo.toml'), 'utf8')
  const workspace = workspaceVersion(cargo)
  if (workspace !== release.core && nextPatch(workspace) !== release.core) {
    throw new Error(`${tag} does not follow workspace version ${workspace}; refusing to stamp.`)
  }
  const version = release.version
  const write = (file, text) => writeFileSync(join(base, file), text)
  const read = file => readFileSync(join(base, file), 'utf8')

  write('Cargo.toml', cargo.replace(
    /(^\[workspace\.package\][ \t]*\r?\n(?:(?!\[)[^\n]*\n)*?)version\s*=\s*"[^"]+"/m,
    `$1version = "${version}"`,
  ))
  // Workspace packages in the lockfile have no source; dependencies keep
  // their own versions even when they happen to match the workspace one.
  let stamped = 0
  const lock = read('Cargo.lock').split(/(?=^\[\[package\]\]$)/m).map(block => {
    if (!block.startsWith('[[package]]') || /^source = /m.test(block)) return block
    return block.replace(/^version = "[^"]+"$/m, () => { stamped++; return `version = "${version}"` })
  }).join('')
  if (!stamped) throw new Error('Cargo.lock has no workspace packages to stamp.')
  write('Cargo.lock', lock)

  for (const [file, pattern] of [
    ['apps/mobile/app.json', /("version":\s*)"[^"]+"/],
    ['apps/mobile/package.json', /("version":\s*)"[^"]+"/],
  ]) {
    const text = read(file)
    if (!pattern.test(text)) throw new Error(`${file} does not carry the expected version field to stamp.`)
    write(file, text.replace(pattern, `$1"${version}"`))
  }
  return version
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME
    const version = stampNightlyVersion(tag)
    console.log(version ? `Stamped nightly version ${version} into this checkout.` : 'Not a dated nightly tag; version left as checked out.')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

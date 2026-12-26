import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const version = '0.21.0'
const mac = `koko-gpuix_${version}_aarch64.app.tar.gz`
const macFiles = { [mac]: 'x', [`${mac}.sig`]: 'mac-sig' }
const allFiles = Object.fromEntries([
  mac, `koko-gpuix_${version}_x86_64.app.tar.gz`,
  `koko-gpuix_${version}_x64-setup.exe`, `koko-gpuix_${version}_x86_64.AppImage`,
].flatMap(name => [[name, 'x'], [`${name}.sig`, `${name}-sig`]]))

function manifest(files) {
  return manifestAt(version, { ...allFiles, ...files })['latest.json']
}

test('only publish compatibility evidence for the target release', () => {
  const proof = { version, protocol_version: 1, verified_versions: [], min_daemon_version: version, requires_coordinated_restart: false }
  const files = { ...macFiles, 'daemon-compatibility.json': JSON.stringify(proof) }
  assert.deepEqual(manifest(files).daemon_compatibility, proof)
  assert.throws(() => manifest({ ...files, 'daemon-compatibility.json': '{"version":"9.0.0"}' }), /another release/)
})

test('a missing platform asset or signature refuses the release', () => {
  assert.throws(() => manifestAt(version, {}), /refusing to publish a partial release/)
  const noWindows = { ...allFiles }
  delete noWindows[`koko-gpuix_${version}_x64-setup.exe`]
  assert.throws(() => manifestAt(version, noWindows), /x64-setup\.exe/)
  const unsigned = { ...allFiles }
  delete unsigned[`koko-gpuix_${version}_x64-setup.exe.sig`]
  assert.throws(() => manifestAt(version, unsigned), /x64-setup\.exe\.sig/)
})

test('a GPUIX tarball and signature add the darwin-aarch64-gpuix entry, and only -gpuix keys are written', () => {
  const latest = manifest({ [mac]: 'x', [`${mac}.sig`]: 'gpuix-sig\n' })
  assert.equal(latest.version, version)
  assert.deepEqual(Object.keys(latest.platforms), ['darwin-aarch64-gpuix', 'darwin-x86_64-gpuix', 'windows-x86_64-gpuix', 'linux-x86_64-gpuix'])
  assert.deepEqual(latest.platforms['darwin-aarch64-gpuix'], { signature: 'gpuix-sig', url: `https://github.com/o/r/releases/download/release-v${version}/${mac}` })
})


test('an Intel GPUIX tarball adds the darwin-x86_64-gpuix entry beside Apple Silicon', () => {
  const intel = `koko-gpuix_${version}_x86_64.app.tar.gz`
  const latest = manifest({ ...macFiles, [intel]: 'x', [`${intel}.sig`]: 'intel-sig\n' })
  assert.deepEqual(Object.keys(latest.platforms), ['darwin-aarch64-gpuix', 'darwin-x86_64-gpuix', 'windows-x86_64-gpuix', 'linux-x86_64-gpuix'])
  assert.deepEqual(latest.platforms['darwin-x86_64-gpuix'], { signature: 'intel-sig', url: `https://github.com/o/r/releases/download/release-v${version}/${intel}` })
})

test('a Windows GPUIX installer and signature add the windows-x86_64-gpuix entry', () => {
  const asset = `koko-gpuix_${version}_x64-setup.exe`
  const latest = manifest({ ...macFiles, [asset]: 'x', [`${asset}.sig`]: 'win-sig\n' })
  assert.deepEqual(Object.keys(latest.platforms), ['darwin-aarch64-gpuix', 'darwin-x86_64-gpuix', 'windows-x86_64-gpuix', 'linux-x86_64-gpuix'])
  assert.deepEqual(latest.platforms['windows-x86_64-gpuix'], { signature: 'win-sig', url: `https://github.com/o/r/releases/download/release-v${version}/${asset}` })
})



test('a Linux GPUIX AppImage and signature add linux-x86_64-gpuix; its deb and rpm stay out of the feed', () => {
  const image = `koko-gpuix_${version}_x86_64.AppImage`
  const latest = manifest({
    ...macFiles, [image]: 'x', [`${image}.sig`]: 'linux-sig\n',
    [`koko-gpuix_${version}_x86_64.deb`]: 'x', [`koko-gpuix_${version}_x86_64.rpm`]: 'x',
  })
  assert.deepEqual(Object.keys(latest.platforms), ['darwin-aarch64-gpuix', 'darwin-x86_64-gpuix', 'windows-x86_64-gpuix', 'linux-x86_64-gpuix'])
  assert.deepEqual(latest.platforms['linux-x86_64-gpuix'], { signature: 'linux-sig', url: `https://github.com/o/r/releases/download/release-v${version}/${image}` })
})



function manifestAt(workspace, files, tag = `release-v${workspace}`) {
  const scratch = mkdtempSync(join(tmpdir(), 'koko-manifest-root-'))
  try {
    mkdirSync(join(scratch, 'scripts'))
    for (const name of ['updater-manifest.mjs', 'ci-paths.mjs', 'release-tag.mjs']) {
      copyFileSync(join(root, 'scripts', name), join(scratch, 'scripts', name))
    }
    writeFileSync(join(scratch, 'Cargo.toml'), `[workspace.package]
version = "${workspace}"
`)
    const dist = join(scratch, 'dist')
    mkdirSync(dist)
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dist, name), body)
    const notes = join(scratch, 'notes.md')
    writeFileSync(notes, 'Literal $(value)\n')
    execFileSync(process.execPath, [join(scratch, 'scripts/updater-manifest.mjs'), '--dist', dist, '--tag', tag, '--repo', 'o/r', '--notes-file', notes], { stdio: 'pipe' })
    return Object.fromEntries(readdirSync(dist).filter(name => name.endsWith('.json')).map(name => [name, JSON.parse(readFileSync(join(dist, name), 'utf8'))]))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

test('stable and nightly of the same version publish distinct manifests and URLs', () => {
  const stable = manifestAt(version, allFiles)
  const nightly = manifestAt(version, allFiles, `nightly-v${version}`)
  assert.deepEqual(Object.keys(stable), ['latest.json'])
  assert.deepEqual(Object.keys(nightly), ['latest-nightly.json'])
  assert.equal(nightly['latest-nightly.json'].version, version)
  assert.equal(nightly['latest-nightly.json'].platforms['darwin-aarch64-gpuix'].url, `https://github.com/o/r/releases/download/nightly-v${version}/${mac}`)
  assert.equal(stable['latest.json'].notes, `<!-- koko-release-tag: release-v${version} -->
Literal $(value)`)
})

test('staging, legacy and mismatched version tags cannot write an updater manifest', () => {
  for (const tag of ['staging-v0.21.0', 'v0.21.0', 'release-v0.21.1', 'nightly-v0.21.1']) {
    assert.throws(() => manifestAt(version, allFiles, tag), /matching the workspace version/)
  }
})

test('a dated nightly publishes its prerelease version to the nightly feed', () => {
  const nightlyVersion = '0.21.1-nightly.20261221.1'
  const files = Object.fromEntries([
    `koko-gpuix_${nightlyVersion}_aarch64.app.tar.gz`, `koko-gpuix_${nightlyVersion}_x86_64.app.tar.gz`,
    `koko-gpuix_${nightlyVersion}_x64-setup.exe`, `koko-gpuix_${nightlyVersion}_x86_64.AppImage`,
  ].flatMap(name => [[name, 'x'], [`${name}.sig`, `${name}-sig`]]))
  const nightly = manifestAt(nightlyVersion, files, `nightly-v${nightlyVersion}`)
  assert.deepEqual(Object.keys(nightly), ['latest-nightly.json'])
  assert.equal(nightly['latest-nightly.json'].version, nightlyVersion)
  assert.equal(
    nightly['latest-nightly.json'].platforms['windows-x86_64-gpuix'].url,
    `https://github.com/o/r/releases/download/nightly-v${nightlyVersion}/koko-gpuix_${nightlyVersion}_x64-setup.exe`,
  )
  // An unstamped checkout cannot publish a dated nightly manifest.
  assert.throws(() => manifestAt(version, allFiles, `nightly-v${nightlyVersion}`), /stamped first/)
})

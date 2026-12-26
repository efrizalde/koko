import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  PLATFORMS, generateSboms, parseCargoLock, parsePnpmLock, sbomName, verifyRelease, writeIntegrity,
} from './release-sbom.mjs'

const commit = 'a'.repeat(40)
const identity = { version: '0.2.5', tag: 'release-v0.2.5', commit, workflow: '.github/workflows/release.yml' }
const root = fileURLToPath(new URL('..', import.meta.url))

test('parses Cargo.lock packages, checksums and dependency edges', () => {
  const packages = parseCargoLock(`
[[package]]
name = "serde"
version = "1.0.229"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "abc"
dependencies = [
 "serde_core",
 "serde_derive 1.0.229",
]

[[package]]
name = "koko"
version = "0.2.5"
`)
  assert.equal(packages.length, 2)
  assert.equal(packages[0].checksum, 'abc')
  assert.deepEqual(packages[0].dependencies, ['serde_core', 'serde_derive 1.0.229'])
  assert.equal(packages[1].source, null)
})

test('parses pnpm packages with integrity and native platform constraints', () => {
  const packages = parsePnpmLock(`lockfileVersion: '9.0'

packages:

  '@scope/native-darwin-arm64@1.0.0':
    resolution: {integrity: sha512-${Buffer.from('x'.repeat(64)).toString('base64')}}
    cpu: [arm64]
    os: [darwin]

  plain@2.0.0:
    resolution: {integrity: sha512-${Buffer.from('y'.repeat(64)).toString('base64')}}

snapshots:

  plain@2.0.0: {}
`)
  assert.equal(packages.length, 2)
  assert.deepEqual(packages[0], {
    name: '@scope/native-darwin-arm64',
    version: '1.0.0',
    integrity: `sha512-${Buffer.from('x'.repeat(64)).toString('base64')}`,
    os: ['darwin'],
    cpu: ['arm64'],
  })
  assert.equal(packages[1].os, null)
})

function fixtureRelease(t) {
  const dir = mkdtempSync(join(tmpdir(), 'koko-sbom-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'koko-x86_64-unknown-linux-musl.tar.xz'), 'archive bytes')
  const written = generateSboms({ root, out: dir, ...identity })
  assert.deepEqual(written, PLATFORMS.map(platform => sbomName(platform.id)))
  writeIntegrity({ root, dir, ...identity })
  // Stand-in signatures: presence is gated here, cryptography below.
  for (const name of [...written, 'koko-x86_64-unknown-linux-musl.tar.xz', 'integrity.json']) {
    writeFileSync(join(dir, `${name}.koko.sig`), 'signature')
  }
  return dir
}

test('generates a deterministic CycloneDX SBOM per platform from the real lockfiles', t => {
  const dir = fixtureRelease(t)
  const again = mkdtempSync(join(tmpdir(), 'koko-sbom-again-'))
  t.after(() => rmSync(again, { recursive: true, force: true }))
  generateSboms({ root, out: again, ...identity })
  for (const platform of PLATFORMS) {
    const name = sbomName(platform.id)
    assert.equal(readFileSync(join(dir, name), 'utf8'), readFileSync(join(again, name), 'utf8'), name)
    const sbom = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    assert.equal(sbom.bomFormat, 'CycloneDX')
    assert.ok(sbom.components.length > 50, `${name} covers locked dependencies`)
    const props = Object.fromEntries(sbom.metadata.component.properties.map(prop => [prop.name, prop.value]))
    assert.equal(props['koko:platform'], platform.id)
    assert.equal(props['koko:commit'], commit)
    assert.match(props['koko:build-input:Cargo.lock'], /^[0-9a-f]{64}$/)
  }
  const darwin = JSON.parse(readFileSync(join(dir, sbomName('aarch64-apple-darwin')), 'utf8'))
  const names = darwin.components.map(component => component.name)
  assert.ok(names.includes('@gpuix/native-darwin-arm64'), 'native desktop package for the platform')
  assert.ok(!names.includes('@gpuix/native-win32-x64-msvc'), 'other-platform native package filtered out')
  assert.ok(darwin.components.some(component => component.purl.startsWith('pkg:cargo/serde@')))
  const android = JSON.parse(readFileSync(join(dir, sbomName('android')), 'utf8'))
  assert.ok(!android.components.some(component => component.purl.startsWith('pkg:cargo/')), 'APK bundles no Rust daemon')
  assert.ok(android.components.some(component => component.name === 'expo'))
})

test('a complete signed set verifies; altered, unsigned, unlisted and mismatched sets fail', t => {
  const dir = fixtureRelease(t)
  assert.ok(verifyRelease({ dir, tag: identity.tag, commit }) > 0)
  assert.throws(
    () => verifyRelease({ dir, tag: identity.tag, commit: 'b'.repeat(40) }),
    /integrity manifest is for commit|SBOM .* is for commit/,
  )
  writeFileSync(join(dir, 'extra.bin'), 'surprise')
  assert.throws(() => verifyRelease({ dir, tag: identity.tag, commit }), /unlisted file extra\.bin/)
  rmSync(join(dir, 'extra.bin'))
  writeFileSync(join(dir, 'extra.bin.koko.sig'), 'signature')
  assert.throws(() => verifyRelease({ dir, tag: identity.tag, commit }), /unlisted file extra\.bin\.koko\.sig/)
  rmSync(join(dir, 'extra.bin.koko.sig'))
  writeFileSync(join(dir, 'koko-mobile_9.9.9.apk'), 'apk bytes')
  writeFileSync(join(dir, 'koko-mobile_9.9.9.apk.koko.sig'), 'signature')
  assert.throws(() => verifyRelease({ dir, tag: identity.tag, commit }), /unlisted file koko-mobile_9\.9\.9\.apk/)
  rmSync(join(dir, 'koko-mobile_9.9.9.apk'))
  rmSync(join(dir, 'koko-mobile_9.9.9.apk.koko.sig'))
  rmSync(join(dir, `${sbomName('android')}.koko.sig`))
  assert.throws(() => verifyRelease({ dir, tag: identity.tag, commit }), /missing signature koko-android\.cdx\.json\.koko\.sig/)
  writeFileSync(join(dir, `${sbomName('android')}.koko.sig`), 'signature')
  writeFileSync(join(dir, 'koko-x86_64-unknown-linux-musl.tar.xz'), 'tampered bytes')
  assert.throws(() => verifyRelease({ dir, tag: identity.tag, commit }), /altered asset/)
})

test('signature verification uses the independently provisioned public key', t => {
  const dir = fixtureRelease(t)
  const key = join(dir, 'key.pem')
  const pub = join(dir, 'key.pub.pem')
  execFileSync('openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', key], { stdio: 'pipe' })
  execFileSync('openssl', ['pkey', '-in', key, '-pubout', '-out', pub], { stdio: 'pipe' })
  writeFileSync(join(dir, 'koko-mobile_0.2.5.apk'), 'apk bytes')
  const manifest = JSON.parse(readFileSync(join(dir, 'integrity.json'), 'utf8'))
  for (const name of [...manifest.assets.map(asset => asset.name), 'integrity.json', 'koko-mobile_0.2.5.apk']) {
    execFileSync('openssl', ['dgst', '-sha256', '-sign', key, '-out', join(dir, `${name}.koko.sig`), join(dir, name)], { stdio: 'pipe' })
  }
  rmSync(key)
  rmSync(pub.replace('key.pub.pem', 'key.pem'), { force: true })
  // The public key itself is not a release asset; verify from outside the set.
  const outside = mkdtempSync(join(tmpdir(), 'koko-sbom-key-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  const pubOutside = join(outside, 'release-public.pem')
  writeFileSync(pubOutside, readFileSync(pub))
  rmSync(pub)
  assert.ok(verifyRelease({ dir, tag: identity.tag, commit, publicKey: pubOutside }) > 0)
  writeFileSync(join(dir, 'koko-mobile_0.2.5.apk'), 'tampered apk bytes')
  assert.throws(
    () => verifyRelease({ dir, tag: identity.tag, commit, publicKey: pubOutside }),
    /signature verification failed for koko-mobile_0\.2\.5\.apk/,
  )
  writeFileSync(join(dir, 'koko-mobile_0.2.5.apk'), 'apk bytes')
  writeFileSync(join(dir, 'integrity.json'), `${readFileSync(join(dir, 'integrity.json'), 'utf8')} `)
  assert.throws(
    () => verifyRelease({ dir, tag: identity.tag, commit, publicKey: pubOutside }),
    /signature verification failed for integrity\.json/,
  )
})

test('verification cross-checks manifest and SBOM identity, workflow and build inputs', t => {
  const dir = fixtureRelease(t)
  const manifestPath = join(dir, 'integrity.json')
  const manifestText = readFileSync(manifestPath, 'utf8')
  const tamperManifest = change => {
    const manifest = JSON.parse(manifestText)
    change(manifest)
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  }
  tamperManifest(manifest => { manifest.version = '9.9.9' })
  assert.throws(() => verifyRelease({ dir, tag: identity.tag, commit }), /integrity manifest is for version 9\.9\.9/)
  tamperManifest(manifest => { manifest.sboms = manifest.sboms.filter(sbom => sbom.platform !== 'android') })
  assert.throws(() => verifyRelease({ dir, tag: identity.tag, commit }), /does not map SBOM koko-android\.cdx\.json to platform android/)
  tamperManifest(manifest => { manifest.assets.push(manifest.assets[0]) })
  assert.throws(() => verifyRelease({ dir, tag: identity.tag, commit }), /lists asset .* more than once/)
  writeFileSync(manifestPath, manifestText)

  // Rewriting the manifest after each SBOM edit keeps hashes and signature
  // presence valid, so only the identity cross-check can refuse the set.
  const sbomPath = join(dir, sbomName('android'))
  const sbomText = readFileSync(sbomPath, 'utf8')
  const tamperSbom = change => {
    const sbom = JSON.parse(sbomText)
    change(sbom)
    writeFileSync(sbomPath, `${JSON.stringify(sbom, null, 2)}\n`)
    writeIntegrity({ root, dir, ...identity })
  }
  tamperSbom(sbom => { sbom.metadata.component.version = '9.9.9' })
  assert.throws(() => verifyRelease({ dir, tag: identity.tag, commit }), /SBOM koko-android\.cdx\.json is for version 9\.9\.9/)
  tamperSbom(sbom => {
    sbom.metadata.component.properties.find(prop => prop.name === 'koko:workflow').value = '.github/workflows/other.yml'
  })
  assert.throws(() => verifyRelease({ dir, tag: identity.tag, commit }), /SBOM koko-android\.cdx\.json names workflow/)
  tamperSbom(sbom => {
    sbom.metadata.component.properties.find(prop => prop.name === 'koko:build-input:Cargo.lock').value = '0'.repeat(64)
  })
  assert.throws(
    () => verifyRelease({ dir, tag: identity.tag, commit }),
    /SBOM koko-android\.cdx\.json build input Cargo\.lock does not match the integrity manifest/,
  )
})

test('generation refuses a short commit or a tag that disagrees with the version', () => {
  assert.throws(() => generateSboms({ root, out: tmpdir(), ...identity, commit: 'abc' }), /full 40-hex/)
  assert.throws(() => generateSboms({ root, out: tmpdir(), ...identity, version: '9.9.9' }), /does not match version/)
})

test('a dated nightly identity generates SBOMs under its prerelease version', t => {
  const dir = mkdtempSync(join(tmpdir(), 'koko-sbom-nightly-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const nightly = {
    version: '0.3.9-nightly.20261221.1', tag: 'nightly-v0.3.9-nightly.20261221.1',
    commit, workflow: '.github/workflows/release.yml',
  }
  const written = generateSboms({ root, out: dir, ...nightly })
  const sbom = JSON.parse(readFileSync(join(dir, written[0]), 'utf8'))
  assert.equal(sbom.metadata.component.version, nightly.version)
  assert.throws(() => generateSboms({ root, out: dir, ...nightly, version: '0.3.9' }), /does not match/)
})

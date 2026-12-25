// The expected release asset set, checked before a release is created so a
// failed platform bundle can never publish a partial release silently (the
// 0.1.12 Windows installer went missing exactly that way).
//
//   node scripts/release-assets.mjs check --version 0.1.13 --dir target/distrib
//   node scripts/release-assets.mjs check --version 0.1.13 --names assets.txt --apk
//
// The host job gates on the distrib directory after signing (every asset
// carries a .koko.sig by then). The Android workflow gates again after
// uploading the APK, which is the one asset the host job cannot see.
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { INTEGRITY_NAME, sbomNames } from './release-sbom.mjs'

/** Desktop bundles per platform, as the desktop workflow names them. */
export function desktopAssets(version) {
  return [
    `koko-gpuix_${version}_aarch64.dmg`,
    `koko-gpuix_${version}_aarch64.app.tar.gz`,
    `koko-gpuix_${version}_aarch64.app.tar.gz.sig`,
    `koko-gpuix_${version}_x86_64.dmg`,
    `koko-gpuix_${version}_x86_64.app.tar.gz`,
    `koko-gpuix_${version}_x86_64.app.tar.gz.sig`,
    // Explicitly required: this is the asset whose absence shipped in 0.1.12.
    `koko-gpuix_${version}_x64-setup.exe`,
    `koko-gpuix_${version}_x64-setup.exe.sig`,
    `koko-gpuix_${version}_x86_64.deb`,
    `koko-gpuix_${version}_x86_64.rpm`,
    `koko-gpuix_${version}_x86_64.AppImage`,
    `koko-gpuix_${version}_x86_64.AppImage.sig`,
    'koko-remote-install.sh',
    'koko-gpuix-mac-install.sh',
    'koko-gpuix-linux-install.sh',
  ]
}

/** CLI/daemon archives for every dist target, with their checksums. */
export function cliAssets() {
  return [
    'koko-aarch64-apple-darwin.tar.xz',
    'koko-x86_64-apple-darwin.tar.xz',
    'koko-x86_64-pc-windows-msvc.zip',
    'koko-x86_64-unknown-linux-musl.tar.xz',
    'koko-aarch64-unknown-linux-musl.tar.xz',
  ].flatMap(name => [name, `${name}.sha256`])
}

/**
 * Every asset a published release must carry. `apk` adds the Android package
 * (uploaded by its own workflow after the host job creates the release);
 * `signed` adds the .koko.sig beside each asset.
 */
export function expectedAssets(version, { apk = false, signed = true, channel = 'release' } = {}) {
  const core = [
    ...desktopAssets(version),
    ...cliAssets(),
    'sha256.sum',
    'dist-manifest.json',
    // Published beside the feed and read by the updater manifest, which
    // treats it as optional, so the gate is what requires it.
    'daemon-compatibility.json',
    // Per-platform SBOMs and the integrity manifest that binds every asset
    // to the release commit; publication gates on them like any bundle.
    ...sbomNames(),
    INTEGRITY_NAME,
    channel === 'nightly' ? 'latest-nightly.json' : 'latest.json',
    ...(apk ? [`koko-mobile_${version}.apk`] : []),
  ]
  return signed ? core.flatMap(name => [name, `${name}.koko.sig`]) : core
}

/** Expected names absent from `actual`, in expected order. */
export function missingAssets(version, actual, options) {
  const present = new Set(actual)
  return expectedAssets(version, options).filter(name => !present.has(name))
}

export function checkAssets(version, actual, options) {
  const missing = missingAssets(version, actual, options)
  if (missing.length) {
    throw new Error(
      `Release ${version} is missing ${missing.length} expected asset(s); refusing to publish a partial release:\n`
      + missing.map(name => `  - ${name}`).join('\n'),
    )
  }
  return expectedAssets(version, options).length
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    const flag = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined }
    if (args[0] !== 'check' || !flag('--version')) {
      throw new Error('Expected: check --version X.Y.Z (--dir <distrib> | --names <file>) [--apk]')
    }
    const actual = flag('--dir')
      ? readdirSync(flag('--dir'))
      : readFileSync(flag('--names'), 'utf8').split(/\r?\n/).filter(Boolean)
    const count = checkAssets(flag('--version'), actual, { apk: args.includes('--apk'), channel: flag('--channel') ?? 'release' })
    console.log(`Release assets complete: all ${count} expected files present.`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

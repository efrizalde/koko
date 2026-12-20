#!/usr/bin/env node
// Only stable releases write the file that the updater discovers.
// Usage: node scripts/updater-manifest.mjs [--tag release-vX.Y.Z|nightly-vX.Y.Z|nightly-vX.Y.Z-nightly.YYYYMMDD.N] [--repo owner/name]
//        [--notes-file path/to/release-notes.md] [--dist dir]
//
// scripts/bundle-gpuix.sh's koko-gpuix_<version>_<arch>.app.tar.gz and its
// .sig (arch aarch64 or x86_64) become a `darwin-<arch>-gpuix` entry (the
// updater reads only its own platform's key). The Windows build is
// koko-gpuix_<version>_x64-setup.exe (scripts/bundle-gpuix-windows.sh) plus its
// .sig, which become `windows-x86_64-gpuix`. scripts/bundle-gpuix-linux.sh's
// koko-gpuix_<version>_x86_64.AppImage and its .sig become
// `linux-x86_64-gpuix`; the .deb and .rpm beside it are not feed entries (those
// installs only announce a release). An asset that is missing (its job failed)
// or unsigned is skipped; the other entries are still written. The plain
// `darwin-aarch64`-style keys of the retired Tauri app are no longer written.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { workspaceVersion } from './ci-paths.mjs'
import { releaseTag } from './release-tag.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const args = Object.fromEntries(
  process.argv.slice(2).map((arg, i, all) => {
    if (!arg.startsWith("--")) return []
    const eq = arg.indexOf("=")
    return eq === -1 ? [arg.slice(2), all[i + 1] ?? ""] : [arg.slice(2, eq), arg.slice(eq + 1)]
  }).filter((pair) => pair.length),
)
const repo = args.repo ?? process.env.GITHUB_REPOSITORY ?? "efrizalde/koko"
const version = workspaceVersion(readFileSync(join(root, 'Cargo.toml'), 'utf8'))
const release = releaseTag(args.tag || `release-v${version}`)
if (args.tag && (!release || release.channel === 'staging' || release.version !== version)) {
  console.error('The updater manifest requires a stable or nightly tag matching the workspace version. A dated nightly checkout must be stamped first (scripts/stamp-nightly-version.mjs).')
  process.exit(1)
}
const tag = args.tag || (release ? `release-v${version}` : `v${version}`)
const dist = args.dist ? resolve(args.dist) : join(root, "dist")
const notesFile = args["notes-file"]
const releaseNotes = notesFile && existsSync(notesFile) ? readFileSync(notesFile, "utf8").trim() : ""

const platforms = {}
const gpuixAssets = [
  ...["aarch64", "x86_64"].map((arch) => [`darwin-${arch}-gpuix`, `koko-gpuix_${version}_${arch}.app.tar.gz`]),
  ["windows-x86_64-gpuix", `koko-gpuix_${version}_x64-setup.exe`],
  ["linux-x86_64-gpuix", `koko-gpuix_${version}_x86_64.AppImage`],
]
const missing = gpuixAssets.flatMap(([, gpuixAsset]) =>
  [gpuixAsset, `${gpuixAsset}.sig`].filter(name => !existsSync(join(dist, name))))
if (missing.length) {
  console.error(`refusing to publish a partial release: missing ${missing.join(", ")} in ${dist}`)
  process.exit(1)
}
for (const [platform, gpuixAsset] of gpuixAssets) {
  platforms[platform] = {
    signature: readFileSync(join(dist, `${gpuixAsset}.sig`), "utf8").trim(),
    url: `https://github.com/${repo}/releases/download/${tag}/${gpuixAsset}`,
  }
}

const feed = release?.channel === 'release' ? 'latest.json' : 'latest-nightly.json'
const compatibilityPath = join(dist, 'daemon-compatibility.json')
const compatibility = existsSync(compatibilityPath) ? JSON.parse(readFileSync(compatibilityPath, 'utf8')) : null
if (compatibility && compatibility.version !== version) throw Error('Daemon compatibility belongs to another release')
const manifest = {
  ...(compatibility && { daemon_compatibility: compatibility }),
  version,
  notes: releaseNotes ? `<!-- koko-release-tag: ${tag} -->\n${releaseNotes}` : `Release notes: https://github.com/${repo}/releases/tag/${tag}`,
  pub_date: new Date().toISOString(),
  platforms,
}
writeFileSync(join(dist, feed), `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`wrote dist/${feed} for ${version}: ${Object.keys(platforms).join(", ")}`)

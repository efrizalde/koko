// Per-platform CycloneDX SBOMs plus a signed integrity manifest for a release.
//
//   node scripts/release-sbom.mjs generate --out target/distrib \
//     --version 0.2.5 --tag release-v0.2.5 --commit <40-hex-sha>
//   node scripts/release-sbom.mjs integrity --dir target/distrib \
//     --version 0.2.5 --tag release-v0.2.5 --commit <40-hex-sha>
//   node scripts/release-sbom.mjs verify --dir <downloaded-assets> \
//     --tag release-v0.2.5 --commit <40-hex-sha> [--public-key release-public.pem]
//
// Generation reads only the checked-in lockfiles, so the host job needs no
// registry access and the output is deterministic for a given commit. The
// lockfiles do not separate every build-only or target-only Rust crate, so
// each SBOM states its scope plainly: the locked dependency superset for the
// platform, with JavaScript native packages filtered by the os/cpu fields
// pnpm records. That covers the bundled native and application dependencies
// without claiming a crate that only builds on another target shipped here.
//
// `integrity` runs before signing: it hashes every asset then present
// (SBOMs included) into integrity.json, which is then signed and attested
// with everything else. `verify` re-hashes a downloaded set, requires a
// .koko.sig beside every listed asset and the manifest itself, checks the
// manifest and SBOMs agree on version, commit, tag, workflow, platform
// mapping and build inputs, and, given the independently provisioned
// public key, verifies each signature with openssl, the APK for this
// tag version included. An altered
// asset, a missing signature or SBOM, an unlisted file, or a mismatched
// commit fails verification.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { releaseTag } from './release-tag.mjs'
import { fileURLToPath } from 'node:url'

/** Release platforms and which lockfiles describe what they bundle. */
export const PLATFORMS = [
  { id: 'aarch64-apple-darwin', os: 'darwin', cpu: 'arm64', cargo: true, js: 'apps/gpuix/pnpm-lock.yaml' },
  { id: 'x86_64-apple-darwin', os: 'darwin', cpu: 'x64', cargo: true, js: 'apps/gpuix/pnpm-lock.yaml' },
  { id: 'x86_64-pc-windows-msvc', os: 'win32', cpu: 'x64', cargo: true, js: 'apps/gpuix/pnpm-lock.yaml' },
  { id: 'x86_64-unknown-linux-musl', os: 'linux', cpu: 'x64', cargo: true, js: 'apps/gpuix/pnpm-lock.yaml' },
  // CLI/daemon archive only; no desktop bundle ships for this target.
  { id: 'aarch64-unknown-linux-musl', os: 'linux', cpu: 'arm64', cargo: true, js: null },
  // The APK bundles the mobile app, not the Rust daemon.
  { id: 'android', os: 'android', cpu: null, cargo: false, js: 'apps/mobile/pnpm-lock.yaml' },
]

export const sbomName = platform => `koko-${platform}.cdx.json`
export const sbomNames = () => PLATFORMS.map(platform => sbomName(platform.id))
export const INTEGRITY_NAME = 'integrity.json'

const BUILD_INPUTS = [
  'Cargo.toml',
  'Cargo.lock',
  'apps/gpuix/pnpm-lock.yaml',
  'apps/mobile/pnpm-lock.yaml',
  'dist-workspace.toml',
  'rust-toolchain.toml',
]

const sha256 = data => createHash('sha256').update(data).digest('hex')

function unquote(value) {
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

/** Locked Rust packages from Cargo.lock: name, version, source, checksum, deps. */
export function parseCargoLock(text) {
  const packages = []
  for (const block of text.split(/^\[\[package\]\]$/m).slice(1)) {
    const field = name => block.match(new RegExp(`^${name} = "([^"]*)"`, 'm'))?.[1]
    const name = field('name')
    const version = field('version')
    if (!name || !version) continue
    const depsBlock = block.match(/^dependencies = \[([\s\S]*?)^\]/m)?.[1] ?? ''
    packages.push({
      name,
      version,
      source: field('source') ?? null,
      checksum: field('checksum') ?? null,
      dependencies: [...depsBlock.matchAll(/"([^"]+)"/g)].map(match => match[1]),
    })
  }
  return packages
}

/**
 * Locked JavaScript packages from a pnpm lockfile's `packages:` section:
 * name, version, registry integrity, and the os/cpu constraints pnpm records
 * for native packages.
 */
export function parsePnpmLock(text) {
  const section = text.split(/^packages:$/m)[1]?.split(/^snapshots:$/m)[0]
  if (section === undefined) throw new Error('pnpm lockfile has no packages: section')
  const packages = []
  let current = null
  for (const line of section.split(/\r?\n/)) {
    const entry = line.match(/^  ('(?:[^']|'')+'|\S[^:]*):(\s*\{\})?\s*$/)
    if (entry) {
      const key = unquote(entry[1])
      const at = key.lastIndexOf('@')
      if (at <= 0) { current = null; continue }
      current = {
        name: key.slice(0, at),
        version: key.slice(at + 1),
        integrity: null,
        os: null,
        cpu: null,
      }
      packages.push(current)
      continue
    }
    if (!current) continue
    const integrity = line.match(/integrity:\s*([A-Za-z0-9+/=_-]+)/)
    if (integrity) current.integrity = integrity[1]
    for (const field of ['os', 'cpu']) {
      const list = line.match(new RegExp(`^    ${field}: \\[([^\\]]*)\\]`))
      if (list) current[field] = list[1].split(',').map(value => unquote(value)).filter(Boolean)
    }
  }
  return packages
}

function cargoComponent(pkg) {
  const component = {
    type: 'library',
    'bom-ref': `pkg:cargo/${pkg.name}@${pkg.version}`,
    name: pkg.name,
    version: pkg.version,
    purl: `pkg:cargo/${pkg.name}@${pkg.version}`,
    scope: 'required',
    properties: [{ name: 'koko:lockfile', value: 'Cargo.lock' }],
  }
  if (pkg.checksum) component.hashes = [{ alg: 'SHA-256', content: pkg.checksum }]
  if (pkg.source) component.properties.push({ name: 'koko:source', value: pkg.source })
  return component
}

function jsComponent(pkg, lockfile) {
  const encoded = pkg.name.startsWith('@')
    ? `%40${pkg.name.slice(1).replace('/', '/')}`
    : pkg.name
  const component = {
    type: 'library',
    'bom-ref': `pkg:npm/${encoded}@${pkg.version}`,
    name: pkg.name,
    version: pkg.version,
    purl: `pkg:npm/${encoded}@${pkg.version}`,
    scope: 'required',
    properties: [{ name: 'koko:lockfile', value: lockfile }],
  }
  if (pkg.integrity?.startsWith('sha512-')) {
    component.hashes = [{
      alg: 'SHA-512',
      content: Buffer.from(pkg.integrity.slice('sha512-'.length), 'base64').toString('hex'),
    }]
  }
  if (pkg.os || pkg.cpu) {
    component.properties.push({
      name: 'koko:native-platform',
      value: [pkg.os?.join('|'), pkg.cpu?.join('|')].filter(Boolean).join('/'),
    })
  }
  return component
}

function matchesPlatform(pkg, platform) {
  if (pkg.os && !pkg.os.includes(platform.os)) return false
  if (pkg.cpu && platform.cpu && !pkg.cpu.includes(platform.cpu)) return false
  return true
}

function serialNumber(seed) {
  const hash = sha256(seed)
  return `urn:uuid:${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-`
    + `${((parseInt(hash[16], 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

function checkReleaseIdentity({ version, tag, commit }) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error(`commit must be a full 40-hex SHA, got ${commit}`)
  const release = releaseTag(tag)
  if (!release) throw new Error(`tag must look like release-vX.Y.Z or nightly-vX.Y.Z-nightly.YYYYMMDD.N, got ${tag}`)
  if (version && release.version !== version) throw new Error(`tag ${tag} does not match version ${version}`)
  return release.version
}

function buildInputs(root) {
  return BUILD_INPUTS.map(path => {
    const file = join(root, path)
    if (!existsSync(file)) throw new Error(`build input ${path} is missing`)
    return { path, sha256: sha256(readFileSync(file)) }
  })
}

/** One CycloneDX document for a platform. Exported for tests. */
export function buildSbom(platform, { root, version, tag, commit, workflow, runId, runUrl, repo }) {
  const inputs = buildInputs(root)
  const components = []
  const dependencies = []
  if (platform.cargo) {
    const packages = parseCargoLock(readFileSync(join(root, 'Cargo.lock'), 'utf8'))
    const byNameVersion = new Map(packages.map(pkg => [`${pkg.name} ${pkg.version}`, pkg]))
    const byName = new Map()
    for (const pkg of packages) {
      if (!byName.has(pkg.name)) byName.set(pkg.name, [])
      byName.get(pkg.name).push(pkg)
    }
    for (const pkg of packages) {
      components.push(cargoComponent(pkg))
      const dependsOn = pkg.dependencies.flatMap(dep => {
        // Cargo.lock writes "name", "name version", or "name version (source)".
        const [name, depVersion] = dep.split(' ')
        const target = depVersion
          ? byNameVersion.get(`${name} ${depVersion}`)
          : byName.get(name)?.length === 1 ? byName.get(name)[0] : null
        return target ? [`pkg:cargo/${target.name}@${target.version}`] : []
      })
      if (dependsOn.length) {
        dependencies.push({ ref: `pkg:cargo/${pkg.name}@${pkg.version}`, dependsOn: [...new Set(dependsOn)].sort() })
      }
    }
  }
  if (platform.js) {
    for (const pkg of parsePnpmLock(readFileSync(join(root, platform.js), 'utf8'))) {
      if (matchesPlatform(pkg, platform)) components.push(jsComponent(pkg, platform.js))
    }
  }
  components.sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref']))
  const properties = [
    { name: 'koko:platform', value: platform.id },
    { name: 'koko:commit', value: commit },
    { name: 'koko:tag', value: tag },
    { name: 'koko:workflow', value: workflow },
    {
      name: 'koko:dependency-scope',
      value: 'locked superset for the platform; JavaScript native packages filtered by recorded os/cpu',
    },
    ...inputs.map(input => ({ name: `koko:build-input:${input.path}`, value: input.sha256 })),
  ]
  if (repo) properties.push({ name: 'koko:repository', value: repo })
  if (runId) properties.push({ name: 'koko:workflow-run-id', value: String(runId) })
  if (runUrl) properties.push({ name: 'koko:workflow-run-url', value: runUrl })
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: serialNumber(`${commit}:${platform.id}:${inputs.map(input => input.sha256).join(':')}`),
    version: 1,
    metadata: {
      tools: [{ vendor: 'Koko', name: 'release-sbom', version }],
      component: {
        type: 'application',
        'bom-ref': `koko-${platform.id}@${version}`,
        name: 'koko',
        version,
        properties,
      },
    },
    components,
    dependencies: [
      { ref: `koko-${platform.id}@${version}`, dependsOn: components.map(component => component['bom-ref']) },
      ...dependencies.sort((a, b) => a.ref.localeCompare(b.ref)),
    ],
  }
}

export function generateSboms({ root = '.', out, ...identity }) {
  const version = checkReleaseIdentity(identity)
  mkdirSync(out, { recursive: true })
  const written = []
  for (const platform of PLATFORMS) {
    const sbom = buildSbom(platform, { root, ...identity, version })
    const name = sbomName(platform.id)
    writeFileSync(join(out, name), `${JSON.stringify(sbom, null, 2)}\n`)
    written.push(name)
  }
  return written
}

/** Hash every asset in `dir` (signatures excluded) into integrity.json. */
export function writeIntegrity({ root = '.', dir, ...identity }) {
  const version = checkReleaseIdentity(identity)
  const assets = readdirSync(dir)
    .filter(name => name !== INTEGRITY_NAME && !name.endsWith('.koko.sig'))
    .filter(name => statSync(join(dir, name)).isFile())
    .sort()
    .map(name => {
      const data = readFileSync(join(dir, name))
      return { name, sha256: sha256(data), size: data.length }
    })
  const missing = sbomNames().filter(name => !assets.some(asset => asset.name === name))
  if (missing.length) throw new Error(`refusing an integrity manifest without SBOMs: ${missing.join(', ')}`)
  const manifest = {
    format: 'koko-integrity/1',
    version,
    tag: identity.tag,
    commit: identity.commit,
    workflow: identity.workflow,
    ...(identity.repo ? { repository: identity.repo } : {}),
    ...(identity.runId ? { workflowRunId: String(identity.runId) } : {}),
    ...(identity.runUrl ? { workflowRunUrl: identity.runUrl } : {}),
    buildInputs: buildInputs(root),
    sboms: PLATFORMS.map(platform => ({ platform: platform.id, name: sbomName(platform.id) })),
    assets,
  }
  writeFileSync(join(dir, INTEGRITY_NAME), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

/**
 * Verify a downloaded asset set against its integrity manifest. Throws with
 * every problem found; returns the verified asset count.
 */
export function verifyRelease({ dir, tag, commit, publicKey }) {
  const version = checkReleaseIdentity({ tag, commit })
  const apkName = `koko-mobile_${version}.apk`
  const problems = []
  const manifestPath = join(dir, INTEGRITY_NAME)
  if (!existsSync(manifestPath)) throw new Error(`${INTEGRITY_NAME} is missing from ${dir}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest.format !== 'koko-integrity/1') problems.push(`unexpected integrity format ${manifest.format}`)
  if (manifest.version !== version) problems.push(`integrity manifest is for version ${manifest.version}, not ${version}`)
  if (manifest.commit !== commit) problems.push(`integrity manifest is for commit ${manifest.commit}, not ${commit}`)
  if (manifest.tag !== tag) problems.push(`integrity manifest is for tag ${manifest.tag}, not ${tag}`)

  const present = new Set(readdirSync(dir).filter(name => statSync(join(dir, name)).isFile()))
  const listed = new Map()
  for (const asset of manifest.assets ?? []) {
    if (listed.has(asset.name)) problems.push(`integrity manifest lists asset ${asset.name} more than once`)
    listed.set(asset.name, asset)
  }
  for (const name of sbomNames()) {
    if (!listed.has(name)) problems.push(`integrity manifest does not list SBOM ${name}`)
  }
  const mappedSboms = new Map((manifest.sboms ?? []).map(sbom => [sbom.platform, sbom.name]))
  for (const platform of PLATFORMS) {
    if (mappedSboms.get(platform.id) !== sbomName(platform.id)) {
      problems.push(`integrity manifest does not map SBOM ${sbomName(platform.id)} to platform ${platform.id}`)
    }
  }
  for (const [platform, name] of mappedSboms) {
    if (!PLATFORMS.some(known => known.id === platform)) {
      problems.push(`integrity manifest maps SBOM ${name} to unknown platform ${platform}`)
    }
  }
  const manifestInputs = new Map((manifest.buildInputs ?? []).map(input => [input.path, input.sha256]))
  for (const [name, asset] of listed) {
    if (!present.has(name)) { problems.push(`missing asset ${name}`); continue }
    const data = readFileSync(join(dir, name))
    if (sha256(data) !== asset.sha256) problems.push(`altered asset ${name}: sha256 does not match the integrity manifest`)
    if (data.length !== asset.size) problems.push(`altered asset ${name}: size does not match the integrity manifest`)
    if (!present.has(`${name}.koko.sig`)) problems.push(`missing signature ${name}.koko.sig`)
  }
  if (!present.has(`${INTEGRITY_NAME}.koko.sig`)) problems.push(`missing signature ${INTEGRITY_NAME}.koko.sig`)
  for (const name of present) {
    if (name === INTEGRITY_NAME || listed.has(name)) continue
    if (name.endsWith('.koko.sig')) {
      const base = name.slice(0, -'.koko.sig'.length)
      if (base === INTEGRITY_NAME || base === apkName || listed.has(base)) continue
      problems.push(`unlisted file ${name} is not covered by the integrity manifest`)
      continue
    }
    // The APK is uploaded by its own workflow after the host manifest is
    // signed; it carries its own signature and provenance attestation. Only
    // the APK for this tag version belongs in the set.
    if (name === apkName) {
      if (!present.has(`${name}.koko.sig`)) problems.push(`missing signature ${name}.koko.sig`)
      continue
    }
    problems.push(`unlisted file ${name} is not covered by the integrity manifest`)
  }

  for (const platform of PLATFORMS) {
    const name = sbomName(platform.id)
    if (!present.has(name)) continue
    let sbom
    try {
      sbom = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    } catch {
      problems.push(`SBOM ${name} is not valid JSON`)
      continue
    }
    if (sbom.bomFormat !== 'CycloneDX' || !Array.isArray(sbom.components) || !sbom.components.length) {
      problems.push(`SBOM ${name} is not a CycloneDX document with components`)
      continue
    }
    const props = Object.fromEntries(
      (sbom.metadata?.component?.properties ?? []).map(prop => [prop.name, prop.value]),
    )
    if (props['koko:platform'] !== platform.id) problems.push(`SBOM ${name} names platform ${props['koko:platform']}`)
    if (props['koko:commit'] !== commit) problems.push(`SBOM ${name} is for commit ${props['koko:commit']}, not ${commit}`)
    if (props['koko:tag'] !== tag) problems.push(`SBOM ${name} is for tag ${props['koko:tag']}, not ${tag}`)
    const component = sbom.metadata?.component
    if (component?.name !== 'koko' || component?.version !== version) {
      problems.push(`SBOM ${name} is for version ${component?.version}, not ${version}`)
    }
    if (manifest.workflow && props['koko:workflow'] !== manifest.workflow) {
      problems.push(`SBOM ${name} names workflow ${props['koko:workflow']}, not ${manifest.workflow}`)
    }
    // The SBOM and the manifest record the same build inputs. A mismatch
    // means they were generated from different trees, even when both name
    // the expected commit and tag.
    for (const path of BUILD_INPUTS) {
      if (props[`koko:build-input:${path}`] !== manifestInputs.get(path)) {
        problems.push(`SBOM ${name} build input ${path} does not match the integrity manifest`)
      }
    }
    for (const prop of Object.keys(props)) {
      if (prop.startsWith('koko:build-input:') && !manifestInputs.has(prop.slice('koko:build-input:'.length))) {
        problems.push(`SBOM ${name} names build input ${prop.slice('koko:build-input:'.length)} the integrity manifest does not`)
      }
    }
  }

  if (publicKey) {
    for (const name of [...listed.keys(), INTEGRITY_NAME, ...(present.has(apkName) ? [apkName] : [])]) {
      if (!present.has(name) || !present.has(`${name}.koko.sig`)) continue
      try {
        execFileSync('openssl', [
          'dgst', '-sha256', '-verify', publicKey,
          '-signature', join(dir, `${name}.koko.sig`), join(dir, name),
        ], { stdio: 'pipe' })
      } catch {
        problems.push(`signature verification failed for ${name}`)
      }
    }
  }

  if (problems.length) {
    throw new Error(`release verification failed:\n${problems.map(problem => `  - ${problem}`).join('\n')}`)
  }
  return listed.size
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    const flag = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined }
    const identity = {
      version: flag('--version'),
      tag: flag('--tag'),
      commit: flag('--commit'),
      workflow: flag('--workflow') ?? '.github/workflows/release.yml',
      repo: flag('--repo') ?? process.env.GITHUB_REPOSITORY,
      runId: flag('--run-id') ?? process.env.GITHUB_RUN_ID,
      runUrl: flag('--run-url')
        ?? (process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
          ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
          : undefined),
    }
    if (args[0] === 'generate' && flag('--out')) {
      const written = generateSboms({ root: flag('--root') ?? '.', out: flag('--out'), ...identity })
      console.log(`Wrote ${written.length} SBOMs: ${written.join(', ')}`)
    } else if (args[0] === 'integrity' && flag('--dir')) {
      const manifest = writeIntegrity({ root: flag('--root') ?? '.', dir: flag('--dir'), ...identity })
      console.log(`Integrity manifest covers ${manifest.assets.length} assets for ${identity.tag} at ${identity.commit}.`)
    } else if (args[0] === 'verify' && flag('--dir')) {
      const count = verifyRelease({
        dir: flag('--dir'), tag: identity.tag, commit: identity.commit, publicKey: flag('--public-key'),
      })
      console.log(`Release verification passed for ${count} assets at ${identity.commit}.`)
    } else {
      throw new Error('Expected: generate --out <dir> | integrity --dir <dir> | verify --dir <dir>, each with --tag and --commit (generate/integrity also --version)')
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

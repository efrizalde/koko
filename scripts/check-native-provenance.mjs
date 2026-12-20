import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Native provenance gate. The inventory in security/native-provenance.json is
// the reviewed record of the pinned native fork, every shipped patch, and any
// embedded binary. This check fails when the tree drifts from that record, so
// a pin bump, a patch edit, or a new binary lands only with a reviewed
// inventory change in the same diff. Regenerate after a reviewed change with:
//   node scripts/check-native-provenance.mjs --write

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const INVENTORY_PATH = 'security/native-provenance.json'
// Patch roots that ship or build shipped code. Perf experiment patches under
// apps/gpuix/perf are fixtures, not shipped provenance, and stay out.
export const PATCH_ROOTS = [
  'apps/gpuix/native',
  'apps/gpuix/native/wpe',
  'apps/gpuix/patches',
  'apps/mobile/patches',
]
export const BINARY_EXTENSIONS = ['.node', '.dll', '.so', '.dylib', '.exe', '.a', '.lib', '.wasm']
const PINNED_WORKSPACES = ['apps/gpuix/pnpm-workspace.yaml', 'apps/mobile/pnpm-workspace.yaml']

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function parseFork(text) {
  const pins = {}
  for (const line of text.split('\n')) {
    const match = line.match(/^(repo|commit|zed|upstream)=(\S+)\s*$/)
    if (match) pins[match[1]] = match[2]
  }
  return pins
}

// pnpm patchedDependencies entries: `  'name@version': patches/file.patch`
export function parsePatchedDependencies(text) {
  const entries = []
  let inBlock = false
  for (const line of text.split('\n')) {
    if (/^patchedDependencies:\s*$/.test(line)) { inBlock = true; continue }
    if (inBlock && /^\S/.test(line)) break
    if (!inBlock) continue
    const match = line.match(/^\s+'?([^':]+)'?:\s+(\S+)\s*$/)
    if (match) entries.push({ package: match[1], patch: match[2] })
  }
  return entries
}

function isHex40(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
}

// Pure check over already-read inputs so tests need no git tree.
// input: { fork, version, patches: Map<path, sha256>, binaries: Map<path, sha256>,
//          patched: [{ workspace, package, patch }] }
export function checkProvenance(inventory, input) {
  const errors = []
  const fork = inventory?.nativeFork ?? {}
  for (const field of ['repo', 'commit', 'zed', 'upstream']) {
    if (fork[field] !== input.fork[field]) {
      errors.push(`nativeFork.${field} is ${fork[field] ?? '(missing)'}, FORK pins ${input.fork[field] ?? '(missing)'}`)
    }
  }
  if (!isHex40(input.fork.commit)) errors.push('FORK commit is not a full 40 character commit hash')
  if (!isHex40(input.fork.zed)) errors.push('FORK zed is not a full 40 character commit hash')
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/.test(input.fork.repo ?? '')) {
    errors.push('FORK repo is not an https GitHub clone URL')
  }
  if (fork.version !== input.version) {
    errors.push(`nativeFork.version is ${fork.version ?? '(missing)'}, VERSION is ${input.version}`)
  }
  if (input.fork.upstream !== `@gpuix/native@${input.version}`) {
    errors.push(`FORK upstream is ${input.fork.upstream ?? '(missing)'}, VERSION expects @gpuix/native@${input.version}`)
  }

  const listed = new Map()
  for (const entry of inventory?.patches ?? []) {
    if (listed.has(entry.path)) errors.push(`patch listed twice: ${entry.path}`)
    listed.set(entry.path, entry.sha256)
  }
  for (const [path, hash] of input.patches) {
    if (!listed.has(path)) errors.push(`patch not in inventory: ${path}`)
    else if (listed.get(path) !== hash) errors.push(`patch hash changed, review and update inventory: ${path}`)
  }
  for (const path of listed.keys()) {
    if (!input.patches.has(path)) errors.push(`inventory patch missing from tree: ${path}`)
  }

  const listedBinaries = new Map((inventory?.embeddedBinaries ?? []).map(entry => [entry.path, entry.sha256]))
  for (const [path, hash] of input.binaries) {
    if (!listedBinaries.has(path)) errors.push(`embedded binary not in inventory: ${path}`)
    else if (listedBinaries.get(path) !== hash) errors.push(`embedded binary hash changed, review and update inventory: ${path}`)
  }
  for (const path of listedBinaries.keys()) {
    if (!input.binaries.has(path)) errors.push(`inventory binary missing from tree: ${path}`)
  }

  for (const entry of input.patched) {
    const path = `${dirname(entry.workspace)}/${entry.patch}`
    if (!input.patches.has(path)) errors.push(`${entry.workspace} patches ${entry.package} with missing file ${entry.patch}`)
    const version = entry.package.slice(entry.package.lastIndexOf('@') + 1)
    if (!entry.patch.includes(`@${version}.patch`)) {
      errors.push(`${entry.workspace} patch ${entry.patch} does not name ${entry.package} version ${version}`)
    }
  }
  return errors
}

export function readTree(root) {
  const fork = parseFork(readFileSync(join(root, 'apps/gpuix/native/FORK'), 'utf8'))
  const version = readFileSync(join(root, 'apps/gpuix/native/VERSION'), 'utf8').trim()
  const patches = new Map()
  for (const patchRoot of PATCH_ROOTS) {
    const dir = join(root, patchRoot)
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir).sort()) {
      if (name.endsWith('.patch')) patches.set(`${patchRoot}/${name}`, sha256(readFileSync(join(dir, name))))
    }
  }
  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)
  const binaries = new Map()
  for (const path of tracked) {
    if (BINARY_EXTENSIONS.some(ext => path.toLowerCase().endsWith(ext))) {
      binaries.set(path, sha256(readFileSync(join(root, path))))
    }
  }
  const patched = PINNED_WORKSPACES.flatMap(workspace =>
    parsePatchedDependencies(readFileSync(join(root, workspace), 'utf8'))
      .map(entry => ({ workspace, ...entry })))
  return { fork, version, patches, binaries, patched }
}

export function buildInventory(input, previous) {
  const appliesTo = new Map((previous?.patches ?? []).map(entry => [entry.path, entry.appliesTo]))
  return {
    nativeFork: { ...input.fork, version: input.version },
    patches: [...input.patches].sort(([a], [b]) => a.localeCompare(b))
      .map(([path, hash]) => ({ path, sha256: hash, appliesTo: appliesTo.get(path) ?? 'review: name what this patch applies to' })),
    embeddedBinaries: [...input.binaries].sort(([a], [b]) => a.localeCompare(b))
      .map(([path, hash]) => ({ path, sha256: hash })),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const write = process.argv.includes('--write')
  const inventoryFile = join(ROOT, INVENTORY_PATH)
  const previous = existsSync(inventoryFile) ? JSON.parse(readFileSync(inventoryFile, 'utf8')) : null
  const input = readTree(ROOT)
  if (write) {
    writeFileSync(inventoryFile, `${JSON.stringify(buildInventory(input, previous), null, 2)}\n`)
    console.log(`wrote ${INVENTORY_PATH}: review the diff before committing`)
  } else {
    if (!previous) {
      console.error(`missing ${INVENTORY_PATH}; create it with --write and review the result`)
      process.exit(1)
    }
    const errors = checkProvenance(previous, input)
    if (errors.length > 0) {
      for (const error of errors) console.error(error)
      console.error('Native provenance drift. Review the change, then update the inventory with: node scripts/check-native-provenance.mjs --write')
      process.exit(1)
    }
    console.log(`native provenance ok: fork ${input.fork.commit.slice(0, 12)}, ${input.patches.size} patches, ${input.binaries.size} embedded binaries`)
  }
}

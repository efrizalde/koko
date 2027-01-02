import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildInventory, checkProvenance, parseFork, parsePatchedDependencies, sha256 } from './check-native-provenance.mjs'

const commit = 'a'.repeat(40)
const zed = 'b'.repeat(40)

function input(overrides = {}) {
  return {
    fork: { repo: 'https://github.com/example/gpuix.git', commit, zed, upstream: '@gpuix/native@0.11.0' },
    version: '0.11.0',
    patches: new Map([['apps/gpuix/patches/@gpuix__native@0.11.0.patch', sha256('patch body')]]),
    binaries: new Map(),
    patched: [{ workspace: 'apps/gpuix/pnpm-workspace.yaml', package: '@gpuix/native@0.11.0', patch: 'patches/@gpuix__native@0.11.0.patch' }],
    ...overrides,
  }
}

test('a tree matching the inventory passes', () => {
  const tree = input()
  assert.deepEqual(checkProvenance(buildInventory(tree), tree), [])
})

test('an unexpected patch hash is refused', () => {
  const tree = input()
  const inventory = buildInventory(tree)
  tree.patches.set('apps/gpuix/patches/@gpuix__native@0.11.0.patch', sha256('tampered'))
  assert.match(checkProvenance(inventory, tree).join('\n'), /patch hash changed/)
})

test('a new patch and a new embedded binary are refused until inventoried', () => {
  const tree = input()
  const inventory = buildInventory(tree)
  tree.patches.set('apps/mobile/patches/new@1.0.0.patch', sha256('new'))
  tree.binaries.set('apps/gpuix/native/build/addon.node', sha256('binary'))
  const errors = checkProvenance(inventory, tree).join('\n')
  assert.match(errors, /patch not in inventory/)
  assert.match(errors, /embedded binary not in inventory/)
})

test('a fork pin move without an inventory update is refused', () => {
  const tree = input()
  const inventory = buildInventory(tree)
  tree.fork = { ...tree.fork, commit: 'c'.repeat(40) }
  assert.match(checkProvenance(inventory, tree).join('\n'), /nativeFork\.commit/)
})

test('short pins and a version mismatch are refused', () => {
  const tree = input({ version: '0.12.0' })
  tree.fork = { ...tree.fork, commit: 'abc123' }
  const errors = checkProvenance(buildInventory(input()), tree).join('\n')
  assert.match(errors, /not a full 40 character commit hash/)
  assert.match(errors, /nativeFork\.version/)
  assert.match(errors, /FORK upstream/)
})

test('a patched dependency naming the wrong version is refused', () => {
  const tree = input({
    patched: [{ workspace: 'apps/gpuix/pnpm-workspace.yaml', package: '@gpuix/native@0.12.0', patch: 'patches/@gpuix__native@0.11.0.patch' }],
  })
  assert.match(checkProvenance(buildInventory(tree), tree).join('\n'), /does not name/)
})

test('FORK and pnpm workspace parsing read only the pin lines', () => {
  assert.deepEqual(
    parseFork(`# comment\nrepo=https://github.com/example/gpuix.git\ncommit=${commit}\nzed=${zed}\nupstream=@gpuix/native@0.11.0\n`),
    { repo: 'https://github.com/example/gpuix.git', commit, zed, upstream: '@gpuix/native@0.11.0' },
  )
  assert.deepEqual(
    parsePatchedDependencies("packages: []\npatchedDependencies:\n  '@gpuix/native@0.11.0': patches/@gpuix__native@0.11.0.patch\nonlyBuiltDependencies: []\n"),
    [{ package: '@gpuix/native@0.11.0', patch: 'patches/@gpuix__native@0.11.0.patch' }],
  )
})

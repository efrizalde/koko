import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publishDevFeed } from './publish-dev-feed.mjs'

const tag = 'nightly-v0.3.9-nightly.20261221.1'
const version = '0.3.9-nightly.20261221.1'
const commit = 'a'.repeat(40)

function manifestFile(changes = {}, name = 'latest-nightly.json') {
  const dir = mkdtempSync(join(tmpdir(), 'koko-dev-feed-'))
  const path = join(dir, name)
  writeFileSync(path, JSON.stringify({
    version,
    platforms: {
      'darwin-aarch64-gpuix': {
        signature: 'sig',
        url: `https://github.com/o/r/releases/download/${tag}/koko-gpuix_${version}_aarch64.app.tar.gz`,
      },
    },
    ...changes,
  }))
  return path
}

function fakeGh({ exists }) {
  const calls = []
  const run = args => {
    calls.push(args)
    if (args[1] === 'view' && !exists) throw new Error('release not found')
    return ''
  }
  return { calls, run }
}

test('a missing dev-feed is created as a prerelease, never Latest, carrying the nightly manifest', () => {
  const { calls, run } = fakeGh({ exists: false })
  const manifest = manifestFile()
  assert.equal(publishDevFeed({ tag, manifest, commit, repo: 'o/r', run }), 'created')
  assert.deepEqual(calls[0], ['release', 'view', 'dev-feed', '--repo', 'o/r', '--json', 'tagName'])
  const create = calls[1]
  assert.deepEqual(create.slice(0, 5), ['release', 'create', 'dev-feed', '--repo', 'o/r'])
  assert.ok(create.includes('--prerelease'))
  assert.ok(create.includes('--latest=false'))
  assert.ok(!create.includes('--latest=true'))
  assert.deepEqual(create.slice(create.indexOf('--target'), create.indexOf('--target') + 2), ['--target', commit])
  assert.equal(create.at(-1), manifest)
  assert.equal(calls.length, 2)
})

test('an existing dev-feed stays a published prerelease and its manifest asset is replaced', () => {
  const { calls, run } = fakeGh({ exists: true })
  const manifest = manifestFile()
  assert.equal(publishDevFeed({ tag, manifest, commit, repo: 'o/r', run }), 'replaced')
  assert.deepEqual(calls[1], ['release', 'edit', 'dev-feed', '--repo', 'o/r', '--prerelease', '--latest=false', '--draft=false'])
  assert.deepEqual(calls[2], ['release', 'upload', 'dev-feed', '--repo', 'o/r', manifest, '--clobber'])
  assert.ok(!calls.flat().includes('latest.json'))
})

test('a plain nightly also moves the feed, stable and staging never do', () => {
  const plain = 'nightly-v0.3.9'
  const manifest = manifestFile({
    version: '0.3.9',
    platforms: { p: { signature: 's', url: `https://github.com/o/r/releases/download/${plain}/koko.tar.gz` } },
  })
  const { run } = fakeGh({ exists: true })
  assert.equal(publishDevFeed({ tag: plain, manifest, commit, run }), 'replaced')
  for (const bad of ['release-v0.3.9', 'staging-v0.3.9', 'dev-feed', undefined]) {
    assert.throws(() => publishDevFeed({ tag: bad, manifest, commit, run }), /only follows nightly/)
  }
})

test('the feed refuses a stable feed name, a mismatched version, and foreign download URLs', () => {
  const { run } = fakeGh({ exists: true })
  assert.throws(
    () => publishDevFeed({ tag, manifest: manifestFile({}, 'latest.json'), commit, run }),
    /must be named latest-nightly\.json/,
  )
  assert.throws(
    () => publishDevFeed({ tag, manifest: manifestFile({ version: '0.3.9' }), commit, run }),
    /describes 0\.3\.9, not/,
  )
  assert.throws(
    () => publishDevFeed({
      tag,
      manifest: manifestFile({ platforms: { p: { signature: 's', url: 'https://github.com/o/r/releases/download/release-v0.3.9/koko.tar.gz' } } }),
      commit,
      run,
    }),
    /must download from/,
  )
  assert.throws(
    () => publishDevFeed({ tag, manifest: manifestFile({ platforms: {} }), commit, run }),
    /must download from/,
  )
})

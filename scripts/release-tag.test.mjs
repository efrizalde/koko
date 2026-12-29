import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareVersions, downloadsSection, notesBody, notesRange, planNightly, publishedManifest, releaseTag, validateTag } from './release-tag.mjs'

function history(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'koko-tags-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const gitAt = (date, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env,
  }).trim()
  const git = (...args) => gitAt(undefined, ...args)
  git('init', '-b', 'main')
  const commit = (version, date, note) => {
    writeFileSync(join(cwd, 'Cargo.toml'), `[workspace.package]\nversion = "${version}"\n`)
    if (note) writeFileSync(join(cwd, 'note.txt'), note)
    git('add', 'Cargo.toml', ...(note ? ['note.txt'] : []))
    gitAt(date, 'commit', '-m', version)
    return git('rev-parse', 'HEAD')
  }
  const tag = (name, at = 'HEAD') => git('update-ref', `refs/tags/${name}`, at)
  const branch = (name, at = 'HEAD') => git('update-ref', `refs/remotes/origin/${name}`, at)
  return { git, gitAt, commit, tag, branch }
}

test('validates annotated and lightweight tags against the exact commit, version and channel branch', t => {
  const { git, tag, branch, commit } = history(t)
  const base = commit('1.2.2')
  const main = commit('1.2.3')
  branch('main')
  git('tag', '-a', 'release-v1.2.3', '-m', 'Release')
  const object = git('rev-parse', 'refs/tags/release-v1.2.3')
  assert.equal(validateTag(git, 'release-v1.2.3', object).commit, main)
  tag('nightly-v1.2.3')
  assert.equal(validateTag(git, 'nightly-v1.2.3', main).channel, 'nightly')
  assert.throws(() => validateTag(git, 'nightly-v1.2.3', base), /triggering commit/)
  tag('release-v1.2.4')
  assert.throws(() => validateTag(git, 'release-v1.2.4', main), /must match/)
  git('switch', '--detach', base)
  const development = commit('2.0.0')
  branch('development')
  tag('staging-v2.0.0')
  assert.equal(validateTag(git, 'staging-v2.0.0', development).commit, development)
  for (const tagName of ['release-v2.0.0', 'nightly-v2.0.0']) {
    tag(tagName)
    assert.throws(() => validateTag(git, tagName, development), /not reachable from main/)
  }
  git('switch', '--detach', base)
  const legacy = commit('2.1.0')
  branch('staging')
  tag('staging-v2.1.0')
  assert.throws(() => validateTag(git, 'staging-v2.1.0', legacy), /not reachable from development/)
  tag('staging-v1.2.3', main)
  git('switch', '--detach', main)
  assert.throws(() => validateTag(git, 'staging-v1.2.3', main), /not reachable from development/)
  for (const bad of ['v1.2.3', 'mobile-v1.2.3', 'release-v01.2.3', 'release-v1.2', 'release-v1.2.3-dev.1',
    'nightly-v1.2.3+build', 'staging-v1.2.3/extra', 'release-v1.2.3\n', 'release-v1.2.3$(whoami)']) {
    assert.equal(releaseTag(bad), null, bad)
    assert.throws(() => validateTag(git, bad, main), /Expected release-v/)
  }
})

const published = tag_name => ({ tag_name, draft: false })
test('notes use the same-channel range including promoted feature commits; first, missing, and divergent tags have explicit behavior', t => {
  const { git, gitAt, commit, tag } = history(t)
  const base = commit('1.2.9', '2000-01-01T00:00:00Z')
  tag('release-v1.2.9')
  const previous = commit('1.2.10', '2000-01-03T00:00:00Z')
  tag('release-v1.2.10')
  git('switch', '-c', 'candidate')
  const feature = commit('1.3.0', '2000-01-02T00:00:00Z')
  tag('nightly-v1.3.0')
  git('switch', 'main')
  gitAt('2000-01-04T00:00:00Z', 'merge', '--no-ff', 'candidate', '-m', 'Promote feature')
  const promotion = git('rev-parse', 'HEAD')
  tag('release-v1.3.0')
  const stable = notesRange(git, 'release-v1.3.0', ['release-v1.2.9', 'release-v1.2.10'].map(published))
  assert.deepEqual(stable, { previous: 'release-v1.2.10', commits: [promotion, feature] })
  const first = notesRange(git, 'nightly-v1.3.0')
  assert.equal(first.previous, undefined)
  assert.deepEqual(first.commits, [feature, previous, base])
  assert.match(notesBody({ tag: 'nightly-v1.3.0', ...first, pulls: [], repository: 'owner/repo' }), /First nightly release/)
  assert.deepEqual(notesRange(git, 'release-v1.3.0', [published('release-v1.2.9'), { tag_name: 'release-v1.2.10', draft: true }]), {
    previous: 'release-v1.2.9', commits: [promotion, feature, previous],
  })
  assert.deepEqual(notesRange(git, 'release-v1.3.0', [{ tag_name: 'release-v1.2.10', draft: true }]).commits, [promotion, feature, previous, base])
  assert.throws(() => notesRange(git, 'release-v1.2.10', [published('release-v1.3.0')]), /stale: release-v1.3.0 is already published.*higher/)
  assert.throws(() => notesRange(git, 'release-v1.3.0', [published('release-v1.3.0')]), /already published.*existing release/)
  assert.throws(() => notesRange(git, 'release-v1.3.0', [{ tag_name: 'release-v1.3.0', draft: true }]), /Inspect its assets and remove the draft/)
  assert.equal(notesRange(git, 'nightly-v1.3.0', [published('release-v1.3.0')]).previous, undefined)

  const pr = (number, oid, more = {}) => ({ number, title: `Patch ${number}`, merged: true, baseRefName: 'main',
    mergeCommit: { oid }, author: { login: 'contributor' }, ...more })
  const pulls = [pr(3, promotion), pr(2, feature, { title: 'Preserve $(value)\n<title>' }), pr(2, feature, { title: 'Preserve $(value)\n<title>' }),
    pr(1, previous), pr(4, feature, { baseRefName: 'development' }), pr(5, feature, { merged: false })]
  const body = notesBody({ tag: 'release-v1.3.0', ...stable, pulls, repository: 'owner/repo' })
  assert.deepEqual([...body.matchAll(/\[#(\d+)\]/g)].map(match => +match[1]), [3, 2])
  assert.ok(body.includes('Preserve $\\(value\\) &lt;title&gt; ([#2](https://github.com/owner/repo/pull/2)) by @contributor'))
  assert.match(body, /## Downloads[\s\S]*koko-gpuix_1\.3\.0_aarch64\.dmg[\s\S]*koko-gpuix_1\.3\.0_x64-setup\.exe[\s\S]*koko-mobile_1\.3\.0\.apk/)
  assert.match(body, /compare\/release-v1\.2\.10\.\.\.release-v1\.3\.0/)

  git('update-ref', '-d', 'refs/tags/release-v1.2.10')
  tag('renamed-release-v1.2.10', previous)
  assert.throws(() => notesRange(git, 'release-v1.3.0', [published('release-v1.2.10')]), /missing or was renamed/)
  git('switch', '--detach', base)
  commit('1.2.11', '2000-01-05T00:00:00Z')
  tag('release-v1.2.11')
  assert.throws(() => notesRange(git, 'release-v1.3.0', [published('release-v1.2.11')]), /not an ancestor/)
})

test('publication manifest uses the real tag for all download paths and prerelease status, and keeps notes as data', () => {
  const plan = { announcement_tag: 'v1.2.3', releases: [{ hosting: { github: { artifact_download_path: '/owner/repo/releases/download/v1.2.3' } } }] }
  const notes = 'literal $(whoami)\n'
  for (const [tag, prerelease] of [['release-v1.2.3', false], ['nightly-v1.2.3', true]]) {
    const manifest = publishedManifest(plan, tag, notes)
    assert.equal(manifest.announcement_tag, tag)
    assert.equal(manifest.announcement_is_prerelease, prerelease)
    assert.equal(manifest.announcement_github_body, notes)
    assert.equal(manifest.releases[0].hosting.github.artifact_download_path, `/owner/repo/releases/download/${tag}`)
  }
})

test('download links come from the built assets, never a template', () => {
  const section = downloadsSection({
    tag: 'release-v0.1.12', repository: 'owner/repo',
    assets: ['koko-gpuix_0.1.12_aarch64.dmg', 'koko-x86_64-pc-windows-msvc.zip', 'sha256.sum'],
  })
  assert.match(section, /aarch64\.dmg/)
  assert.doesNotMatch(section, /x64-setup\.exe/)
  assert.doesNotMatch(section, /Windows \(x64\) \|/)
  assert.match(section, /koko-x86_64-pc-windows-msvc\.zip/)
  assert.doesNotMatch(section, /dist-manifest\.json/)
  // Without an asset list every row shows, as before.
  assert.match(downloadsSection({ tag: 'release-v0.1.12', repository: 'owner/repo' }), /x64-setup\.exe/)
})

test('dated nightly tags parse, sort as semver prereleases, and reject bad forms', () => {
  assert.deepEqual(releaseTag('nightly-v0.3.9-nightly.20261221.1'), {
    channel: 'nightly', version: '0.3.9-nightly.20261221.1', core: '0.3.9', branch: 'main',
    nightlyDate: '20261221', nightlySequence: 1,
  })
  for (const bad of ['release-v0.3.9-nightly.20261221.1', 'staging-v0.3.9-nightly.20261221.1',
    'nightly-v0.3.9-nightly.20260230.1', 'nightly-v0.3.9-nightly.20261221.0',
    'nightly-v0.3.9-nightly.2026121.1', 'nightly-v0.3.9-dev.1', 'nightly-v0.3.9-nightly.20261221']) {
    assert.equal(releaseTag(bad), null, bad)
  }
  assert.ok(compareVersions('0.3.9-nightly.20261221.2', '0.3.8') > 0)
  assert.ok(compareVersions('0.3.9-nightly.20261221.2', '0.3.9-nightly.20261221.10') < 0)
  assert.ok(compareVersions('0.3.9-nightly.20261222.1', '0.3.9-nightly.20261221.10') > 0)
  assert.ok(compareVersions('0.3.9', '0.3.9-nightly.20261222.1') > 0)
  assert.ok(compareVersions('0.3.10-nightly.20261223.1', '0.3.9') > 0)
})

test('nightly planning picks the next core, sequences same-day reruns, and skips an unmoved main', () => {
  const head = 'b'.repeat(40)
  // Workspace already shipped as stable: nightly targets the next patch.
  assert.deepEqual(planNightly({
    workspace: '0.3.8', tags: { 'release-v0.3.8': 'a'.repeat(40) }, head, date: '20261221',
  }), { skip: false, tag: 'nightly-v0.3.9-nightly.20261221.1', version: '0.3.9-nightly.20261221.1', core: '0.3.9' })
  // Bump landed but stable has not shipped: nightly previews that core.
  assert.equal(planNightly({ workspace: '0.3.9', tags: {}, head, date: '20261221' }).tag,
    'nightly-v0.3.9-nightly.20261221.1')
  // Same-day rerun on a newer commit takes the next sequence.
  assert.equal(planNightly({
    workspace: '0.3.8', head, date: '20261221',
    tags: { 'release-v0.3.8': 'a'.repeat(40), 'nightly-v0.3.9-nightly.20261221.1': 'c'.repeat(40) },
  }).tag, 'nightly-v0.3.9-nightly.20261221.2')
  // Main unmoved since the newest nightly: skip, unless forced.
  const tags = { 'release-v0.3.8': 'a'.repeat(40), 'nightly-v0.3.9-nightly.20261220.1': head }
  assert.equal(planNightly({ workspace: '0.3.8', tags, head, date: '20261221' }).skip, true)
  assert.equal(planNightly({ workspace: '0.3.8', tags, head, date: '20261221', force: true }).tag,
    'nightly-v0.3.9-nightly.20261221.1')
  assert.throws(() => planNightly({ workspace: '0.3.9-nightly.20261221.1', tags: {}, head, date: '20261221' }), /stable X\.Y\.Z/)
})

test('dated nightly validation follows the stable tag state and notes range from the previous nightly', t => {
  const { git, commit, tag, branch } = history(t)
  const stable = commit('1.2.3')
  tag('release-v1.2.3')
  const first = commit('1.2.3', undefined, 'first nightly day')
  tag('nightly-v1.2.4-nightly.20261221.1')
  branch('main')
  assert.equal(validateTag(git, 'nightly-v1.2.4-nightly.20261221.1', first).version, '1.2.4-nightly.20261221.1')
  // The workspace core itself is stale once its stable tag exists.
  tag('nightly-v1.2.3-nightly.20261221.1')
  assert.throws(() => validateTag(git, 'nightly-v1.2.3-nightly.20261221.1', first), /must target 1\.2\.4/)
  const second = commit('1.2.3', undefined, 'second nightly day')
  tag('nightly-v1.2.4-nightly.20261222.1')
  branch('main')
  const range = notesRange(git, 'nightly-v1.2.4-nightly.20261222.1', [
    published('nightly-v1.2.4-nightly.20261221.1'), published('release-v1.2.3'),
  ])
  assert.deepEqual(range, { previous: 'nightly-v1.2.4-nightly.20261221.1', commits: [second] })
  assert.match(notesBody({
    tag: 'nightly-v1.2.4-nightly.20261222.1', ...range, pulls: [], repository: 'owner/repo',
  }), /koko-gpuix_1\.2\.4-nightly\.20261222\.1_aarch64\.dmg/)
  assert.ok(stable)
})

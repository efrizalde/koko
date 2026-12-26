import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stampNightlyVersion } from './stamp-nightly-version.mjs'

function checkout(t, workspace = '0.3.8') {
  const root = mkdtempSync(join(tmpdir(), 'koko-stamp-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'Cargo.toml'), `[workspace.package]\nversion = "${workspace}"\n\n[workspace.dependencies]\nserde = "1"\n`)
  writeFileSync(join(root, 'Cargo.lock'), [
    '[[package]]', 'name = "koko"', `version = "${workspace}"`, '',
    '[[package]]', 'name = "serde"', `version = "${workspace}"`, 'source = "registry+https://example.test"', '',
  ].join('\n'))
  mkdirSync(join(root, 'apps/mobile'), { recursive: true })
  writeFileSync(join(root, 'apps/mobile/app.json'), `{"expo":{"version":"${workspace}"}}\n`)
  writeFileSync(join(root, 'apps/mobile/package.json'), `{"version":"${workspace}"}\n`)
  return root
}

test('a dated nightly stamps every version field a stable bump would change', t => {
  const root = checkout(t)
  assert.equal(stampNightlyVersion('nightly-v0.3.9-nightly.20261221.1', root), '0.3.9-nightly.20261221.1')
  assert.match(readFileSync(join(root, 'Cargo.toml'), 'utf8'), /version = "0\.3\.9-nightly\.20261221\.1"/)
  const lock = readFileSync(join(root, 'Cargo.lock'), 'utf8')
  assert.match(lock, /name = "koko"\nversion = "0\.3\.9-nightly\.20261221\.1"/)
  // A dependency that happens to share the workspace version keeps its own.
  assert.match(lock, /name = "serde"\nversion = "0\.3\.8"/)
  assert.match(readFileSync(join(root, 'apps/mobile/app.json'), 'utf8'), /0\.3\.9-nightly\.20261221\.1/)
  assert.match(readFileSync(join(root, 'apps/mobile/package.json'), 'utf8'), /0\.3\.9-nightly\.20261221\.1/)
})

test('stable, plain nightly and branch checkouts are left untouched', t => {
  const root = checkout(t)
  for (const tag of ['release-v0.3.8', 'nightly-v0.3.8', 'staging-v0.3.8', 'main', undefined]) {
    assert.equal(stampNightlyVersion(tag, root), null, tag)
  }
  assert.match(readFileSync(join(root, 'Cargo.toml'), 'utf8'), /version = "0\.3\.8"/)
})

test('a dated nightly that does not follow the workspace version refuses to stamp', t => {
  const root = checkout(t)
  assert.throws(() => stampNightlyVersion('nightly-v0.4.0-nightly.20261221.1', root), /does not follow/)
  assert.match(readFileSync(join(root, 'Cargo.toml'), 'utf8'), /version = "0\.3\.8"/)
})

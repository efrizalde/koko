import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bumpCargoLock, bumpCargoToml, bumpFiles, bumpJsonVersion } from './bump-version.mjs'

// Regression for the 0.3.11 bump: simd-adler32 shared the old workspace
// version 0.3.10 and a plain replace rewrote it to a version that does not
// exist, breaking cargo resolution on the bump pull request.
const lock = `version = 4

[[package]]
name = "koko"
version = "0.3.10"
dependencies = [
 "simd-adler32",
]

[[package]]
name = "simd-adler32"
version = "0.3.10"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "3a219298ac11a56ea9a6d2120044824d6f01aeb034955e7af7bc16858527deea"

[[package]]
name = "koko-cli"
version = "0.3.10"
dependencies = [
 "koko 0.3.10",
]
`

test('Cargo.lock bump touches workspace packages only, colliding third party keeps its version', () => {
  const out = bumpCargoLock(lock, '0.3.10', '0.3.11')
  assert.match(out, /name = "koko"\nversion = "0\.3\.11"/)
  assert.match(out, /name = "koko-cli"\nversion = "0\.3\.11"/)
  assert.match(out, /name = "simd-adler32"\nversion = "0\.3\.10"/)
  assert.equal(out.match(/0\.3\.11/g).length, 2)
  assert.throws(() => bumpCargoLock(lock, '9.9.9', '9.9.10'), /No workspace package/)
})

test('Cargo.toml bump touches the workspace package version only', () => {
  const toml = '[workspace.package]\nversion = "0.3.10"\n\n[workspace.dependencies]\nfoo = { version = "0.3.10" }\n'
  const out = bumpCargoToml(toml, '0.3.11')
  assert.match(out, /\[workspace\.package\]\nversion = "0\.3\.11"/)
  assert.match(out, /foo = \{ version = "0\.3\.10" \}/)
  assert.throws(() => bumpCargoToml(toml, '0.3.10'), /already at/)
})

test('JSON bump touches the first version field only', () => {
  const json = '{\n  "name": "koko-mobile",\n  "version": "0.3.10",\n  "dep": { "version": "0.3.10" }\n}\n'
  const out = bumpJsonVersion(json, '0.3.10', '0.3.11', 'package.json')
  assert.equal(out.match(/0\.3\.11/g).length, 1)
  assert.throws(() => bumpJsonVersion(json, '9.9.9', '9.9.10', 'package.json'), /no version field/)
})

test('bumpFiles reads the current version and bumps every bumped file', () => {
  const files = {
    'Cargo.toml': '[workspace.package]\nversion = "0.3.10"\n',
    'Cargo.lock': lock,
    'apps/mobile/package.json': '{ "version": "0.3.10" }\n',
    'apps/mobile/app.json': '{ "expo": { "version": "0.3.10" } }\n',
  }
  const { current, files: out } = bumpFiles(file => files[file], '0.3.11')
  assert.equal(current, '0.3.10')
  for (const text of Object.values(out)) assert.match(text, /0\.3\.11/)
  assert.match(out['Cargo.lock'], /name = "simd-adler32"\nversion = "0\.3\.10"/)
  assert.throws(() => bumpFiles(file => files[file], 'latest'), /Usage/)
})

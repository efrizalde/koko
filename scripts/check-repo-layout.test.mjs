import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { findScreenshotFolders } from './check-repo-layout.mjs'

test('flags PR screenshot folders at the repo root', () => {
  assert.deepEqual(
    findScreenshotFolders(['apps', 'pr-screenshots-249', 'screenshots-146', 'screenshot-7', 'crates']),
    ['pr-screenshots-249', 'screenshot-7', 'screenshots-146'],
  )
})

test('leaves legitimate folders alone', () => {
  assert.deepEqual(
    findScreenshotFolders(['assets', 'fixtures', 'screenshots', 'pr-screenshots', 'docs']),
    [],
  )
})

test('the repo root carries no PR screenshot folders', () => {
  const root = resolve(fileURLToPath(import.meta.url), '../..')
  assert.deepEqual(findScreenshotFolders(readdirSync(root)), [])
})

import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { appEntrypoints, copyMathJax } from './resource-urls.ts'

const root = path.resolve(import.meta.dir, '..')
let scratch: string | null = null
afterEach(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true })
  scratch = null
})

test('the compiled app embeds both transcript workers beside its entry', () => {
  const entries = appEntrypoints(root, 'packaging/entry.ts').map(file => path.relative(root, file).replaceAll('\\', '/'))
  expect(entries).toEqual(['packaging/entry.ts', 'src/transcript/mermaidWorker.ts', 'src/transcript/mathWorker.ts'])
  for (const file of entries.slice(1)) expect(existsSync(path.join(root, file))).toBe(true)
})

test('the packaged math worker finds the MathJax components it loads at startup', () => {
  scratch = mkdtempSync(path.join(tmpdir(), 'koko-mathjax-'))
  copyMathJax(root, scratch)
  for (const part of ['input/tex-full.js', 'output/svg.js', 'output/svg/fonts/tex.js']) {
    expect(existsSync(path.join(scratch, 'mathjax', part))).toBe(true)
  }
  // Speech, menus and the other outputs stay behind.
  expect(existsSync(path.join(scratch, 'mathjax', 'sre'))).toBe(false)
  expect(existsSync(path.join(scratch, 'mathjax', 'output', 'chtml.js'))).toBe(false)
})

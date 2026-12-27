// Run with Bun. The optional --root points to another checkout's apps/gpuix.
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const at = process.argv.indexOf('--root')
const root = at < 0 ? resolve(import.meta.dir, '../..') : resolve(process.argv[at + 1]!)
const load = (path: string) => import(pathToFileURL(resolve(root, path)).href)
const { createStreamingSplitter, splitStreamingSettledTail } = await load('../../packages/koko-client/src/specialFences.ts')
const { lineChunks } = await load('src/transcript/markdown.tsx')
const { patchOffsets, patchSummary } = await load('src/transcript/patchInfo.ts')
const { nthMatch, answerMatch } = await load('src/find/model.ts')

// Every sample uses a fresh target. All visible pieces share that jump.
const code = 'const answer = render(data)\n'.repeat(8000)
const diff = '--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n' + '-const answer = old()\n+const answer = render(data)\n'.repeat(4000)
const mixed = 'Résumé 👍🏽\n' + code.slice(0, 32_000) + 'cafe\u0301'
const prefix = '~~~diff\n' + diff.slice(0, 6000) + '\n~~~'
const stream = Array.from({ length: 100 }, (_, i) => prefix + '\n' + 'more text\n'.repeat(i))

function measure(name: string, run: () => number) {
  const expected = run()
  const ms = []
  for (let i = -3; i < 21; i++) {
    const start = performance.now()
    const result = run()
    const elapsed = performance.now() - start
    assert.equal(result, expected)
    if (i >= 0) ms.push(elapsed)
  }
  ms.sort((a, b) => a - b)
  console.log(name, { medianMs: +ms[10]!.toFixed(4), p95Ms: +ms[19]!.toFixed(4), result: expected })
}

measure('100 streaming updates', () => {
  const split = createStreamingSplitter?.() ?? splitStreamingSettledTail
  return stream.reduce((n, s) => n + split(s).tail.length, 0)
})
measure('code chunks', () => lineChunks(code).length)
measure('expanded diff', () => {
  const chunks = lineChunks(diff)
  const summary = patchSummary(diff)
  return summary.added + summary.removed + patchOffsets(chunks).at(-1).after
})
measure('ASCII jump, 12 pieces', () => {
  const target = { seq: 1, generation: 1, itemId: 'a', part: 'message', occurrence: 4000 }
  let result = 0
  for (let i = 0; i < 12; i++) result += answerMatch ? answerMatch(target, code, 'answer') : nthMatch(code, 'answer', false, 4000)
  return result
})
measure('mixed Unicode jump', () => nthMatch(mixed, 'café', false, 0))
process.exit(0)

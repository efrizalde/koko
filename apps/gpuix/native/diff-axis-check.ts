import '../src/native/local-build.ts'
import assert from 'node:assert/strict'
import path from 'node:path'
import { launch, settled } from './check-harness.ts'

// Each launch begins a fresh gesture, independent of platform scroll latching.
for (const [rows, dx, dy] of [[3,0,-80], [30,0,-80], [30,-3,-80], [30,-90,0], [300,-90,0]] as const) {
  const f = await launch(path.join(import.meta.dir, 'diff-axis-lab.tsx'), { KOKO_URL: '', DIFF_ROWS: String(rows) })
  try {
    const a = f.app
    const diff = a.getByTestId('dock-native-diff-' + rows)
    await diff.waitFor()
    const before = await diff.bounds()
    if (rows === 3) {
      assert.equal(before.width, 500)
      continue
    }
    assert.ok(before.width > 500)
    await a.mouse.wheel({ x: 150, y: 150 }, dx, dy)
    await a.clock.fastForward(100)
    const after = await settled(() => diff.bounds(), b => b.x !== before.x || b.y !== before.y)
    if (dy) {
      assert.ok(after.y < before.y, 'the file list scrolls down immediately')
      assert.equal(after.x, before.x, 'a downward gesture never pans the diff')
    } else {
      assert.ok(after.x < before.x, 'a sideways gesture pans long lines')
      assert.equal(after.y, before.y)
    }
    console.log('wheel', dx, dy, 'moved', after.x - before.x, after.y - before.y)
  } finally { await f.close() }
}

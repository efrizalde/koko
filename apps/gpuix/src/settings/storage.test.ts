import { expect, test } from 'bun:test'
import { formatBytes, reclaimView, storageSpoken, STORAGE_FAILED } from './Storage.tsx'
import type { StorageStats } from '../../../../packages/koko-client/src/types.ts'

const GB = 1_000_000_000
const stats = (patch: Partial<StorageStats> = {}): StorageStats => ({
  database_bytes: 7.5 * GB, files_bytes: 4.1 * GB, reclaimable_bytes: 4.9 * GB, compacted_bytes: 2.6 * GB, needed_disk_bytes: 5.2 * GB,
  free_disk_bytes: 200 * GB, media_rewrite: { processed: 13_100, total: 13_100, done: true }, reclaim: { state: 'idle' }, ...patch,
})

test('sizes read like Finder: decimal units, one decimal below 100', () => {
  expect(formatBytes(4.9 * GB)).toBe('4.9 GB')
  expect(formatBytes(145_000_000)).toBe('145 MB')
  expect(formatBytes(512)).toBe('512 bytes')
  // A size just under the next unit promotes instead of reading 1000 KB,
  // and the decimal drops once rounding reaches 100.
  expect(formatBytes(999_499)).toBe('999 KB')
  expect(formatBytes(999_500)).toBe('1.0 MB')
  expect(formatBytes(999_999_999)).toBe('1.0 GB')
  expect(formatBytes(99_949)).toBe('99.9 KB')
  expect(formatBytes(99_950)).toBe('100 KB')
})

test('the reclaim row offers only an action that can run', () => {
  expect(reclaimView(null).kind).toBe('loading')
  expect(reclaimView(stats())).toEqual({ kind: 'idle', free: 4.9 * GB })
  expect(reclaimView(stats({ media_rewrite: { processed: 8_400, total: 13_100, done: false } })).kind).toBe('moving')
  expect(reclaimView(stats({ free_disk_bytes: 1.8 * GB }))).toEqual({ kind: 'low-disk', need: 5.2 * GB, free: 1.8 * GB })
  expect(reclaimView(stats({ reclaimable_bytes: 1024 })).kind).toBe('nothing')
  // Orphaned uploads alone are worth reclaiming, and need no disk headroom.
  expect(reclaimView(stats({ reclaimable_bytes: 1024, reclaimable_files_bytes: 2 * GB }))).toEqual({ kind: 'idle', free: 1024 + 2 * GB })
  expect(reclaimView(stats({ reclaimable_bytes: 1024, reclaimable_files_bytes: 2 * GB, free_disk_bytes: 0 })).kind).toBe('idle')
  expect(reclaimView(stats({ reclaimable_files_bytes: 2 * GB }))).toEqual({ kind: 'idle', free: 4.9 * GB + 2 * GB })
  expect(reclaimView(stats({ reclaim: { state: 'running', written_bytes: 1.1 * GB, total_bytes: 2.6 * GB } }))).toEqual({ kind: 'reclaiming', written: 1.1 * GB, total: 2.6 * GB })
  expect(reclaimView(stats({ reclaim: { state: 'running', total_bytes: 2.6 * GB, finishing: true } }))).toEqual({ kind: 'reclaiming', written: null, total: 2.6 * GB })
  expect(reclaimView(stats({ reclaim: { state: 'done', freed_bytes: 4.9 * GB } }))).toEqual({ kind: 'done', freed: 4.9 * GB })
  expect(reclaimView(stats({ reclaim: { state: 'failed', message: 'x' } })).kind).toBe('failed')
  // Running wins over everything that would keep a new run from starting.
  expect(reclaimView(stats({ free_disk_bytes: 0, reclaim: { state: 'running', written_bytes: 0, total_bytes: 1 } })).kind).toBe('reclaiming')
})

test('the storage section speaks its sizes and reclaim state', () => {
  const here = 'this computer'
  const ready = 'Storage ready. Database 7.5 GB, images and files 4.1 GB.'
  expect(storageSpoken(null, false, here)).toBe('Reading storage sizes.')
  expect(storageSpoken(null, true, here)).toBe(STORAGE_FAILED)
  expect(storageSpoken(stats(), false, here)).toBe(`${ready} About 4.9 GB can be reclaimed.`)
  expect(storageSpoken(stats({ terminal_scrollback_bytes: 512 }), false, here)).toContain('terminal history 512 bytes.')
  expect(storageSpoken(stats({ reclaimable_bytes: 1024 }), false, here)).toBe(`${ready} Nothing to reclaim.`)
  expect(storageSpoken(stats({ media_rewrite: { processed: 8_400, total: 13_100, done: false } }), false, here)).toBe('Images are still moving out of the database.')
  expect(storageSpoken(stats({ free_disk_bytes: 1.8 * GB }), false, here)).toBe(`${ready} Reclaiming needs about 5.2 GB free, and this computer has 1.8 GB.`)
  // Progress numbers stay out, so notifications cannot re-announce them.
  const running = storageSpoken(stats({ reclaim: { state: 'running', written_bytes: 1.1 * GB, total_bytes: 2.6 * GB } }), false, here)
  expect(running).toBe(`${ready} Reclaiming space.`)
  expect(storageSpoken(stats({ reclaim: { state: 'running', written_bytes: 2 * GB, total_bytes: 2.6 * GB } }), false, here)).toBe(running)
  expect(storageSpoken(stats({ reclaim: { state: 'done', freed_bytes: 4.9 * GB } }), false, here)).toBe(`${ready} Freed 4.9 GB.`)
  expect(storageSpoken(stats({ reclaim: { state: 'failed', message: 'x' } }), false, here)).toContain('Reclaiming stopped before it finished. Your data is unchanged.')
})

test('the moving poll and starting state speak stable lines', () => {
  const here = 'this computer'
  const moving = { processed: 8_400, total: 13_100, done: false }
  // Sizes grow on every poll while images move, so none may ride along.
  const line = storageSpoken(stats({ media_rewrite: moving }), false, here)
  expect(storageSpoken(stats({ media_rewrite: moving, database_bytes: 6.2 * GB, files_bytes: 5.4 * GB, terminal_scrollback_bytes: 900 }), false, here)).toBe(line)
  const doneMoving = storageSpoken(stats({ media_rewrite: moving, reclaim: { state: 'done', freed_bytes: 4.9 * GB } }), false, here)
  expect(doneMoving).toBe('Freed 4.9 GB. Images are still moving out of the database.')
  expect(storageSpoken(stats({ media_rewrite: moving, files_bytes: 5.4 * GB, reclaim: { state: 'done', freed_bytes: 4.9 * GB } }), false, here)).toBe(doneMoving)
  const failedMoving = storageSpoken(stats({ media_rewrite: moving, reclaim: { state: 'failed', message: 'x' } }), false, here)
  expect(failedMoving).toContain('Reclaiming stopped before it finished.')
  expect(storageSpoken(stats({ media_rewrite: moving, files_bytes: 5.4 * GB, terminal_scrollback_bytes: 900, reclaim: { state: 'failed', message: 'x' } }), false, here)).toBe(failedMoving)
  // Pressing Reclaim space or Try again speaks at once, not the stale line.
  expect(storageSpoken(stats(), false, here, true)).toBe('Starting reclaim.')
  expect(storageSpoken(stats({ reclaim: { state: 'failed', message: 'x' } }), false, here, true)).toBe('Starting reclaim.')
})

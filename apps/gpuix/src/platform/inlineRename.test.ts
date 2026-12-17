import { expect, test } from 'bun:test'
import { InlineRename } from './inlineRename.ts'

const deferred = () => {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('a failed save keeps the field open on the typed name; a corrected retry closes it', async () => {
  const saved: string[] = []
  const failures: unknown[] = []
  let fail = true
  const rename = new InlineRename({
    current: () => 'Alpha',
    save: async (next) => { if (fail) throw new Error('offline'); saved.push(next) },
    onFailure: (error) => failures.push(error),
  })
  rename.begin()
  rename.change('  Alpha renamed  ')
  await rename.submit()
  expect(rename.state.open).toBe(true)
  expect(rename.state.draft).toBe('  Alpha renamed  ')
  expect(rename.state.saving).toBe(false)
  expect(rename.state.error).toBeInstanceOf(Error)
  expect(failures).toHaveLength(1)
  fail = false
  rename.change('Alpha fixed')
  await rename.submit()
  expect(saved).toEqual(['Alpha fixed'])
  expect(rename.state.open).toBe(false)
  expect(rename.state.error).toBeNull()
})

test('blur leaves an unchanged failed name but saves a corrected one', async () => {
  let saves = 0
  const rename = new InlineRename({ current: () => 'Alpha', save: async () => { saves += 1; throw new Error('offline') } })
  rename.begin()
  rename.change('Beta')
  await rename.submit()
  await rename.submit('blur')
  expect(rename.state.open).toBe(false)
  expect(saves).toBe(1)
  rename.begin()
  rename.change('Beta')
  await rename.submit()
  rename.change('Gamma')
  await rename.submit('blur')
  expect(saves).toBe(3)
  expect(rename.state.open).toBe(true)
  expect(rename.state.draft).toBe('Gamma')
})

test('the field stays open while saving and a second submit does not double-save', async () => {
  const gate = deferred()
  let saves = 0
  const rename = new InlineRename({ current: () => 'Alpha', save: () => { saves += 1; return gate.promise } })
  rename.begin()
  rename.change('Beta')
  const first = rename.submit()
  expect(rename.state.open).toBe(true)
  expect(rename.state.saving).toBe(true)
  await rename.submit()
  rename.change('Gamma')
  expect(rename.state.draft).toBe('Beta')
  gate.resolve()
  await first
  expect(saves).toBe(1)
  expect(rename.state.open).toBe(false)
})

test('escape cancels while editing, after a failure, and mid-save', async () => {
  let saves = 0
  const editing = new InlineRename({ current: () => 'Alpha', save: async () => { saves += 1 } })
  editing.begin()
  editing.change('Beta')
  editing.cancel()
  expect(editing.state.open).toBe(false)
  expect(editing.state.draft).toBe('Alpha')
  expect(saves).toBe(0)

  const failed = new InlineRename({ current: () => 'Alpha', save: async () => { throw new Error('offline') } })
  failed.begin()
  failed.change('Beta')
  await failed.submit()
  failed.cancel()
  expect(failed.state.open).toBe(false)
  expect(failed.state.draft).toBe('Alpha')
  expect(failed.state.error).toBeNull()

  const gate = deferred()
  const failures: unknown[] = []
  const midSave = new InlineRename({ current: () => 'Alpha', save: () => gate.promise, onFailure: (error) => failures.push(error) })
  midSave.begin()
  midSave.change('Beta')
  const pending = midSave.submit()
  midSave.cancel()
  expect(midSave.state.open).toBe(false)
  gate.reject(new Error('offline'))
  await pending
  expect(midSave.state.open).toBe(false)
  expect(failures).toHaveLength(1)
})

test('beginning an open rename keeps the in-progress text', () => {
  const rename = new InlineRename({ current: () => 'Alpha', save: async () => {} })
  rename.begin()
  rename.change('Beta')
  rename.begin()
  rename.syncOpen(true)
  expect(rename.state.open).toBe(true)
  expect(rename.state.draft).toBe('Beta')
})

test('an empty or unchanged name closes without saving', async () => {
  let saves = 0
  const rename = new InlineRename({ current: () => 'Alpha', save: async () => { saves += 1 } })
  rename.begin()
  rename.change('   ')
  await rename.submit()
  expect(rename.state.open).toBe(false)
  rename.begin()
  rename.change(' Alpha ')
  await rename.submit()
  expect(rename.state.open).toBe(false)
  expect(saves).toBe(0)
})

test('an externally owned open flag opens and closes the field', async () => {
  const seen: boolean[] = []
  const rename = new InlineRename({ current: () => 'Alpha', save: async () => {}, onOpenChange: (open) => seen.push(open) })
  rename.syncOpen(true)
  expect(rename.state.open).toBe(true)
  rename.change('Beta')
  await rename.submit()
  expect(rename.state.open).toBe(false)
  expect(seen).toEqual([true, false])
  rename.syncOpen(true)
  rename.syncOpen(false)
  expect(rename.state.open).toBe(false)
})

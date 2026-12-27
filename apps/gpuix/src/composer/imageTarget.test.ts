import { expect, test } from 'bun:test'
import { imageTaker, onComposerImage } from './imageTarget.ts'

const taker = (name: string, seen: string[]) => ({ add: () => { seen.push(name) }, focus: () => {} })

test('a preview attaches to the composer of its own pane and chat', () => {
  const seen: string[] = []
  const off = [
    onComposerImage('main', 'thread:t1', taker('main t1', seen)),
    onComposerImage('right', 'thread:t1', taker('right t1', seen)),
    onComposerImage('main', 'thread:t2', taker('main t2', seen)),
  ]
  imageTaker('main', 't1')?.add({ data: new Uint8Array([1]), mediaType: 'image/png' })
  imageTaker('right', 't1')?.add({ data: new Uint8Array([1]), mediaType: 'image/png' })
  expect(seen).toEqual(['main t1', 'right t1'])
  // A pane showing a chat whose composer isn't mounted has no target: nothing lands in another chat.
  expect(imageTaker('main', 't3')).toBeNull()
  for (const stop of off) stop()
  expect(imageTaker('main', 't1')).toBeNull()
})

test('with no chat open, the pane new chat composer takes it, never a thread one', () => {
  const seen: string[] = []
  const stopThread = onComposerImage('main', 'thread:t1', taker('thread', seen))
  expect(imageTaker('main', null)).toBeNull()
  const stopDraft = onComposerImage('main', 'project:p1', taker('draft', seen))
  imageTaker('main', null)?.add({ data: new Uint8Array([1]), mediaType: 'image/png' })
  expect(seen).toEqual(['draft'])
  stopDraft(); stopThread()
})

test('question, task and other composers never take a preview image', () => {
  for (const key of ['async:r1', 'task:k1', 'approval-1']) onComposerImage('main', key, taker(key, []))
  expect(imageTaker('main', null)).toBeNull()
})

test('an unregister from an older mount leaves the newer composer in place', () => {
  const seen: string[] = []
  const stopOld = onComposerImage('main', 'thread:t1', taker('old', seen))
  const stopNew = onComposerImage('main', 'thread:t1', taker('new', seen))
  stopOld()
  imageTaker('main', 't1')?.add({ data: new Uint8Array([1]), mediaType: 'image/png' })
  expect(seen).toEqual(['new'])
  stopNew()
})

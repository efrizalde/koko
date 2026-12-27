import { expect, test } from 'bun:test'
import { createPalSpoken } from './createPalSpoken.ts'

const idle = { creatingName: null, attempted: false, modelMissing: false, problems: {}, error: '' } as const

test('new Pal dialog stays quiet idle and before a press of Create', () => {
  expect(createPalSpoken(idle)).toBe('')
  expect(createPalSpoken({ ...idle, modelMissing: true, problems: { name: 'Add a name' } })).toBe('')
})

test('new Pal dialog speaks the blockers in form order after a press', () => {
  expect(createPalSpoken({ ...idle, attempted: true, modelMissing: true, problems: { name: 'Add a name' } }))
    .toBe('Choose a model for this Pal before creating it. Add a name.')
  expect(createPalSpoken({
    ...idle,
    attempted: true,
    problems: {
      name: 'Name is 61 of 60 characters',
      description: 'Introduction is 501 of 500 characters',
      soul: 'Personality is 12,001 of 12,000 characters',
    },
  })).toBe('Name is too long. Introduction is too long. Personality is too long.')
})

test('new Pal dialog speaks creating by the pinned name, ahead of blockers and failure', () => {
  expect(createPalSpoken({ ...idle, creatingName: '  Momo  ' })).toBe('Creating Momo.')
  expect(createPalSpoken({ ...idle, creatingName: '' })).toBe('Creating the Pal.')
  expect(createPalSpoken({ ...idle, creatingName: 'Momo', attempted: true, modelMissing: true, error: 'Could not create the Pal' }))
    .toBe('Creating Momo.')
})

test('new Pal dialog speaks the failure word for word once the form can create', () => {
  expect(createPalSpoken({ ...idle, attempted: true, error: 'Could not create the Pal. Try again.' }))
    .toBe('Could not create the Pal. Try again.')
  expect(createPalSpoken({ ...idle, attempted: true, error: 'Could not create the Pal' }))
    .toBe('Could not create the Pal.')
  expect(createPalSpoken({ ...idle, attempted: true, problems: { name: 'Add a name' }, error: 'Could not create the Pal' }))
    .toBe('Add a name.')
})

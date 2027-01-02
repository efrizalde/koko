import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import type { Space } from '../../../../packages/koko-client/src/types.ts'
import { SPACE_COPY } from '../../../../packages/koko-client/src/spaces.ts'
import * as realState from '../state.ts'

let activeClient: { call: (method: string, params: unknown) => Promise<unknown> } | null = null
const errors: string[] = []
mock.module('../state.ts', () => ({ ...realState, getClient: () => activeClient }))
// The full toast shape: this mock outlives the file in a shared test run, so
// sibling files that toast through it must keep working.
mock.module('../shell/toasts.tsx', () => ({
  toast: Object.assign(() => '', {
    problem: () => '',
    success: () => '',
    info: () => '',
    warning: () => '',
    error: (title: string) => { errors.push(title); return '' },
    dismiss: () => {},
  }),
  Toaster: () => null,
}))

const { getSpaces, moveSpace, setSpacesState } = await import('./store.ts')

const space = (id: string, position: number): Space => ({
  id,
  name: id,
  color: 'blue',
  logo: { kind: 'initials' },
  is_default: false,
  position,
  created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z',
})

afterEach(() => {
  activeClient = null
  errors.length = 0
  setSpacesState({ supported: null, spaces: [] })
})

afterAll(() => {
  mock.module('../state.ts', () => realState)
})

describe('moveSpace', () => {
  test('a refused reorder says so and keeps the order', async () => {
    setSpacesState({ supported: true, spaces: [space('a', 0), space('b', 1)] })
    activeClient = { call: async () => { throw new Error('offline') } }
    await moveSpace('b', -1)
    expect(errors).toEqual([SPACE_COPY.reorderFailure])
    expect(getSpaces().spaces.map((s) => s.id)).toEqual(['a', 'b'])
  })

  test('no connection says so instead of vanishing', async () => {
    setSpacesState({ supported: true, spaces: [space('a', 0), space('b', 1)] })
    await moveSpace('a', 1)
    expect(errors).toEqual([SPACE_COPY.reorderFailure])
    expect(getSpaces().spaces.map((s) => s.id)).toEqual(['a', 'b'])
  })

  test('an accepted reorder adopts the daemon order quietly', async () => {
    const moved = [space('b', 0), space('a', 1)]
    setSpacesState({ supported: true, spaces: [space('a', 0), space('b', 1)] })
    activeClient = {
      call: async (method, params) => {
        expect(method).toBe('spaces.reorder')
        expect(params).toEqual({ space_ids: ['b', 'a'] })
        return { spaces: moved }
      },
    }
    await moveSpace('b', -1)
    expect(errors).toEqual([])
    expect(getSpaces().spaces.map((s) => s.id)).toEqual(['b', 'a'])
  })
})

// Added agent actions speak by name while they run; settled stays silent.
import { describe, expect, test } from 'bun:test'
import { addedAgentSpoken } from './addedAgentSpoken.ts'

describe('addedAgentSpoken', () => {
  test('update, install again, and remove speak by name', () => {
    expect(addedAgentSpoken({ name: 'Gemini CLI', action: 'update' })).toBe('Updating Gemini CLI.')
    expect(addedAgentSpoken({ name: 'Gemini CLI', action: 'reinstall' })).toBe('Installing Gemini CLI again.')
    expect(addedAgentSpoken({ name: 'Gemini CLI', action: 'remove' })).toBe('Removing Gemini CLI.')
  })

  test('settled stays silent, so the page opens quiet and the toast speaks the result', () => {
    expect(addedAgentSpoken({ name: 'Gemini CLI', action: null })).toBe('')
  })
})

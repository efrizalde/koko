// Registry installs and own-copy adds speak by name while they run;
// settled stays silent.
import { describe, expect, test } from 'bun:test'
import { registryInstallSpoken } from './registryInstallSpoken.ts'

describe('registryInstallSpoken', () => {
  test('installing and adding an own copy speak by name', () => {
    expect(registryInstallSpoken({ name: 'Gemini CLI', own: false })).toBe('Installing Gemini CLI.')
    expect(registryInstallSpoken({ name: 'Gemini CLI', own: true })).toBe('Adding Gemini CLI.')
  })

  test('settled stays silent, so the page opens quiet and the toast speaks the result', () => {
    expect(registryInstallSpoken(null)).toBe('')
  })
})

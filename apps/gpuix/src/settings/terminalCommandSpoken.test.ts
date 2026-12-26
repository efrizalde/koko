import { describe, expect, test } from 'bun:test'
import { terminalCommandSpoken } from './terminalCommandSpoken.ts'

describe('terminal command spoken results', () => {
  const base = { checking: false, busy: null, lines: [] as string[] }

  test('checking and each busy action speak by name', () => {
    expect(terminalCommandSpoken({ ...base, checking: true })).toBe('Checking the terminal command.')
    expect(terminalCommandSpoken({ ...base, busy: 'install', lines: ['Run Koko from a terminal with koko.'] })).toBe('Installing the koko command.')
    expect(terminalCommandSpoken({ ...base, busy: 'uninstall' })).toBe('Uninstalling the koko command.')
    expect(terminalCommandSpoken({ ...base, busy: 'remove' })).toBe('Removing the older koko command.')
  })

  test('settled lines speak in screen order, with sentence ends added', () => {
    expect(terminalCommandSpoken({ ...base, lines: ['Installed at ~/.local/bin/koko. It updates with the app.', 'Open a new terminal window to use it.'] }))
      .toBe('Terminal command ready. Installed at ~/.local/bin/koko. It updates with the app. Open a new terminal window to use it.')
    expect(terminalCommandSpoken({ ...base, lines: ['Not available in this build'] }))
      .toBe('Terminal command ready. Not available in this build.')
    expect(terminalCommandSpoken(base)).toBe('Terminal command ready.')
  })
})

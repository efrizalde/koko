import { describe, expect, test } from 'bun:test'
import { palTransferSpoken } from './transferSpoken.ts'

describe('palTransferSpoken', () => {
  test('speaks each running action by name and stays silent idle', () => {
    expect(palTransferSpoken(null)).toBe('')
    expect(palTransferSpoken({ kind: 'export', name: 'Vega' })).toBe('Exporting Vega.')
    expect(palTransferSpoken({ kind: 'install', name: 'Vega' })).toBe('Installing Vega.')
    expect(palTransferSpoken({ kind: 'update', name: 'Vega' })).toBe('Updating Vega.')
    expect(palTransferSpoken({ kind: 'move', name: 'Vega', targetId: 'desk', targetName: 'Studio Mac' })).toBe('Moving Vega to Studio Mac.')
  })
})

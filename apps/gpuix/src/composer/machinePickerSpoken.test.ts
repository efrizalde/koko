import { describe, expect, test } from 'bun:test'
import { machinePickerSpoken } from './machinePickerSpoken.ts'

describe('machinePickerSpoken', () => {
  test('no failure stays silent', () => {
    expect(machinePickerSpoken('')).toBe('')
  })

  test('the failure line speaks word for word', () => {
    const line = "Couldn't reach the project on that machine."
    expect(machinePickerSpoken(line)).toBe(line)
  })
})

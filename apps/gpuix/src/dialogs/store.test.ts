import { describe, expect, test } from 'bun:test'
import { closeDialog, currentDialogInstance, showDialog } from './store.ts'

describe('workspace dialog scope', () => {
  test('a late close from a replaced dialog leaves the current one open', () => {
    showDialog({ kind: 'snooze', threadId: 'a' })
    const first = currentDialogInstance()
    // Switching scope replaces the dialog; reopening the same thread is a new instance too.
    showDialog({ kind: 'snooze', threadId: 'b' })
    expect(closeDialog(first)).toBe(false)
    const second = currentDialogInstance()
    showDialog({ kind: 'snooze', threadId: 'b' })
    expect(closeDialog(second)).toBe(false)
    // The instance on screen still closes normally.
    expect(closeDialog(currentDialogInstance())).toBe(true)
    expect(closeDialog(currentDialogInstance())).toBe(false)
  })
})

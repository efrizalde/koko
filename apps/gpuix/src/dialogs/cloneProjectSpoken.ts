// What a screen reader hears in the Clone a repository dialog
// (`CloneProject.tsx`). The visible status line carries live percent,
// bytes, and rate, and the dialog polls it every second, so speaking it
// word for word would re-announce on every poll. This speaks the state
// by name instead: starting, cloning, checking out, added, or the
// failure line the card shows. The dialog error label has no alert
// role, so it speaks here word for word as its single spoken source.
import { cloneStatusLine } from '../../../../packages/koko-client/src/projectClone.ts'
import type { ProjectClone } from '../../../../packages/koko-client/src/types.ts'

export interface CloneProjectSpokenInput {
  busy: boolean
  error: string
  clones: readonly Pick<ProjectClone, 'name' | 'status' | 'progress' | 'problem'>[]
}

const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`)

export function cloneProjectSpoken(input: CloneProjectSpokenInput): string {
  const parts: string[] = []
  if (input.error) parts.push(sentence(input.error))
  if (input.busy) parts.push('Starting clone.')
  for (const clone of input.clones) {
    if (clone.status === 'cloning') {
      parts.push(clone.progress?.phase === 'checking-out' ? `Checking out ${clone.name}.` : `Cloning ${clone.name}.`)
    } else if (clone.status === 'done') {
      parts.push(sentence(cloneStatusLine(clone)))
    } else {
      parts.push(sentence(`${clone.name}: ${cloneStatusLine(clone)}`))
    }
  }
  return parts.join(' ')
}

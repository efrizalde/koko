// Inserting a skill's instructions as editable prompt text (#857): what a `skills.read` answer puts in the draft.
import { skillDocument } from '../skills/skillPage.ts'

/** The most of a SKILL.md inserted as text: past this it is a document, and picking the skill keeps the prompt short. */
export const SKILL_TEXT_MAX_BYTES = 64 * 1024

/**
 * The draft after `typed` (the `$` or `/` trigger at `start`) gives way to the skill's body, front matter left out; or why
 * nothing changes. A trigger no longer where it was (the person kept typing while the read ran) is never overwritten.
 */
export function skillTextInsertion(
  name: string,
  read: { content: string; truncated: boolean; binary: boolean },
  draft: string,
  start: number,
  typed: string,
): { start: number; end: number; body: string } | { refusal: string } {
  if (read.truncated) return { refusal: `${name} is too long to insert as text. Pick it as a skill instead.` }
  const body = read.binary ? '' : skillDocument(read.content).body.trim()
  if (!body) return { refusal: `${name} has no instructions to insert.` }
  // The trigger must still end where it did: kept typing that extends it (`$rel` becoming `$release`) would leave the
  // tail behind (`ease`) after the body, so a token character right after the typed trigger refuses too.
  const after = draft[start + typed.length] ?? ''
  if (draft.slice(start, start + typed.length) !== typed || /[A-Za-z0-9:_-]/.test(after)) return { refusal: `${name} wasn't inserted: the draft changed while it loaded.` }
  return { start, end: start + typed.length, body }
}

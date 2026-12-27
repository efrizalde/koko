import { expect, test } from 'bun:test'
import { SKILL_TEXT_MAX_BYTES, skillTextInsertion } from './skillText.ts'

const SKILL_MD = '---\nname: release-notes\ndescription: Draft release notes\nallowed-tools: Read\n---\n\n# Release notes\n\nRead the merged pull requests and draft notes.\n'
const read = (content: string, extra: Partial<{ truncated: boolean; binary: boolean }> = {}) => ({ content, truncated: false, binary: false, ...extra })

test('the trigger gives way to the body, with no front matter', () => {
  const change = skillTextInsertion('release-notes', read(SKILL_MD), 'Please $rel', 7, '$rel')
  expect(change).toEqual({ start: 7, end: 11, body: '# Release notes\n\nRead the merged pull requests and draft notes.' })
})

test('a SKILL.md without front matter is inserted whole', () => {
  expect(skillTextInsertion('plain', read('Do the thing.\n'), '/pla', 0, '/pla')).toEqual({ start: 0, end: 4, body: 'Do the thing.' })
})

test('a draft that changed while the read ran is left alone', () => {
  const refusal = { refusal: "release-notes wasn't inserted: the draft changed while it loaded." }
  // Kept typing extends the trigger: inserting over `$rel` would leave `ease` behind the body.
  expect(skillTextInsertion('release-notes', read(SKILL_MD), 'Please $release', 7, '$rel')).toEqual(refusal)
  expect(skillTextInsertion('release-notes', read(SKILL_MD), 'Please $rel-2', 7, '$rel')).toEqual(refusal)
  expect(skillTextInsertion('release-notes', read(SKILL_MD), '/release', 0, '/rel')).toEqual(refusal)
  expect(skillTextInsertion('release-notes', read(SKILL_MD), 'something else', 7, '$rel')).toEqual(refusal)
  // Words or punctuation after the trigger are not part of it, so they stay put after the body.
  expect(skillTextInsertion('release-notes', read(SKILL_MD), 'Please $rel, thanks', 7, '$rel')).toEqual({ start: 7, end: 11, body: expect.any(String) })
})

test('a cut, binary or empty skill inserts nothing and says why', () => {
  expect(skillTextInsertion('big', read(SKILL_MD, { truncated: true }), '$big', 0, '$big')).toEqual({ refusal: 'big is too long to insert as text. Pick it as a skill instead.' })
  expect(skillTextInsertion('bin', read('', { binary: true }), '$bin', 0, '$bin')).toEqual({ refusal: 'bin has no instructions to insert.' })
  expect(skillTextInsertion('empty', read('---\nname: empty\n---\n\n'), '$empty', 0, '$empty')).toEqual({ refusal: 'empty has no instructions to insert.' })
  expect(SKILL_TEXT_MAX_BYTES).toBe(65536)
})

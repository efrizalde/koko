import { describe, expect, test } from 'bun:test'
import { guideGroups, staleLine, stepAnchor, stepLabel } from './guideModel.ts'

const guide = {
  head_sha: 'abcdef1234567',
  summary: 'The story.',
  written_at: '2027-01-02T00:00:00Z',
  steps: [
    { title: 'Core', body: 'Read it.', path: 'src/core.ts', start_line: 40, end_line: 58, look_closely: true },
    { title: 'Wiring', body: 'Then this.', path: 'src/app.ts', start_line: 12, end_line: 12 },
    { title: 'Renames', body: 'Skim.', mechanical: true },
  ],
}

describe('guide words', () => {
  test('mechanical steps split from the story, order kept', () => {
    const groups = guideGroups(guide)
    expect(groups.story.map(step => step.title)).toEqual(['Core', 'Wiring'])
    expect(groups.mechanical.map(step => step.title)).toEqual(['Renames'])
  })
  test('anchors name the path and line range', () => {
    expect(stepAnchor(guide.steps[0])).toBe('src/core.ts:40-58')
    expect(stepAnchor(guide.steps[1])).toBe('src/app.ts:12')
    expect(stepAnchor(guide.steps[2])).toBe('')
    expect(stepAnchor({ title: 'T', body: 'B', path: 'README.md' })).toBe('README.md')
  })
  test('step labels carry place, marks, and anchor', () => {
    expect(stepLabel(0, guide.steps[0])).toBe('Step 1, Core, Look closely, src/core.ts:40-58')
    expect(stepLabel(2, guide.steps[2])).toBe('Step 3, Renames, Mechanical')
  })
  test('the stale line names both heads', () => {
    expect(staleLine('abcdef1234567', '1234567abcdef')).toContain('abcdef12')
    expect(staleLine('abcdef1234567', '1234567abcdef')).toContain('1234567a')
  })
})

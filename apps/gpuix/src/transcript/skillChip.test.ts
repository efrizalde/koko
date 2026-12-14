import { describe, expect, test } from 'bun:test'
import type { SkillInfo } from '../../../../packages/koko-client/src/types.ts'
import { isAgentProvidedSkill, openSkillFile, resolveSkillChip, skillChipLabel, skillChipTip, skillIndex } from './skillChip.ts'

const skill = (name: string, path: string, extra: Partial<SkillInfo> = {}): SkillInfo =>
  ({ name, path, scope: 'user', enabled: true, ...extra }) as SkillInfo

describe('sent skill chips (#392)', () => {
  test('the label caps at 32 characters; the tooltip names the skill whole', () => {
    expect(skillChipLabel('interfaces:better-typography')).toBe('interfaces:better-typography')
    const long = 'a-very-long-skill-name-that-keeps-going'
    expect(skillChipLabel(long)).toBe('a-very-long-skill-name-that-kee…')
    expect([...skillChipLabel(long)]).toHaveLength(32)
    expect(skillChipTip(long, { kind: 'found', skill: skill(long, '/s/SKILL.md') })).toBe(`Open the ${long} skill file`)
    expect(skillChipTip(long, { kind: 'missing' })).toContain(long)
    expect(skillChipTip(long, { kind: 'unavailable' })).toContain(long)
    expect(skillChipTip(long, { kind: 'agent' })).toContain(long)
    expect(skillChipTip(long, { kind: 'checking' })).toBe(`Skill ${long}`)
  })

  test('the sent path wins over a same-named skill in another scope', () => {
    const rows = [
      skill('review', '/work/.claude/skills/review/SKILL.md', { scope: 'project' }),
      skill('review', '/home/me/.claude/skills/review/SKILL.md'),
    ]
    expect(resolveSkillChip(rows, { name: 'review', path: '/home/me/.claude/skills/review/SKILL.md' })?.path)
      .toBe('/home/me/.claude/skills/review/SKILL.md')
    expect(resolveSkillChip(rows, { name: 'review', path: 'C:\\Users\\me\\.claude\\skills\\review\\SKILL.md' })).toBe(rows[0])
    const windows = [skill('review', 'C:\\Users\\Me\\.claude\\skills\\review\\SKILL.md')]
    expect(resolveSkillChip(windows, { name: 'renamed', path: 'c:/users/me/.claude/skills/review/SKILL.md' })).toBe(windows[0])
  })

  test('a moved skill resolves by name, nearest enabled scope first; a gone one is null', () => {
    const rows = [
      skill('review', '/home/me/.codex/skills/review/SKILL.md', { home: 'codex' } as Partial<SkillInfo>),
      skill('review', '/home/me/.claude/skills/review/SKILL.md', { enabled: false }),
      skill('Review', '/work/.claude/skills/review/SKILL.md', { scope: 'project' }),
      skill('other', '/skills/other/SKILL.md'),
    ]
    expect(resolveSkillChip(rows, { name: 'review', path: '/old/review/SKILL.md' })?.path)
      .toBe('/work/.claude/skills/review/SKILL.md')
    // Disabled is still the definition that ran.
    expect(resolveSkillChip([rows[1]!], { name: 'review', path: '/old/SKILL.md' })).toBe(rows[1])
    expect(resolveSkillChip(rows, { name: 'gone', path: '/old/gone/SKILL.md' })).toBeNull()
    expect(resolveSkillChip([], { name: 'review', path: '/old/SKILL.md' })).toBeNull()
  })

  test('plugin chips resolve only plugin rows, skill chips never do', () => {
    const rows = [
      skill('computer', '/plugins/computer/SKILL.md', { scope: 'plugin' }),
      skill('computer', '/skills/computer/SKILL.md'),
      skill('interfaces:better-layout', '/plugins/interfaces/skills/better-layout/SKILL.md', { scope: 'app', plugin: 'interfaces' }),
    ]
    expect(resolveSkillChip(rows, { name: 'computer', path: '/old/SKILL.md', plugin: true })?.scope).toBe('plugin')
    expect(resolveSkillChip(rows, { name: 'computer', path: '/old/SKILL.md' })?.scope).toBe('user')
    expect(resolveSkillChip(rows, { name: 'interfaces:better-layout', path: '/old/SKILL.md' })?.scope).toBe('app')
  })

  test('agent-provided skills have no file to resolve', () => {
    expect(isAgentProvidedSkill('acp://skill/review')).toBe(true)
    expect(isAgentProvidedSkill('koko://computer')).toBe(true)
    expect(isAgentProvidedSkill('/skills/review/SKILL.md')).toBe(false)
    expect(isAgentProvidedSkill('C:\\skills\\review\\SKILL.md')).toBe(false)
    expect(resolveSkillChip([skill('review', 'acp://skill/review', { scope: 'other' })], { name: 'review', path: 'acp://skill/review' })).toBeNull()
  })

  test('one index read serves every chip until it ages out; a failure retries', async () => {
    let reads = 0
    const load = async () => { reads++; return [skill('review', '/s/SKILL.md')] }
    const first = skillIndex('test-project', load, 1_000)
    expect(skillIndex('test-project', load, 2_000)).toBe(first)
    expect(await first).toHaveLength(1)
    expect(reads).toBe(1)
    await skillIndex('test-project', load, 1_000 + 61_000)
    expect(reads).toBe(2)
    let fails = 0
    const flaky = async () => { if (++fails === 1) throw new Error('away'); return [] }
    await expect(skillIndex('test-flaky', flaky, 1_000)).rejects.toThrow('away')
    expect(await skillIndex('test-flaky', flaky, 2_000)).toEqual([])
  })

  test('opening: workspace tab, outside consent, cancel, and a vanished file', async () => {
    const opened: string[] = []
    const base = { resolveWorkspace: async () => null, allowOutside: async () => null, openTab: (p: string) => { opened.push(p) } }
    expect(await openSkillFile({ ...base, resolveWorkspace: async () => '.claude/skills/review/SKILL.md' }, skill('review', '/work/.claude/skills/review/SKILL.md'))).toBe('opened')
    expect(await openSkillFile({ ...base, allowOutside: async (p) => p }, skill('review', '/home/me/.claude/skills/review/SKILL.md'))).toBe('opened')
    expect(opened).toEqual(['.claude/skills/review/SKILL.md', '/home/me/.claude/skills/review/SKILL.md'])
    expect(await openSkillFile({ ...base, allowOutside: async () => 'cancelled' as const }, skill('review', '/s/SKILL.md'))).toBe('cancelled')
    await expect(openSkillFile(base, skill('review', '/s/SKILL.md'))).rejects.toThrow('no longer available')
    await expect(openSkillFile({ ...base, allowOutside: async () => { throw new Error('outside the workspace') } }, skill('review', '/s/SKILL.md')))
      .rejects.toThrow('outside the workspace')
    expect(opened).toHaveLength(2)
  })
})

import { expect, test } from 'bun:test'
import { codes } from '../../../../packages/koko-client/src/types.ts'
import { readGroup, tabKey, type Tab } from '../tabs/model.ts'
import { detailLabel, fileRows, isMarkdownFile, skillDocument, skillPageProblem, skillSource } from './skillPage.ts'
import { skillNameFromPath } from './threadSkills.ts'

test('a SKILL.md lifts its name and description into the header and keeps the rest as details', () => {
  const page = skillDocument('---\nname: review\ndescription: Reviews a change\nallowed-tools: [Read, Grep]\nlicense: MIT\n---\n\n# Review\nBody')
  expect(page.body).toBe('# Review\nBody')
  expect(page.details).toEqual([{ label: 'Allowed tools', value: 'Read, Grep' }, { label: 'License', value: 'MIT' }])
  // No front matter: the whole file is the body.
  expect(skillDocument('# Plain\nText')).toEqual({ body: '# Plain\nText', details: [] })
})

test('front matter keys read as words', () => {
  expect(detailLabel('allowed-tools')).toBe('Allowed tools')
  expect(detailLabel('user_invocable')).toBe('User invocable')
  expect(detailLabel('disableModelInvocation')).toBe('Disable model invocation')
})

test('a skill says where it comes from, with its agent folder when it has one', () => {
  expect(skillSource({ scope: 'user', home: 'claude' })).toBe('Personal · ~/.claude/skills')
  expect(skillSource({ scope: 'project' })).toBe('Project')
  expect(skillSource({ scope: 'app', plugin: 'interfaces' })).toBe('Plugin')
})

test('file rows split the folder from the name and say the size', () => {
  expect(fileRows([{ path: 'SKILL.md', size: 2048 }, { path: 'references/api.md', size: 12 }])).toEqual([
    { path: 'SKILL.md', name: 'SKILL.md', folder: '', size: '2 KB' },
    { path: 'references/api.md', name: 'api.md', folder: 'references/', size: '12 B' },
  ])
  expect(isMarkdownFile('references/api.md')).toBe(true)
  expect(isMarkdownFile('scripts/run.py')).toBe(false)
})

test('a page that cannot open says why: an older daemon, a path that is not a skill, anything else', () => {
  expect(skillPageProblem({ code: codes.METHOD_NOT_FOUND })).toBe('update')
  expect(skillPageProblem({ code: codes.NOT_FOUND })).toBe('missing')
  expect(skillPageProblem(new Error('offline'))).toBe('other')
  expect(skillPageProblem(null)).toBe('other')
})

test('a SKILL.md path names its skill by folder; any other file names none', () => {
  expect(skillNameFromPath('/home/me/.claude/skills/review/SKILL.md')).toBe('review')
  expect(skillNameFromPath('C:\\Users\\me\\.agents\\skills\\create-pr\\skill.md')).toBe('create-pr')
  expect(skillNameFromPath('SKILL.md')).toBeNull()
  expect(skillNameFromPath('/w/src/Hero.tsx')).toBeNull()
})

test('a skill tab is one tab per machine and path, and survives a restart', () => {
  const tab: Tab = { kind: 'skill', path: 'C:\\s\\review\\SKILL.md', name: 'review' }
  expect(tabKey(tab)).toBe(tabKey({ ...tab, path: 'C:/s/review/SKILL.md' }))
  expect(tabKey(tab)).not.toBe(tabKey({ ...tab, machineId: 'studio' }))
  expect(readGroup({ tabs: [{ kind: 'chat' }, tab, { kind: 'skill', path: 1, name: 'x' }], active: tabKey(tab) })?.tabs).toEqual([{ kind: 'chat' }, tab])
})

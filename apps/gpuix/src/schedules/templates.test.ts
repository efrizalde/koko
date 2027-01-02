import { describe, expect, test } from 'bun:test'
import { SCHEDULE_TEMPLATES, agentLabel, modelAfterAgentPick, suggestedTemplates, templatePrefill } from './templates.ts'

describe('starter templates', () => {
  test('the three named templates prefill name, prompt and timing unsaved', () => {
    expect(SCHEDULE_TEMPLATES.map((t) => t.name)).toEqual(['Nightly test self-healing', 'PR gatekeeper', 'Dependency watch'])
    for (const template of SCHEDULE_TEMPLATES) {
      const prefill = templatePrefill(template)
      expect(prefill.name).toBe(template.name)
      expect(prefill.prompt.length).toBeGreaterThan(40)
      expect(prefill.timing).toEqual(template.timing)
      // Generic and safe: none of them merges or deploys on its own.
      expect(prefill.prompt.toLowerCase()).toContain('do not merge')
    }
  })
})

describe('suggestedTemplates', () => {
  const base = { loaded: true, failed: false, scheduleNames: [] as string[], dismissed: new Set<string>() }
  test('draws nothing while loading or failed', () => {
    expect(suggestedTemplates({ ...base, loaded: false })).toEqual([])
    expect(suggestedTemplates({ ...base, failed: true })).toEqual([])
  })
  test('offers templates with no schedule like them, minus dismissed', () => {
    expect(suggestedTemplates(base)).toHaveLength(3)
    expect(suggestedTemplates({ ...base, scheduleNames: ['pr gatekeeper'] }).map((t) => t.id)).toEqual([
      'nightly-test-self-healing',
      'dependency-watch',
    ])
    expect(suggestedTemplates({ ...base, dismissed: new Set(['dependency-watch']) })).toHaveLength(2)
    expect(suggestedTemplates({ ...base, scheduleNames: SCHEDULE_TEMPLATES.map((t) => t.name) })).toEqual([])
  })
})

describe('agent and model picks', () => {
  test('a saved unknown agent or model stays visible instead of blanking', () => {
    expect(agentLabel('some-model-x', undefined, 'Agent')).toBe('some-model-x')
    expect(agentLabel(null, 'Known', 'Agent')).toBe('Known')
    expect(agentLabel(null, undefined, 'claude-code')).toBe('claude-code')
    expect(agentLabel('  ', undefined, 'claude-code')).toBe('claude-code')
    expect(agentLabel('some-model-x', '   ', 'Agent')).toBe('some-model-x')
    expect(agentLabel(null, '', 'claude-code')).toBe('claude-code')
  })
  test('picking a different agent clears the model unless one was picked from its list', () => {
    expect(modelAfterAgentPick('claude-code', 'codex', 'opus')).toBeNull()
    expect(modelAfterAgentPick('claude-code', 'codex', 'opus', 'gpt-x')).toBe('gpt-x')
    expect(modelAfterAgentPick('codex', 'codex', 'gpt-x')).toBe('gpt-x')
  })
})

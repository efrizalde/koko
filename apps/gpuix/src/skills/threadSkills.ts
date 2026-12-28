// A thread's skills, for every place that names one: a sent message's skill chip, a skill tool row ("Used skill review"),
// a read of a skill's SKILL.md, and the skill's page (`SkillPage.tsx`). Each resolves through the thread's project skill
// index (`skills.list` on the thread's machine, other agents' folders included) and opens the same page.
import { useEffect, useMemo, useState } from 'react'
import { uniqueSkills } from '../../../../packages/koko-client/src/skillSources.ts'
import type { MachineId, ProviderKind, SkillInfo, SkillsReadParams } from '../../../../packages/koko-client/src/types.ts'
import { ownProjectId, threadClientOrNull, useApp, useThreadLive } from '../state.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { isAgentProvidedSkill, resolveSkillChip, skillIndex, type SkillChipState, type SkillChipTarget } from '../transcript/skillChip.ts'

/** Where a thread's skill index lives: its own project id on its own machine, for its provider. */
export interface ThreadSkillContext { projectId: string; kind: ProviderKind; instance: string; machineId?: MachineId }

/**
 * The thread's skill index address. Read from the store as one primitive, so a row re-renders only when the address
 * actually changes. The open thread's project id is its own on its machine; a listed thread of another machine keeps its
 * own in `ownProjectId`.
 */
export function useThreadSkillContext(threadId: string | null | undefined): { context: ThreadSkillContext | null; key: string } {
  const key = useApp((s) => {
    if (!threadId) return ''
    const listed = s.threads.filter((thread) => thread.id === threadId)
    const chosen = listed.find((thread) => (thread.machineId ?? undefined) === (s.selectedId === threadId ? s.selectedMachineId : undefined)) ?? listed[0]
    const open = s.open.thread?.id === threadId ? s.open.thread : null
    if (open) return JSON.stringify([open.project_id, open.provider.kind, open.provider.instance, (s.selectedId === threadId ? s.selectedMachineId : chosen?.machineId) ?? null])
    if (chosen) return JSON.stringify([ownProjectId(chosen), chosen.provider.kind, chosen.provider.instance, chosen.machineId ?? null])
    return ''
  })
  const context = useMemo<ThreadSkillContext | null>(() => {
    if (!key) return null
    const [projectId, kind, instance, machineId] = JSON.parse(key) as [string, ProviderKind, string, MachineId | null]
    return { projectId, kind, instance, ...(machineId ? { machineId } : {}) }
  }, [key])
  return { context, key }
}

/** What `skills.read` needs besides the skill: the project and agent whose skills may be read. */
export const skillReadScope = (context: ThreadSkillContext): Pick<SkillsReadParams, 'project_id' | 'provider' | 'instance'> =>
  ({ project_id: context.projectId, provider: context.kind, instance: context.instance })

/**
 * The skill `target` names in this thread, resolved through its project skill index. `target.path` may be empty (a tool
 * row names only the skill); the name then resolves alone. An agent's own skill (`acp://…`) has no page.
 */
export function useResolvedSkill(threadId: string | null | undefined, target: SkillChipTarget | null): { state: SkillChipState; context: ThreadSkillContext | null } {
  const { context, key: contextKey } = useThreadSkillContext(threadId)
  const live = useThreadLive(threadId ?? undefined, context?.machineId)
  const agent = !!target && isAgentProvidedSkill(target.path)
  const key = target ? `${threadId ?? ''}|${contextKey}|${target.plugin ? 'plugin' : 'skill'}|${target.name}|${target.path}` : ''
  const [resolved, setResolved] = useState<{ key: string; state: SkillChipState } | null>(null)
  useEffect(() => {
    if (!target || agent || !threadId || !context) return
    const client = threadClientOrNull(threadId, context.machineId)
    if (!client) { setResolved({ key, state: { kind: 'unavailable' } }); return }
    let current = true
    const indexKey = `${context.machineId ?? 'local'}|${context.projectId}|${context.kind}|${context.instance}`
    void skillIndex(indexKey, () => client
      .call('skills.list', { project_id: context.projectId, provider: context.kind, instance: context.instance, include_other_agents: true, skills_only: true })
      .then((result) => uniqueSkills(result.skills)))
      .then((skills) => {
        if (!current) return
        const skill = resolveSkillChip(skills, target)
        setResolved({ key, state: skill ? { kind: 'found', skill } : { kind: 'missing' } })
      })
      .catch(() => { if (current) setResolved({ key, state: { kind: 'unavailable' } }) })
    return () => { current = false }
    // `target` is the caller's own object; its name and path are already in `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent, threadId, context, key, live])
  const state: SkillChipState = !target ? { kind: 'missing' }
    : agent ? { kind: 'agent' }
    : resolved?.key === key ? resolved.state
    : !threadId || !context ? { kind: 'unavailable' }
    : { kind: 'checking' }
  return { state, context }
}

/** Open a skill's page as a tab of the thread the pane `paneId` shows, on the machine its skills were read from. */
export function openSkillPage(paneId: string, skill: Pick<SkillInfo, 'name' | 'path'>, machineId?: string | null) {
  openTabFromPane(paneId, { kind: 'skill', path: skill.path, name: skill.name, ...(machineId ? { machineId } : {}) })
}

/** A skill's name from its `SKILL.md` path: the folder it sits in ("…/review/SKILL.md" is "review"). */
export function skillNameFromPath(path: string): string | null {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts.at(-1)?.toLowerCase() === 'skill.md' ? parts.at(-2) || null : null
}

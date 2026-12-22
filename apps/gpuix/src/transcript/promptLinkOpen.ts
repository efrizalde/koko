// Opening a shareable prompt link (#45): prefill a new-thread draft, never send.
// Permission mode, branch, and worktree stay exactly as the draft already had them.
import type { PromptLink } from '../../../../packages/koko-client/src/promptLinks.ts'
import { NATIVE_PROVIDER_KINDS, type ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { patchDraft, seedComposerDraft } from '../composer/store.ts'
import { newThread, openThread } from '../nav/history.ts'
import { toast } from '../shell/toasts.tsx'
import { getState, selectDraft } from '../state.ts'
import { setNav } from '../nav/store.ts'

export function openPromptLink(link: PromptLink) {
  const repo = link.repo?.toLowerCase()
  const project = repo
    ? getState().projects.find(p => p.id.toLowerCase() === repo || p.name.toLowerCase() === repo || p.path.toLowerCase() === repo || p.path.toLowerCase().endsWith(`/${repo}`))
    : undefined
  if (project) newThread(project.id)
  else {
    setNav({ page: 'home', settingsOpen: false })
    selectDraft()
    patchDraft({ projectId: null })
    if (link.repo) toast(`Project ${link.repo} is not added here. Draft opened without it.`)
  }
  const provider = link.provider && (NATIVE_PROVIDER_KINDS as readonly string[]).includes(link.provider)
    ? link.provider as ProviderKind : undefined
  if (provider) patchDraft({ provider: { kind: provider, instance: 'default' }, ...(link.model ? { models: { [provider]: { model: link.model } } } : {}) })
  const text = link.pullRequest ? `${link.text}\n\nPull request: ${link.pullRequest}` : link.text
  seedComposerDraft(`project:${project?.id ?? 'free'}`, { text })
  if (link.removedInvisible) toast(`Removed ${link.removedInvisible} invisible character${link.removedInvisible === 1 ? '' : 's'} from the shared prompt.`)
}

/** A thread link that carries a prompt: open the thread, prefill its draft, never send.
 *  Seeding appends, so words already drafted there stay. */
export function openThreadPromptLink(link: { threadId: string; machineId?: string; text?: string; removedInvisible?: number }) {
  openThread(link.threadId, link.machineId)
  if (!link.text) return
  seedComposerDraft(`thread:${link.threadId}`, { text: link.text })
  if (link.removedInvisible) toast(`Removed ${link.removedInvisible} invisible character${link.removedInvisible === 1 ? '' : 's'} from the shared prompt.`)
}

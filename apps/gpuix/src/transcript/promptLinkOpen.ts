// Opening a shareable prompt link (#45): prefill a new-thread draft, never send.
// Permission mode, branch, and worktree stay exactly as the draft already had them.
import { findPromptLinkProject, promptLinkRepoLabel, promptLinkRepoRemote, type PromptLink } from '../../../../packages/koko-client/src/promptLinks.ts'
import { NATIVE_PROVIDER_KINDS, type ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { patchDraft, seedComposerDraft } from '../composer/store.ts'
import { newThread, openThread } from '../nav/history.ts'
import { toast } from '../shell/toasts.tsx'
import { getFocusedPaneId, getState, selectDraft } from '../state.ts'
import { requestPinJump } from './pinJump.ts'
import { setNav } from '../nav/store.ts'

export function openPromptLink(link: PromptLink) {
  // A vendor pull request URL names its repository when no repo does.
  const namedRepo = link.repo ?? (promptLinkRepoRemote(link.pullRequest) ? link.pullRequest : undefined)
  const project = findPromptLinkProject(getState().projects, namedRepo)
  if (project) newThread(project.id)
  else {
    setNav({ page: 'home', settingsOpen: false })
    selectDraft()
    patchDraft({ projectId: null })
    if (namedRepo) toast(`Project ${promptLinkRepoLabel(namedRepo)} is not added here. Draft opened without it.`)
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
export function openThreadPromptLink(link: { threadId: string; machineId?: string; text?: string; removedInvisible?: number; seq?: number }) {
  openThread(link.threadId, link.machineId)
  // A saved excerpt's link names its message: land on it, paging older
  // history in the same way a pin jump does (#312).
  if (link.seq) requestPinJump(getFocusedPaneId(), link.threadId, { seq: link.seq })
  if (!link.text) return
  seedComposerDraft(`thread:${link.threadId}`, { text: link.text })
  if (link.removedInvisible) toast(`Removed ${link.removedInvisible} invisible character${link.removedInvisible === 1 ? '' : 's'} from the shared prompt.`)
}

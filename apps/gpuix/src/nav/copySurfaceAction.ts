// ⌘⇧C's action (#332): resolve the active surface's reference from the live
// stores and copy it. The mapping itself is pure (`copySurface.ts`); this
// module reads the focused group, the dock, the pulls page and the browser
// tab, writes the clipboard, and names what was copied — never the value,
// which may carry a token the stripper missed.
import { getState, machineOfThreadId } from '../state.ts'
import { machineHub } from '../machines/index.ts'
import { getNav } from './store.ts'
import { getActiveRegion } from './focusRegions.ts'
import { focusedGroup } from '../tabs/open.ts'
import { activeTab } from '../tabs/model.ts'
import { dockDocument, getDock } from '../dock/store.ts'
import { browserSession } from '../preview/identity.ts'
import { terminalHasFocus } from '../terminal/focus.ts'
import { editableHasFocus } from '../platform/editableFocus.ts'
import { editorHasFocus } from '../dock/editorFocus.ts'
import { cleanSelectionCopy, cleanedBoundaryCopy } from '../transcript/selectionCopy.ts'
import { armedPreviewCopy } from '../dock/previewCopy.ts'
import { getQuoteSelection } from '../transcript/quoteSelection.ts'
import { previewState } from '../preview/store.ts'
import { currentAddress } from '../preview/address.ts'
import { prCall } from '../pulls/client.ts'
import { nativeSelectedText, writeClipboardText } from '../platform/os.ts'
import { toast } from '../shell/toasts.tsx'
import { toastProblem } from '../problems/toast.ts'
import {
  absolutePath, decideCopy, dockReference, publishedReference, publishedTerminalSelection,
  pullRequestUrl, stripUrlCredentials, tabReference, REFERENCE_LABEL,
  type SurfaceReference, type TabContext,
} from './copySurface.ts'

const TOAST_ID = 'copy-surface'

/** A pull request tab's URL: the project's remote, or a group member's (one daemon read, as the pulls list does). */
async function resolvePullRequest(projectId: string, repo: string | undefined, number: number): Promise<string | null> {
  const project = getState().projects.find((p) => p.id === projectId)
  if (!project) return null
  if (project.kind !== 'group' || !repo) return pullRequestUrl(project.repo?.remote, number)
  try {
    const result = await prCall(projectId, 'projects.members.status', { project_id: projectId })
    const member = result.members.find((m) => m.path === repo && m.status === 'ok')
    return pullRequestUrl(member?.remote_url, number)
  } catch {
    return pullRequestUrl(project.repo?.remote, number)
  }
}

/** The browser tab's reference: the page URL (credentials stripped), or the file path a file preview shows. */
function previewReference(threadId: string, session = threadId): SurfaceReference | null {
  const state = previewState(session)
  const entry = state.entries[state.index]
  if (!entry) return null
  const thread = getState().open.thread?.id === threadId ? getState().open.thread : getState().threads.find((t) => t.id === threadId)
  const project = thread ? getState().projects.find((p) => p.id === thread.project_id) : undefined
  const address = currentAddress(entry, state.pagePath, { projectRoot: thread?.cwd ?? project?.path, projectName: project?.name })
  if (!address.full) return null
  if (entry.kind === 'file') {
    const absolute = absolutePath(address.full, thread?.cwd)
    return absolute ? { kind: 'file-path', text: absolute } : null
  }
  return { kind: 'page-url', text: stripUrlCredentials(address.full) }
}

async function resolveReference(): Promise<SurfaceReference | null> {
  const nav = getNav()
  const focused = focusedGroup()
  const threadId = focused?.group.threadId ?? getState().selectedId
  const thread = threadId ? (getState().open.thread?.id === threadId ? getState().open.thread : getState().threads.find((t) => t.id === threadId)) : undefined
  const project = thread ? getState().projects.find((p) => p.id === thread.project_id) : undefined
  const tab = focused ? activeTab(focused.group) : null

  // Surfaces resolve only where they are on screen: the thread page and the pulls page, never behind Settings.
  const home = nav.page === 'home' && !nav.settingsOpen
  let tabRef: SurfaceReference | null = null
  const dockTab = home && threadId ? getDock(threadId).tab : null
  const doc = dockDocument(dockTab)
  let dockRef = home && threadId ? dockReference(dockTab, threadId, getState().selectedMachineId) : null
  if (home && focused && tab && threadId) {
    const preview = tab.kind === 'preview' ? previewReference(threadId) : null
    const ctx: TabContext = {
      threadId,
      cwd: thread?.cwd ?? null,
      projectPath: project?.path ?? null,
      machineId: machineOfThreadId(threadId) ?? null,
      localMachineId: machineHub().localMachineId,
      previewAddress: preview?.kind === 'page-url' ? preview.text : null,
      pullRequest: tab.kind === 'pr' ? await resolvePullRequest(tab.projectId, tab.repo, tab.number) : null,
      diff: publishedReference(`diff:${threadId}:all`),
      review: publishedReference(`review:${threadId}`),
    }
    tabRef = tab.kind === 'preview' ? preview : tabReference(tab, ctx)
    if (doc) dockRef = doc.kind === 'preview' ? previewReference(threadId, browserSession(threadId, dockTab)) : tabReference(doc, ctx)
  }

  const nativeSelection = nativeSelectedText()
  // A transcript selection inside a quote copies with its markers restored (#717).
  const quote = getQuoteSelection()
  const quotedCopy = quote?.copyText && nativeSelection && cleanSelectionCopy(nativeSelection) === quote.text ? quote.copyText : null
  return decideCopy({
    // The same boundary cleaning as the copy chord: a preview selection carries no following
    // block marker, while an editable, editor, or terminal selection stays exactly as selected.
    selection: editableHasFocus() || editorHasFocus() || terminalHasFocus()
      ? nativeSelection
      : armedPreviewCopy(nativeSelection) ?? quotedCopy ?? cleanedBoundaryCopy(nativeSelection) ?? nativeSelection,
    terminalSelection: terminalHasFocus() ? publishedTerminalSelection() : null,
    dockFocused: home && getActiveRegion() === 'dock',
    dock: dockRef,
    pullsPage: nav.page === 'pulls' && !nav.settingsOpen,
    pulls: publishedReference('pulls'),
    tab: tabRef,
  })
}

/**
 * Copy the active surface's reference (or the current text selection).
 * Resolves true: the chord is always consumed, with a quiet word when the
 * surface has nothing to copy.
 */
export async function copyActiveSurface(): Promise<boolean> {
  const reference = await resolveReference()
  if (!reference) {
    toast('Nothing to copy here', { id: TOAST_ID, duration: 2000 })
    return true
  }
  try {
    await writeClipboardText(reference.text)
    toast.success(`Copied ${REFERENCE_LABEL[reference.kind]}`, { id: TOAST_ID, duration: 2000 })
  } catch (error) {
    toastProblem(error, { action: 'copy' })
  }
  return true
}

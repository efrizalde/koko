// Start a new chat from a selection (#290): a small composer with the
// selection attached as a citation chip. The person writes the prompt,
// chooses the checkout or a new worktree when both are available, then Send
// creates the task or Open in chat carries the draft into the new-chat
// composer unsent. Selecting alone never sends anything.
//
// Both paths ride the ordinary draft flow: the draft choices take the source
// project, the workspace choice, and the quoted source (recorded on the
// thread at create, `Thread.quoted_from`); the prompt and chip seed that
// project's composer; Send then submits through the composer's own path, so
// machine, provider, group, and optimistic-create handling stay the one
// implementation. Mounted beside the palette in `App.tsx`.
import { useState, useSyncExternalStore } from 'react'
import { isFreeChatProject } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { makeQuote, type Quote } from '../composer/quotes.ts'
import { QuoteChips } from '../composer/QuoteChips.tsx'
import { patchDraft, requestComposerSend, seedComposerDraft } from '../composer/store.ts'
import { focusPane, getPaneState, selectDraft } from '../state.ts'
import { isPrimary } from '../platform/keys.ts'
import { Label, useTheme } from '../ui.tsx'
import type { QuoteSelection } from './quoteSelection.ts'

let pending: QuoteSelection | null = null
const listeners = new Set<() => void>()
const emit = () => { for (const listener of [...listeners]) listener() }

export function openNewChatFromSelection(selection: QuoteSelection) {
  pending = selection
  emit()
}

function close() {
  pending = null
  emit()
}

function usePending(): QuoteSelection | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => pending,
  )
}

/** The dialog, when a selection asked for a new chat. */
export function NewChatFromSelectionOverlay() {
  const selection = usePending()
  if (!selection) return null
  return <NewChatDialog key={`${selection.threadId}:${selection.seq}:${selection.text}`} selection={selection} />
}

function NewChatDialog({ selection }: { selection: QuoteSelection }) {
  const t = useTheme()
  const pane = getPaneState(selection.paneId)
  const source = pane.open.thread?.id === selection.threadId
    ? pane.open.thread
    : pane.threads.find((thread) => thread.id === selection.threadId)
  const projectId = source && !isFreeChatProject(source.project_id) ? source.project_id : null
  const project = projectId ? pane.projects.find((candidate) => candidate.id === projectId) : undefined
  const isGit = project?.is_git ?? false
  const [quote, setQuote] = useState<Quote | null>(() =>
    makeQuote(crypto.randomUUID(), selection.text, selection.threadId, selection.seq, selection.role))
  const [prompt, setPrompt] = useState('')
  const [worktree, setWorktree] = useState(false)

  // Carry the draft into the new-chat composer of the source project (or the
  // free chat), in the pane the selection was made in. Send submits it
  // there; Open in chat leaves it unsent, quote and prompt intact.
  const carry = (send: boolean) => {
    focusPane(selection.paneId)
    patchDraft({
      projectId: projectId ?? undefined,
      worktree: isGit ? worktree : false,
      quotedFrom: { thread_id: selection.threadId, seq: selection.seq, role: selection.role },
    }, selection.paneId)
    selectDraft(projectId ?? undefined)
    seedComposerDraft(`project:${projectId ?? 'free'}`, { text: prompt, quotes: quote ? [quote] : [] })
    if (send) requestComposerSend(`project:${projectId ?? 'free'}`)
    close()
  }

  const canSend = prompt.trim().length > 0 || !!quote
  return (
    <Dialog testId="new-chat-from-selection" width={480} onClose={close}>
      <DialogHeader
        title="New chat from selection"
        description={source ? `From “${source.title || 'Untitled'}”${project ? ` · ${project.name}` : ''}` : undefined}
        onClose={close}
      />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 16 }}>
        {quote && (
          <QuoteChips
            quotes={[quote]}
            paneId={selection.paneId}
            onComment={(_id, comment) => setQuote({ ...quote, comment })}
            onRemove={() => setQuote(null)}
          />
        )}
        <TextArea
          label="Prompt for the new chat"
          testId="new-chat-prompt"
          autoFocus
          minRows={3}
          maxRows={6}
          placeholder="What should the new chat do with this?"
          value={prompt}
          onChange={setPrompt}
          onKeyDown={(event) => {
            // ⌘/Ctrl+Enter sends; plain Enter stays a newline in the prompt.
            if (event.key === 'enter' && isPrimary(event.modifiers) && canSend) carry(true)
          }}
        />
        <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          {project ? (
            <Segmented
              aria-label="Run in"
              size="sm"
              value={worktree && isGit ? 'worktree' : 'checkout'}
              onChange={(value) => setWorktree(value === 'worktree')}
              options={[
                { value: 'checkout', label: 'Checkout' },
                { value: 'worktree', label: 'New worktree', unavailable: isGit ? null : 'Needs a git repository' },
              ]}
            />
          ) : (
            <Label color={t.textSecondary} size={12}>Free chat, no project</Label>
          )}
          <div style={{ flexGrow: 1 }} />
          <Button variant="ghost" onClick={() => carry(false)}>Open in chat</Button>
          <Button variant="primary" kbd="⌘↵" disabled={!canSend} onClick={() => carry(true)}>Send</Button>
        </div>
      </div>
    </Dialog>
  )
}

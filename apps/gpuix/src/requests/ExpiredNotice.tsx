// A question that expired, or was declined while no composer could take its typed
// answers back: one quiet notice above the composer offering them back. Restore
// puts the answers and attachments into the composer as an unsent draft; Dismiss
// forgets them. Either way the saved draft is gone, so the notice shows once.
import { draftRestoreAttachments, expiredRestoreLines } from '../../../../packages/koko-client/src/questionDrafts.ts'
import { restoreAnswersToComposer } from '../composer/store.ts'
import { Button } from '../kit/Button.tsx'
import { T } from '../transcript/glyphs.ts'
import { CardShell, HintText, Hints, RequestHeader } from './Card.tsx'
import { clearQuestionDraft, useQuestionDrafts } from './questionDrafts.ts'

export function ExpiredAnswersNotice({ threadId, expiredKeys }: { threadId: string; /** Expired question approvals in this thread, in transcript order. */ expiredKeys: readonly string[] }) {
  const drafts = useQuestionDrafts()
  const pendingKeys = Object.values(drafts).filter((draft) => draft.restorePending && draft.threadId === threadId).map((draft) => draft.key)
  const keys = [...expiredKeys.filter((key) => drafts[key]?.threadId === threadId), ...pendingKeys.filter((key) => !expiredKeys.includes(key))]
  const lines = expiredRestoreLines(drafts, keys)
  const returned = keys.flatMap((key) => (drafts[key] ? draftRestoreAttachments(drafts[key]) : []))
  if (!lines.length && !returned.length) return null
  const pendingOnly = pendingKeys.length > 0 && !expiredKeys.length
  const forget = () => keys.forEach((key) => clearQuestionDraft(key))
  const restore = () => {
    // The composer is directly below this notice; if none shows the thread, keep the draft for when one does.
    if (restoreAnswersToComposer(`thread:${threadId}`, lines, returned)) forget()
  }
  return (
    <CardShell testId="expired-answers-notice" stealFocus={false}>
      <RequestHeader glyph={T.question} title={pendingOnly ? 'Your typed answer is saved' : keys.length > 1 ? 'Some questions expired' : 'A question expired'} />
      <Hints
        left={<HintText wrap>{pendingOnly ? 'Restore them into the composer to review and send.' : 'Your typed answers are saved. Restore them into the composer to review and send.'}</HintText>}
        right={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <Button variant="ghost" size="sm" testId="expired-answers-dismiss" onClick={forget}>Dismiss</Button>
            <Button variant="primary" size="sm" testId="expired-answers-restore" onClick={restore}>Restore answers</Button>
          </div>
        }
      />
    </CardShell>
  )
}

// A question that expired with typed answers still saved: one quiet notice above
// the composer offering them back. Restore puts the answers into the composer as
// editable text and sends nothing; Dismiss forgets them. Either way the saved
// draft is gone, so the notice shows once.
import { expiredRestoreLines } from '../../../../packages/koko-client/src/questionDrafts.ts'
import { restoreAnswersToComposer } from '../composer/store.ts'
import { Button } from '../kit/Button.tsx'
import { T } from '../transcript/glyphs.ts'
import { CardShell, HintText, Hints, RequestHeader } from './Card.tsx'
import { clearQuestionDraft, useQuestionDrafts } from './questionDrafts.ts'

export function ExpiredAnswersNotice({ threadId, expiredKeys }: { threadId: string; /** Expired question approvals in this thread, in transcript order. */ expiredKeys: readonly string[] }) {
  const drafts = useQuestionDrafts()
  const keys = expiredKeys.filter((key) => drafts[key]?.threadId === threadId)
  const lines = expiredRestoreLines(drafts, keys)
  if (!lines.length) return null
  const forget = () => keys.forEach((key) => clearQuestionDraft(key))
  const restore = () => {
    // The composer is directly below this notice; if none shows the thread, keep the draft for when one does.
    if (restoreAnswersToComposer(`thread:${threadId}`, lines)) forget()
  }
  return (
    <CardShell testId="expired-answers-notice" stealFocus={false}>
      <RequestHeader glyph={T.question} title={keys.length > 1 ? 'Some questions expired' : 'A question expired'} />
      <Hints
        left={<HintText>Your typed answers are saved. Restore them into the composer to review and send.</HintText>}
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

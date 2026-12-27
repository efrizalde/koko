// A question that expired, or was declined while no composer could take its typed
// answers back: one quiet notice above the composer offering them back. Restore
// puts the answers and attachments into the composer as an unsent draft; Dismiss
// forgets them. Either way the saved draft is gone, so the notice shows once.
// The notice mounts with its words and leaves on Restore or Dismiss, so the
// spoken line rides the request stack's announcer (`expiredNoticeSpoken.ts`).
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { draftRestoreAttachments, expiredRestoreLines } from '../../../../packages/koko-client/src/questionDrafts.ts'
import { restoreAnswersToComposer } from '../composer/store.ts'
import { Button } from '../kit/Button.tsx'
import { T } from '../transcript/glyphs.ts'
import { CardShell, HintText, Hints, RequestHeader } from './Card.tsx'
import {
  beginExpiredNoticeAction,
  claimExpiredNoticeLine,
  expiredNoticeSpokenVersion,
  finishExpiredNoticeLine,
  markExpiredNoticeDelivered,
  offerExpiredNotice,
  offerExpiredNoticeResult,
  releaseExpiredNoticeAction,
  releaseExpiredNoticeLine,
  subscribeExpiredNoticeSpoken,
  type ExpiredNoticeLine,
} from './expiredNoticeSpoken.ts'
import { clearQuestionDraft, useQuestionDrafts } from './questionDrafts.ts'

/** The stack announcer for expired-answer lines. It stays mounted while the
 * thread is open, claims one queued line at a time across panes, clears
 * before setting so a repeated line speaks again, and hands an undelivered
 * line to the remaining pane when its owner leaves. */
export function ExpiredAnswersAnnouncer({ threadId }: { threadId: string }) {
  const owner = useMemo(() => Symbol('expired-answers-announcer'), [])
  const version = useSyncExternalStore(subscribeExpiredNoticeSpoken, expiredNoticeSpokenVersion, expiredNoticeSpokenVersion)
  const [line, setLine] = useState<ExpiredNoticeLine | null>(null)
  const [spoken, setSpoken] = useState('')
  const current = useRef<ExpiredNoticeLine | null>(null)
  current.current = line
  useEffect(() => {
    const next = claimExpiredNoticeLine(owner, threadId)
    setLine((held) => (held?.id === next?.id ? held : next))
  }, [owner, threadId, version])
  useEffect(() => {
    if (!line) return
    setSpoken('')
    let hold: ReturnType<typeof setTimeout> | undefined
    const deliver = setTimeout(() => {
      markExpiredNoticeDelivered(owner, line.id)
      setSpoken(line.text)
      hold = setTimeout(() => finishExpiredNoticeLine(owner, line.id), 600)
    }, 50)
    return () => {
      clearTimeout(deliver)
      if (hold) clearTimeout(hold)
    }
  }, [line, owner])
  useEffect(() => () => {
    if (current.current) releaseExpiredNoticeLine(owner, current.current.id)
  }, [owner])
  return (
    <div testId="expired-answers-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  )
}

export function ExpiredAnswersNotice({ threadId, expiredKeys }: { threadId: string; /** Expired question approvals in this thread, in transcript order. */ expiredKeys: readonly string[] }) {
  const drafts = useQuestionDrafts()
  const pendingKeys = Object.values(drafts).filter((draft) => draft.restorePending && draft.threadId === threadId).map((draft) => draft.key)
  const keys = [...expiredKeys.filter((key) => drafts[key]?.threadId === threadId), ...pendingKeys.filter((key) => !expiredKeys.includes(key))]
  const lines = expiredRestoreLines(drafts, keys)
  const returned = keys.flatMap((key) => (drafts[key] ? draftRestoreAttachments(drafts[key]) : []))
  const visible = lines.length > 0 || returned.length > 0
  const pendingOnly = pendingKeys.length > 0 && !expiredKeys.length
  const signature = keys.join('\n')
  useEffect(() => {
    if (visible) offerExpiredNotice(threadId, signature ? signature.split('\n') : [], pendingOnly)
  }, [visible, signature, pendingOnly, threadId])
  if (!visible) return null
  const forget = () => keys.forEach((key) => clearQuestionDraft(key))
  const dismiss = () => {
    if (!beginExpiredNoticeAction(keys)) return
    forget()
    offerExpiredNoticeResult(threadId, 'Saved answers dismissed.')
  }
  const restore = () => {
    if (!beginExpiredNoticeAction(keys)) return
    // The composer is directly below this notice; if none shows the thread, keep the draft for when one does.
    if (restoreAnswersToComposer(`thread:${threadId}`, lines, returned)) {
      forget()
      offerExpiredNoticeResult(threadId, 'Answers restored into the composer.')
    } else {
      releaseExpiredNoticeAction(keys)
      offerExpiredNoticeResult(threadId, 'Answers could not be restored yet. They stay saved.')
    }
  }
  return (
    <CardShell testId="expired-answers-notice" stealFocus={false}>
      <RequestHeader glyph={T.question} title={pendingOnly ? 'Your typed answer is saved' : keys.length > 1 ? 'Some questions expired' : 'A question expired'} />
      <Hints
        left={<HintText wrap>{pendingOnly ? 'Restore them into the composer to review and send.' : 'Your typed answers are saved. Restore them into the composer to review and send.'}</HintText>}
        right={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <Button variant="ghost" size="sm" testId="expired-answers-dismiss" onClick={dismiss}>Dismiss</Button>
            <Button variant="primary" size="sm" testId="expired-answers-restore" onClick={restore}>Restore answers</Button>
          </div>
        }
      />
    </CardShell>
  )
}

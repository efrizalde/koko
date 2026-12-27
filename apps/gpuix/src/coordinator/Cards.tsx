import { FencedMarkdown } from '../transcript/markdown.tsx'
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import { problemSentence } from '../problems/sentence.ts'
import type { ApprovalDecision, ApprovalRequest, TidyOffer } from '../../../../packages/koko-client/src/types.ts'
import { briefProposalInput, settingsProposalInput, noteChangesProposalInput, noteChangesTitle, tidyOfferTitle, leadGitCardInput, COORDINATOR_CARD_COPY as COPY, gitCardCopy, cardPartsText, checksLabel, mergeMethodLabel } from '../../../../packages/koko-client/src/coordinatorCards.ts'
import { settingValueLabel } from '../../../../packages/koko-client/src/coordinatorSettings.ts'
import { useNav } from '../nav/store.ts'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { keyboardAnswer } from '../requests/Panel.tsx'
import { CardShell, GLYPHS, HintText, Hints, RequestHeader } from '../requests/Card.tsx'
import { Para, muted, cachedMarkdownTheme } from '../transcript/kit.tsx'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { useControls } from '../kit/controls.ts'
import { respondApproval } from '../transcript/store.ts'
import { T } from '../transcript/glyphs.ts'
import { glyph, ICONS } from '../icons.tsx'
import { NOTE_CATEGORIES } from '../../../../packages/koko-client/src/notesHistory.ts'
import { requireProjectClient } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { isPrimary } from '../platform/keys.ts'
import { forgetCoordinatorCardSpoken, offerCoordinatorCardBusy, offerCoordinatorCardError, type CoordinatorCardAction } from './coordinatorCardSpoken.ts'
import { useCoordinatorCardSpoken } from './useCoordinatorCardSpoken.ts'
import {
  beginTidyNotes,
  claimTidyNotesCompleted,
  claimTidyNotesErrorSpeaker,
  failTidyNotes,
  getTidyNotesState,
  mountTidyNotes,
  settleTidyNotes,
  subscribeTidyNotes,
  tidyNotesKey,
  tidyNotesSpoken,
  tidyOfferFingerprint,
  unmountTidyNotes,
  type TidyNotesAction,
} from './tidyNotesSpoken.ts'

const MAGIC = glyph('ai-magic')
const categoryLabel = (value: string | null | undefined) => NOTE_CATEGORIES.find((c) => c.value === value)?.label ?? ''

export function CoordinatorCard({ approval, count }: { approval: ApprovalRequest; count: number }) {
  const t = useTheme()
  const c = useControls()
  const providers = useNav(s => s.providers)
  const brief = briefProposalInput(approval), settings = settingsProposalInput(approval), notes = noteChangesProposalInput(approval), git = leadGitCardInput(approval)
  // The settings card and the note-changes card are the same list of changes the reader can untick.
  const changes = settings?.changes ?? notes?.changes
  const [text, setText] = useState(brief?.text ?? '')
  const [accepted, setAccepted] = useState(() => new Set(changes?.map(c => c.path)))
  const { spoken, busyAction, error } = useCoordinatorCardSpoken(approval.id)
  const busy = busyAction !== null
  const respond = async (decision: ApprovalDecision, action: CoordinatorCardAction) => {
    // The busy offer claims the answer across panes, so a second press
    // cannot answer over this one, and it mirrors the pressed action.
    if (!offerCoordinatorCardBusy(approval.id, action)) return
    try {
      await respondApproval(approval.id, decision)
      forgetCoordinatorCardSpoken(approval.id)
    } catch (e) { offerCoordinatorCardError(approval.id, problemSentence(e, { action: 'send your answer' })) }
  }
  const acceptAction: CoordinatorCardAction = brief
    ? { busyLabel: COPY.saving, line: 'Saving the project brief.' }
    : changes
      ? { busyLabel: 'Applying…', line: `Applying ${accepted.size} ${accepted.size === 1 ? 'change' : 'changes'}.` }
      : git?.op === 'merge_pr'
        ? { busyLabel: 'Merging…', line: `Merging PR #${git.number}.` }
        : { busyLabel: 'Pushing…', line: git?.op === 'open_pr' ? 'Pushing and opening a pull request.' : 'Pushing the branch.' }
  const accept = () => respond(brief ? { decision: 'submit', response: { text } } : changes ? { decision: 'submit', response: { accepted: changes.map(c => c.path).filter(path => accepted.has(path)) } } : { decision: 'allow_once' }, acceptAction)
  const decline = () => respond({ decision: 'deny' }, { busyLabel: 'Declining…', line: 'Declining the Coordinator request.' })
  useEffect(() => addWindowKeyHandler(e => {
    if (!brief || busy || !text.trim() || e.key !== 'enter' || !isPrimary(e.modifiers)) return false
    keyboardAnswer(); void accept(); return true
  }), [brief, busy, text])
  const copy = git && gitCardCopy(git)
  const checks = git?.op === 'merge_pr' ? checksLabel(git.checks) : null
  const title = brief ? brief.replaces ? COPY.briefReplaceTitle : COPY.briefTitle : settings ? COPY.settingsTitle : notes ? noteChangesTitle(notes.changes.length) : copy ? cardPartsText(copy.title) : approval.summary
  const tile = brief || notes ? T.note : settings ? ICONS.settings : T.github
  const detail = brief ? COPY.briefDetail : settings ? COPY.settingsDetail : notes ? COPY.notesDetail : copy ? cardPartsText(copy.detail) : ''
  return <CardShell testId="coordinator-card" stealFocus={false}>
    <div testId="coordinator-card-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <RequestHeader glyph={tile} title={title} badge={count > 1 ? `1 of ${count}` : undefined} meta={detail || undefined} />
    {brief && <div style={{ display: 'flex', flexDirection: 'column', marginTop: 10 }}><TextArea label="Coordinator brief" testId="coordinator-brief" value={text} disabled={busy} onChange={v => { if (!busy) setText(v) }} minRows={4} maxRows={10} /></div>}
    {settings && <>
      {settings.reason && <Para color={muted(t)} size={12}>{settings.reason}</Para>}
      <virtual-list style={{ width: '100%', height: Math.min(240, settings.changes.length * 57) }}>
        {settings.changes.map(change => {
          const toggle = () => { if (busy) return; const next = new Set(accepted); if (!next.delete(change.path)) next.add(change.path); setAccepted(next) }
          return <div key={change.path} role="checkbox" aria-checked={accepted.has(change.path)} aria-label={change.label} aria-disabled={busy || undefined} tabIndex={busy ? -1 : 0} testId={`coordinator-setting-${change.path}`} onClick={toggle} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') toggle() }} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: 8, minHeight: 57, borderRadius: 9, cursor: 'pointer', hover: { backgroundColor: c.ink(0.04) }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }}>
            <div style={{ display: 'flex', paddingTop: 1 }}><Checkbox checked={accepted.has(change.path)} disabled={busy} aria-label={change.label} style={{ pointerEvents: 'none' }} /></div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={18} weight={500} style={{ pointerEvents: 'none' }}>{change.label}</Label>
              <Para color={muted(t)} size={11}>{`${settingValueLabel(change.path, change.old, providers)} → ${settingValueLabel(change.path, change.new, providers)}`}</Para>
            </div>
          </div>
        })}
      </virtual-list>
    </>}
    {notes && <>
      {notes.reason && <Para color={muted(t)} size={12}>{notes.reason}</Para>}
      <div testId="coordinator-note-changes" style={{ display: 'flex', flexDirection: 'column', maxHeight: 264, overflowY: 'scroll', marginLeft: -8, marginRight: -8, marginTop: 6 }}>
        {notes.changes.map(change => {
          const toggle = () => { if (busy) return; const next = new Set(accepted); if (!next.delete(change.path)) next.add(change.path); setAccepted(next) }
          const on = accepted.has(change.path)
          return <div key={change.path} role="checkbox" aria-checked={on} aria-label={change.note_title} aria-disabled={busy || undefined} tabIndex={busy ? -1 : 0} testId={`coordinator-note-${change.path}`} onClick={toggle} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') toggle() }} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: 8, borderRadius: 9, cursor: 'pointer', hover: { backgroundColor: c.ink(0.04) }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }}>
            <div style={{ display: 'flex', paddingTop: 1 }}><Checkbox checked={on} disabled={busy} aria-label={change.note_title} style={{ pointerEvents: 'none' }} /></div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flexGrow: 1, minWidth: 0, opacity: on ? 1 : 0.55 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, pointerEvents: 'none' }}>
                <Label color={t.text} size={13} lineHeight={18} weight={500} truncate style={{ flexShrink: 1 }}>{change.note_title || 'Untitled'}</Label>
                {change.category && <Label color={t.textTertiary} size={11} lineHeight={16}>{categoryLabel(change.category)}</Label>}
              </div>
              {/* A replaced line stays visible, struck through and muted, with the new claim under it. */}
              {change.op === 'supersede' && change.supersedes && <Para color={muted(t, 0.55)} size={12} lineHeight={17} style={{ textDecoration: 'line-through', pointerEvents: 'none' }}>{change.supersedes.replace(/`/g, '')}</Para>}
              <Para color={change.op === 'supersede' ? t.text : muted(t, 0.85)} size={12} lineHeight={17} style={{ pointerEvents: 'none' }}>{change.text.replace(/^\s*[-*]\s+/, '').replace(/`/g, '')}</Para>
            </div>
          </div>
        })}
      </div>
    </>}
    {git?.op === 'open_pr' && <div style={{ marginTop: 10 }}><Para color={t.text} size={13} weight={500}>{git.title}</Para><FencedMarkdown threadId={approval.thread_id} source={git.body} theme={cachedMarkdownTheme(t)} style={{ userSelect: 'text', color: t.text, maxHeight: 220, overflowY: 'scroll' }} /></div>}
    {git?.op === 'merge_pr' && <Para color={checks?.tone === 'bad' ? t.red : muted(t)} size={12}>{`${checks?.text ?? 'No checks reported'} · ${mergeMethodLabel(git.method)}`}</Para>}
    {error && <Para color={t.red} size={12} style={{ marginTop: 6 }}>{error}</Para>}
    <Hints
      left={brief || git?.op === 'merge_pr' ? <HintText>{brief ? COPY.briefFootnote : COPY.mergeWarning}</HintText> : <div />}
      right={<div style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
        <Button variant="ghost" size="sm" onKeyboard={keyboardAnswer} testId="coordinator-decline" disabled={busy} onClick={() => void decline()}>{COPY.decline}</Button>
        <Button variant="primary" size="sm" swap onKeyboard={keyboardAnswer} kbd={brief ? '⌘↵' : undefined} testId="coordinator-accept" disabled={busy || (!!brief && !text.trim()) || (!!changes && !accepted.size)} onClick={() => void accept()}>{busyAction ? busyAction.busyLabel : brief ? COPY.briefSave : changes ? `Apply ${accepted.size} ${accepted.size === 1 ? 'change' : 'changes'}` : copy?.action}</Button>
      </div>}
    />
  </CardShell>
}

/**
 * "5 notes may be outdated": the daemon's offer (`notes.tidy_offer`) to have an agent check the flagged notes. "Tidy notes" sends
 * the Coordinator the request (the transcript shows it as a "Tidy notes" row); "Not now" snoozes the offer for a week.
 */
export function TidyNotesCard({ projectId, machineId, offer, onOffer }: { projectId: string; machineId?: string; offer: TidyOffer; onOffer: (offer: TidyOffer) => void }) {
  const t = useTheme()
  const instance = useId()
  const identity = tidyNotesKey(machineId, projectId)
  const state = useSyncExternalStore(subscribeTidyNotes, () => getTidyNotesState(identity), () => getTidyNotesState(identity))
  const fingerprint = tidyOfferFingerprint(offer.stale)
  const busy = state.busy
  const settled = !!state.completed
  useEffect(() => {
    mountTidyNotes(identity, instance)
    return () => unmountTidyNotes(identity, instance)
  }, [identity, instance])
  useEffect(() => {
    if (state.error && !state.speaker) claimTidyNotesErrorSpeaker(identity, instance)
  }, [identity, instance, state.error, state.speaker])
  useEffect(() => {
    if (!state.completed?.applyTo.has(instance)) return
    const completed = claimTidyNotesCompleted(identity, instance, fingerprint)
    if (completed) onOffer(completed.offer ?? { ...offer, offer: false })
  }, [identity, instance, fingerprint, offer, onOffer, state.completed])
  const run = async (kind: TidyNotesAction) => {
    const generation = beginTidyNotes(identity, instance, kind, offer.stale.length, fingerprint)
    if (generation === null) return
    try {
      const client = requireProjectClient(projectId, machineId)
      if (kind === 'snooze') settleTidyNotes(identity, generation, await client.call('notes.tidy_snooze', { project_id: projectId }))
      else {
        await client.call('notes.tidy_start', { project_id: projectId })
        settleTidyNotes(identity, generation, null)
      }
    } catch (e) {
      failTidyNotes(identity, generation, problemSentence(e, { action: kind === 'start' ? 'start tidying' : 'snooze this' }))
    }
  }
  return <CardShell testId="tidy-notes-card" stealFocus={false}>
    <div role="status" aria-live="polite" aria-label={state.speaker === instance ? tidyNotesSpoken(state.error, state.busyLine) : ''} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <RequestHeader glyph={MAGIC} title={tidyOfferTitle(offer.stale.length)} meta={COPY.tidyMeta} />
    {state.error && <Para color={t.red} size={12} style={{ marginTop: 6 }}>{state.error}</Para>}
    <Hints
      left={<HintText>{COPY.tidyHint}</HintText>}
      right={<div style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
        <Button variant="ghost" size="sm" testId="tidy-not-now" disabled={!!busy || settled} onClick={() => void run('snooze')}>{COPY.tidyNotNow}</Button>
        <Button variant="primary" size="sm" testId="tidy-start" busy={busy === 'start'} busyLabel={null} disabled={!!busy || settled} onClick={() => void run('start')}>{COPY.tidyAction}</Button>
      </div>}
    />
  </CardShell>
}

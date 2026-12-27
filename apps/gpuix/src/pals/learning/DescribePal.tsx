// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// "Describe your Pal" in New Pal (#248, the upstream creation draft): the user describes the Pal, a model drafts a name, a
// personality, an emoji and starter skills, and the preview's Use this draft fills the form below. Nothing is saved until
// Create; the draft's skills are written then. Koko makes no avatar images, so the draft suggests an emoji.
import { useState } from 'react'
import { PAL_DRAFT_DESCRIPTION_MAX_CHARS, type PalDraft as GeneratedPalDraft } from '../../../../../packages/koko-client/src/types.ts'
import { charCounter, palCharCount } from '../../../../../packages/koko-client/src/pals.ts'
import { Button } from '../../kit/Button.tsx'
import { TextArea } from '../../kit/TextArea.tsx'
import { muted } from '../../nav/overlay.tsx'
import { problemSentence } from '../../problems/sentence.ts'
import { ink, Label, useTheme } from '../../ui.tsx'
import { PalField } from '../Field.tsx'
import { PalAvatarView } from '../PalAvatar.tsx'
import { describePalSpoken } from './describePalSpoken.ts'
import { draftPal } from './learning.ts'

export function DescribePal({ name, applied, onApply }: { name: string; applied: GeneratedPalDraft | null; onApply: (draft: GeneratedPalDraft) => void }) {
  const t = useTheme()
  const [description, setDescription] = useState('')
  const [draft, setDraft] = useState<GeneratedPalDraft | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const over = palCharCount(description) > PAL_DRAFT_DESCRIPTION_MAX_CHARS
  const write = async () => {
    if (!description.trim() || over || busy) return
    setBusy(true); setError('')
    try {
      setDraft(await draftPal(description.trim(), name.trim() || null))
    } catch (e) {
      setError(problemSentence(e, { action: 'write a draft' }))
    } finally {
      setBusy(false)
    }
  }
  const isApplied = !!draft && applied?.draft_id === draft.draft_id
  return (
    <div testId="describe-pal" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div role="status" aria-live="polite" aria-label={describePalSpoken({ busy, draftName: draft?.name ?? null, error, applied: isApplied })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <PalField
        label="Describe your Pal"
        counter={description ? charCounter(description, PAL_DRAFT_DESCRIPTION_MAX_CHARS) : undefined}
        over={over}
        hint="Koko drafts a name, a personality and starter skills. Nothing is saved until you create the Pal."
        testId="describe-pal-field"
      >
        <TextArea
          label="Describe your Pal"
          placeholder="A patient Japanese tutor who loves old films and corrects me gently"
          value={description}
          minRows={2}
          maxRows={6}
          invalid={over}
          testId="describe-pal-input"
          onChange={setDescription}
        />
      </PalField>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Button size="sm" variant="secondary" busy={busy} disabled={!description.trim() || over} testId="describe-pal-write" onClick={() => void write()}>
          {draft ? 'Write again' : 'Write a draft'}
        </Button>
        {error && <Label color={t.red} size={12} lineHeight={16} truncate style={{ flexShrink: 1 }}>{error}</Label>}
      </div>
      {draft && (
        <div testId="describe-pal-preview" style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 10, borderRadius: 10, backgroundColor: ink(t, 0.04) }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <PalAvatarView avatar={draft.avatar} name={draft.name} seed={draft.draft_id} size={28} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={14} lineHeight={20} weight={600} truncate>{draft.name}</Label>
              <Label color={muted(t, 0.8)} size={13} lineHeight={18}>{draft.description}</Label>
            </div>
          </div>
          <Label color={muted(t, 0.8)} size={12} lineHeight={17}>{`How it talks: ${draft.conversation_style}`}</Label>
          {draft.skills.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              <Label color={t.text} size={12} lineHeight={17} weight={500}>Starts with these skills</Label>
              {draft.skills.map((skill) => (
                <div key={skill.slug} testId={`describe-pal-skill-${skill.slug}`} style={{ display: 'flex' }}>
                  <Label color={muted(t, 0.8)} size={12} lineHeight={17}>{`${skill.name}: ${skill.description}`}</Label>
                </div>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {isApplied
              ? <div testId="describe-pal-applied" style={{ display: 'flex' }}><Label color={muted(t, 0.8)} size={12} lineHeight={16}>Draft applied. Change anything below.</Label></div>
              : <Button size="sm" variant="primary" testId="describe-pal-apply" onClick={() => onApply(draft)}>Use this draft</Button>}
          </div>
        </div>
      )}
    </div>
  )
}

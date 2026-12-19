// Portions adapted from Cindy (https://github.com/makecindy/cindy), Copyright 2026 XD Inc., Apache License 2.0. Modified for Koko.
//
// New Pal (#248 §1, §5): one blank form. Presets live in a secondary menu and fill only the fields the user has not changed.
// Create stays pressable and names what is missing beside the field; on success the new Pal opens.
import { useMemo, useState } from 'react'
import { PAL_SOUL_MAX_CHARS, PAL_DESCRIPTION_MAX_CHARS, type PalDraft as GeneratedPalDraft, type PalPreset } from '../../../../packages/koko-client/src/types.ts'
import {
  applyPalPreset,
  charCounter,
  EMPTY_PAL_DRAFT,
  palCharCount,
  palDraftProblems,
  type PalDraft,
  type PalDraftField,
} from '../../../../packages/koko-client/src/pals.ts'
import { applyGeneratedDraft, palCreateParamsWithDraft } from '../../../../packages/koko-client/src/palLearning.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { Dialog, DialogHeader, Menu, MenuItem, MenuLabel, useDialogClose } from '../nav/overlay.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { Label, useTheme } from '../ui.tsx'
import { AvatarPicker, type PickedImage } from './AvatarPicker.tsx'
import { PalField } from './Field.tsx'
import { DescribePal } from './learning/DescribePal.tsx'
import { PalAvatarView } from './PalAvatar.tsx'
import { closeCreatePal, createPal, usePals, usePalsUi } from './store.ts'
import { useSelectedComputer } from './transfer/remote.ts'
import { openPalOn } from './transfer/store.ts'

export function CreatePalDialog() {
  const open = usePalsUi((s) => s.creating)
  if (!open) return null
  return (
    <Dialog onClose={closeCreatePal} width={560} testId="create-pal">
      <CreatePalForm />
    </Dialog>
  )
}

function CreatePalForm() {
  const t = useTheme()
  const exit = useDialogClose()
  const presets = usePals((s) => s.presets)
  // Made on the computer the Pals list shows.
  const computer = useSelectedComputer()
  const [draft, setDraft] = useState<PalDraft>(EMPTY_PAL_DRAFT)
  const [touched, setTouched] = useState<ReadonlySet<PalDraftField>>(() => new Set())
  const [image, setImage] = useState<PickedImage | null>(null)
  // The draft from "Describe your Pal" the form took, if any: Create applies it (its skills are written then).
  const [generated, setGenerated] = useState<GeneratedPalDraft | null>(null)
  const [attempted, setAttempted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // A seed for the colored initial before the Pal has an id.
  const [seed] = useState(() => `new-${Date.now()}`)
  const problems = useMemo(() => palDraftProblems(draft), [draft])
  const edit = <K extends PalDraftField>(field: K, value: PalDraft[K]) => {
    setDraft((current) => ({ ...current, [field]: value }))
    setTouched((current) => (current.has(field) ? current : new Set([...current, field])))
  }
  const applyDraft = (next: GeneratedPalDraft) => {
    setDraft((current) => applyGeneratedDraft(current, touched, next))
    if (!touched.has('avatar')) setImage(null)
    setGenerated(next)
  }
  const applyPreset = (preset: PalPreset) => {
    setDraft((current) => applyPalPreset(current, touched, preset))
    if (!touched.has('avatar')) setImage(null)
  }
  // A problem shows once the field was used, or after a press of Create.
  const shown = (field: 'name' | 'description' | 'soul') => (attempted || touched.has(field) ? problems[field] ?? null : null)
  const close = () => (exit ? exit(closeCreatePal) : closeCreatePal())
  const create = async () => {
    setAttempted(true)
    if (Object.keys(problems).length > 0 || busy) return
    setBusy(true); setError('')
    try {
      const pal = await createPal(palCreateParamsWithDraft(draft, generated), image ? { mime: image.mime, data_base64: image.data_base64 } : null)
      closeCreatePal()
      openPalOn(computer?.machineId ?? null, pal)
    } catch (e) {
      setError(problemSentence(e, { action: 'create the Pal' }))
    } finally {
      setBusy(false)
    }
  }
  const soulCount = palCharCount(draft.soul)
  return (
    <>
      <DialogHeader title={computer ? `New Pal on ${computer.name}` : 'New Pal'} description="A Pal is a named agent with its own personality and memory. You can change everything later." onClose={closeCreatePal} />
      <div style={{ display: 'flex', flexDirection: 'column', flexShrink: 1, minHeight: 0, overflowY: 'scroll' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 12 }}>
          <DescribePal name={touched.has('name') ? draft.name : ''} applied={generated} onApply={applyDraft} />
          {presets.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Menu
                minWidth={260}
                priority={7}
                testId="create-pal-presets"
                trigger={() => <Button size="sm" variant="ghost" chevron testId="create-pal-presets-button">Start from a preset</Button>}
              >
                <MenuLabel>Presets fill the fields you have not changed</MenuLabel>
                {presets.map((preset) => (
                  <MenuItem
                    key={preset.id}
                    id={preset.id}
                    testId={`create-pal-preset-${preset.id}`}
                    iconNode={<PalAvatarView avatar={preset.avatar} name={preset.name} seed={preset.id} hue={preset.hue} size={16} />}
                    label={preset.name}
                    description={preset.description}
                    onSelect={() => applyPreset(preset)}
                  />
                ))}
              </Menu>
            </div>
          )}
          <PalField label="Avatar">
            <AvatarPicker
              avatar={image ? { kind: 'image', revision: 0 } : draft.avatar}
              name={draft.name}
              seed={seed}
              hue={draft.hue}
              image={image?.preview ?? null}
              testId="create-pal-avatar"
              onEmoji={(emoji) => { setImage(null); edit('avatar', { kind: 'emoji', emoji }) }}
              onImage={(picked) => { setImage(picked); edit('avatar', { kind: 'image', revision: 0 }) }}
            />
          </PalField>
          <PalField label="Name" problem={shown('name')} testId="create-pal-name">
            <TextField label="Name" placeholder="What should your Pal be called?" value={draft.name} invalid={!!shown('name')} autoFocus testId="create-pal-name-input" onChange={(value) => edit('name', value)} onSubmit={() => void create()} />
          </PalField>
          <PalField label="Self-introduction" problem={shown('description')} counter={draft.description ? charCounter(draft.description, PAL_DESCRIPTION_MAX_CHARS) : undefined} testId="create-pal-description">
            <TextArea label="Self-introduction" placeholder="A line or two the Pal says about itself" value={draft.description} minRows={2} maxRows={4} invalid={!!shown('description')} testId="create-pal-description-input" onChange={(value) => edit('description', value)} />
          </PalField>
          <PalField
            label="Personality"
            problem={shown('soul')}
            counter={charCounter(draft.soul, PAL_SOUL_MAX_CHARS)}
            over={soulCount > PAL_SOUL_MAX_CHARS}
            hint="Who the Pal is and how it talks. Leave it empty and Koko writes one from the name and introduction."
            testId="create-pal-soul"
          >
            <TextArea label="Personality" placeholder="Warm and direct. Asks before big changes. Keeps answers short." value={draft.soul} minRows={5} maxRows={12} invalid={!!shown('soul')} testId="create-pal-soul-input" onChange={(value) => edit('soul', value)} />
          </PalField>
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 16 }}>
        {error ? <Label color={t.red} size={12} truncate style={{ flexGrow: 1 }}>{error}</Label> : <div style={{ flexGrow: 1 }} />}
        <Button variant="secondary" testId="create-pal-cancel" onClick={close}>Cancel</Button>
        <Button variant="primary" busy={busy} testId="create-pal-create" onClick={() => void create()}>Create Pal</Button>
      </div>
    </>
  )
}

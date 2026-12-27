// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// New Pal (#248 §1, §5): visible preset card grid up front (with Riri's bundled portrait and an inline "Describe with AI"
// card), required explicit Model selection (never falls back to default agent), identity fields, and personality.
import { useMemo, useState } from 'react'
import { PAL_SOUL_MAX_CHARS, PAL_DESCRIPTION_MAX_CHARS, type PalDraft as GeneratedPalDraft, type PalModel, type PalPreset } from '../../../../packages/koko-client/src/types.ts'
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
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { withAlpha } from '../kit/Switch.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { N } from '../nav/glyphs.ts'
import { Dialog, DialogHeader, useDialogClose } from '../nav/overlay.tsx'
import { raisedFill, raisedRim, settingsCardStyle, useGlass } from '../platform/glass.ts'
import { problemSentence } from '../problems/sentence.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { AvatarPicker, type PickedImage } from './AvatarPicker.tsx'
import { PalField } from './Field.tsx'
import { DescribePal } from './learning/DescribePal.tsx'
import { PalAvatarView, readPresetPortrait } from './PalAvatar.tsx'
import { hasExplicitPalModel, PalModelControl } from './PalModelControl.tsx'
import { createPalSpoken } from './createPalSpoken.ts'
import { closeCreatePal, createPal, usePals, usePalsUi } from './store.ts'
import { useSelectedComputer } from './transfer/remote.ts'
import { openPalOn } from './transfer/store.ts'

const PRESET_COLS = 3

type GridItem = { kind: 'preset'; preset: PalPreset } | { kind: 'describe' }

function chunkRows<T>(items: readonly T[], size: number): T[][] {
  const rows: T[][] = []
  for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size))
  return rows
}

export function CreatePalDialog() {
  const open = usePalsUi((s) => s.creating)
  if (!open) return null
  return (
    <Dialog onClose={closeCreatePal} width={680} testId="create-pal">
      <CreatePalForm />
    </Dialog>
  )
}

export function CreatePalForm() {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  const exit = useDialogClose()
  const presets = usePals((s) => s.presets)
  // Made on the computer the Pals list shows.
  const computer = useSelectedComputer()
  const [draft, setDraft] = useState<PalDraft>(EMPTY_PAL_DRAFT)
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null)
  const [showDescribe, setShowDescribe] = useState(false)
  const [touched, setTouched] = useState<ReadonlySet<PalDraftField>>(() => new Set())
  const [image, setImage] = useState<PickedImage | null>(null)
  const [model, setModel] = useState<PalModel>({})
  // The draft from "Describe your Pal" the form took, if any: Create applies it (its skills are written then).
  const [generated, setGenerated] = useState<GeneratedPalDraft | null>(null)
  const [attempted, setAttempted] = useState(false)
  // The name pinned at press while Create runs, so the spoken line cannot be renamed mid-flight.
  const [creatingName, setCreatingName] = useState<string | null>(null)
  const busy = creatingName !== null
  const [error, setError] = useState('')
  // A seed for the colored initial before the Pal has an id.
  const [seed] = useState(() => `new-${Date.now()}`)
  const problems = useMemo(() => palDraftProblems(draft), [draft])
  const modelMissing = !hasExplicitPalModel(model)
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
    setSelectedPresetId(preset.id)
    setShowDescribe(false)
    setDraft((current) => applyPalPreset(current, touched, preset))
    if (!touched.has('avatar')) setImage(null)
  }
  // A problem shows once the field was used, or after a press of Create.
  const shown = (field: 'name' | 'description' | 'soul') => (attempted || touched.has(field) ? problems[field] ?? null : null)
  const close = () => (exit ? exit(closeCreatePal) : closeCreatePal())
  const create = async () => {
    setAttempted(true)
    if (Object.keys(problems).length > 0 || modelMissing || busy) return
    setCreatingName(draft.name); setError('')
    try {
      const baseParams = palCreateParamsWithDraft(draft, generated)
      const uploadedImage = image
        ? { mime: image.mime, data_base64: image.data_base64 }
        : (!touched.has('avatar') && selectedPresetId && selectedPresetId !== 'riri')
          ? await readPresetPortrait(selectedPresetId)
          : null
      const pal = await createPal(
        {
          ...baseParams,
          capabilities: {
            memory: true,
            tasks: true,
            automations: true,
            own_skills: true,
            browser: true,
            model,
          },
        },
        uploadedImage,
      )
      closeCreatePal()
      openPalOn(computer?.machineId ?? null, pal)
    } catch (e) {
      setError(problemSentence(e, { action: 'create the Pal' }))
    } finally {
      setCreatingName(null)
    }
  }

  const gridItems: GridItem[] = [
    ...presets.map((preset): GridItem => ({ kind: 'preset', preset })),
    { kind: 'describe' },
  ]
  const presetRows = chunkRows(gridItems, PRESET_COLS)
  const soulCount = palCharCount(draft.soul)

  return (
    <>
      <div testId="create-pal-announcer" role="status" aria-live="polite" aria-label={createPalSpoken({ creatingName, attempted, modelMissing, problems, error })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <DialogHeader
        title={computer ? `New Pal on ${computer.name}` : 'New Pal'}
        description="Start from a preset or describe your own, then choose a model."
        onClose={closeCreatePal}
      />
      <div style={{ display: 'flex', flexDirection: 'column', flexShrink: 1, minHeight: 0, overflowY: 'scroll' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, paddingLeft: 20, paddingRight: 20, paddingTop: 10, paddingBottom: 16 }}>
          <PalField label="Start from a preset" testId="create-pal-presets">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {presetRows.map((row, rowIdx) => (
                <div key={rowIdx} style={{ display: 'flex', gap: 8, width: '100%' }}>
                  {row.map((item) => {
                    if (item.kind === 'describe') {
                      const active = showDescribe
                      return (
                        <div
                          key="describe-card"
                          testId="create-pal-preset-describe"
                          role="button"
                          tabIndex={0}
                          aria-pressed={active}
                          aria-label="Describe with AI"
                          onClick={() => { setShowDescribe(!showDescribe); if (!showDescribe) setSelectedPresetId(null) }}
                          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') { setShowDescribe(!showDescribe); if (!showDescribe) setSelectedPresetId(null) } }}
                          style={{
                            position: 'relative',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 8,
                            flexGrow: 1,
                            flexBasis: 0,
                            minWidth: 0,
                            padding: 12,
                            borderRadius: 12,
                            borderWidth: 1,
                            borderColor: active ? t.link : raisedRim(g, ink(t, dark ? 0.1 : 0.09)),
                            backgroundColor: active
                              ? withAlpha(t.link, dark ? 0.12 : 0.07)
                              : raisedFill(g, ink(t, dark ? 0.025 : 0.02)),
                            cursor: 'pointer',
                            hover: { backgroundColor: active ? withAlpha(t.link, dark ? 0.15 : 0.09) : raisedFill(g, ink(t, dark ? 0.06 : 0.045), true) },
                            overflow: 'hidden',
                          }}
                        >
                          {g.on && <GlassEdge radius={12} color={g.highlight} />}
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                width: 34,
                                height: 34,
                                borderRadius: 17,
                                flexShrink: 0,
                                backgroundColor: withAlpha(t.link, dark ? 0.16 : 0.1),
                              }}
                            >
                              <Icon source={N.pencil} size={15} color={t.link} style={{ pointerEvents: 'none' }} />
                            </div>
                            <Label color={t.text} size={13} lineHeight={17} weight={600} truncate style={{ flexGrow: 1 }}>
                              Describe yours
                            </Label>
                            {active && <Icon source={N.check} size={13} color={t.link} style={{ flexShrink: 0, pointerEvents: 'none' }} />}
                          </div>
                          <Label color={t.textSecondary} size={11.5} lineHeight={15.5}>
                            Draft a custom name, personality and starter skills from a prompt.
                          </Label>
                        </div>
                      )
                    }
                    const { preset } = item
                    const active = selectedPresetId === preset.id
                    return (
                      <div
                        key={preset.id}
                        testId={`create-pal-preset-${preset.id}`}
                        role="button"
                        tabIndex={0}
                        aria-selected={active}
                        aria-label={preset.name}
                        onClick={() => applyPreset(preset)}
                        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') applyPreset(preset) }}
                        style={{
                          position: 'relative',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                          flexGrow: 1,
                          flexBasis: 0,
                          minWidth: 0,
                          padding: 12,
                          borderRadius: 12,
                          borderWidth: 1,
                          borderColor: active ? t.link : raisedRim(g, ink(t, dark ? 0.1 : 0.09)),
                          backgroundColor: active
                            ? withAlpha(t.link, dark ? 0.12 : 0.07)
                            : raisedFill(g, ink(t, dark ? 0.025 : 0.02)),
                          cursor: 'pointer',
                          hover: { backgroundColor: active ? withAlpha(t.link, dark ? 0.15 : 0.09) : raisedFill(g, ink(t, dark ? 0.06 : 0.045), true) },
                          overflow: 'hidden',
                        }}
                      >
                        {g.on && <GlassEdge radius={12} color={g.highlight} />}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                          <PalAvatarView avatar={preset.avatar} name={preset.name} seed={preset.id} hue={preset.hue} presetId={preset.id} size={34} />
                          <Label color={t.text} size={13} lineHeight={17} weight={600} truncate style={{ flexGrow: 1 }}>
                            {preset.name}
                          </Label>
                          {active && <Icon source={N.check} size={13} color={t.link} style={{ flexShrink: 0, pointerEvents: 'none' }} />}
                        </div>
                        {preset.description && (
                          <Label color={t.textSecondary} size={11.5} lineHeight={15.5}>
                            {preset.description}
                          </Label>
                        )}
                      </div>
                    )
                  })}
                  {row.length < PRESET_COLS && Array.from({ length: PRESET_COLS - row.length }).map((_, idx) => (
                    <div key={`pad-${idx}`} style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }} />
                  ))}
                </div>
              ))}
            </div>
          </PalField>

          {showDescribe && (
            <div style={{ ...settingsCardStyle(t, g), padding: 14, borderRadius: 12, overflow: 'hidden' }}>
              {g.on && <GlassEdge radius={12} color={g.highlight} />}
              <DescribePal name={touched.has('name') ? draft.name : ''} applied={generated} onApply={applyDraft} />
            </div>
          )}

          <PalField label="Model" problem={attempted && modelMissing ? 'Choose a model for this Pal before creating it.' : null} testId="create-pal-model">
            <PalModelControl
              model={model}
              onChange={setModel}
              priority={7}
              label="Choose a model"
              hint="Pals always run on a model you explicitly pick"
              testId="create-pal-model-picker"
            />
          </PalField>

          <PalField label="Avatar">
            <AvatarPicker
              avatar={image ? { kind: 'image', revision: 0 } : draft.avatar}
              name={draft.name}
              seed={seed}
              hue={draft.hue}
              image={image?.preview ?? null}
              presetId={!image && !touched.has('avatar') ? selectedPresetId : null}
              testId="create-pal-avatar"
              onEmoji={(emoji) => { setImage(null); edit('avatar', { kind: 'emoji', emoji }) }}
              onImage={(picked) => { setImage(picked); edit('avatar', { kind: 'image', revision: 0 }) }}
            />
          </PalField>

          <div style={{ display: 'flex', gap: 12, width: '100%' }}>
            <div style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }}>
              <PalField label="Name" problem={shown('name')} testId="create-pal-name">
                <TextField label="Name" placeholder="What should your Pal be called?" value={draft.name} invalid={!!shown('name')} autoFocus testId="create-pal-name-input" onChange={(value) => edit('name', value)} onSubmit={() => void create()} />
              </PalField>
            </div>
          </div>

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
            <TextArea label="Personality" placeholder="Warm and direct. Asks before big changes. Keeps answers short." value={draft.soul} minRows={4} maxRows={10} invalid={!!shown('soul')} testId="create-pal-soul-input" onChange={(value) => edit('soul', value)} />
          </PalField>
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 20, paddingRight: 20, paddingTop: 12, paddingBottom: 16, borderTopWidth: 1, borderColor: ink(t, 0.08) }}>
        {error ? <Label color={t.red} size={12} truncate style={{ flexGrow: 1 }}>{error}</Label> : <div style={{ flexGrow: 1 }} />}
        <Button variant="secondary" testId="create-pal-cancel" onClick={close}>Cancel</Button>
        <Button variant="primary" busy={busy} testId="create-pal-create" onClick={() => void create()}>Create Pal</Button>
      </div>
    </>
  )
}

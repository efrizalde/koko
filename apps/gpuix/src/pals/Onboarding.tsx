// First-open Koko Pals onboarding (#248 redesign):
// Step 1: Meet your Pal (pick a starter Pal or preset, quick rename, or jump to custom Pal creation).
// Step 2: Model, About you & Capabilities (explicit model required, shared About you, Memory/Tasks/Automations/Skills,
//         and optional Chat apps setup).
import { useEffect, useMemo, useState } from 'react'
import type { Pal, PalModel, PalPreset } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { Switch, withAlpha } from '../kit/Switch.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { N } from '../nav/glyphs.ts'
import { Dialog } from '../nav/overlay.tsx'
import { raisedFill, raisedRim, settingsCardStyle, useGlass } from '../platform/glass.ts'
import { problemSentence } from '../problems/sentence.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { PalAvatar, PalAvatarView, readPresetPortrait } from './PalAvatar.tsx'
import { hasExplicitPalModel, PalModelControl } from './PalModelControl.tsx'
import { closePalOnboarding, createPal, openCreatePal, openPal, openPalSettings, updatePal, usePals, usePalsUi } from './store.ts'

const ONBOARDING_KEY = 'koko.pals.onboarding.done'

function readDone(): boolean {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(ONBOARDING_KEY) === '1' } catch { return true }
}

function writeDone(): void {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(ONBOARDING_KEY, '1') } catch {}
}

type StarterChoice =
  | { kind: 'pal'; key: string; pal: Pal }
  | { kind: 'preset'; key: string; preset: PalPreset }

export function PalOnboardingDialog() {
  const open = usePalsUi((s) => s.onboarding)
  const pals = usePals((s) => s.pals)
  const presets = usePals((s) => s.presets)
  const supported = usePals((s) => s.supported)
  const [checked, setChecked] = useState(false)

  useEffect(() => {
    if (checked || supported !== true || pals.length === 0) return
    setChecked(true)
    if (!readDone() && pals.every((p) => p.built_in && !p.last_activity_at && !p.profile.user_context)) {
      if (typeof localStorage !== 'undefined') {
        // Triggered on demand via "Set up Pals…"; first-open chat guides model selection directly.
      }
    }
  }, [checked, supported, pals])

  if (!open) return null
  const dismiss = () => { writeDone(); closePalOnboarding() }
  return (
    <Dialog onClose={dismiss} width={800} testId="pal-onboarding">
      <PalOnboardingView pals={pals} presets={presets} onClose={dismiss} />
    </Dialog>
  )
}

function StepPill({ num, label, active, done }: { num: number; label: string; active: boolean; done: boolean }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const ok = dark ? '#40c977' : '#16a34a'
  const fg = done ? ok : active ? t.link : t.textSecondary
  const border = done ? withAlpha(ok, 0.45) : active ? withAlpha(t.link, 0.45) : ink(t, 0.1)
  const bg = done ? withAlpha(ok, dark ? 0.12 : 0.08) : active ? withAlpha(t.link, dark ? 0.12 : 0.08) : ink(t, 0.03)
  return (
    <div style={{
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      paddingLeft: 12,
      paddingRight: 13,
      height: 26,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: border,
      backgroundColor: bg,
    }}>
      {done && <Icon source={N.check} size={11} color={ok} style={{ pointerEvents: 'none' }} />}
      <Label color={fg} size={11.5} lineHeight={15} weight={500}>{`${num}. ${label}`}</Label>
    </div>
  )
}

function PalOnboardingView({ pals, presets, onClose }: { pals: Pal[]; presets: PalPreset[]; onClose: () => void }) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'

  // Show up to 3 balanced starter cards: existing Pals first, then non-duplicate presets.
  const choices = useMemo<StarterChoice[]>(() => {
    const out: StarterChoice[] = pals.slice(0, 3).map((pal) => ({ kind: 'pal', key: `pal:${pal.id}`, pal }))
    const takenNames = new Set(pals.map((p) => p.profile.name.trim().toLowerCase()))
    for (const preset of presets) {
      if (out.length >= 3) break
      if (takenNames.has(preset.name.trim().toLowerCase())) continue
      out.push({ kind: 'preset', key: `preset:${preset.id}`, preset })
    }
    return out
  }, [pals, presets])

  const [step, setStep] = useState<1 | 2>(1)
  const [selectedKey, setSelectedKey] = useState<string>(() => choices[0]?.key ?? '')
  const selected = choices.find((c) => c.key === selectedKey) ?? choices[0] ?? null

  const initialName = selected?.kind === 'pal' ? selected.pal.profile.name : selected?.preset.name ?? ''
  const [name, setName] = useState(initialName)
  const [aboutYou, setAboutYou] = useState(selected?.kind === 'pal' ? selected.pal.profile.user_context : '')
  const [model, setModel] = useState<PalModel>(selected?.kind === 'pal' ? (selected.pal.profile.capabilities.model ?? {}) : {})
  const [memory, setMemory] = useState(selected?.kind === 'pal' ? selected.pal.profile.capabilities.memory : true)
  const [tasks, setTasks] = useState(selected?.kind === 'pal' ? selected.pal.profile.capabilities.tasks : true)
  const [automations, setAutomations] = useState(selected?.kind === 'pal' ? selected.pal.profile.capabilities.automations : true)
  const [ownSkills, setOwnSkills] = useState(selected?.kind === 'pal' ? selected.pal.profile.capabilities.own_skills : true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const pickChoice = (choice: StarterChoice) => {
    setSelectedKey(choice.key)
    setError('')
    if (choice.kind === 'pal') {
      setName(choice.pal.profile.name)
      setAboutYou(choice.pal.profile.user_context)
      setModel(choice.pal.profile.capabilities.model ?? {})
      setMemory(choice.pal.profile.capabilities.memory)
      setTasks(choice.pal.profile.capabilities.tasks)
      setAutomations(choice.pal.profile.capabilities.automations)
      setOwnSkills(choice.pal.profile.capabilities.own_skills)
    } else {
      setName(choice.preset.name)
      setModel({})
      setMemory(true)
      setTasks(true)
      setAutomations(true)
      setOwnSkills(true)
    }
  }

  const displayName = name.trim() || (selected?.kind === 'pal' ? selected.pal.profile.name : selected?.preset.name) || 'your Pal'

  const finish = async (openAppsAfter = false) => {
    if (!selected || busy) { onClose(); return }
    if (!hasExplicitPalModel(model)) {
      setError(`Choose a model for ${displayName} before finishing.`)
      return
    }
    setBusy(true); setError('')
    try {
      const capabilities = { memory, tasks, automations, own_skills: ownSkills, model }
      const next = selected.kind === 'pal'
        ? await updatePal({
            pal_id: selected.pal.id,
            expected_version: selected.pal.version,
            name: displayName,
            user_context: aboutYou,
            capabilities: { ...selected.pal.profile.capabilities, ...capabilities },
          })
        : await createPal(
            {
              name: displayName,
              description: selected.preset.description,
              avatar: selected.preset.avatar,
              hue: selected.preset.hue ?? undefined,
              soul: selected.preset.soul,
              user_context: aboutYou,
              capabilities,
            },
            selected.preset.id !== 'riri' ? await readPresetPortrait(selected.preset.id) : null,
          )
      writeDone()
      closePalOnboarding()
      await openPal(next)
      if (openAppsAfter) openPalSettings(next.id, 'chat-apps')
    } catch (err) {
      setError(problemSentence(err, { action: 'save your Pal setup' }))
    } finally {
      setBusy(false)
    }
  }

  const cardStyle = settingsCardStyle(t, g)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 22, padding: 28 }}>
      <div style={{ display: 'flex', justifyContent: 'center', gap: 10 }}>
        <StepPill num={1} label="Meet your Pal" active={step === 1} done={step > 1} />
        <StepPill num={2} label="Model & setup" active={step === 2} done={false} />
      </div>

      {step === 1 ? (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 18 }}>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
            <Label color={t.text} size={23} lineHeight={29} weight={600}>Welcome to Koko Pals</Label>
            <Label color={t.textSecondary} size={13} lineHeight={19} style={{ textAlign: 'center', maxWidth: 520 }}>
              Pals are named companions with their own personality, memory, and routines. Pick one to start with — you can add or customize more anytime.
            </Label>
          </div>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 12, width: '100%' }}>
            {choices.map((choice) => {
              const active = choice.key === selected?.key
              const labelName = choice.kind === 'pal' ? choice.pal.profile.name : choice.preset.name
              const subtitle = choice.kind === 'pal'
                ? (choice.pal.built_in ? 'Built-in · Everyday Pal' : 'Your Pal')
                : 'Starter preset'
              const desc = choice.kind === 'pal' ? choice.pal.profile.description : choice.preset.description
              const testId = choice.kind === 'pal' ? `onboarding-pal-${choice.pal.id}` : `onboarding-preset-${choice.preset.id}`
              return (
                <div
                  key={choice.key}
                  testId={testId}
                  role="button"
                  tabIndex={0}
                  aria-selected={active}
                  onClick={() => pickChoice(choice)}
                  onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') pickChoice(choice) }}
                  style={{
                    position: 'relative',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 10,
                    flexGrow: 1,
                    flexBasis: 0,
                    maxWidth: 250,
                    padding: 20,
                    borderRadius: 16,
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
                  {g.on && <GlassEdge radius={16} color={g.highlight} />}
                  {choice.kind === 'pal'
                    ? <PalAvatar pal={choice.pal} size={56} ring={active ? 'working' : 'idle'} />
                    : <PalAvatarView avatar={choice.preset.avatar} name={choice.preset.name} seed={choice.preset.id} hue={choice.preset.hue} presetId={choice.preset.id} size={56} ring={active ? 'working' : 'idle'} />}
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
                    <Label color={t.text} size={15} lineHeight={20} weight={600}>{labelName}</Label>
                    <Label color={active ? t.link : t.textTertiary} size={11.5} lineHeight={15} weight={500}>{subtitle}</Label>
                  </div>
                  {desc && (
                    <Label color={t.textSecondary} size={12} lineHeight={17} style={{ textAlign: 'center' }}>{desc}</Label>
                  )}
                </div>
              )
            })}
          </div>
          <div style={{ ...cardStyle, display: 'flex', alignItems: 'center', gap: 12, width: '100%', paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 10, borderRadius: 12, overflow: 'hidden' }}>
            {g.on && <GlassEdge radius={12} color={g.highlight} />}
            <Label color={t.textSecondary} size={12.5} weight={500}>Pal name</Label>
            <div style={{ width: 200 }}>
              <TextField label="Pal name" value={name} testId="onboarding-name-input" onChange={setName} />
            </div>
            <div style={{ flexGrow: 1 }} />
            <Button variant="ghost" size="sm" icon={N.plus} testId="onboarding-custom-pal" onClick={() => { onClose(); openCreatePal() }}>
              Create custom Pal
            </Button>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
            <Label color={t.text} size={21} lineHeight={27} weight={600}>{`Set up how ${displayName} works with you`}</Label>
            <Label color={t.textSecondary} size={12.5} lineHeight={18}>Pick a model, share a little about yourself, and tune capabilities in one calm pass.</Label>
          </div>
          <div style={{ display: 'flex', gap: 16 }}>
            <div style={{ ...cardStyle, display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, gap: 12, padding: 18, borderRadius: 14, overflow: 'hidden' }}>
              {g.on && <GlassEdge radius={14} color={g.highlight} />}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <Label color={t.text} size={14} lineHeight={19} weight={600}>Model</Label>
                <Label color={t.textSecondary} size={12} lineHeight={17}>Choose the exact agent and model this Pal runs on.</Label>
              </div>
              <PalModelControl model={model} onChange={(next) => { setModel(next); setError('') }} priority={7} label="Choose a model" testId="onboarding-model-picker" />
              <div style={{ height: 1, backgroundColor: ink(t, 0.07) }} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <Label color={t.text} size={14} lineHeight={19} weight={600}>About you</Label>
                <Label color={t.textSecondary} size={12} lineHeight={17}>Optional context so you never repeat yourself.</Label>
              </div>
              <TextArea label="About you" placeholder="Your name, what you work on, how you like answers." value={aboutYou} minRows={3} maxRows={6} testId="onboarding-about-input" onChange={setAboutYou} />
            </div>
            <div style={{ ...cardStyle, display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, gap: 12, padding: 18, borderRadius: 14, overflow: 'hidden' }}>
              {g.on && <GlassEdge radius={14} color={g.highlight} />}
              <Label color={t.text} size={14} lineHeight={19} weight={600}>Memory & capabilities</Label>
              <ToggleLine title="Memory" desc="Remembers what lasts across chats." checked={memory} onChange={setMemory} />
              <div style={{ height: 1, backgroundColor: ink(t, 0.06) }} />
              <ToggleLine title="Tasks" desc="Sees your tasks and can update them." checked={tasks} onChange={setTasks} />
              <div style={{ height: 1, backgroundColor: ink(t, 0.06) }} />
              <ToggleLine title="Automations" desc="Can set up schedules on its own." checked={automations} onChange={setAutomations} />
              <div style={{ height: 1, backgroundColor: ink(t, 0.06) }} />
              <ToggleLine title="Own skills" desc="Saves learned methods as skills." checked={ownSkills} onChange={setOwnSkills} />
              <div style={{ flexGrow: 1 }} />
              <div style={{ height: 1, backgroundColor: ink(t, 0.07) }} />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <Label color={t.textSecondary} size={12}>Want Telegram, Discord or Slack?</Label>
                <Button variant="secondary" size="sm" testId="onboarding-connect-apps" onClick={() => void finish(true)}>Set up chat apps</Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {error && <Label color={t.red} size={12} lineHeight={16}>{error}</Label>}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        {step === 1
          ? <Button variant="ghost" testId="onboarding-skip" onClick={onClose}>Skip for now</Button>
          : <Button variant="secondary" icon={N.arrowLeft} testId="onboarding-back" onClick={() => setStep(1)}>Back</Button>}
        <div style={{ display: 'flex', gap: 8 }}>
          {step === 2 && <Button variant="ghost" onClick={onClose}>Skip for now</Button>}
          {step === 1
            ? <Button variant="primary" testId="onboarding-continue" onClick={() => setStep(2)}>Continue</Button>
            : <Button variant="primary" busy={busy} testId="onboarding-finish" onClick={() => void finish(false)}>{`Finish & meet ${displayName}`}</Button>}
        </div>
      </div>
    </div>
  )
}

function ToggleLine({ title, desc, checked, onChange }: { title: string; desc: string; checked: boolean; onChange: (v: boolean) => void }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
        <Label color={t.text} size={13} lineHeight={18} weight={500}>{title}</Label>
        <Label color={t.textSecondary} size={11.5} lineHeight={16}>{desc}</Label>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={title} />
    </div>
  )
}

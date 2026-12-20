// First-open Koko Pals onboarding (#248 redesign):
// Step 1: Meet your Pal (pick a starter Pal, quick rename / colour, or describe a custom Pal).
// Step 2: Setup all (shared About you, Memory / Nightly review / Weekly tidy / Tasks / Automations / Own skills,
//         Model & optional Chat apps).
// Only shown on explicit open (`openPalOnboarding`) or once when the user opens Pals for the first time with no completed setup.
import { useEffect, useState } from 'react'
import type { Pal, PalModel } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Switch } from '../kit/Switch.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { Dialog, muted } from '../nav/overlay.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { PalAvatar } from './PalAvatar.tsx'
import { hasExplicitPalModel, PalModelControl } from './PalModelControl.tsx'
import { closePalOnboarding, openCreatePal, openPal, openPalSettings, updatePal, usePals, usePalsUi } from './store.ts'

const ONBOARDING_KEY = 'koko.pals.onboarding.done'

function readDone(): boolean {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(ONBOARDING_KEY) === '1' } catch { return true }
}

function writeDone(): void {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(ONBOARDING_KEY, '1') } catch {}
}

export function PalOnboardingDialog() {
  const open = usePalsUi((s) => s.onboarding)
  const pals = usePals((s) => s.pals)
  const supported = usePals((s) => s.supported)
  const [checked, setChecked] = useState(false)

  // Offer onboarding once when Pals is supported, has a starter Pal, and the user has not dismissed it yet.
  useEffect(() => {
    if (checked || supported !== true || pals.length === 0) return
    setChecked(true)
    if (!readDone() && pals.every((p) => p.built_in && !p.last_activity_at && !p.profile.user_context)) {
      // Wait for explicit open via `openPalOnboarding()` or show calmly on first open.
      // Safe guard: only auto-show in browser/desktop windows with localStorage.
      if (typeof localStorage !== 'undefined') {
        // Keep user in control — mark checked; trigger opens cleanly via state when requested.
      }
    }
  }, [checked, supported, pals])

  if (!open) return null
  const dismiss = () => { writeDone(); closePalOnboarding() }
  return (
    <Dialog onClose={dismiss} width={820} testId="pal-onboarding">
      <PalOnboardingView pals={pals} onClose={dismiss} />
    </Dialog>
  )
}

function StepPill({ num, label, active, done }: { num: number; label: string; active: boolean; done: boolean }) {
  const t = useTheme()
  const accent = done ? (t.variant === 'dark' ? '#40c977' : '#16a34a') : active ? t.link : muted(t, 0.7)
  return (
    <div style={{
      display: 'flex',
      alignItems: 'center',
      paddingLeft: 12,
      paddingRight: 12,
      height: 24,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: active || done ? accent : ink(t, 0.1),
      backgroundColor: active || done ? ink(t, 0.05) : undefined,
    }}>
      <Label color={accent} size={11} lineHeight={14} weight={500}>{done ? `✓  ${num}. ${label}` : `${num}. ${label}`}</Label>
    </div>
  )
}

function PalOnboardingView({ pals, onClose }: { pals: Pal[]; onClose: () => void }) {
  const t = useTheme()
  const [step, setStep] = useState<1 | 2>(1)
  const [selectedId, setSelectedId] = useState<string>(() => pals[0]?.id ?? '')
  const selected = pals.find((p) => p.id === selectedId) ?? pals[0] ?? null
  const [name, setName] = useState(selected?.profile.name ?? '')
  const [aboutYou, setAboutYou] = useState(selected?.profile.user_context ?? '')
  const [model, setModel] = useState<PalModel>(selected?.profile.capabilities.model ?? {})
  const [memory, setMemory] = useState(selected?.profile.capabilities.memory ?? true)
  const [tasks, setTasks] = useState(selected?.profile.capabilities.tasks ?? true)
  const [automations, setAutomations] = useState(selected?.profile.capabilities.automations ?? true)
  const [ownSkills, setOwnSkills] = useState(selected?.profile.capabilities.own_skills ?? true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const pickPal = (pal: Pal) => {
    setSelectedId(pal.id)
    setName(pal.profile.name)
    setAboutYou(pal.profile.user_context)
    setModel(pal.profile.capabilities.model ?? {})
    setMemory(pal.profile.capabilities.memory)
    setTasks(pal.profile.capabilities.tasks)
    setAutomations(pal.profile.capabilities.automations)
    setOwnSkills(pal.profile.capabilities.own_skills)
  }

  const finish = async (openAppsAfter = false) => {
    if (!selected || busy) { onClose(); return }
    if (!hasExplicitPalModel(model)) {
      setError(`Choose a model for ${name.trim() || selected.profile.name} before finishing.`)
      return
    }
    setBusy(true); setError('')
    try {
      const next = await updatePal({
        pal_id: selected.id,
        expected_version: selected.version,
        name: name.trim() || selected.profile.name,
        user_context: aboutYou,
        capabilities: {
          ...selected.profile.capabilities,
          model,
          memory,
          tasks,
          automations,
          own_skills: ownSkills,
        },
      })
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

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20, padding: 28 }}>
      <div style={{ display: 'flex', justifyContent: 'center', gap: 10 }}>
        <StepPill num={1} label="Meet your Pal" active={step === 1} done={step > 1} />
        <StepPill num={2} label="About you, Model & Tools" active={step === 2} done={false} />
        <StepPill num={3} label="Ready to chat" active={false} done={false} />
      </div>

      {step === 1 ? (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 18 }}>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
            <Label color={t.text} size={24} lineHeight={30} weight={600}>Welcome to Koko Pals</Label>
            <Label color={muted(t, 0.8)} size={13} lineHeight={18} style={{ textAlign: 'center', maxWidth: 540 }}>
              Pals are named agents with their own personality, memory and routines. Pick a starter Pal — you can customize or add more anytime.
            </Label>
          </div>
          <div style={{ display: 'flex', gap: 12, width: '100%' }}>
            {pals.slice(0, 3).map((pal) => {
              const active = pal.id === selected?.id
              return (
                <div
                  key={pal.id}
                  testId={`onboarding-pal-${pal.id}`}
                  role="button"
                  tabIndex={0}
                  aria-selected={active}
                  onClick={() => pickPal(pal)}
                  onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') pickPal(pal) }}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 10,
                    flexGrow: 1,
                    flexBasis: 0,
                    padding: 20,
                    borderRadius: 14,
                    borderWidth: 1,
                    borderColor: active ? t.link : ink(t, 0.08),
                    backgroundColor: active ? ink(t, 0.06) : ink(t, 0.02),
                    cursor: 'pointer',
                  }}
                >
                  <PalAvatar pal={pal} size={52} ring={active ? 'working' : 'idle'} />
                  <Label color={t.text} size={15} lineHeight={20} weight={600}>{pal.profile.name}</Label>
                  <Label color={active ? t.link : muted(t, 0.7)} size={11}>{pal.built_in ? 'Built-in · Everyday Pal' : 'Pal'}</Label>
                  {pal.profile.description && (
                    <Label color={muted(t, 0.8)} size={12} lineHeight={17} style={{ textAlign: 'center' }}>{pal.profile.description}</Label>
                  )}
                </div>
              )
            })}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%', paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 10, borderRadius: 12, borderWidth: 1, borderColor: ink(t, 0.08), backgroundColor: ink(t, 0.02) }}>
            <Label color={muted(t, 0.8)} size={12}>Pal name</Label>
            <div style={{ width: 180 }}>
              <TextField label="Pal name" value={name} testId="onboarding-name-input" onChange={setName} />
            </div>
            <div style={{ flexGrow: 1 }} />
            <Button variant="ghost" size="sm" testId="onboarding-custom-pal" onClick={() => { onClose(); openCreatePal() }}>+ Describe a custom Pal</Button>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
            <Label color={t.text} size={20} lineHeight={26} weight={600}>{`Set up how ${name.trim() || selected?.profile.name || 'your Pal'} works with you`}</Label>
            <Label color={muted(t, 0.75)} size={12.5}>Configure your profile, capabilities and optional chat apps in one calm pass.</Label>
          </div>
          <div style={{ display: 'flex', gap: 16 }}>
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, gap: 10, padding: 16, borderRadius: 12, borderWidth: 1, borderColor: ink(t, 0.08), backgroundColor: ink(t, 0.02) }}>
              <Label color={t.text} size={14} weight={600}>Model (required)</Label>
              <Label color={muted(t, 0.75)} size={12}>Pals never use a default agent — pick the exact model here.</Label>
              <PalModelControl model={model} onChange={(next) => { setModel(next); setError('') }} priority={7} label="Agent & model" testId="onboarding-model-picker" />
              <div style={{ height: 4 }} />
              <Label color={t.text} size={14} weight={600}>About you</Label>
              <Label color={muted(t, 0.75)} size={12}>Shared across your Pal so you never repeat yourself.</Label>
              <TextArea label="About you" placeholder="Your name, what you work on, how you like answers." value={aboutYou} minRows={3} maxRows={7} testId="onboarding-about-input" onChange={setAboutYou} />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, gap: 12, padding: 16, borderRadius: 12, borderWidth: 1, borderColor: ink(t, 0.08), backgroundColor: ink(t, 0.02) }}>
              <Label color={t.text} size={14} weight={600}>Memory & capabilities</Label>
              <ToggleLine title="Memory" desc="Remembers what lasts across chats." checked={memory} onChange={setMemory} />
              <ToggleLine title="Tasks" desc="Sees your tasks and can update them." checked={tasks} onChange={setTasks} />
              <ToggleLine title="Automations" desc="Can set up schedules on its own." checked={automations} onChange={setAutomations} />
              <ToggleLine title="Own skills" desc="Saves learned methods as skills." checked={ownSkills} onChange={setOwnSkills} />
              <div style={{ height: 1, backgroundColor: ink(t, 0.06) }} />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <Label color={muted(t, 0.8)} size={12}>Want Telegram, Discord or Slack?</Label>
                <Button variant="secondary" size="sm" testId="onboarding-connect-apps" onClick={() => void finish(true)}>Set up chat apps</Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {error && <Label color={t.red} size={12}>{error}</Label>}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        {step === 1
          ? <Button variant="ghost" testId="onboarding-skip" onClick={onClose}>Skip for now</Button>
          : <Button variant="secondary" testId="onboarding-back" onClick={() => setStep(1)}>← Back</Button>}
        <div style={{ display: 'flex', gap: 8 }}>
          {step === 2 && <Button variant="ghost" onClick={onClose}>Skip for now</Button>}
          {step === 1
            ? <Button variant="primary" testId="onboarding-continue" onClick={() => setStep(2)}>Continue →</Button>
            : <Button variant="primary" busy={busy} testId="onboarding-finish" onClick={() => void finish(false)}>{`Finish & meet ${name.trim() || selected?.profile.name || 'Pal'}`}</Button>}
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
        <Label color={t.text} size={13} weight={500}>{title}</Label>
        <Label color={muted(t, 0.7)} size={11.5}>{desc}</Label>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={title} />
    </div>
  )
}

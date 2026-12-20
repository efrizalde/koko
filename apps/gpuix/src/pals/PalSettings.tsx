// Portions adapted from Cindy (https://github.com/makecindy/cindy), Copyright 2026 XD Inc., Apache License 2.0. Modified for Koko.
//
// A Pal's settings drawer (#248 §1): opened from its chat header or row menu, saving on its own. A save sends only the fields
// that changed, with the version the form was based on. When another device or the Pal's folder changed the Pal meanwhile,
// the form is rebased onto the newer copy (the user's edits stay, the other side's land in untouched fields) and saved again.
// Sections: Profile, Personality, What you know about me, Memory, Model, Capabilities, Chat apps, Advanced, Lifecycle.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Pal, PalCapabilities, PalModel, ProviderInstance } from '../../../../packages/koko-client/src/types.ts'
import { PAL_DESCRIPTION_MAX_CHARS, PAL_SOUL_MAX_CHARS, PAL_SYSTEM_PROMPT_MAX_CHARS, PAL_USER_CONTEXT_MAX_CHARS } from '../../../../packages/koko-client/src/types.ts'
import {
  changedPalFields,
  charCounter,
  palCharCount,
  palForm,
  palFormProblems,
  palUpdateParams,
  rebasePalForm,
  type PalForm,
} from '../../../../packages/koko-client/src/pals.ts'
import { findModel, modelQualifier, selectorEffort, triggerTraits } from '../../../../packages/koko-client/src/models.ts'
import { formatEffort, PROVIDER_LABEL } from '@/lib/format'
import { accountLead, ModelPicker, ModelTriggerLabel } from '../composer/ModelPicker.tsx'
import { ensureLoaded, loadProviders, useComposer } from '../composer/store.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Sheet } from '../kit/Sheet.tsx'
import { Switch } from '../kit/Switch.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { muted } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { osLabels, revealPath } from '../platform/os.ts'
import { problemSentence } from '../problems/sentence.ts'
import { toastProblem } from '../problems/toast.ts'
import { agentLabel, modelAfterAgentPick } from '../schedules/templates.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { toast } from '../shell/toasts.tsx'
import { useApp } from '../state.ts'
import { copyText } from '../transcript/store.ts'
import { FONT_MONO } from '../theme.ts'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { AvatarPicker, type PickedImage } from './AvatarPicker.tsx'
import { ChatApps } from './channels/ChatApps.tsx'
import { PalField } from './Field.tsx'
import { PalLearningRows } from './learning/LearningSettings.tsx'
import { usePalMark } from './marks.tsx'
import { PalAvatar, palStateColor } from './PalAvatar.tsx'
import { useChannels } from './channels/store.ts'
import { SaveLabel, SavedMemories } from './SavedMemories.tsx'
import {
  askDeletePal,
  closePalSettings,
  isConflict,
  palLifecycle,
  readPal,
  setPalAvatarImage,
  updatePal,
  usePal,
  usePalAvatarFile,
  usePalsUi,
  type PalSettingsPage,
} from './store.ts'

const SAVE_DELAY_MS = 700
/** Layer order for menus and pickers inside the drawer (the sheet's card is 6). */
const IN_SHEET = 7

const PAGES: { id: PalSettingsPage; label: string }[] = [
  { id: 'profile', label: 'Profile' },
  { id: 'personality', label: 'Personality' },
  { id: 'about-you', label: 'About you' },
  { id: 'memory', label: 'Memory' },
  { id: 'model', label: 'Model' },
  { id: 'capabilities', label: 'Capabilities' },
  { id: 'chat-apps', label: 'Chat apps' },
  { id: 'advanced', label: 'Advanced' },
  { id: 'lifecycle', label: 'Lifecycle' },
]

export function PalSettingsDrawer() {
  const target = usePalsUi((s) => s.settings)
  const pal = usePal(target?.palId)
  // The drawer keeps its last Pal while it slides out.
  const [shown, setShown] = useState<Pal | null>(null)
  if (pal && pal !== shown) setShown(pal)
  const open = !!target && !!pal
  const current = pal ?? shown
  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next) closePalSettings() }} width={860} testId="pal-settings">
      {current && <PalSettingsView key={current.id} pal={current} page={target?.page} />}
    </Sheet>
  )
}

type SaveState = 'idle' | 'saving' | 'saved' | 'conflict' | 'error'

/** The form, its autosave and the version it is based on. */
function usePalAutosave(pal: Pal) {
  const [base, setBase] = useState<PalForm>(() => palForm(pal))
  const [form, setForm] = useState<PalForm>(() => palForm(pal))
  const [state, setState] = useState<SaveState>('idle')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const version = useRef(pal.version)
  const baseRef = useRef(base)
  baseRef.current = base
  const formRef = useRef(form)
  formRef.current = form
  const inFlight = useRef(false)

  /** Take a newer copy of the Pal: the user's changes since `base` stay on top of it. */
  const adopt = (next: Pal) => {
    if (next.version <= version.current) return
    version.current = next.version
    const theirs = palForm(next)
    const mine = formRef.current
    const rebased = rebasePalForm(baseRef.current, mine, theirs)
    formRef.current = rebased
    baseRef.current = theirs
    setForm(rebased)
    setBase(theirs)
  }
  useEffect(() => { adopt(pal) }, [pal.version])

  const problems = useMemo(() => palFormProblems(form), [form])
  const changed = useMemo(() => changedPalFields(base, form), [base, form])
  const blocked = changed.some((field) => field in problems)

  const save = async () => {
    const sentBase = baseRef.current
    const sent = formRef.current
    const params = palUpdateParams(pal.id, version.current, sentBase, sent)
    if (!params || inFlight.current) return
    inFlight.current = true
    setState('saving'); setError('')
    try {
      const next = await updatePal(params)
      version.current = next.version
      const theirs = palForm(next)
      // The fields just sent keep the user's own text (a name saved mid-word is not trimmed under the caret) and count as saved;
      // typing that went on while the save was out stays; every other field takes the saved copy.
      const savedBase: PalForm = { ...theirs }
      for (const field of changedPalFields(sentBase, sent)) (savedBase as Record<keyof PalForm, unknown>)[field] = sent[field]
      const rebased = rebasePalForm(sentBase, formRef.current, theirs)
      formRef.current = rebased
      baseRef.current = savedBase
      setForm(rebased)
      setBase(savedBase)
      setState('saved')
    } catch (err) {
      if (!isConflict(err)) {
        setState('error'); setError(problemSentence(err, { action: 'save the Pal' }))
        return
      }
      try {
        const fresh = await readPal(pal.id)
        // `adopt` rebases onto the newer copy; the autosave then sends the user's fields again with its version.
        adopt(fresh)
        setState('conflict')
        setNotice('Changed on another device. Your edits are kept.')
      } catch (readError) {
        setState('error'); setError(problemSentence(readError, { action: 'read the Pal again' }))
      }
    } finally {
      inFlight.current = false
    }
  }

  useEffect(() => {
    if (!changed.length || blocked || state === 'error') return
    const timer = setTimeout(() => void save(), SAVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [form, base, state])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 6000)
    return () => clearTimeout(timer)
  }, [notice])

  const edit = <K extends keyof PalForm>(field: K, value: PalForm[K]) => {
    if (state === 'error') setState('idle')
    setForm((current) => {
      const next = { ...current, [field]: value }
      formRef.current = next
      return next
    })
  }
  return { form, base, edit, adopt, state, error, notice, problems, blocked, version, retry: () => { setState('idle'); void save() } }
}

function HeaderStatusPill({ label, dotColor, active, testId, onClick }: { label: string; dotColor?: string; active?: boolean; testId: string; onClick: () => void }) {
  const t = useTheme()
  return (
    <div
      testId={testId}
      role="button"
      tabIndex={0}
      aria-label={label}
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onClick() }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 5,
        height: 24,
        paddingLeft: 9,
        paddingRight: 9,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: active ? t.link : ink(t, 0.08),
        backgroundColor: active ? ink(t, 0.08) : ink(t, 0.04),
        cursor: 'pointer',
        hover: { backgroundColor: ink(t, 0.1) },
      }}
    >
      {dotColor && <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dotColor, flexShrink: 0 }} />}
      <Label color={ink(t, 0.85)} size={11} lineHeight={14} weight={500} truncate>{label}</Label>
    </div>
  )
}

export function PalSettingsView({ pal, page }: { pal: Pal; page?: PalSettingsPage }) {
  const t = useTheme()
  const autosave = usePalAutosave(pal)
  const { form, edit, problems } = autosave
  const [active, setActive] = useState<PalSettingsPage>(page ?? 'profile')
  useEffect(() => {
    if (page) setActive(page)
  }, [page])

  const mark = usePalMark(pal)
  const ring = mark === 'none' ? 'idle' : mark
  const channels = useChannels((s) => s.channels)
  const palChannels = useMemo(() => channels.filter((c) => c.pal_id === pal.id && c.enabled), [channels, pal.id])
  const connectedLabel = palChannels.length === 0
    ? 'No chat apps'
    : palChannels.length === 1
      ? `${palChannels[0]!.provider[0]!.toUpperCase()}${palChannels[0]!.provider.slice(1)}`
      : `${palChannels.length} chat apps`

  const modelProvider = form.capabilities.model.provider?.kind
  const modelLabel = !modelProvider
    ? 'Default agent'
    : `${form.capabilities.model.model || agentLabel(modelProvider, PROVIDER_LABEL[modelProvider], modelProvider)}${form.capabilities.model.effort ? ` · ${formatEffort(form.capabilities.model.effort)}` : ''}`
  const stateLabel = pal.status === 'paused' ? 'Paused' : mark === 'working' ? 'Working' : mark === 'waiting' ? 'Needs approval' : mark === 'error' ? 'Error' : 'Idle'

  // ---- the avatar ----
  const savedImage = usePalAvatarFile(pal)
  const [picked, setPicked] = useState<PickedImage | null>(null)
  const [uploading, setUploading] = useState(false)
  const uploadImage = async (image: PickedImage) => {
    setPicked(image); setUploading(true)
    const send = (version: number) => setPalAvatarImage({ ...pal, version }, { mime: image.mime, data_base64: image.data_base64 })
    try {
      let next: Pal
      try { next = await send(autosave.version.current) } catch (err) {
        if (!isConflict(err)) throw err
        const fresh = await readPal(pal.id)
        autosave.adopt(fresh)
        next = await send(fresh.version)
      }
      autosave.adopt(next)
    } catch (err) {
      setPicked(null)
      toastProblem(err, { action: `set ${pal.profile.name}'s picture` })
    } finally {
      setUploading(false)
    }
  }
  const image = form.avatar.kind === 'image' ? (picked?.preview ?? savedImage) : null

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
      {/* Header with migrated clickable Status Pills tray */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, paddingLeft: 20, paddingRight: 52, paddingTop: 14, paddingBottom: 14, flexShrink: 0, borderBottomWidth: 1, borderColor: ink(t, 0.08) }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flexShrink: 0 }}>
          <PalAvatar pal={pal} size={34} ring={ring} />
          <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <Label color={t.text} size={16} lineHeight={20} weight={600} truncate>{form.name.trim() || pal.profile.name || 'Untitled Pal'}</Label>
            <Label color={muted(t, 0.68)} size={11.5} lineHeight={15}>{pal.built_in ? 'Built-in Pal' : 'Pal settings'}</Label>
          </div>
        </div>
        <div style={{ display: 'flex', flexGrow: 1, justifyContent: 'center', minWidth: 0 }}>
          <div
            testId="pal-settings-header-pills"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 5,
              padding: 4,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: ink(t, 0.07),
              backgroundColor: t.surface,
            }}
          >
            <HeaderStatusPill testId="pal-pill-state" label={stateLabel} dotColor={palStateColor(t, ring)} active={active === 'lifecycle'} onClick={() => setActive('lifecycle')} />
            <HeaderStatusPill testId="pal-pill-model" label={modelLabel} active={active === 'model'} onClick={() => setActive('model')} />
            <HeaderStatusPill testId="pal-pill-memory" label={form.capabilities.memory ? 'Memory on' : 'Memory off'} dotColor={form.capabilities.memory ? (t.variant === 'dark' ? '#40c977' : '#16a34a') : muted(t, 0.5)} active={active === 'memory'} onClick={() => setActive('memory')} />
            <HeaderStatusPill testId="pal-pill-apps" label={connectedLabel} active={active === 'chat-apps'} onClick={() => setActive('chat-apps')} />
          </div>
        </div>
        <div testId="pal-settings-status" style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {autosave.notice && <Label color={muted(t, 0.8)} size={11.5}>{autosave.notice}</Label>}
          {!autosave.notice && <SaveLabel state={autosave.blocked ? 'idle' : autosave.state} />}
          {autosave.blocked && <Label color={t.red} size={11.5}>Fix marked field</Label>}
          {autosave.state === 'error' && <Button variant="ghost" size="sm" testId="pal-settings-retry" onClick={autosave.retry}>Retry</Button>}
        </div>
      </div>
      {autosave.state === 'error' && autosave.error && (
        <div style={{ paddingLeft: 20, paddingRight: 20, paddingTop: 6 }}>
          <Label color={t.red} size={12}>{autosave.error}</Label>
        </div>
      )}

      {/* Two-pane body: real-switching 9-section rail on the left, calm single section on the right */}
      <div style={{ display: 'flex', flexGrow: 1, minHeight: 0 }}>
        <div
          role="tablist"
          aria-label="Sections"
          testId="pal-settings-rail"
          style={{
            display: 'flex',
            flexDirection: 'column',
            width: 192,
            flexShrink: 0,
            padding: 12,
            gap: 2,
            borderRightWidth: 1,
            borderColor: ink(t, 0.08),
            backgroundColor: t.v('--sidebar'),
          }}
        >
          {PAGES.map((item) => {
            const selected = active === item.id
            const danger = item.id === 'lifecycle'
            return (
              <div
                key={item.id}
                testId={`pal-settings-jump-${item.id}`}
                role="tab"
                aria-selected={selected}
                tabIndex={0}
                aria-label={item.label}
                onClick={() => setActive(item.id)}
                onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setActive(item.id) }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  height: 32,
                  paddingLeft: 12,
                  paddingRight: 12,
                  borderRadius: 8,
                  cursor: 'pointer',
                  backgroundColor: selected ? ink(t, 0.09) : undefined,
                  hover: { backgroundColor: selected ? ink(t, 0.09) : ink(t, 0.05) },
                }}
              >
                <Label color={danger && !selected ? t.red : selected ? t.text : ink(t, 0.78)} size={13} weight={selected ? 600 : 500} lineHeight={18}>{item.label}</Label>
              </div>
            )
          })}
        </div>

        <div testId="pal-settings-body" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, minHeight: 0, overflowY: 'scroll' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 20, paddingLeft: 28, paddingRight: 28, paddingTop: 22, paddingBottom: 32, flexShrink: 0 }}>
            {active === 'profile' && (
              <DrawerSection id="profile" title="Profile">
                <AvatarPicker
                  avatar={form.avatar}
                  name={form.name}
                  seed={pal.id}
                  hue={form.hue}
                  image={image}
                  testId="pal-settings-avatar"
                  onEmoji={(emoji) => { setPicked(null); edit('avatar', { kind: 'emoji', emoji }) }}
                  onImage={(nextImg) => void uploadImage(nextImg)}
                />
                {uploading && <Label color={muted(t, 0.7)} size={12}>Uploading the picture…</Label>}
                <PalField label="Name" problem={problems.name} testId="pal-settings-name">
                  <TextField label="Name" value={form.name} invalid={!!problems.name} testId="pal-settings-name-input" onChange={(value) => edit('name', value)} />
                </PalField>
                <PalField label="Self-introduction" problem={problems.description} counter={form.description ? charCounter(form.description, PAL_DESCRIPTION_MAX_CHARS) : undefined} testId="pal-settings-description">
                  <TextArea label="Self-introduction" value={form.description} minRows={2} maxRows={5} invalid={!!problems.description} testId="pal-settings-description-input" onChange={(value) => edit('description', value)} />
                </PalField>
              </DrawerSection>
            )}

            {active === 'personality' && (
              <DrawerSection id="personality" title="Personality" description="Who the Pal is and how it talks. New conversations use the latest version; one already running keeps its own.">
                <PalField label="Personality" problem={problems.soul} counter={charCounter(form.soul, PAL_SOUL_MAX_CHARS)} over={palCharCount(form.soul) > PAL_SOUL_MAX_CHARS} testId="pal-settings-soul">
                  <TextArea label="Personality" value={form.soul} minRows={10} maxRows={20} invalid={!!problems.soul} testId="pal-settings-soul-input" onChange={(value) => edit('soul', value)} />
                </PalField>
              </DrawerSection>
            )}

            {active === 'about-you' && (
              <DrawerSection id="about-you" title="What you know about me" description="What the Pal should always know about you: your name, how to address you, what you work on.">
                <PalField label="About me" problem={problems.user_context} counter={charCounter(form.user_context, PAL_USER_CONTEXT_MAX_CHARS)} over={palCharCount(form.user_context) > PAL_USER_CONTEXT_MAX_CHARS} testId="pal-settings-user-context">
                  <TextArea label="What you know about me" value={form.user_context} minRows={8} maxRows={16} invalid={!!problems.user_context} testId="pal-settings-user-context-input" onChange={(value) => edit('user_context', value)} />
                </PalField>
              </DrawerSection>
            )}

            {active === 'memory' && (
              <DrawerSection id="memory" title="Memory" description="What the Pal saved while you talked. Open one to read, edit or delete it.">
                {!form.capabilities.memory && <Label color={muted(t, 0.8)} size={13}>Memory is off for this Pal. Turn it on under Capabilities to let it remember.</Label>}
                <Label color={t.text} size={13} weight={500}>{`What ${form.name.trim() || 'this Pal'} remembers`}</Label>
                <SavedMemories scope={{ kind: 'pal', pal_id: pal.id }} testId="pal-memories" />
                <Label color={t.text} size={13} weight={500} style={{ marginTop: 8 }}>About you, shared by every Pal</Label>
                <SavedMemories scope={{ kind: 'user' }} testId="pal-user-memories" />
                <Label color={t.text} size={13} weight={500} style={{ marginTop: 8 }}>Learning</Label>
                <PalLearningRows pal={pal} memoryOn={form.capabilities.memory} />
              </DrawerSection>
            )}

            {active === 'model' && (
              <DrawerSection id="model" title="Model">
                <ModelSection model={form.capabilities.model} onChange={(model) => edit('capabilities', { ...form.capabilities, model })} />
              </DrawerSection>
            )}

            {active === 'capabilities' && (
              <DrawerSection id="capabilities" title="Capabilities">
                <CapabilityRows capabilities={form.capabilities} onChange={(capabilities) => edit('capabilities', capabilities)} />
              </DrawerSection>
            )}

            {active === 'chat-apps' && (
              <DrawerSection id="chat-apps" title="Chat apps" description="Talk to the Pal from Telegram, Discord or Slack.">
                <ChatApps pal={pal} />
              </DrawerSection>
            )}

            {active === 'advanced' && (
              <DrawerSection id="advanced" title="Advanced">
                <PalField
                  label="System prompt"
                  problem={problems.system_prompt}
                  counter={form.system_prompt ? charCounter(form.system_prompt, PAL_SYSTEM_PROMPT_MAX_CHARS) : undefined}
                  hint="Replaces Koko's own instructions for this Pal. Leave it empty to use them."
                  testId="pal-settings-system-prompt"
                >
                  <TextArea label="System prompt" value={form.system_prompt} minRows={4} maxRows={12} invalid={!!problems.system_prompt} testId="pal-settings-system-prompt-input" onChange={(value) => edit('system_prompt', value)} />
                </PalField>
                <FolderRow path={pal.home_dir} />
              </DrawerSection>
            )}

            {active === 'lifecycle' && (
              <DrawerSection id="lifecycle" title="Lifecycle">
                <LifecycleRows pal={pal} onChanged={autosave.adopt} />
              </DrawerSection>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

function DrawerSection({ id, title, description, children }: { id: PalSettingsPage; title: string; description?: string; children: ReactNode }) {
  const t = useTheme()
  return (
    <div testId={`pal-settings-${id}`} tabIndex={-1} aria-label={title} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        <Label color={t.text} size={16} lineHeight={22} weight={600}>{title}</Label>
        {description && <Label color={muted(t, 0.75)} size={13} lineHeight={18}>{description}</Label>}
      </div>
      {children}
    </div>
  )
}

/** One switch with its title and a line on what it allows. */
function SwitchRow({ title, description, checked, onChange, testId }: { title: string; description: string; checked: boolean; onChange: (checked: boolean) => void; testId: string }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
        <Label color={t.text} size={14} lineHeight={20} weight={500}>{title}</Label>
        <Label color={muted(t, 0.75)} size={13} lineHeight={18}>{description}</Label>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={title} testId={testId} />
    </div>
  )
}

function CapabilityRows({ capabilities, onChange }: { capabilities: PalCapabilities; onChange: (next: PalCapabilities) => void }) {
  const set = (patch: Partial<PalCapabilities>) => onChange({ ...capabilities, ...patch })
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <SwitchRow title="Memory" description="Saves what matters across conversations and reads it back." checked={capabilities.memory} onChange={(memory) => set({ memory })} testId="pal-capability-memory" />
      <SwitchRow title="Tasks" description="Sees your tasks and can add or update them." checked={capabilities.tasks} onChange={(tasks) => set({ tasks })} testId="pal-capability-tasks" />
      <SwitchRow title="Automations" description="Can set up schedules that run on their own." checked={capabilities.automations} onChange={(automations) => set({ automations })} testId="pal-capability-automations" />
      <SwitchRow title="Own skills" description="Can save methods it learns as skills of its own." checked={capabilities.own_skills} onChange={(own_skills) => set({ own_skills })} testId="pal-capability-own-skills" />
    </div>
  )
}

/** The agent, model and effort the Pal runs on, picked with the composer's own model picker; or the app's default agent. */
function ModelSection({ model, onChange }: { model: PalModel; onChange: (next: PalModel) => void }) {
  const t = useTheme()
  const connection = useApp((s) => s.status)
  const providers = useComposer((s) => s.providers)
  const settings = useComposer((s) => s.settings)
  const accounts = useComposer((s) => s.accounts)
  const loading = useComposer((s) => s.providersLoading)
  const available = useMemo(() => providers.filter((p) => p.available && p.kind !== 'acp'), [providers])
  useEffect(() => { if (connection === 'open') ensureLoaded() }, [connection])
  const usesDefault = !model.provider
  const fallback = available.find((p) => p.kind === settings?.default_provider) ?? available[0]
  const provider: ProviderInstance = model.provider ?? { kind: fallback?.kind ?? 'claude-code', instance: 'default' }
  const status = available.find((p) => p.kind === provider.kind)
  const models = status?.models ?? []
  const current = model.model ? findModel(models, model.model) : models.find((m) => m.is_default)
  const traits = triggerTraits(current, model.model ?? undefined)
  const effortLabel = model.effort ?? selectorEffort(current, model.model ?? undefined) ?? current?.default_effort ?? null
  const account = provider.instance !== 'default' ? accounts.find((a) => a.provider.kind === provider.kind && a.provider.instance === provider.instance) ?? null : null
  const agentName = agentLabel(provider.kind, PROVIDER_LABEL[provider.kind], provider.kind)
  const modelName = agentLabel(model.model, current?.display_name, agentName)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <SwitchRow
        title="Use the default agent"
        description={usesDefault ? `New conversations use ${fallback ? agentLabel(fallback.kind, PROVIDER_LABEL[fallback.kind], fallback.kind) : 'your default agent'} with its default model.` : 'This Pal runs on the agent and model below.'}
        checked={usesDefault}
        onChange={(checked) => onChange(checked ? {} : { provider, model: model.model ?? null, effort: model.effort ?? null })}
        testId="pal-model-default"
      />
      {!usesDefault && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <ProviderMark kind={provider.kind} size={15} />
          <Label color={t.text} size={14} weight={500} style={{ flexGrow: 1 }}>Agent</Label>
          <ModelPicker
            provider={provider}
            providers={available}
            model={model.model}
            effort={model.effort}
            canPickModel
            canPickProvider
            canReload={!!status?.available && status.supports_model_switch}
            loading={loading}
            busy={false}
            accounts={accounts}
            accountInstance={provider.instance}
            onAccountChange={async (instance) => { onChange({ ...model, provider: { ...provider, instance: instance ?? 'default' } }); return true }}
            onModelChange={async (next, effort) => { onChange({ ...model, provider, model: next || null, effort: effort ?? null }); return true }}
            onEffortChange={async (effort) => { onChange({ ...model, provider, effort }); return true }}
            onProviderChange={async (next: ProviderInstance, choice) => {
              const picked = modelAfterAgentPick(provider.kind, next.kind, model.model ?? null, choice?.model)
              onChange({ provider: next, model: picked, effort: picked ? (choice?.effort ?? model.effort ?? null) : null })
              return true
            }}
            onReload={() => void loadProviders(true)}
            side="bottom"
            priority={IN_SHEET}
            lead={accountLead(provider.kind, account)}
            label={() => (
              <ModelTriggerLabel
                account={account}
                model={modelName}
                qualifier={modelQualifier(models, current)}
                fast={traits.fast}
                effort={effortLabel ? formatEffort(effortLabel) : null}
                traits={traits.labels}
              />
            )}
          />
        </div>
      )}
    </div>
  )
}

/** The Pal's own folder, with Copy and, for a Pal on this computer, reveal in the file manager. */
function FolderRow({ path }: { path: string }) {
  const t = useTheme()
  const local = activeEnvironment().local
  return (
    <PalField label="Folder" hint="SOUL.md, memories and skills live here. Editing them by hand changes the Pal too." testId="pal-settings-folder">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ display: 'flex', flexGrow: 1, minWidth: 0, paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6, borderRadius: 8, backgroundColor: ink(t, 0.05) }}>
          <Label color={t.text} size={12} lineHeight={17} font={FONT_MONO} truncate>{path}</Label>
        </div>
        <Button size="sm" icon={N.copy} testId="pal-settings-folder-copy" onClick={() => { copyText(path); toast('Copied the folder path') }}>Copy</Button>
        {local && <Button size="sm" testId="pal-settings-folder-reveal" onClick={() => void revealPath(path).catch((e) => toastProblem(e, { action: 'show the folder' }))}>{osLabels().reveal}</Button>}
      </div>
    </PalField>
  )
}

function LifecycleRows({ pal, onChanged }: { pal: Pal; onChanged: (pal: Pal) => void }) {
  const t = useTheme()
  const [busy, setBusy] = useState<'pause' | 'resume' | 'restart' | null>(null)
  const run = async (action: 'pause' | 'resume' | 'restart') => {
    setBusy(action)
    const next = await palLifecycle(pal, action)
    setBusy(null)
    if (next) { onChanged(next); if (action === 'restart') toast(`Restarted ${next.profile.name}`) }
  }
  const paused = pal.status === 'paused'
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
          <Label color={t.text} size={14} lineHeight={20} weight={500}>{paused ? 'Paused' : 'Running'}</Label>
          <Label color={muted(t, 0.75)} size={13} lineHeight={18}>{paused ? 'It answers nothing and runs no routines until you resume it.' : 'Pause to stop it answering and running routines.'}</Label>
        </div>
        <Button size="sm" busy={busy === 'pause' || busy === 'resume'} testId="pal-lifecycle-pause" onClick={() => void run(paused ? 'resume' : 'pause')}>{paused ? 'Resume' : 'Pause'}</Button>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
          <Label color={t.text} size={14} lineHeight={20} weight={500}>Restart</Label>
          <Label color={muted(t, 0.75)} size={13} lineHeight={18}>Starts its session again with the latest settings. The conversation stays.</Label>
        </div>
        <Button size="sm" busy={busy === 'restart'} testId="pal-lifecycle-restart" onClick={() => void run('restart')}>Restart</Button>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
          <Label color={t.text} size={14} lineHeight={20} weight={500}>Delete</Label>
          <Label color={muted(t, 0.75)} size={13} lineHeight={18}>{pal.built_in ? 'Removes its settings and memory. A fresh built-in Pal returns the next time you use Pals.' : 'Removes its settings and memory for good.'}</Label>
        </div>
        <Button size="sm" variant="secondary" danger testId="pal-lifecycle-delete" onClick={() => askDeletePal(pal.id)}>Delete…</Button>
      </div>
    </div>
  )
}

// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// A Pal's calm two-pane settings panel (#248 redesign): opened from its floating chat chip or sidebar card menu, saving
// on its own. Status pills live in the header tray and jump straight to their section; the left rail switches cleanly
// between Profile, Personality, About you, Memory, Model, Capabilities, Chat apps, Advanced, and Lifecycle.
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Pal, PalCapabilities, PalModel } from '../../../../packages/koko-client/src/types.ts'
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
import { glyph, Icon } from '../icons.tsx'
import { palHeartbeatMark } from '../icons/meanings.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Sheet } from '../kit/Sheet.tsx'
import { Switch, withAlpha } from '../kit/Switch.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { N } from '../nav/glyphs.ts'
import { osLabels, revealPath } from '../platform/os.ts'
import { raisedFill, raisedRim, settingsCardStyle, useGlass } from '../platform/glass.ts'
import { problemSentence } from '../problems/sentence.ts'
import { toastProblem } from '../problems/toast.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { toast } from '../shell/toasts.tsx'
import { copyText } from '../transcript/store.ts'
import { FONT_MONO } from '../theme.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { AvatarPicker, type PickedImage } from './AvatarPicker.tsx'
import { ChatApps } from './channels/ChatApps.tsx'
import { useChannels } from './channels/store.ts'
import { PalField } from './Field.tsx'
import { HeartbeatSettings } from './Heartbeat.tsx'
import { PalLearningRows } from './learning/LearningSettings.tsx'
import { useSettings } from '../settings/store.ts'
import { usePalMark } from './marks.tsx'
import { PalAvatar, palStateColor } from './PalAvatar.tsx'
import { hasExplicitPalModel, PalModelControl, usePalModelLabel } from './PalModelControl.tsx'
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
  useTaggedThreads,
  taggedWaitLabel,
  type PalSettingsPage,
} from './store.ts'

const SAVE_DELAY_MS = 700
/** Layer order for menus and pickers inside the sheet (the sheet's card is 6). */
const IN_SHEET = 7

type PageDef = { id: PalSettingsPage; label: string; icon: string; group?: 'core' | 'system' }

const PAGES: readonly PageDef[] = [
  { id: 'profile', label: 'Profile', icon: glyph('user'), group: 'core' },
  { id: 'personality', label: 'Personality', icon: N.pencil, group: 'core' },
  { id: 'about-you', label: 'About you', icon: N.note, group: 'core' },
  { id: 'memory', label: 'Memory', icon: glyph('ai-brain-01'), group: 'core' },
  { id: 'model', label: 'Model', icon: glyph('cpu'), group: 'core' },
  { id: 'capabilities', label: 'Capabilities', icon: N.tasks, group: 'core' },
  { id: 'heartbeat', label: 'Heartbeat', icon: palHeartbeatMark, group: 'core' },
  { id: 'chat-apps', label: 'Chat apps', icon: N.mention, group: 'core' },
  { id: 'advanced', label: 'Advanced', icon: N.settings, group: 'system' },
  { id: 'lifecycle', label: 'Lifecycle', icon: glyph('pause-circle'), group: 'system' },
]

export function PalSettingsDrawer() {
  const target = usePalsUi((s) => s.settings)
  const pal = usePal(target?.palId)
  // Keep the last Pal mounted while the sheet slides out.
  const [shown, setShown] = useState<Pal | null>(null)
  if (pal && pal !== shown) setShown(pal)
  const open = !!target && !!pal
  const current = pal ?? shown
  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next) closePalSettings() }} variant="inset" width={880} showCloseButton={false} testId="pal-settings">
      {current && <PalSettingsView key={current.id} pal={current} page={target?.page} onClose={closePalSettings} />}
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

function HeaderStatusPill({
  label,
  dotColor,
  tone,
  active,
  testId,
  onClick,
}: {
  label: string
  dotColor?: string
  tone?: 'neutral' | 'accent' | 'positive' | 'warn' | 'danger'
  active?: boolean
  testId: string
  onClick: () => void
}) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const ok = dark ? '#40c977' : '#16a34a'
  const warn = dark ? '#e6b86a' : '#c97b00'
  const tintColor =
    tone === 'accent' ? t.link
      : tone === 'positive' ? ok
        : tone === 'warn' ? warn
          : tone === 'danger' ? t.red
            : null

  const bg = active
    ? withAlpha(tintColor ?? t.link, dark ? 0.18 : 0.12)
    : tintColor
      ? withAlpha(tintColor, dark ? 0.12 : 0.08)
      : ink(t, dark ? 0.045 : 0.04)
  const border = active
    ? withAlpha(tintColor ?? t.link, 0.5)
    : tintColor
      ? withAlpha(tintColor, dark ? 0.28 : 0.24)
      : ink(t, dark ? 0.08 : 0.08)
  const fg = tintColor && tone !== 'neutral' ? tintColor : t.text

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
        height: 25,
        paddingLeft: 9,
        paddingRight: 10,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: border,
        backgroundColor: bg,
        cursor: 'pointer',
        hover: { backgroundColor: tintColor ? withAlpha(tintColor, dark ? 0.2 : 0.14) : ink(t, 0.09) },
      }}
    >
      {dotColor && <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dotColor, flexShrink: 0 }} />}
      <Label color={fg} size={11.5} lineHeight={15} weight={500} truncate>{label}</Label>
    </div>
  )
}

function SettingsCard({ children, danger = false }: { children: ReactNode; danger?: boolean }) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  return (
    <div
      style={{
        ...(danger
          ? {
              position: 'relative' as const,
              borderWidth: 1,
              borderColor: withAlpha(t.red, dark ? 0.28 : 0.24),
              borderRadius: 12,
              backgroundColor: withAlpha(t.red, dark ? 0.06 : 0.035),
            }
          : settingsCardStyle(t, g)),
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      {g.on && !danger && <GlassEdge radius={12} color={g.highlight} />}
      {children}
    </div>
  )
}

export function PalSettingsView({ pal, page, onClose }: { pal: Pal; page?: PalSettingsPage; onClose?: () => void }) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  const autosave = usePalAutosave(pal)
  const { form, edit, problems } = autosave
  const [active, setActive] = useState<PalSettingsPage>(page ?? 'profile')
  useEffect(() => {
    if (page) setActive(page)
  }, [page])

  const mark = usePalMark(pal)
  const tagged = useTaggedThreads(pal.id)
  const ring = mark === 'none' ? 'idle' : mark
  const channels = useChannels((s) => s.channels)
  const palChannels = useMemo(() => channels.filter((c) => c.pal_id === pal.id && c.enabled), [channels, pal.id])
  const connectedLabel = palChannels.length === 0
    ? 'No chat apps'
    : palChannels.length === 1
      ? `${palChannels[0]!.provider[0]!.toUpperCase()}${palChannels[0]!.provider.slice(1)}`
      : `${palChannels.length} chat apps`

  const modelChosen = hasExplicitPalModel(form.capabilities.model)
  const modelLabel = usePalModelLabel(form.capabilities.model)
  const stateLabel = pal.status === 'paused' ? 'Paused' : mark === 'working' ? 'Working' : mark === 'waiting' ? taggedWaitLabel(tagged) : mark === 'error' ? 'Error' : 'Idle'
  const stateTone = mark === 'working' ? 'accent' : mark === 'waiting' ? 'warn' : mark === 'error' ? 'danger' : 'neutral'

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
  const corePages = PAGES.filter((p) => p.group === 'core')
  const systemPages = PAGES.filter((p) => p.group === 'system')

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
      {/* Header: Pal identity + autosave on left, clickable Status Pills tray and centered close button on right */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingLeft: 20, paddingRight: 16, paddingTop: 14, paddingBottom: 14, flexShrink: 0, borderBottomWidth: 1, borderColor: ink(t, 0.08) }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0, flexShrink: 1 }}>
          <PalAvatar pal={pal} size={36} ring={ring} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
            <Label color={t.text} size={15.5} lineHeight={20} weight={600} truncate>{form.name.trim() || pal.profile.name || 'Untitled Pal'}</Label>
            <div testId="pal-settings-status" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Label color={t.textSecondary} size={11.5} lineHeight={15}>{pal.built_in ? 'Built-in Pal' : 'Pal settings'}</Label>
              {autosave.notice ? (
                <Label color={t.textSecondary} size={11.5} lineHeight={15}>{`· ${autosave.notice}`}</Label>
              ) : autosave.blocked ? (
                <Label color={t.red} size={11.5} lineHeight={15}>· Fix marked field</Label>
              ) : (
                <SaveLabel state={autosave.state} />
              )}
              {autosave.state === 'error' && <Button variant="ghost" size="sm" testId="pal-settings-retry" onClick={autosave.retry}>Retry</Button>}
            </div>
          </div>
        </div>

        <div style={{ flexGrow: 1 }} />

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
            borderColor: raisedRim(g, ink(t, 0.08)),
            backgroundColor: raisedFill(g, ink(t, dark ? 0.03 : 0.025)),
            flexShrink: 0,
          }}
        >
          <HeaderStatusPill testId="pal-pill-state" label={stateLabel} dotColor={palStateColor(t, ring)} tone={stateTone} active={active === 'lifecycle'} onClick={() => setActive('lifecycle')} />
          <HeaderStatusPill testId="pal-pill-model" label={modelLabel} dotColor={modelChosen ? undefined : (dark ? '#e6b86a' : '#c97b00')} tone={modelChosen ? 'neutral' : 'warn'} active={active === 'model'} onClick={() => setActive('model')} />
          <HeaderStatusPill testId="pal-pill-memory" label={form.capabilities.memory ? 'Memory on' : 'Memory off'} dotColor={form.capabilities.memory ? (dark ? '#40c977' : '#16a34a') : ink(t, 0.3)} tone={form.capabilities.memory ? 'positive' : 'neutral'} active={active === 'memory'} onClick={() => setActive('memory')} />
          <HeaderStatusPill testId="pal-pill-apps" label={connectedLabel} tone="neutral" active={active === 'chat-apps'} onClick={() => setActive('chat-apps')} />
        </div>
        {onClose && (
          <IconButton icon={A.closeDialog} label="Close" size="md" testId="pal-settings-close" onClick={onClose} />
        )}
      </div>

      {autosave.state === 'error' && autosave.error && (
        <div style={{ paddingLeft: 20, paddingRight: 20, paddingTop: 8 }}>
          <Label color={t.red} size={12}>{autosave.error}</Label>
        </div>
      )}

      {/* Two-pane body: calm section rail on the left, single focused section on the right */}
      <div style={{ display: 'flex', height: 0, flexGrow: 1, minHeight: 0 }}>
        <div
          role="tablist"
          aria-label="Sections"
          testId="pal-settings-rail"
          style={{
            display: 'flex',
            flexDirection: 'column',
            width: 196,
            flexShrink: 0,
            padding: 12,
            gap: 2,
            borderRightWidth: 1,
            borderColor: ink(t, 0.08),
            backgroundColor: g.on ? 'rgba(0, 0, 0, 0)' : ink(t, dark ? 0.02 : 0.02),
          }}
        >
          {corePages.map((item) => (
            <RailItem key={item.id} item={item} selected={active === item.id} onSelect={setActive} />
          ))}
          <div style={{ height: 1, backgroundColor: ink(t, 0.07), marginTop: 8, marginBottom: 8, marginLeft: 8, marginRight: 8 }} />
          {systemPages.map((item) => (
            <RailItem key={item.id} item={item} selected={active === item.id} danger={item.id === 'lifecycle'} onSelect={setActive} />
          ))}
        </div>

        {/* Start at zero and grow into the space beside the rail. Carry that width down
            so GPUIX can wrap labels without measuring every section at intrinsic widths. */}
        <div testId="pal-settings-body" style={{ width: 0, display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, minHeight: 0, overflowY: 'scroll' }}>
          <div style={{ display: 'flex', flexDirection: 'column', width: '100%', gap: 22, paddingLeft: 28, paddingRight: 28, paddingTop: 24, paddingBottom: 32, flexShrink: 0 }}>
            {active === 'profile' && (
              <DrawerSection id="profile" title="Profile" description="How this Pal appears in your sidebar and chat header.">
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
                {uploading && <Label color={t.textSecondary} size={12}>Uploading the picture…</Label>}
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
                {!form.capabilities.memory && (
                  <SettingsCard>
                    <div style={{ padding: 14, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                      <Label color={t.textSecondary} size={13}>Memory is off for this Pal. Turn it on to let it remember across chats.</Label>
                      <Button size="sm" variant="secondary" onClick={() => setActive('capabilities')}>Capabilities</Button>
                    </div>
                  </SettingsCard>
                )}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <Label color={t.text} size={13} weight={600}>{`What ${form.name.trim() || 'this Pal'} remembers`}</Label>
                  <SavedMemories scope={{ kind: 'pal', pal_id: pal.id }} testId="pal-memories" />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <Label color={t.text} size={13} weight={600}>About you, shared by every Pal</Label>
                  <SavedMemories scope={{ kind: 'user' }} testId="pal-user-memories" />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <Label color={t.text} size={13} weight={600}>Learning & routines</Label>
                  <PalLearningRows pal={pal} memoryOn={form.capabilities.memory} />
                </div>
              </DrawerSection>
            )}

            {active === 'model' && (
              <DrawerSection id="model" title="Model" description="This Pal runs only on the agent and model you pick here.">
                <ModelSection model={form.capabilities.model} onChange={(model) => edit('capabilities', { ...form.capabilities, model })} />
              </DrawerSection>
            )}

            {active === 'capabilities' && (
              <DrawerSection id="capabilities" title="Capabilities" description="Control what this Pal can remember, track, and automate on its own.">
                <CapabilityRows capabilities={form.capabilities} onChange={(capabilities) => edit('capabilities', capabilities)} />
              </DrawerSection>
            )}

            {active === 'chat-apps' && (
              <DrawerSection id="chat-apps" title="Chat apps" description="Talk to the Pal from Telegram, Discord or Slack.">
                <ChatApps pal={pal} />
              </DrawerSection>
            )}

            {active === 'advanced' && (
              <DrawerSection id="advanced" title="Advanced" description="Low-level overrides and the Pal's local directory.">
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

            {active === 'heartbeat' && (
              <DrawerSection id="heartbeat" title="Heartbeat" description="Revisit open ideas and share a suggestion when it helps.">
                <HeartbeatSettings pal={pal} />
              </DrawerSection>
            )}
            {active === 'lifecycle' && (
              <DrawerSection id="lifecycle" title="Lifecycle" description="Pause, restart, or remove this Pal.">
                <LifecycleRows pal={pal} onChanged={autosave.adopt} />
              </DrawerSection>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

const RailItem = memo(function RailItem({ item, selected, danger = false, onSelect }: { item: PageDef; selected: boolean; danger?: boolean; onSelect: (id: PalSettingsPage) => void }) {
  const t = useTheme()
  const fg = danger && !selected ? t.red : selected ? t.text : t.textSecondary
  const iconColor = danger && !selected ? t.red : selected ? t.text : t.iconSecondary
  return (
    <div
      testId={`pal-settings-jump-${item.id}`}
      role="tab"
      aria-selected={selected}
      tabIndex={0}
      aria-label={item.label}
      onClick={() => onSelect(item.id)}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onSelect(item.id) }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 9,
        height: 34,
        paddingLeft: 10,
        paddingRight: 10,
        borderRadius: 9,
        cursor: 'pointer',
        backgroundColor: selected ? ink(t, 0.09) : undefined,
        hover: { backgroundColor: selected ? ink(t, 0.09) : ink(t, 0.05) },
      }}
    >
      <Icon source={item.icon} size={14} color={iconColor} style={{ flexShrink: 0, pointerEvents: 'none' }} />
      <Label color={fg} size={13} weight={selected ? 600 : 500} lineHeight={18} truncate>{item.label}</Label>
    </div>
  )
})

function DrawerSection({ id, title, description, children }: { id: PalSettingsPage; title: string; description?: string; children: ReactNode }) {
  const t = useTheme()
  return (
    <div testId={`pal-settings-${id}`} tabIndex={-1} aria-label={title} style={{ display: 'flex', flexDirection: 'column', width: '100%', gap: 16 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        <Label color={t.text} size={17} lineHeight={22} weight={600}>{title}</Label>
        {description && <Label color={t.textSecondary} size={13} lineHeight={19}>{description}</Label>}
      </div>
      {children}
    </div>
  )
}

/** One switch with its title and a line on what it allows. */
function SwitchRow({ title, description, checked, onChange, testId, divider = false }: { title: string; description: string; checked: boolean; onChange: (checked: boolean) => void; testId: string; divider?: boolean }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 16, paddingLeft: 16, paddingRight: 16, paddingTop: 13, paddingBottom: 13, ...(divider ? { borderTopWidth: 1, borderColor: ink(t, 0.07) } : {}) }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
        <Label color={t.text} size={13.5} lineHeight={19} weight={500}>{title}</Label>
        <Label color={t.textSecondary} size={12.5} lineHeight={17}>{description}</Label>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={title} testId={testId} />
    </div>
  )
}

function CapabilityRows({ capabilities, onChange }: { capabilities: PalCapabilities; onChange: (next: PalCapabilities) => void }) {
  const browserOn = useSettings().settings?.browser_use?.enabled === true
  const set = (patch: Partial<PalCapabilities>) => onChange({ ...capabilities, ...patch })
  return (
    <SettingsCard>
      <SwitchRow title="Memory" description="Saves what matters across conversations and reads it back." checked={capabilities.memory} onChange={(memory) => set({ memory })} testId="pal-capability-memory" />
      <SwitchRow divider title="Tasks" description="Sees your tasks and can add or update them." checked={capabilities.tasks} onChange={(tasks) => set({ tasks })} testId="pal-capability-tasks" />
      <SwitchRow divider title="Automations" description="Can set up schedules that run on their own." checked={capabilities.automations} onChange={(automations) => set({ automations })} testId="pal-capability-automations" />
      <SwitchRow divider title="Own skills" description="Can save methods it learns as skills of its own." checked={capabilities.own_skills} onChange={(own_skills) => set({ own_skills })} testId="pal-capability-own-skills" />
      {/* A computer without browser use leaves the switch out. */}
      {capabilities.browser !== undefined && <SwitchRow divider title="Browser" description={browserOn ? 'Can open sites in a private browser you can watch.' : 'Can open sites in a private browser, once Browser use is on in Settings.'} checked={capabilities.browser} onChange={(browser) => set({ browser })} testId="pal-capability-browser" />}
    </SettingsCard>
  )
}

/** Every Pal uses an explicitly chosen agent and model, never the app's default agent. */
function ModelSection({ model, onChange }: { model: PalModel; onChange: (next: PalModel) => void }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <PalModelControl
        model={model}
        onChange={onChange}
        priority={IN_SHEET}
        label="Choose a model"
        hint="Pick an agent & model"
        testId="pal-settings-model-picker"
      />
    </div>
  )
}

/** The Pal's own folder, with Copy and, for a Pal on this computer, reveal in the file manager. */
function FolderRow({ path }: { path: string }) {
  const t = useTheme()
  const local = activeEnvironment().local
  return (
    <PalField label="Folder" hint="SOUL.md, memories and skills live here. Editing them by hand changes the Pal too." testId="pal-settings-folder">
      <SettingsCard>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 10 }}>
          <div style={{ display: 'flex', flexGrow: 1, minWidth: 0, paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6, borderRadius: 7, backgroundColor: ink(t, 0.045) }}>
            <Label color={t.text} size={12} lineHeight={17} font={FONT_MONO} truncate>{path}</Label>
          </div>
          <Button size="sm" variant="secondary" icon={N.copy} testId="pal-settings-folder-copy" onClick={() => { copyText(path); toast('Copied the folder path') }}>Copy</Button>
          {local && <Button size="sm" variant="secondary" testId="pal-settings-folder-reveal" onClick={() => void revealPath(path).catch((e) => toastProblem(e, { action: 'show the folder' }))}>{osLabels().reveal}</Button>}
        </div>
      </SettingsCard>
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
      <SettingsCard>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, paddingLeft: 16, paddingRight: 16, paddingTop: 14, paddingBottom: 14 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
            <Label color={t.text} size={13.5} lineHeight={19} weight={500}>{paused ? 'Paused' : 'Running'}</Label>
            <Label color={t.textSecondary} size={12.5} lineHeight={17}>{paused ? 'It answers nothing and runs no routines until you resume it.' : 'Pause to stop it answering and running routines.'}</Label>
          </div>
          <Button size="sm" variant="secondary" busy={busy === 'pause' || busy === 'resume'} testId="pal-lifecycle-pause" onClick={() => void run(paused ? 'resume' : 'pause')}>{paused ? 'Resume' : 'Pause'}</Button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, paddingLeft: 16, paddingRight: 16, paddingTop: 14, paddingBottom: 14, borderTopWidth: 1, borderColor: ink(t, 0.07) }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
            <Label color={t.text} size={13.5} lineHeight={19} weight={500}>Restart</Label>
            <Label color={t.textSecondary} size={12.5} lineHeight={17}>Starts its session again with the latest settings. The conversation stays.</Label>
          </div>
          <Button size="sm" variant="secondary" busy={busy === 'restart'} testId="pal-lifecycle-restart" onClick={() => void run('restart')}>Restart</Button>
        </div>
      </SettingsCard>
      <SettingsCard danger>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, paddingLeft: 16, paddingRight: 16, paddingTop: 14, paddingBottom: 14 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
            <Label color={t.text} size={13.5} lineHeight={19} weight={500}>Delete Pal</Label>
            <Label color={t.textSecondary} size={12.5} lineHeight={17}>{pal.built_in ? 'Removes its settings and memory. A fresh built-in Pal returns the next time you use Pals.' : 'Removes its settings and memory for good.'}</Label>
          </div>
          <Button size="sm" variant="secondary" danger testId="pal-lifecycle-delete" onClick={() => askDeletePal(pal.id)}>Delete…</Button>
        </div>
      </SettingsCard>
    </div>
  )
}

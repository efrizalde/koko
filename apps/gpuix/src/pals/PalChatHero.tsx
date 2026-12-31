// Floating Pal avatar + chip overlay & empty-chat welcome hero (#248 redesign):
// - Active chat: a bigger floating circular avatar centered at the top, with a frosted pill chip directly underneath
//   holding the Pal's name and (only when something active/meaningful is happening) a quiet status line. Chat scrolls
//   cleanly underneath with zero cropping while keeping the name and status 100% readable.
// - Empty chat / first open: big floating avatar + name + intro. If the Pal has no explicit model yet, greets the user
//   and guides them to select a model first (never falls back to default agent); right after picking a model, shows a
//   warm proactive welcome with clickable starter prompts and unlocks the chat-only composer.
import { useEffect, useState } from 'react'
import type { Pal, PalModel } from '../../../../packages/koko-client/src/types.ts'
import { heartbeatCard } from '../../../../packages/koko-client/src/palHeartbeat.ts'
import { toggleDock } from '../dock/store.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { withAlpha } from '../kit/Switch.tsx'
import { N } from '../nav/glyphs.ts'
import { useWebOcclusionRef } from '../native/web-occlusion.ts'
import { frostBackdrop, frostFill, frostHoverFill, raisedFill, raisedRim, settingsCardStyle, useGlass } from '../platform/glass.ts'
import { problemSentence } from '../problems/sentence.ts'
import { toastProblem } from '../problems/toast.ts'
import { focusPane, requireThreadClient, useApp, usePaneAccess } from '../state.ts'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { pickPalActivityPhrase, resolvePalActivityCategory } from './activityPhrases.ts'
import { HeartbeatCard } from './Heartbeat.tsx'
import { usePalMark } from './marks.tsx'
import { PalAvatar, palStateColor } from './PalAvatar.tsx'
import { hasExplicitPalModel, PalModelControl, palModelLabel } from './PalModelControl.tsx'
import { PalMenu } from './PalsSection.tsx'
import { openPalSettings, updatePal, taggedWaitLabel, useTaggedThreads, workingIn } from './store.ts'

/** Cycles every few seconds while the Pal is actively working so the quiet status stays alive. */
function useActivityTick(active: boolean): number {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setTick((n) => n + 1), 3500)
    return () => clearInterval(timer)
  }, [active])
  return tick
}

/** Smart status: returns `null` when idle so the chip stays calm and minimal; only shows when active or notable. */
function useSmartStatus(pal: Pal): { ring: ReturnType<typeof usePalMark> | 'idle'; status: string | null } {
  const mark = usePalMark(pal)
  const working = mark === 'working'
  const tagged = useTaggedThreads(pal.id)
  const tick = useActivityTick(working && !tagged.size)
  const toolName = useApp((s) => {
    if (!working) return null
    const blocks = s.open.blocks
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]
      if (b && b.kind === 'tool' && !b.complete) return b.call.name
    }
    return null
  })
  const compacting = useApp((s) => {
    if (!working) return false
    const last = s.open.blocks[s.open.blocks.length - 1]
    return last?.kind === 'idle_compaction'
  })

  if (mark === 'error' && pal.attention?.message) {
    return { ring: mark, status: pal.attention.message }
  }
  if (mark === 'paused') {
    return { ring: mark, status: 'Paused' }
  }
  if (mark === 'waiting' && tagged.size) return { ring: mark, status: taggedWaitLabel(tagged) }
  if (working && tagged.size) return { ring: mark, status: workingIn(tagged.size) }
  const category = resolvePalActivityCategory({ mark, toolName, compacting })
  if (category === 'idle') {
    return { ring: mark === 'none' ? 'idle' : mark, status: null }
  }
  return { ring: mark === 'none' ? 'idle' : mark, status: pickPalActivityPhrase(category, pal.id, tick) }
}

/**
 * Floating top-center Pal overlay for an active chat:
 * - Bigger floating circular avatar (52px) with subtle state ring and soft elevation
 * - Frosted pill chip right below holding name + optional quiet status (hidden when idle)
 * Click toggles the Pal detail right sidebar; right-click opens the Pal menu.
 */
export function PalFloatingHeader({ pal }: { pal: Pal }) {
  const t = useTheme()
  const g = useGlass()
  const pane = usePaneAccess()
  const dark = t.variant === 'dark'
  const { ring, status } = useSmartStatus(pal)
  const [hover, setHover] = useState(false)
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  const name = pal.profile.name || 'Untitled Pal'
  const chipRadius = status ? 14 : 999
  const avatarOccludeRef = useWebOcclusionRef(30)
  const chipOccludeRef = useWebOcclusionRef(chipRadius)
  const chipSolid = dark ? 'rgba(28, 28, 30, 0.88)' : 'rgba(255, 255, 255, 0.9)'
  const chipSolidHover = dark ? 'rgba(38, 38, 41, 0.94)' : 'rgba(248, 248, 250, 0.96)'
  const chipBg = hover
    ? frostHoverFill(g, 'menus', chipSolidHover)
    : frostFill(g, 'menus', chipSolid, 'frostMenu')
  const openSidebar = () => {
    focusPane(pane.id)
    toggleDock()
  }

  return (
    <div
      testId="pal-floating-header"
      style={{
        position: 'absolute',
        top: 10,
        left: 0,
        right: 0,
        display: 'flex',
        justifyContent: 'center',
        pointerEvents: 'none',
      }}
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={status ? `${name}, ${status}. Open details` : `${name} details`}
        testId="pal-floating-avatar"
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={openSidebar}
        onAuxClick={(e: { isRightClick?: boolean; button?: number; x?: number; y?: number }) => {
          if (e.isRightClick || e.button === 2) setMenuAt({ x: e.x ?? 0, y: e.y ?? 0 })
        }}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openSidebar() }}
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 6,
          cursor: 'pointer',
          pointerEvents: 'auto',
          maxWidth: 360,
        }}
      >
        <div
          ref={avatarOccludeRef}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 999,
            backgroundColor: t.surface,
            ...(g.on
              ? {}
              : {
                  boxShadow: [
                    { offsetX: 0, offsetY: 6, blurRadius: 18, spreadRadius: 0, color: dark ? 'rgba(0, 0, 0, 0.42)' : 'rgba(0, 0, 0, 0.14)' },
                  ],
                }),
          }}
        >
          <PalAvatar pal={pal} size={52} ring={ring} />
        </div>
        <div
          ref={chipOccludeRef}
          testId="pal-floating-chip"
          backdrop={frostBackdrop(g, 'menus', chipRadius)}
          style={{
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 1,
            paddingLeft: 13,
            paddingRight: 13,
            paddingTop: status ? 5 : 4,
            paddingBottom: status ? 6 : 4,
            borderRadius: chipRadius,
            borderWidth: 1,
            borderColor: g.on ? g.frostRim : (hover ? ink(t, dark ? 0.18 : 0.14) : ink(t, dark ? 0.11 : 0.09)),
            backgroundColor: chipBg,
            ...(g.on
              ? {}
              : {
                  boxShadow: [
                    { offsetX: 0, offsetY: 6, blurRadius: 18, spreadRadius: 0, color: dark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(0, 0, 0, 0.1)' },
                  ],
                }),
            overflow: 'hidden',
            maxWidth: 320,
          }}
        >
          {g.on && <GlassEdge radius={chipRadius} color={g.frostHighlight} />}
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '100%' }}>
            <Label color={t.text} size={12.5} lineHeight={16} weight={600} truncate>{name}</Label>
            {ring !== 'idle' && (
              <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: palStateColor(t, ring), flexShrink: 0 }} />
            )}
          </div>
          {status && (
            <div testId="pal-activity-status" style={{ display: 'flex', minWidth: 0, maxWidth: '100%' }}>
              <Label color={t.textSecondary} size={11} lineHeight={14} truncate>{status}</Label>
            </div>
          )}
        </div>
      </div>
      {menuAt && <PalMenu at={menuAt} pal={pal} onClose={() => setMenuAt(null)} />}
    </div>
  )
}

/** The prompt a Pal with no model shows: the person picks, nothing is preselected for them. */
export function PalModelCard({ pal, onSaved, side }: { pal: Pal; onSaved?: (label: string) => void; side?: 'top' | 'bottom' }) {
  const t = useTheme()
  const g = useGlass()
  const name = pal.profile.name || 'your Pal'
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  // An agent or account picked before its model is held here until the model is.
  const [draft, setDraft] = useState<PalModel>(pal.profile.capabilities.model)
  const saveModel = async (next: PalModel) => {
    setDraft(next)
    if (saving || !hasExplicitPalModel(next)) return
    setSaving(true); setError('')
    try {
      await updatePal({
        pal_id: pal.id,
        expected_version: pal.version,
        capabilities: { ...pal.profile.capabilities, model: next },
      })
      onSaved?.(palModelLabel(next))
    } catch (err) {
      setError(problemSentence(err, { action: `set ${name}'s model` }))
    } finally {
      setSaving(false)
    }
  }
  return (
    <div
      testId="pal-first-model-guide"
      style={{
        ...settingsCardStyle(t, g),
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        width: '100%',
        maxWidth: 456,
        marginTop: 4,
        marginBottom: 4,
        padding: 18,
        borderRadius: 16,
        overflow: 'hidden',
      }}
    >
      {g.on && <GlassEdge radius={16} color={g.highlight} />}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        <Label color={t.text} size={14} lineHeight={19} weight={600}>{`Choose a model to wake ${name} up`}</Label>
        <Label color={t.textSecondary} size={12.5} lineHeight={18}>
          {`Pick which agent and model ${name} should run on. You can switch anytime in Settings.`}
        </Label>
      </div>
      <PalModelControl
        model={draft}
        onChange={(next) => void saveModel(next)}
        label={saving ? 'Saving model…' : `Choose ${name}'s model`}
        hint="Select an agent and model to start chatting"
        side={side}
        testId="pal-welcome-model-picker"
      />
      {error && <Label color={t.red} size={12} lineHeight={16}>{error}</Label>}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: 2 }}>
        <Label color={t.textTertiary} size={11.5} lineHeight={15}>Pals always run on a model you choose.</Label>
        <Button variant="ghost" size="sm" icon={N.settings} testId="pal-welcome-settings" onClick={() => openPalSettings(pal.id)}>
          Settings
        </Button>
      </div>
    </div>
  )
}

function starterPrompts(pal: Pal): readonly string[] {
  if (pal.built_in) {
    return [
      'What can we tackle today?',
      'Remember how I like to work',
      'Help me plan my next task',
    ]
  }
  return [
    `Introduce yourself, ${pal.profile.name || 'Pal'}`,
    'Help me plan what comes next',
    'Remember my preferences',
  ]
}

function proactiveWelcomeCopy(pal: Pal, modelLabel: string): string {
  const name = pal.profile.name || 'your Pal'
  if (pal.built_in) {
    return `Hey! I'm ${name}, all set on ${modelLabel}. Toss me whatever is on your plate: a bug, a quick question, or something you want me to remember.`
  }
  const intro = pal.profile.description.trim()
  return intro
    ? `Hi, I'm ${name}, ready on ${modelLabel}. ${intro} What should we start with?`
    : `Hi, I'm ${name}, ready to go on ${modelLabel}. What's on your mind today?`
}

/** Centered empty-chat hero: guides first-open model selection, then proactively welcomes the user once a model is picked. */
export function PalEmptyHero({ pal, hasComposer = true }: { pal: Pal; hasComposer?: boolean }) {
  const t = useTheme()
  const g = useGlass()
  const pane = usePaneAccess()
  const dark = t.variant === 'dark'
  const threadId = useApp((s) => s.selectedId)
  const machineId = useApp((s) => s.selectedMachineId)
  const idle = useApp((s) => s.open.thread?.status === 'idle')
  const { ring, status } = useSmartStatus(pal)
  const name = pal.profile.name || 'Untitled Pal'
  const intro = pal.profile.description.trim()
  const modelReady = hasExplicitPalModel(pal.profile.capabilities.model)
  const showHeartbeat = hasComposer && idle && !!threadId && !!heartbeatCard(pal, threadId)
  const [justConfiguredModel, setJustConfiguredModel] = useState<string | null>(null)
  const [sendingStarter, setSendingStarter] = useState<string | null>(null)

  const sendStarter = async (prompt: string) => {
    if (!threadId || sendingStarter) return
    setSendingStarter(prompt)
    try {
      await requireThreadClient(threadId, machineId).call('threads.send', {
        thread_id: threadId,
        message: { parts: [{ type: 'text', text: prompt }] },
      })
    } catch (err) {
      toastProblem(err, { action: `message ${name}` })
    } finally {
      setSendingStarter(null)
    }
  }

  const cardStyle = settingsCardStyle(t, g)
  const providerKind = pal.profile.capabilities.model.provider?.kind

  return (
    <div
      testId="pal-empty-hero"
      style={{
        display: 'flex',
        flexDirection: 'column',
        flexGrow: 1,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 14,
        paddingLeft: 28,
        paddingRight: 28,
        paddingBottom: 92,
      }}
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={`${name} details`}
        testId="pal-empty-avatar"
        onClick={() => {
          focusPane(pane.id)
          toggleDock()
        }}
        onKeyDown={(e) => {
          if (e.key === 'enter' || e.key === 'space') {
            focusPane(pane.id)
            toggleDock()
          }
        }}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
      >
        <PalAvatar pal={pal} size={76} ring={!modelReady ? 'waiting' : justConfiguredModel ? 'working' : ring} />
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, maxWidth: 440 }}>
        <Label color={t.text} size={22} lineHeight={28} weight={600}>
          {modelReady ? name : `Meet ${name}`}
        </Label>
        {status && modelReady && (
          <div testId="pal-activity-status" style={{ display: 'flex' }}>
            <Label color={t.textSecondary} size={12} lineHeight={16}>{status}</Label>
          </div>
        )}
        {intro && (
          <Label color={t.textSecondary} size={13.5} lineHeight={20} style={{ textAlign: 'center', maxWidth: 420 }}>{intro}</Label>
        )}
      </div>

      {!modelReady ? (
        <PalModelCard pal={pal} onSaved={setJustConfiguredModel} />
      ) : (
        <div
          testId="pal-proactive-welcome"
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 12,
            width: '100%',
            maxWidth: 480,
            marginTop: 4,
          }}
        >
          {justConfiguredModel && <><div
            role="button"
            tabIndex={0}
            aria-label={`Running on ${justConfiguredModel}. Change model`}
            onClick={() => openPalSettings(pal.id, 'model')}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id, 'model') }}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              height: 26,
              paddingLeft: 10,
              paddingRight: 11,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: withAlpha(t.link, dark ? 0.3 : 0.25),
              backgroundColor: withAlpha(t.link, dark ? 0.12 : 0.08),
              cursor: 'pointer',
            }}
          >
            {providerKind && <ProviderMark kind={providerKind} size={13} />}
            <Label color={t.text} size={11.5} lineHeight={15} weight={500}>{justConfiguredModel}</Label>
          </div>

          <div
            style={{
              ...cardStyle,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              width: '100%',
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 14,
              paddingBottom: 14,
              borderRadius: 16,
              overflow: 'hidden',
            }}
          >
            {g.on && <GlassEdge radius={16} color={g.highlight} />}
            <Label color={t.text} size={13.5} lineHeight={20}>
              {proactiveWelcomeCopy(pal, justConfiguredModel)}
            </Label>
          </div></>}

          {showHeartbeat && threadId ? (
            <div style={{ width: '100%', maxWidth: 560 }}>
              <HeartbeatCard pal={pal} threadId={threadId} />
            </div>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8 }}>
              {starterPrompts(pal).map((prompt) => {
                const busy = sendingStarter === prompt
                return (
                  <div
                    key={prompt}
                    role="button"
                    tabIndex={0}
                    aria-label={prompt}
                    testId="pal-starter-prompt"
                    onClick={() => void sendStarter(prompt)}
                    onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') void sendStarter(prompt) }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      height: 30,
                      paddingLeft: 12,
                      paddingRight: 12,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: raisedRim(g, ink(t, dark ? 0.11 : 0.1)),
                      backgroundColor: raisedFill(g, ink(t, dark ? 0.04 : 0.03)),
                      cursor: sendingStarter ? 'default' : 'pointer',
                      opacity: sendingStarter && !busy ? 0.5 : 1,
                      hover: { backgroundColor: raisedFill(g, ink(t, dark ? 0.08 : 0.06), true) },
                    }}
                  >
                    <Label color={t.text} size={12} lineHeight={16} weight={500}>{busy ? 'Sending…' : prompt}</Label>
                    <Icon source={N.arrowRight} size={11} color={t.textTertiary} style={{ pointerEvents: 'none' }} />
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

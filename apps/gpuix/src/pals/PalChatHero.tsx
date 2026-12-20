// Floating Pal avatar chip & empty-chat welcome hero (#248 redesign):
// - Active chat: a true floating overlay chip (avatar + name, plus optional quiet status ONLY when something meaningful
//   is happening in the background — hidden when idle) so chat scrolls cleanly underneath without hard cropping.
// - Empty chat / first open: large floating avatar + name + intro. If the Pal has no explicit model yet, greets the user
//   and guides them to select a model first (never falls back to default agent); right after picking a model, shows a
//   proactive welcome message from the Pal and unlocks the chat-only composer.
import { useEffect, useState } from 'react'
import type { Pal, PalModel } from '../../../../packages/koko-client/src/types.ts'
import { muted } from '../nav/overlay.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { useApp } from '../state.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { pickPalActivityPhrase, resolvePalActivityCategory } from './activityPhrases.ts'
import { usePalMark } from './marks.tsx'
import { PalAvatar, palStateColor } from './PalAvatar.tsx'
import { hasExplicitPalModel, PalModelControl, palModelLabel } from './PalModelControl.tsx'
import { openPalSettings, updatePal } from './store.ts'

/** Cycles every few seconds while the Pal is actively working so the gray status stays alive. */
function useActivityTick(active: boolean): number {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setTick((n) => n + 1), 3500)
    return () => clearInterval(timer)
  }, [active])
  return tick
}

/** Smart status: returns `null` when idle so the chip stays calm and quiet; only shows when something is active. */
function useSmartStatus(pal: Pal): { ring: ReturnType<typeof usePalMark> | 'idle'; status: string | null } {
  const mark = usePalMark(pal)
  const working = mark === 'working'
  const tick = useActivityTick(working)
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
  const category = resolvePalActivityCategory({ mark, toolName, compacting })
  if (category === 'idle') {
    return { ring: mark === 'none' ? 'idle' : mark, status: null }
  }
  return { ring: mark === 'none' ? 'idle' : mark, status: pickPalActivityPhrase(category, pal.id, tick) }
}

/** True floating pill overlay pinned at top center of an active Pal chat (avatar + name + optional status in one chip). */
export function PalFloatingHeader({ pal }: { pal: Pal }) {
  const t = useTheme()
  const { ring, status } = useSmartStatus(pal)
  const name = pal.profile.name || 'Untitled Pal'
  const dark = t.variant === 'dark'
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
        aria-label={status ? `${name} · ${status} — open settings` : `${name} settings`}
        testId="pal-floating-avatar"
        onClick={() => openPalSettings(pal.id)}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id) }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 9,
          paddingLeft: 7,
          paddingRight: 14,
          paddingTop: 5,
          paddingBottom: 5,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: ink(t, dark ? 0.12 : 0.1),
          backgroundColor: dark ? 'rgba(26, 26, 26, 0.92)' : 'rgba(255, 255, 255, 0.92)',
          boxShadow: [{ offsetX: 0, offsetY: 8, blurRadius: 24, spreadRadius: 0, color: dark ? 'rgba(0, 0, 0, 0.45)' : 'rgba(0, 0, 0, 0.12)' }],
          cursor: 'pointer',
          pointerEvents: 'auto',
          maxWidth: 420,
        }}
      >
        <PalAvatar pal={pal} size={26} ring={ring} />
        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, gap: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Label color={t.text} size={13} lineHeight={16} weight={600} truncate>{name}</Label>
            <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: palStateColor(t, ring), flexShrink: 0 }} />
          </div>
          {status && (
            <div testId="pal-activity-status" style={{ display: 'flex', minWidth: 0, maxWidth: '100%' }}>
              <Label color={muted(t, 0.78)} size={11} lineHeight={14} truncate>{status}</Label>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** Centered empty-chat hero: guides first-open model selection, then proactively welcomes the user once a model is picked. */
export function PalEmptyHero({ pal }: { pal: Pal }) {
  const t = useTheme()
  const { ring, status } = useSmartStatus(pal)
  const name = pal.profile.name || 'Untitled Pal'
  const intro = pal.profile.description.trim()
  const modelReady = hasExplicitPalModel(pal.profile.capabilities.model)
  const [justConfiguredModel, setJustConfiguredModel] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const saveModel = async (next: PalModel) => {
    if (saving || !hasExplicitPalModel(next)) return
    setSaving(true); setError('')
    try {
      await updatePal({
        pal_id: pal.id,
        expected_version: pal.version,
        capabilities: { ...pal.profile.capabilities, model: next },
      })
      setJustConfiguredModel(palModelLabel(next))
    } catch (err) {
      setError(problemSentence(err, { action: `set ${name}'s model` }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      testId="pal-empty-hero"
      style={{
        display: 'flex',
        flexDirection: 'column',
        flexGrow: 1,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 12,
        paddingLeft: 24,
        paddingRight: 24,
        paddingBottom: 88,
      }}
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={`${name} settings`}
        testId="pal-empty-avatar"
        onClick={() => openPalSettings(pal.id)}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id) }}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
      >
        <PalAvatar pal={pal} size={64} ring={modelReady ? ring : 'waiting'} />
      </div>
      <Label color={t.text} size={21} lineHeight={26} weight={600}>
        {modelReady ? name : `Welcome — meet ${name}`}
      </Label>
      {status && modelReady && (
        <div testId="pal-activity-status" style={{ display: 'flex' }}>
          <Label color={muted(t, 0.75)} size={12} lineHeight={16}>{status}</Label>
        </div>
      )}
      {intro && (
        <Label color={muted(t, 0.85)} size={13} lineHeight={19} style={{ textAlign: 'center', maxWidth: 420 }}>{intro}</Label>
      )}

      {!modelReady ? (
        <div
          testId="pal-first-model-guide"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            width: '100%',
            maxWidth: 420,
            marginTop: 6,
            padding: 16,
            borderRadius: 14,
            borderWidth: 1,
            borderColor: ink(t, 0.1),
            backgroundColor: t.variant === 'dark' ? '#1a1a1a' : ink(t, 0.03),
          }}
        >
          <Label color={t.text} size={13.5} lineHeight={18} weight={600}>Pick a model to wake {name} up</Label>
          <Label color={muted(t, 0.78)} size={12} lineHeight={17}>
            Pals never use a default agent. Choose the agent and model {name} should run on, and {name} will say hello right away.
          </Label>
          <PalModelControl
            model={pal.profile.capabilities.model}
            onChange={(next) => void saveModel(next)}
            label={saving ? 'Saving…' : 'Agent & model'}
            testId="pal-welcome-model-picker"
          />
          {error && <Label color={t.red} size={12}>{error}</Label>}
        </div>
      ) : justConfiguredModel ? (
        <div
          testId="pal-proactive-welcome"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            width: '100%',
            maxWidth: 460,
            marginTop: 8,
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 12,
            paddingBottom: 12,
            borderRadius: 14,
            borderWidth: 1,
            borderColor: ink(t, 0.1),
            backgroundColor: t.variant === 'dark' ? '#1a1a1a' : ink(t, 0.03),
          }}
        >
          <Label color={t.text} size={13} lineHeight={19}>
            {`Hey! I'm ${name} — all set on ${justConfiguredModel}. What's on your plate today?`}
          </Label>
          <Label color={muted(t, 0.65)} size={11} lineHeight={14}>Send a message below to get started.</Label>
        </div>
      ) : null}
    </div>
  )
}

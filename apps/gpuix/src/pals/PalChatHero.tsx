// Floating Pal avatar header & empty-chat hero (#248 redesign):
// - Empty chat: large centered avatar (with state ring) above name, quiet gray activity/model text, and one-line intro.
// - Active chat: compact floating avatar pinned at top center (does not scroll away) with quiet gray live activity text.
// Clicking the avatar opens the Pal's settings. Zero pills in chat.
import { useEffect, useState } from 'react'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { PROVIDER_LABEL } from '@/lib/format'
import { muted } from '../nav/overlay.tsx'
import { agentLabel } from '../schedules/templates.ts'
import { useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { pickPalActivityPhrase, resolvePalActivityCategory } from './activityPhrases.ts'
import { usePalMark } from './marks.tsx'
import { PalAvatar } from './PalAvatar.tsx'
import { openPalSettings } from './store.ts'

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

function useQuietStatusText(pal: Pal): { ring: ReturnType<typeof usePalMark> | 'idle'; text: string } {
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
  const modelProvider = pal.profile.capabilities.model.provider?.kind
  const modelLabel = pal.profile.capabilities.model.model || (modelProvider ? agentLabel(modelProvider, PROVIDER_LABEL[modelProvider], modelProvider) : null)

  if (mark === 'error' && pal.attention?.message) {
    return { ring: mark, text: pal.attention.message }
  }
  if (mark === 'paused') {
    return { ring: mark, text: 'Paused · open settings to resume' }
  }
  const category = resolvePalActivityCategory({
    mark,
    toolName,
    compacting,
  })
  const phrase = pickPalActivityPhrase(category, pal.id, tick)
  const text = category === 'idle' && modelLabel ? `${modelLabel} · ${phrase}` : phrase
  return { ring: mark === 'none' ? 'idle' : mark, text }
}

/** Compact floating avatar + name + quiet gray status pinned at top center of an active Pal chat. */
export function PalFloatingHeader({ pal }: { pal: Pal }) {
  const t = useTheme()
  const { ring, text } = useQuietStatusText(pal)
  const name = pal.profile.name || 'Untitled Pal'
  return (
    <div
      testId="pal-floating-header"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 4,
        paddingTop: 10,
        paddingBottom: 8,
        paddingLeft: 20,
        paddingRight: 20,
        flexShrink: 0,
        backgroundColor: t.surface,
      }}
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={`${name} settings`}
        testId="pal-floating-avatar"
        onClick={() => openPalSettings(pal.id)}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id) }}
        style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, cursor: 'pointer' }}
      >
        <PalAvatar pal={pal} size={32} ring={ring} />
        <Label color={t.text} size={13} lineHeight={16} weight={600} truncate>{name}</Label>
      </div>
      <div testId="pal-activity-status" style={{ display: 'flex', minWidth: 0, maxWidth: '100%' }}>
        <Label color={muted(t, 0.7)} size={11.5} lineHeight={15} truncate>{text}</Label>
      </div>
    </div>
  )
}

/** Centered empty-chat hero for a Pal: large floating avatar, name, quiet status text, and one-line self-introduction. */
export function PalEmptyHero({ pal }: { pal: Pal }) {
  const t = useTheme()
  const { ring, text } = useQuietStatusText(pal)
  const name = pal.profile.name || 'Untitled Pal'
  const intro = pal.profile.description.trim()
  return (
    <div
      testId="pal-empty-hero"
      style={{
        display: 'flex',
        flexDirection: 'column',
        flexGrow: 1,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        paddingLeft: 24,
        paddingRight: 24,
        paddingBottom: 72,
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
        <PalAvatar pal={pal} size={62} ring={ring} />
      </div>
      <Label color={t.text} size={20} lineHeight={26} weight={600}>{name}</Label>
      <div testId="pal-activity-status" style={{ display: 'flex', minWidth: 0, maxWidth: '100%' }}>
        <Label color={muted(t, 0.72)} size={12} lineHeight={16}>{text}</Label>
      </div>
      {intro && (
        <Label color={muted(t, 0.85)} size={13} lineHeight={19} style={{ textAlign: 'center', maxWidth: 420 }}>{intro}</Label>
      )}
    </div>
  )
}

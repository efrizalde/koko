// The one-time What's new dialog after an update, and the release history
// in Settings › About. Both read the bundled notes (`releaseHistory.ts`);
// the once-per-version decision is `whatsNew.ts`. The dialog shares the
// update-details anatomy (artwork, eyebrow, scrolling notes, one primary
// action) so the pre-update and post-update surfaces read as one story.
import { useEffect, useState } from 'react'
import { useWindowSize } from '@gpuix/react'
import { ArrowUpRight01Icon } from '@hugeicons/core-free-icons'
import { glyph, Icon } from '../icons.tsx'
import { Dialog, muted } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { Chevron } from '../motion/Chevron.tsx'
import { Button } from '../kit/Button.tsx'
import { Label, useTheme } from '../ui.tsx'
import { openUrl } from '../pulls/PrStates.tsx'
import { useOnboardingGate } from '../onboarding/Welcome.tsx'
import { openSettings } from '../settings/SettingsScreen.tsx'
import { Section } from '../settings/controls.tsx'
import { ArtworkClose, ReleaseArtwork } from './UpdateSurface.tsx'
import { dismissWhatsNew, maybeShowWhatsNew, useWhatsNew } from './whatsNew.ts'
import { formatReleaseDate, RELEASE_HISTORY, type ReleaseEntry } from './releaseHistory.ts'
import { useAppUpdate } from './update.ts'

const ICON = { arrowUpRight: glyph(ArrowUpRight01Icon) }

/** Eyebrow copy: `What's new · v0.1.12 · Dec 20, 2026` (date omitted when the entry has none). */
export const whatsNewEyebrow = (entry: ReleaseEntry) =>
  `What’s new · v${entry.version}${entry.date ? ` · ${formatReleaseDate(entry.date)}` : ''}`

function ReleaseLinks({ entry, testIdPrefix }: { entry: ReleaseEntry; testIdPrefix: string }) {
  const t = useTheme()
  if (!entry.links.length) return null
  return <div style={{ display: 'flex', flexDirection: 'column', marginTop: 4 }}>
    {entry.links.map((link, i) => <div key={link.url} testId={`${testIdPrefix}-link-${i}`} role="button" aria-label={link.label} tabIndex={0}
      onClick={() => openUrl(link.url)}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openUrl(link.url) }}
      style={{ display: 'flex', alignItems: 'center', gap: 6, paddingTop: 5, paddingBottom: 5, borderRadius: 6, cursor: 'pointer', hover: { backgroundColor: t.hover }, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: 0 } }}>
      <Label color={t.text} size={13} lineHeight={19} style={{ flexGrow: 1, minWidth: 0, pointerEvents: 'none' }}>{link.label}</Label>
      <Icon source={ICON.arrowUpRight} size={13} color={t.textTertiary} style={{ pointerEvents: 'none', flexShrink: 0 }} />
    </div>)}
  </div>
}

function ReleaseNotes({ entry, testIdPrefix }: { entry: ReleaseEntry; testIdPrefix: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
    {entry.summary.split('\n\n').map((paragraph, i) =>
      <Label key={i} color={t.text} size={14} lineHeight={22} style={{ userSelect: 'text' }}>{paragraph}</Label>)}
    <ReleaseLinks entry={entry} testIdPrefix={testIdPrefix} />
  </div>
}

function WhatsNewDialog({ entry }: { entry: ReleaseEntry }) {
  const t = useTheme()
  const size = useWindowSize({ intervalMs: 250 })
  const history = () => {
    dismissWhatsNew()
    openSettings({ tab: 'about', section: 'release-history' })
  }
  return <Dialog onClose={dismissWhatsNew} width={576} radius={24} testId="whats-new">
    <div style={{ display: 'flex', flexDirection: 'column', position: 'relative', maxHeight: size.height - 32, minHeight: 0 }}>
      <ReleaseArtwork />
      <ArtworkClose testId="whats-new-close" label="Close what’s new" onClick={dismissWhatsNew} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 24, paddingRight: 24, paddingTop: 20, paddingBottom: 12, flexShrink: 0 }}>
        <Label color={muted(t, 1)} size={12} weight={500}>{whatsNewEyebrow(entry)}</Label>
        <Label color={t.text} size={20} lineHeight={26} weight={500}>{`Koko ${entry.version} is here`}</Label>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 24, paddingRight: 24, paddingBottom: 16, minHeight: 0, flexShrink: 1, overflowY: 'scroll' }}>
        <ReleaseNotes entry={entry} testIdPrefix="whats-new" />
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, paddingLeft: 24, paddingRight: 24, paddingTop: 8, paddingBottom: 20, flexShrink: 0 }}>
        <Button size="lg" variant="ghost" testId="whats-new-history" onClick={history} style={{ marginLeft: -12 }}>Release history</Button>
        <Button size="lg" variant="primary" testId="whats-new-done" onClick={dismissWhatsNew}>Done</Button>
      </div>
    </div>
  </Dialog>
}

/**
 * Mounted app-wide beside the update surface. The launch decision runs once
 * the shell is up, never over onboarding, and a beat after mount so the
 * workspace paints first; the dialog itself is the shared `Dialog`, so
 * Escape, outside press, focus return, and reduced motion behave like every
 * other dialog.
 */
export function WhatsNewSurface() {
  const entry = useWhatsNew()
  const onboarding = useOnboardingGate()
  useEffect(() => {
    if (onboarding) return
    const timer = setTimeout(() => maybeShowWhatsNew(), 1200)
    return () => clearTimeout(timer)
  }, [onboarding])
  if (!entry || onboarding) return null
  return <WhatsNewDialog entry={entry} />
}

/** Settings › About: every bundled release, newest first, notes on demand. Works offline. */
export function ReleaseHistorySection() {
  const t = useTheme()
  const appVersion = useAppUpdate(s => s.appVersion)
  const current = appVersion?.replace(/^v/, '')
  const [open, setOpen] = useState<string | null>(null)
  const [touched, setTouched] = useState(false)
  // The running version starts expanded; once the person opens or closes
  // anything, their choice stands.
  const expanded = (entry: ReleaseEntry) => touched ? open === entry.version : entry.version === current
  const toggle = (entry: ReleaseEntry) => {
    setTouched(true)
    setOpen(expanded(entry) ? null : entry.version)
  }
  return <Section id="release-history" title="Release history">
    {RELEASE_HISTORY.map((entry) => {
      const isOpen = expanded(entry)
      const isCurrent = entry.version === current
      return <div key={entry.version} testId={`release-history-${entry.version}`} style={{ display: 'flex', flexDirection: 'column' }}>
        <div role="button" aria-expanded={isOpen} aria-label={`Koko ${entry.version}${entry.date ? `, ${formatReleaseDate(entry.date)}` : ''}`} tabIndex={0}
          onClick={() => toggle(entry)}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggle(entry) }}
          style={{ display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14, cursor: 'pointer', hover: { backgroundColor: t.hover }, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring'), outlineOffset: -2 } }}>
          <Label color={t.text} size={14} lineHeight={21} weight={500} style={{ pointerEvents: 'none' }}>{`Koko ${entry.version}`}</Label>
          {isCurrent && <Label color={muted(t, 1)} size={12} weight={500} style={{ pointerEvents: 'none' }}>Current</Label>}
          <div style={{ flexGrow: 1 }} />
          {entry.date && <Label color={t.textSecondary} size={13} lineHeight={19} style={{ pointerEvents: 'none' }}>{formatReleaseDate(entry.date)}</Label>}
          <Chevron open={isOpen} source={N.chevronDown} turn={180} duration={0.25} size={14} color={t.textSecondary} />
        </div>
        {isOpen && <div style={{ paddingLeft: 18, paddingRight: 18, paddingBottom: 18 }}>
          <ReleaseNotes entry={entry} testIdPrefix={`release-history-${entry.version}`} />
        </div>}
      </div>
    })}
  </Section>
}

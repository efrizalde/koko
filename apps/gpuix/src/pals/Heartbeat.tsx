import { makeQuote } from '../composer/quotes.ts'
import { toastProblem } from '../problems/toast.ts'
import { insertQuoteIntoComposer, sendToThread } from '../composer/store.ts'
import { useState } from 'react'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { exploreHeartbeat, lessOften, heartbeatBudget, heartbeatCard, heartbeatConfig, heartbeatConsent, heartbeatHour, heartbeatPresets } from '../../../../packages/koko-client/src/palHeartbeat.ts'
import { Icon } from '../icons.tsx'
import { palHeartbeatMark } from '../icons/meanings.ts'
import { Label, proseDirectionStyle, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Select } from '../kit/Select.tsx'
import { Switch } from '../kit/Switch.tsx'
import { TextField } from '../kit/Field.tsx'
import { EXIT, Presence } from '../motion/Presence.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, muted, Tip } from '../nav/overlay.tsx'
import { toast } from '../shell/toasts.tsx'
import { eventHint } from '../transcript/eventLines.ts'
import { muted as transcriptMuted, TEXT } from '../transcript/kit.tsx'
import { useFresh } from '../transcript/motion.tsx'
import { useWaveArrival, WAVE_LABEL_HEIGHT, waveColor, WavyLine } from '../transcript/WavyLine.tsx'
import { changeHeartbeat, openPalSettings } from './store.ts'

const row = { display: 'flex', alignItems: 'center', gap: 8 } as const
const HOURS = Array.from({ length: 24 }, (_, hour) => ({ value: String(hour), label: heartbeatHour(hour) }))
const presetLabel = (minutes: number) => minutes >= 60 ? `${minutes / 60}h` : `${minutes}m`

export function formatHeartbeatInterval(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}h`
  if (minutes > 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
  return `${minutes}m`
}

export function HeartbeatCard({ pal, threadId }: { pal: Pal; threadId: string }) {
  const t = useTheme()
  const [busy, setBusy] = useState<'explore' | 'later' | 'dismiss' | 'less' | null>(null)
  const m = heartbeatCard(pal, threadId)
  const fresh = useFresh(m?.at)
  const arrival = useWaveArrival(fresh)
  const config = heartbeatConfig(pal)
  const canLessOften = config.interval_minutes < 1440
  const nextInterval = lessOften(pal)
  const reason = m?.reason.trim() ?? ''
  const hint = m ? eventHint(m.at, pal.profile.name) : undefined

  const handleReply = () => {
    if (!m) return
    const quote = makeQuote(m.id, m.text, threadId, 0)
    if (quote) insertQuoteIntoComposer('thread:' + threadId, quote)
  }

  const handleExplore = async () => {
    if (!m || busy !== null) return
    setBusy('explore')
    try {
      await sendToThread(threadId, { parts: [{ type: 'text', text: exploreHeartbeat(m.text) }] }, 'send')
      await changeHeartbeat(pal, { action: 'dismiss', id: m.id })
    } catch (error) {
      toastProblem(error, { action: 'explore this idea' })
    } finally {
      setBusy(null)
    }
  }

  const handleLater = async () => {
    if (!m || busy !== null) return
    setBusy('later')
    try {
      await changeHeartbeat(pal, { action: 'later', id: m.id })
    } finally {
      setBusy(null)
    }
  }

  const handleDismiss = async () => {
    if (!m || busy !== null) return
    setBusy('dismiss')
    try {
      await changeHeartbeat(pal, { action: 'dismiss', id: m.id })
    } finally {
      setBusy(null)
    }
  }

  const handleLessOften = async () => {
    if (!m || busy !== null) return
    setBusy('less')
    try {
      if (await changeHeartbeat(pal, nextInterval)) {
        toast(`${pal.profile.name} will check every ${formatHeartbeatInterval(nextInterval.interval_minutes)}`)
      }
    } finally {
      setBusy(null)
    }
  }

  const labelContent = (
    <div
      paintTransform={arrival?.label}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        height: WAVE_LABEL_HEIGHT,
        paddingLeft: 8,
        paddingRight: 8,
        flexShrink: 1,
        minWidth: 0,
      }}
    >
      <Icon source={palHeartbeatMark} size={12} color={waveColor(t, 'mark')} style={{ flexShrink: 0, pointerEvents: 'none' }} />
      <Label color={transcriptMuted(t)} size={12} lineHeight={16} weight={500} style={{ flexShrink: 0, pointerEvents: 'none' }}>
        {reason ? 'Heartbeat' : `${pal.profile.name} · Heartbeat`}
      </Label>
      {reason && (
        <>
          <Label color={transcriptMuted(t, 0.45)} size={12} lineHeight={16} style={{ flexShrink: 0, pointerEvents: 'none' }}>·</Label>
          <div testId="pal-heartbeat-reason" style={{ display: 'flex', minWidth: 0, flexShrink: 1, pointerEvents: 'none' }}>
            <Label color={transcriptMuted(t, 0.65)} size={12} lineHeight={16} truncate style={{ pointerEvents: 'none' }}>
              {reason}
            </Label>
          </div>
        </>
      )}
    </div>
  )

  return (
    <Presence show={!!m} exit={EXIT.row} style={{ width: '100%' }}>
      {m && (
        <div
          testId="pal-heartbeat-message"
          role="region"
          aria-label={`${pal.profile.name} heartbeat suggestion`}
          style={{
            display: 'flex',
            flexDirection: 'column',
            width: '100%',
            minWidth: 0,
            paddingTop: 20,
            paddingBottom: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingBottom: 12, minWidth: 0 }}>
            <WavyLine side="left" transform={arrival?.left} />
            {hint ? (
              <Tip label={hint} side="top" rootStyle={{ flexShrink: 1, minWidth: 0 }}>
                {labelContent}
              </Tip>
            ) : (
              labelContent
            )}
            <WavyLine side="right" transform={arrival?.right} />
          </div>
          <text
            style={{
              color: t.text,
              fontSize: TEXT.size,
              lineHeight: TEXT.lineHeight,
              fontFamily: '.SystemUIFont',
              userSelect: 'text',
              minWidth: 0,
              ...proseDirectionStyle(m.text),
            }}
          >
            {m.text}
          </text>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 10, minWidth: 0 }}>
            <Button size="sm" variant="primary" testId="pal-heartbeat-reply" disabled={busy !== null} onClick={handleReply}>
              Reply
            </Button>
            <Button
              size="sm"
              variant="secondary"
              testId="pal-heartbeat-explore"
              busy={busy === 'explore'}
              disabled={busy !== null && busy !== 'explore'}
              onClick={() => void handleExplore()}
            >
              Explore this
            </Button>
            <div style={{ flexGrow: 1 }} />
            <Button
              size="sm"
              variant="ghost"
              testId="pal-heartbeat-later"
              label="Remind me later"
              busy={busy === 'later'}
              disabled={busy !== null && busy !== 'later'}
              onClick={() => void handleLater()}
            >
              Later
            </Button>
            <Menu
              side="top"
              align="end"
              sideOffset={6}
              minWidth={210}
              testId="pal-heartbeat-more-menu"
              trigger={() => (
                <IconButton
                  icon={N.ellipsis}
                  label="More heartbeat options"
                  size="sm"
                  glyph={14}
                  tabIndex={-1}
                  disabled={busy !== null}
                  testId="pal-heartbeat-more"
                />
              )}
            >
              {canLessOften && (
                <MenuItem
                  id="less-often"
                  testId="pal-heartbeat-less-often"
                  icon={N.clock}
                  label="Check less often"
                  detail={`Every ${formatHeartbeatInterval(nextInterval.interval_minutes)}`}
                  disabled={busy !== null}
                  onSelect={() => void handleLessOften()}
                />
              )}
              <MenuItem
                id="settings"
                testId="pal-heartbeat-settings"
                icon={N.settings}
                label="Heartbeat settings…"
                onSelect={() => openPalSettings(pal.id, 'heartbeat')}
              />
            </Menu>
            <Tip label="Dismiss" side="top">
              <IconButton
                icon={N.x}
                label="Dismiss"
                size="sm"
                glyph={14}
                disabled={busy !== null}
                testId="pal-heartbeat-dismiss"
                onClick={() => void handleDismiss()}
              />
            </Tip>
          </div>
        </div>
      )}
    </Presence>
  )
}

export function HeartbeatSettings({ pal }: { pal: Pal }) {
  const t = useTheme()
  const h = pal.heartbeat
  const config = heartbeatConfig(pal)
  const [text, setText] = useState('')
  const [interval, setIntervalText] = useState('')
  const [customOpen, setCustomOpen] = useState(false)
  const update = (patch: Partial<typeof config>) => void changeHeartbeat(pal, { ...config, ...patch })
  const dim = muted(t, 0.78)
  const minutes = Number(interval)
  const custom = customOpen || !heartbeatPresets.some(p => p.minutes === config.interval_minutes)
  return <>
    <div style={row}>
      <Label size={14} weight={500} color={t.text}>{`Let ${pal.profile.name} start conversations`}</Label>
      <div style={{ flexGrow: 1 }} />
      <Switch testId="heartbeat-enable" aria-label="Enable heartbeat" checked={config.enabled} onCheckedChange={enabled => update({ enabled })} />
    </div>
    <Label size={13} lineHeight={18} color={dim}>{heartbeatConsent}</Label>
    {h?.enabled && <>
      <div style={{ ...row, flexWrap: 'wrap' }}>
        <Label size={13} weight={500} color={t.text}>Check interval</Label>
        <div style={{ flexGrow: 1 }} />
        <Segmented
          aria-label="Check interval"
          testId="heartbeat-interval"
          value={custom ? 'custom' : String(config.interval_minutes)}
          options={[...heartbeatPresets.map(p => ({ value: String(p.minutes), label: p.name, count: presetLabel(p.minutes) })), { value: 'custom', label: 'Custom' }]}
          onChange={value => {
            if (value === 'custom') setCustomOpen(true)
            else { setCustomOpen(false); update({ interval_minutes: Number(value) }) }
          }}
        />
      </div>
      {custom && <div style={row}>
        <div style={{ flexGrow: 1 }}><TextField label="Custom minutes" placeholder="15 to 1440 minutes" value={interval} onChange={setIntervalText} /></div>
        <Button size="sm" variant="secondary" disabled={!Number.isInteger(minutes) || minutes < 15 || minutes > 1440} onClick={() => update({ interval_minutes: minutes })}>Set interval</Button>
      </div>}
      <div style={{ ...row, flexWrap: 'wrap' }}>
        <Label size={13} weight={500} color={t.text}>Quiet hours</Label>
        <div style={{ flexGrow: 1 }} />
        <Select size="sm" width={92} label="Quiet from" testId="heartbeat-quiet-from" value={String(config.quiet_start)} options={HOURS} onValueChange={value => update({ quiet_start: Number(value) })} />
        <Label size={13} color={dim}>to</Label>
        <Select size="sm" width={92} label="Quiet until" testId="heartbeat-quiet-until" value={String(config.quiet_end)} options={HOURS} onValueChange={value => update({ quiet_end: Number(value) })} />
      </div>
      <Label size={12} color={dim}>Equal hours turn quiet time off.</Label>
    </>}
    {h && (h.enabled || h.intentions.length > 0) && <>
      <Label size={13} weight={500} color={t.text}>Ideas to revisit</Label>
      {h.intentions.map(i => <div key={i.id} style={row}>
        <div style={{ flexGrow: 1, minWidth: 0 }}><Label size={13} color={t.text}>{i.text}</Label></div>
        <Button size="sm" variant="secondary" onClick={() => void changeHeartbeat(pal, { action: 'forget', id: i.id })}>Forget</Button>
      </div>)}
    </>}
    {h?.enabled && <>
      <div style={row}>
        <div style={{ flexGrow: 1 }}><TextField label="New idea" placeholder="Something to think about" value={text} onChange={setText} /></div>
        <Button size="sm" variant="secondary" disabled={!text.trim() || text.length > 240} onClick={() => void changeHeartbeat(pal, { action: 'remember', text }).then(ok => { if (ok) setText('') })}>Save idea</Button>
      </div>
      <div style={row}>
        <Label size={13} weight={500} color={t.text}>{h.preview}</Label>
        <div style={{ flexGrow: 1 }} />
        <Button size="sm" variant="secondary" disabled={pal.status !== 'active' || !!h.message} onClick={() => void changeHeartbeat(pal, { action: 'run' })}>Check now</Button>
      </div>
      <Label size={13} lineHeight={18} color={dim}>{`${h.month_tokens.toLocaleString()} tokens this month. ${heartbeatBudget}`}</Label>
      {h.history.map(r => <Label key={r.at} size={12} color={dim}>{`${new Date(r.at).toLocaleString()} · ${r.outcome} · ${r.tokens} tokens`}</Label>)}
    </>}
  </>
}

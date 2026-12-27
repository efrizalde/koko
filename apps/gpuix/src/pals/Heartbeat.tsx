import { makeQuote } from '../composer/quotes.ts'
import { toastProblem } from '../problems/toast.ts'
import { insertQuoteIntoComposer, sendToThread } from '../composer/store.ts'
import { useState } from 'react'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { exploreHeartbeat, lessOften, heartbeatBudget, heartbeatCard, heartbeatConfig, heartbeatConsent, heartbeatHour, heartbeatPresets } from '../../../../packages/koko-client/src/palHeartbeat.ts'
import { Label, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Select } from '../kit/Select.tsx'
import { Switch } from '../kit/Switch.tsx'
import { TextField } from '../kit/Field.tsx'
import { muted } from '../nav/overlay.tsx'
import { changeHeartbeat } from './store.ts'

const row = { display: 'flex', alignItems: 'center', gap: 8 } as const
const HOURS = Array.from({ length: 24 }, (_, hour) => ({ value: String(hour), label: heartbeatHour(hour) }))
const presetLabel = (minutes: number) => minutes >= 60 ? `${minutes / 60}h` : `${minutes}m`
export function HeartbeatCard({ pal, threadId }: { pal: Pal; threadId: string }) {
  const t = useTheme()
  const [why, setWhy] = useState(false)
  const [sending, setSending] = useState(false)
  const m = heartbeatCard(pal, threadId)
  if (!m) return null
  return <div testId="pal-heartbeat-message" style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 12, width: '100%' }}>
    <Label size={12} color={t.link}>{`${pal.profile.name} · Heartbeat`}</Label>
    <Label size={14} lineHeight={20} color={t.text}>{m.text}</Label>
    {why && <Label size={12} color={muted(t, 0.8)}>{m.reason}</Label>}
    <div style={{ ...row, flexWrap: 'wrap' }}>
      <Button size="sm" variant="primary" onClick={() => {
        const quote = makeQuote(m.id, m.text, threadId, 0)
        if (quote) insertQuoteIntoComposer('thread:' + threadId, quote)
      }}>Reply</Button>
      <Button size="sm" variant="secondary" disabled={sending} onClick={async () => {
        setSending(true)
        try {
          await sendToThread(threadId, { parts: [{ type: 'text', text: exploreHeartbeat(m.text) }] }, 'send')
          await changeHeartbeat(pal, { action: 'dismiss', id: m.id })
        } catch (error) {
          toastProblem(error, { action: 'explore this idea' })
        } finally {
          setSending(false)
        }
      }}>Explore this</Button>
      <Button size="sm" variant="ghost" onClick={() => setWhy(!why)}>Why this?</Button>
      <Button size="sm" variant="ghost" onClick={() => void changeHeartbeat(pal, { action: 'later', id: m.id })}>Later</Button>
      <Button size="sm" variant="ghost" onClick={() => void changeHeartbeat(pal, { action: 'dismiss', id: m.id })}>Dismiss</Button>
      {heartbeatConfig(pal).interval_minutes < 1440 &&
        <Button size="sm" variant="ghost" onClick={() => void changeHeartbeat(pal, lessOften(pal))}>Less often</Button>}
    </div>
  </div>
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

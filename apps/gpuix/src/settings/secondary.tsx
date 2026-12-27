import { Icon } from '../icons.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { N } from '../nav/glyphs.ts'
import { setNav } from '../nav/store.ts'
import { chooseTab, setDock } from '../dock/store.ts'
import { useEffect, useState } from 'react'
import { notifications, type NotificationStatus } from '../native/notifications.ts'
import type { BackgroundSettings, KeepAwakeStatus, ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { getClient, useApp } from '../state.ts'
import { useNav } from '../nav/store.ts'
import { Label, useTheme } from '../ui.tsx'
import { SwapOnChange } from '../motion/kit.tsx'
import { CountPop } from '../tasks/CountPop.tsx'
import { PageBlock, Row, Section, Select } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { NumberField } from '../kit/NumberField.tsx'
import { TextField } from '../kit/Field.tsx'
import { Switch } from '../kit/Switch.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'
import { useResource } from './resource.ts'
import { SkeletonBar } from './skeletons.tsx'
import { backgroundActivitySpoken } from './backgroundActivitySpoken.ts'

function Pages({ page, count, onChange }: { page: number; count: number; onChange: (page: number) => void }) {
  return count > 8 ? <Row title={`Page ${page + 1} of ${Math.ceil(count / 8)}`}><Button disabled={page === 0} onClick={() => onChange(page - 1)}>Previous</Button><Button disabled={(page + 1) * 8 >= count} onClick={() => onChange(page + 1)}>Next</Button></Row> : null
}

const FIELDS: { key: keyof Omit<BackgroundSettings, 'save_power_on_battery' | 'keep_awake_while_working' | 'prewarm_first_turn'>; title: string; description: string; unit: string; step: number }[] = [
  { key: 'session_idle_minutes', title: 'Release idle agents after', description: "Closes a quiet thread's agent. The next message starts it again.", unit: 'min', step: 5 },
  { key: 'max_idle_sessions', title: 'Keep idle agents warm', description: 'Past this many, the least recently used one is released first.', unit: 'agents', step: 1 },
  { key: 'terminal_idle_minutes', title: 'Close unattended shells after', description: 'Only shells with no tab open and nothing running.', unit: 'min', step: 5 },
  { key: 'daemon_idle_exit_minutes', title: 'Exit the daemon after', description: 'Once nothing needs it. Keep this off if you use the CLI or remote access.', unit: 'min', step: 5 },
]

/** The keep-awake row's description, with the hold's current state when there is one to report. */
export function keepAwakeDescription(status: KeepAwakeStatus | undefined): string {
  const base = 'Stops this computer sleeping while agents run. Uses more battery; sleep you ask for still works.'
  if (status === 'held') return `${base} Holding it awake now.`
  if (status === 'unsupported') return `${base} Not available on this computer.`
  return base
}

export function Background() {
  const t = useTheme()
  const { settings } = useSettings()
  const activity = useResource('daemon.activity', {})
  if (!settings) return null
  const update = (patch: Partial<BackgroundSettings>) => void updateSettings({ background: { ...latestSettings()!.background, ...patch } })
  const activityError = activity.error ? problemSentence(activity.error, { action: 'read what is running' }) : null
  return <><div testId="background-activity-announcer" role="status" aria-live="polite" aria-label={backgroundActivitySpoken({ counts: activity.data ? { liveSessions: activity.data.live_sessions, idleSessions: activity.data.idle_sessions, terminals: activity.data.terminals, connections: activity.data.connections } : null, keepAwake: activity.data?.keep_awake, error: activityError })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} /><Section id="background" title="Background"><div style={{ display: 'flex', flexDirection:'column', paddingLeft:12, paddingRight:12, paddingTop:16, paddingBottom:16, gap: 12 }}><Label color={t.text} size={14} lineHeight={21} weight={500}>Right now</Label><div style={{display:'flex'}}>{[
    ['Agents running', activity.data?.live_sessions], ['Idle, kept warm', activity.data?.idle_sessions], ['Shells open', activity.data?.terminals], ['Clients connected', activity.data?.connections],
  ].map(([label, count], index) => <div key={label} style={{ display: 'flex', flexDirection: 'column', gap: 4, flexGrow: 1, flexBasis:0, paddingLeft:index?16:0,borderLeftWidth:index?1:0,borderColor:t.border }}>{count === undefined && activity.loading ? <div style={{ display: 'flex', alignItems: 'center', height: 24 }}><SkeletonBar width={36} height={22} radius={6} /></div> : <CountPop value={count === undefined ? '-' : String(count)} color={t.text} size={20} lineHeight={24} weight={600} />}<Label color={t.textSecondary} size={13} lineHeight={19.5}>{label}</Label></div>)}</div><SwapOnChange active={activity.error ? 'error' : 'note'} style={{ justifyContent: 'flex-start' }}><Label color={t.textSecondary} size={14} lineHeight={21.7}>{activityError ?? 'Running and approval-bound threads are never released.'}</Label></SwapOnChange></div>{FIELDS.map((field) => <Row key={field.key} title={field.title} description={field.description}><NumberField label={field.title} value={settings.background[field.key]} unit={field.unit} step={field.step} onCommit={(value) => update({ [field.key]: value })} /></Row>)}<Row searchId="prewarm-new-chats" title="Prewarm new chats" description="Starts a new local chat's agent while you write its first message, so sending is faster. Counts against the warm limit above and is released if you abandon the draft."><Switch aria-label="Prewarm new chats" checked={settings.background.prewarm_first_turn} onCheckedChange={(prewarm_first_turn) => update({ prewarm_first_turn })} /></Row><Row title="Save power on battery" description="Releases idle agents after a minute and holds harness updates until you plug in."><Switch aria-label="Save power on battery" checked={settings.background.save_power_on_battery} onCheckedChange={(save_power_on_battery) => update({ save_power_on_battery })} /></Row><Row title="Keep awake while working" description={keepAwakeDescription(activity.data?.keep_awake)}><Switch testId="keep-awake-switch" aria-label="Keep awake while working" checked={settings.background.keep_awake_while_working} onCheckedChange={(keep_awake_while_working) => { update({ keep_awake_while_working }); setTimeout(() => activity.refresh(), 600) }} /></Row></Section></>
}

export { Accounts } from './Accounts.tsx'

export { Integrations } from './Integrations.tsx'
export { ComputerUse as Computer } from './Computer.tsx'

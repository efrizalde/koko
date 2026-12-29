// Settings › Agent providers: "More agents" and "Agents you can add" (#297 item 7; the agents speak the Agent Client
// Protocol, a word the page doesn't use). Each added agent is one row: its name, where it stands in a few words, and at most one
// fix (Update, Add key, Sign in, Install again, Fix command, Check again). Everything else (its command, every key, a sign-in
// terminal, removing it) is in the row's ··· menu and opens under the row. The agents you can add list popular ones first,
// each with Install; the confirmation says in plain words what Koko will do. The daemon installs at the registry's exact
// version and never updates by itself.
import { useEffect, useState } from 'react'
import { SkeletonRows } from './skeletons.tsx'
import { ACP_AGENTS_FEATURE, type AcpAgentSummary, type AcpAuthEnvVar, type AcpRegistryAgent, type TerminalInfo } from '../../../../packages/koko-client/src/types.ts'
import { describe } from '../problems/describe.ts'
import { toastProblem } from '../problems/toast.ts'
import { requireClient } from '../state.ts'
import { loadProviders } from '../nav/live.ts'
import { toast } from '../shell/toasts.tsx'
import { activeEnvironment } from '../shell/environment.ts'
import { Label, useTheme } from '../ui.tsx'
import { FONT_MONO } from '../theme.ts'
import { AgentTile } from '../kit/AgentTile.tsx'
import { useControls } from '../kit/controls.ts'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { Icon } from '../icons.tsx'
import { glyph } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
const ADD_AGENT = glyph('add-circle')
import { Chevron } from '../motion/Chevron.tsx'
import { Collapse } from '../motion/kit.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Switch } from '../kit/Switch.tsx'
import { TextField } from '../kit/Field.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Menu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { ICONS } from '../icons.tsx'
import { Screen as TerminalScreen } from '../terminal/Terminal.tsx'
import { PageBlock, Row, Section, SectionHeading } from './controls.tsx'
import { useAcpIcons } from './acpIcons.ts'
import { useResource } from './resource.ts'
import { agentFacts, agentStatus, installFacts, installSteps, publisherName, registryOrder, shortDescription, splitArguments } from './acpAgentsModel.ts'
import { addedAgentSpoken, type AddedAgentAction } from './addedAgentSpoken.ts'
import { agentsSpoken } from './agentsSpoken.ts'
import { registryInstallSpoken } from './registryInstallSpoken.ts'
import { setProviderEnabled, useSettings } from './store.ts'
import { agentPanelSpoken, type AgentPanelAction } from './agentPanelSpoken.ts'
import { A } from '../motion/actionGlyphs.ts'

/** How many agents "Agents you can add" shows before "Show all". */
const FIRST_PAGE = 6
/** How the daemon writes a value it keeps in the secret store (`koko-secret:<name>`). */
const SECRET_REFERENCE = 'koko-secret:'

/** "this computer", or the connected machine's name in a sentence. */
const where = () => (activeEnvironment().local ? 'this computer' : 'the connected computer')

/** `checks` counts the page's checks for updates: each one reads the added agents again. */
export function AcpAgents({ checks }: { checks: number }) {
  const disabledProviders = useSettings().settings?.disabled_providers
  const info = useResource('daemon.info', {})
  const supported = !!info.data?.features?.includes(ACP_AGENTS_FEATURE)
  const list = useResource('acp.agents.list', { probe: true }, supported)
  useEffect(() => { if (checks > 0) list.refresh() }, [checks])
  const icons = useAcpIcons((list.data?.agents ?? []).map((agent) => agent.agent.registry_id))
  if (!info.data) return null
  if (!supported) {
    return <Section id="acp-agents" title="More agents"><Row title="Update Koko on this machine to add more agents" description="It runs an older Koko that can't install or run them." /></Section>
  }
  const agents = list.data?.agents ?? []
  const changed = () => { list.refresh(); void loadProviders(true) }
  return <>
    {agents.length > 0 && <Section title="Added agents">
      {disabledProviders && <Row title="Use added agents for new work" description="Applies to all agents in this section on this machine."><Switch aria-label="Use added agents for new work" testId="settings-agent-enabled-acp" checked={!disabledProviders.includes('acp')} onCheckedChange={(checked) => void setProviderEnabled('acp', checked)} /></Row>}
      {agents.map((agent) => <AgentRow key={agent.instance} agent={agent} icon={icons[agent.agent.registry_id ?? '']} changed={changed} />)}
    </Section>}
    <Registry installed={agents} onInstalled={changed} />
  </>
}

type Panel = 'key' | 'keys' | 'command' | 'terminal' | 'details' | null

/** An added agent: name, status, one fix, and the ··· menu. A panel (a key, the keys, the command, a terminal) opens under it. */
function AgentRow({ agent, icon, changed }: { agent: AcpAgentSummary; icon?: string; changed: () => void }) {
  const t = useTheme()
  const [busy, setBusy] = useState<AddedAgentAction | null>(null)
  const [panel, setPanel] = useState<Panel>(null)
  const [confirming, setConfirming] = useState(false)
  const status = agentStatus(agent)
  const terminal = agent.capabilities?.auth_methods?.some((method) => method.kind === 'terminal')
  const ownCommand = agent.agent.source !== 'registry'
  const upgrade = async () => {
    // The spoken verb is pinned at press, so a status refresh landing
    // mid-flight cannot flip Updating to Installing again.
    setBusy(status.fix === 'reinstall' ? 'reinstall' : 'update')
    try {
      const updated = await requireClient().call('acp.agents.update', { instance: agent.instance, upgrade: true })
      toast.success(`${agent.name} ${status.fix === 'reinstall' ? 'installed again' : `updated to ${updated.agent.version ?? agent.latest_version}`}`)
      changed()
    } catch (error) { toastProblem(error, { action: `update ${agent.name}` }) } finally { setBusy(null) }
  }
  const remove = async () => {
    setBusy('remove')
    try { await requireClient().call('acp.agents.remove', { instance: agent.instance }); toast.success(`${agent.name} removed`); changed() }
    catch (error) { toastProblem(error, { action: `remove ${agent.name}` }) } finally { setBusy(null) }
  }
  const toggle = (next: Panel) => setPanel((open) => (open === next ? null : next))
  const fix = (() => {
    switch (status.fix) {
      case 'update': return <Button testId={`acp-agent-update-${agent.instance}`} size="sm" busy={busy === 'update' || busy === 'reinstall'} disabled={!!busy} onClick={() => void upgrade()}>Update</Button>
      case 'reinstall': return <Button testId={`acp-agent-reinstall-${agent.instance}`} size="sm" busy={busy === 'update' || busy === 'reinstall'} disabled={!!busy} onClick={() => void upgrade()}>Install again</Button>
      case 'add_key': return <Button testId={`acp-agent-add-key-${agent.instance}`} size="sm" onClick={() => toggle(status.key ? 'key' : 'keys')}>Add key</Button>
      case 'sign_in': return <Button testId={`acp-agent-sign-in-${agent.instance}`} size="sm" onClick={() => toggle('terminal')}>Sign in</Button>
      case 'edit_command': return <Button testId={`acp-agent-fix-${agent.instance}`} size="sm" onClick={() => toggle('command')}>Fix command</Button>
      case 'check_again': return <Button testId={`acp-agent-check-${agent.instance}`} size="sm" onClick={changed}>Check again</Button>
      default: return null
    }
  })()
  return <div testId={`acp-agent-${agent.instance}`} style={{ display: 'flex', flexDirection: 'column' }}>
    <div testId={`acp-agent-announcer-${agent.instance}`} role="status" aria-live="polite" aria-label={addedAgentSpoken({ name: agent.name, action: busy })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Row
      title={agent.name}
      lead={<div style={{ display: 'flex', paddingRight: 4 }}><AgentTile name={agent.name} svg={icon} size={40} testId={`acp-agent-logo-${agent.instance}`} /></div>}
      description={<StatusLine status={status} />}
    >
      {fix}
      <Menu
        testId={`acp-agent-menu-${agent.instance}`}
        align="end"
        trigger={() => <div style={{ display: 'flex' }}><IconButton testId={`acp-agent-more-${agent.instance}`} icon={A.agentMenu} motion="agentMenu" label={`More for ${agent.name}`} glyph={16} onClick={() => {}} /></div>}
      >
        {ownCommand && <MenuItem id="command" testId={`acp-agent-command-${agent.instance}`} label="Edit command…" onSelect={() => setPanel('command')} />}
        <MenuItem id="keys" testId={`acp-agent-keys-${agent.instance}`} label="API keys…" onSelect={() => setPanel('keys')} />
        {terminal && <MenuItem id="terminal" testId={`acp-agent-terminal-${agent.instance}`} label="Sign in in a terminal" onSelect={() => setPanel('terminal')} />}
        {agent.problem && <MenuItem id="details" testId={`acp-agent-details-${agent.instance}`} label="Show details" onSelect={() => setPanel('details')} />}
        <MenuItem id="check" label="Check again" onSelect={changed} />
        <MenuSeparator />
        <MenuItem id="remove" testId={`acp-agent-remove-${agent.instance}`} label={`Remove ${agent.name}…`} destructive onSelect={() => setConfirming(true)} />
      </Menu>
    </Row>
    {panel === 'key' && status.key && <KeyPanel agent={agent} variable={status.key} onDone={(saved) => { setPanel(null); if (saved) changed() }} />}
    {panel === 'keys' && <KeysPanel agent={agent} changed={changed} onClose={() => setPanel(null)} />}
    {panel === 'command' && <CommandPanel agent={agent} onDone={(saved) => { setPanel(null); if (saved) changed() }} />}
    {panel === 'terminal' && <TerminalPanel agent={agent} onClose={() => setPanel(null)} />}
    {panel === 'details' && agent.problem && <Inset><ProblemRow testId={`acp-problem-${agent.instance}`} tone="danger" {...(() => { const view = describe({ data: { problem: agent.problem } }, { action: `start ${agent.name}` }); return { title: agent.problem.title ?? view.title, body: agent.problem.hint ?? view.body, detail: view.detail } })()} /></Inset>}
    <AlertDialog open={confirming} onOpenChange={setConfirming} width={448} testId="acp-remove">
      <AlertDialogHeader>
        <AlertDialogTitle>{`Remove ${agent.name}?`}</AlertDialogTitle>
        <AlertDialogDescription>{agent.agent.source === 'registry' ? 'Its keys and the files Koko installed are deleted. Threads that used it keep their history.' : 'Its keys are deleted. Your program stays where it is, and threads that used it keep their history.'}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose variant="outline" testId="acp-remove-cancel">Cancel</AlertDialogClose>
        <AlertDialogClose variant="destructive" testId="acp-remove-confirm" onClick={() => void remove()}>{`Remove ${agent.name}`}</AlertDialogClose>
      </AlertDialogFooter>
    </AlertDialog>
  </div>
}

/** Where an agent stands: a coloured dot and the words for a problem, the version jump for an update, else quiet text. */
function StatusLine({ status }: { status: ReturnType<typeof agentStatus> }) {
  const t = useTheme()
  const color = status.tone === 'danger' ? t.red : status.tone === 'warning' ? t.warning : t.textSecondary
  return <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
    {status.tone !== 'normal' && <div style={{ width: 7, height: 7, borderRadius: 4, flexShrink: 0, backgroundColor: color }} />}
    {status.update
      ? <><Label color={t.textSecondary} size={13} lineHeight={19.5}>{status.update.from}</Label><Label color={t.textTertiary} size={13} lineHeight={19.5}>→</Label><Label color={t.text} size={13} lineHeight={19.5} weight={500}>{status.update.to}</Label></>
      : <Label color={color} size={13} lineHeight={19.5} truncate>{status.line}</Label>}
  </div>
}

/** A field's visible name, above it. */
function FieldLabel({ children }: { children: string }) {
  const t = useTheme()
  return <Label color={t.textSecondary} size={12} lineHeight={16} weight={500} style={{ marginBottom: -4 }}>{children}</Label>
}

/** A panel under a row, lined up with the row's text. */
function Inset({ children, gap = 10 }: { children: React.ReactNode; gap?: number }) {
  return <div style={{ display: 'flex', flexDirection: 'column', gap, paddingLeft: 58, paddingRight: 18, paddingBottom: 16 }}>{children}</div>
}

/** Invisible polite live region for a panel action (`agentPanelSpoken.ts`), mounted across idle and busy. */
function PanelAnnouncer({ action }: { action: AgentPanelAction | null }) {
  return <div role="status" aria-live="polite" aria-label={agentPanelSpoken(action)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

/** One key, pasted and saved ("Add key" on a row that needs one). */
function KeyPanel({ agent, variable, onDone }: { agent: AcpAgentSummary; variable: AcpAuthEnvVar; onDone: (saved: boolean) => void }) {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const save = async () => {
    if (!value.trim() || busy) return
    setBusy(true)
    try { await requireClient().call('acp.agents.set_secret', { instance: agent.instance, name: variable.name, value: value.trim() }); toast.success(`${agent.name}’s key saved`); onDone(true) }
    catch (error) { toastProblem(error, { action: `save ${agent.name}’s key` }) } finally { setBusy(false) }
  }
  return <Inset>
    <PanelAnnouncer action={busy ? { kind: 'key', agent: agent.name } : null} />
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <TextField testId={`acp-key-${variable.name}`} label={`${agent.name} API key`} secure={variable.secret !== false} autoFocus placeholder={`Paste your ${agent.name} API key`} value={value} onChange={setValue} onSubmit={() => void save()} width="100%" />
      <Button testId={`acp-key-save-${variable.name}`} variant="primary" size="sm" busy={busy} disabled={busy || !value.trim()} onClick={() => void save()}>Save</Button>
      <Button testId={`acp-key-cancel-${variable.name}`} variant="ghost" size="sm" disabled={busy} onClick={() => onDone(false)}>Cancel</Button>
    </div>
    <KeyNote agent={agent} name={variable.name} />
  </Inset>
}

function KeyNote({ agent, name }: { agent: AcpAgentSummary; name: string }) {
  const t = useTheme()
  return <Label color={t.textTertiary} size={12} lineHeight={16}>{`Kept in ${where()}’s secret store as ${name}. Only ${agent.name} reads it.`}</Label>
}

/** Every key the agent reads (the ones it names and the ones saved for it), and a row to save one for any other variable. */
function KeysPanel({ agent, changed, onClose }: { agent: AcpAgentSummary; changed: () => void; onClose: () => void }) {
  const t = useTheme()
  const advertised = (agent.capabilities?.auth_methods ?? []).filter((method) => method.kind === 'env_var').flatMap((method) => method.env ?? [])
  const names = new Set(advertised.map((variable) => variable.name))
  const extra = Object.entries(agent.agent.env ?? {}).filter(([name, value]) => !names.has(name) && value.startsWith(SECRET_REFERENCE)).map(([name]) => ({ name, label: name, set: true, secret: true }) as AcpAuthEnvVar)
  const keys = [...advertised, ...extra]
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState<{ name: string; removing: boolean } | null>(null)
  const valid = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name.trim())
  const write = async (variable: string, next: string) => {
    setBusy({ name: variable, removing: !next })
    try {
      await requireClient().call('acp.agents.set_secret', { instance: agent.instance, name: variable, value: next })
      toast.success(next ? `${variable} saved` : `${variable} removed`)
      if (next) { setName(''); setValue('') }
      changed()
    } catch (error) { toastProblem(error, { action: `save ${variable}` }) } finally { setBusy(null) }
  }
  return <Inset gap={8}>
    <PanelAnnouncer action={busy ? { kind: 'variable', name: busy.name, removing: busy.removing } : null} />
    {keys.length === 0 && <Label color={t.textSecondary} size={13} lineHeight={19.5}>{`${agent.name} doesn’t name a key it reads. If its documentation names one, save it below.`}</Label>}
    {keys.map((variable) => <div key={variable.name} style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 28 }}>
      <Label color={t.text} size={13} lineHeight={18} font={FONT_MONO}>{variable.name}</Label>
      <Label color={t.textSecondary} size={12} lineHeight={16} style={{ flexGrow: 1 }}>{variable.set ? 'Saved' : 'Not set'}</Label>
      {variable.set && <Button testId={`acp-key-remove-${variable.name}`} variant="ghost" size="sm" danger busy={busy?.name === variable.name} disabled={!!busy} onClick={() => void write(variable.name, '')}>Remove</Button>}
    </div>)}
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <TextField testId={`acp-add-key-name-${agent.instance}`} label="Variable" mono placeholder="API_KEY" value={name} onChange={setName} width={150} invalid={!!name.trim() && !valid} />
      <TextField testId={`acp-add-key-value-${agent.instance}`} label="Key" secure placeholder="Key" value={value} onChange={setValue} onSubmit={() => { if (valid && value.trim() && !busy) void write(name.trim(), value.trim()) }} width="100%" />
      <Button testId={`acp-add-key-save-${agent.instance}`} variant="primary" size="sm" busy={busy?.name === name.trim()} disabled={!!busy || !valid || !value.trim()} onClick={() => void write(name.trim(), value.trim())}>Save</Button>
      <Button testId={`acp-keys-close-${agent.instance}`} variant="ghost" size="sm" onClick={onClose}>Done</Button>
    </div>
  </Inset>
}

/** The program and arguments of an agent that runs your own command, and what it can do in Koko. */
function CommandPanel({ agent, onDone }: { agent: AcpAgentSummary; onDone: (saved: boolean) => void }) {
  const t = useTheme()
  const [program, setProgram] = useState(agent.agent.program)
  const [args, setArgs] = useState((agent.agent.args ?? []).join('\n'))
  const [busy, setBusy] = useState(false)
  const facts = agentFacts(agent)
  const local = agent.agent.source === 'local'
  const save = async () => {
    setBusy(true)
    try { await requireClient().call('acp.agents.update', { instance: agent.instance, program: program.trim(), ...(local ? { args: splitArguments(args) } : {}) }); toast.success(`${agent.name} saved`); onDone(true) }
    catch (error) { toastProblem(error, { action: `save ${agent.name}’s command` }) } finally { setBusy(false) }
  }
  return <Inset>
    <PanelAnnouncer action={busy ? { kind: 'command', agent: agent.name } : null} />
    <FieldLabel>Program</FieldLabel>
    <TextField testId={`acp-command-program-${agent.instance}`} label="Program" mono placeholder="/usr/local/bin/my-agent" value={program} onChange={setProgram} width="100%" />
    {local && <FieldLabel>Arguments, one per line</FieldLabel>}
    {local && <TextArea testId={`acp-command-args-${agent.instance}`} label="Arguments, one per line" placeholder={'--acp'} value={args} onChange={setArgs} width="100%" minRows={2} maxRows={6} style={{ fontFamily: FONT_MONO }} />}
    <Label color={t.textTertiary} size={12} lineHeight={16}>{[...facts.can, `Not yet in Koko: ${facts.cannot.replace(/^No /, '').toLowerCase()}`].join(' · ')}</Label>
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
      <Button testId={`acp-command-cancel-${agent.instance}`} variant="ghost" size="sm" disabled={busy} onClick={() => onDone(false)}>Cancel</Button>
      <Button testId={`acp-command-save-${agent.instance}`} variant="primary" size="sm" busy={busy} disabled={busy || !program.trim()} onClick={() => void save()}>Save</Button>
    </div>
  </Inset>
}

function TerminalPanel({ agent, onClose }: { agent: AcpAgentSummary; onClose: () => void }) {
  const t = useTheme()
  const [terminal, setTerminal] = useState<TerminalInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const open = async () => {
    setBusy(true)
    try { setTerminal(await requireClient().call('providers.accounts.sign_in', { kind: 'acp', instance: agent.instance })) }
    catch (error) { toastProblem(error, { action: `sign in to ${agent.name}` }) } finally { setBusy(false) }
  }
  if (terminal) return <Inset>
    <PanelAnnouncer action={null} />
    <div style={{ height: 260, display: 'flex' }}><TerminalScreen key={terminal.id} info={terminal} width={560} /></div>
    <div style={{ display: 'flex', justifyContent: 'flex-end' }}><Button testId="acp-terminal-done" size="sm" onClick={onClose}>Done</Button></div>
  </Inset>
  return <Inset>
    <PanelAnnouncer action={busy ? { kind: 'terminal', agent: agent.name } : null} />
    <Label color={t.textSecondary} size={13} lineHeight={19.5}>{`Runs ${agent.name}’s own sign-in in a terminal. Its next thread starts with the new login.`}</Label>
    <div style={{ display: 'flex', gap: 8 }}>
      <Button testId={`acp-terminal-${agent.instance}`} variant="primary" size="sm" busy={busy} disabled={busy} onClick={() => void open()}>Open terminal</Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>Cancel</Button>
    </div>
  </Inset>
}

/** "Add your own": a program you already have, run without a shell. */
function LocalCommand({ onDone }: { onDone: (added: boolean) => void }) {
  const t = useTheme()
  const [name, setName] = useState('')
  const [program, setProgram] = useState('')
  const [args, setArgs] = useState('')
  const [busy, setBusy] = useState(false)
  const [busyName, setBusyName] = useState('')
  const add = async () => {
    setBusy(true); setBusyName(name.trim())
    try { const agent = await requireClient().call('acp.agents.add_local', { name: name.trim(), program: program.trim(), args: splitArguments(args) }); toast.success(`${agent.name} added`); onDone(true) }
    catch (error) { toastProblem(error, { action: 'add the agent' }) } finally { setBusy(false) }
  }
  const ready = !!name.trim() && !!program.trim() && !busy
  return <div testId="acp-local-form" style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingLeft: 18, paddingRight: 18, paddingBottom: 16 }}>
    <PanelAnnouncer action={busy ? { kind: 'local', name: busyName } : null} />
    <FieldLabel>Name</FieldLabel>
    <TextField testId="acp-local-name" label="Name" placeholder="My agent" value={name} onChange={setName} width="100%" />
    <FieldLabel>Program</FieldLabel>
    <TextField testId="acp-local-program" label="Program" mono placeholder="/usr/local/bin/my-agent" value={program} onChange={setProgram} width="100%" />
    <FieldLabel>Arguments, one per line</FieldLabel>
    <TextArea testId="acp-local-args" label="Arguments, one per line" placeholder={'--acp'} value={args} onChange={setArgs} width="100%" minRows={2} maxRows={6} style={{ fontFamily: FONT_MONO }} />
    <Label color={t.textTertiary} size={12} lineHeight={16}>Koko runs the program directly, without a shell. It must speak the Agent Client Protocol.</Label>
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
      <Button testId="acp-local-cancel" variant="ghost" size="sm" disabled={busy} onClick={() => onDone(false)}>Cancel</Button>
      <Button testId="acp-local-add" variant="primary" size="sm" busy={busy} disabled={!ready} onClick={() => void add()}>Add agent</Button>
    </div>
  </div>
}

/** Cards per row in the popular agents grid. */
const GRID_COLUMNS = 3

function Registry({ installed, onInstalled }: { installed: AcpAgentSummary[]; onInstalled: () => void }) {
  const t = useTheme()
  const g = useGlass()
  const registry = useResource('acp.registry.list', {})
  const [query, setQuery] = useState('')
  const [all, setAll] = useState(false)
  const [pending, setPending] = useState<{ agent: AcpRegistryAgent; program?: string } | null>(null)
  // The confirmation keeps its words while it fades out.
  const [shownPending, setShownPending] = useState(pending)
  if (pending && pending !== shownPending) setShownPending(pending)
  const [own, setOwn] = useState<AcpRegistryAgent | null>(null)
  const [ownProgram, setOwnProgram] = useState('')
  const [adding, setAdding] = useState(false)
  // The name and verb are pinned at press, so a list refresh landing
  // mid-flight cannot flip Installing to Adding or name another agent.
  const [busy, setBusy] = useState<{ id: string; name: string; own: boolean } | null>(null)
  const added = new Set(installed.map((agent) => agent.agent.registry_id).filter(Boolean))
  const searching = !!query.trim()
  // Agents already added stay out of the list until a search asks for them (then they show as Added).
  const ordered = registryOrder(registry.data?.agents ?? [], query).filter((agent) => searching || !added.has(agent.id))
  // The popular ones as a grid of cards; a search or "Show all" lists every match with its logo.
  const grid = !all && !searching
  const shown = grid ? ordered.slice(0, FIRST_PAGE) : ordered
  const icons = useAcpIcons(shown.map((agent) => agent.id))
  const install = async (agent: AcpRegistryAgent, program?: string) => {
    setBusy({ id: agent.id, name: agent.name, own: !!program })
    try { const result = await requireClient().call('acp.agents.install', { registry_id: agent.id, ...(program ? { program } : {}) }); toast.success(`${result.name} added`); setOwn(null); setOwnProgram(''); onInstalled() }
    catch (error) { toastProblem(error, { action: `add ${agent.name}` }) } finally { setBusy(null) }
  }
  const problem = registry.data?.problem
  const view = problem || registry.error ? describe(registry.error ?? { data: { problem } }, { action: 'load the agents you can add' }) : null
  const heading = searching ? `Results (${ordered.length})` : registry.data ? `Agents you can add (${ordered.length})` : 'Agents you can add'
  const search = <SearchField testId="acp-registry-search" label="Search agents" placeholder="Search agents" value={query} onChange={setQuery} width={200} />
  // One shared empty line, so the spoken form cannot drift from the visible one.
  const emptyText = searching ? `No agents match “${query.trim()}”` : 'No agents run on this computer yet'
  const spoken = agentsSpoken({ query, count: ordered.length, emptyText, ready: !!registry.data && !view })
  // The announcer stays mounted across the grid and list branches, so the
  // first keystroke that swaps them still speaks its count.
  const announcer = <div testId="acp-registry-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  const action = (agent: AcpRegistryAgent) => added.has(agent.id)
    ? <Label color={t.textSecondary} size={13}>Added</Label>
    : agent.install
      ? <Button testId={`acp-install-${agent.id}`} variant="primary" size="sm" busy={busy?.id === agent.id} disabled={!!busy} onClick={() => setPending({ agent })}>Install</Button>
      : agent.allows_override && own?.id !== agent.id ? <Button testId={`acp-own-${agent.id}`} size="sm" onClick={() => { setOwn(agent); setOwnProgram('') }}>Use my copy</Button> : null
  const ownForm = (agent: AcpRegistryAgent) => own?.id === agent.id && <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
    <TextField testId={`acp-own-program-${agent.id}`} label={`${agent.name} program`} mono autoFocus placeholder="/usr/local/bin/agent" value={ownProgram} onChange={setOwnProgram} width="100%" />
    <Button testId={`acp-own-add-${agent.id}`} variant="primary" size="sm" disabled={!ownProgram.trim() || !!busy} onClick={() => setPending({ agent, program: ownProgram.trim() })}>Add</Button>
    <Button variant="ghost" size="sm" onClick={() => setOwn(null)}>Cancel</Button>
  </div>
  const confirm = shownPending && <InstallConfirm key="confirm" open={!!pending} pending={shownPending} icon={icons[shownPending.agent.id]} onClose={() => setPending(null)} onInstall={(agent, program) => void install(agent, program)} />
  const installAnnouncer = <div testId="acp-registry-install-announcer" role="status" aria-live="polite" aria-label={registryInstallSpoken(busy)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  const ownRow = <div key="own" style={{ display: 'flex', flexDirection: 'column' }}>
    <Row title="Not in the list?" description="Add an agent you already have on this computer.">
      {!adding && <Button testId="acp-add-local" size="sm" onClick={() => setAdding(true)}>Add your own</Button>}
    </Row>
    {adding && <LocalCommand onDone={(ok) => { setAdding(false); if (ok) onInstalled() }} />}
  </div>

  if (!grid || !registry.data || view) {
    return <>{announcer}{installAnnouncer}<Section id="acp-agents" title={heading} accessory={search}>
      {view && <div key="problem" style={{ padding: 18 }}><ProblemRow tone="warning" title={view.title} body={view.body} detail={view.detail} primary={{ label: 'Try again', onClick: () => registry.refresh() }} testId="acp-registry-problem" /></div>}
      {!registry.data && !view && (
        <SkeletonRows
          testId="acp-registry-loading"
          label="Loading agents"
          rows={[
            { lead: 28, leadRadius: 7, titleWidth: 124, descWidth: 256, control: 'button' },
            { lead: 28, leadRadius: 7, titleWidth: 148, descWidth: 224, control: 'button' },
            { lead: 28, leadRadius: 7, titleWidth: 112, descWidth: 240, control: 'button' },
          ]}
        />
      )}
      {registry.data && ordered.length === 0 && <Row key="none" title={emptyText} />}
      {shown.map((agent) => <div key={agent.id} testId={`acp-registry-${agent.id}`} style={{ display: 'flex', flexDirection: 'column' }}>
        <Row title={agent.name} lead={<div style={{ display: 'flex', paddingRight: 4 }}><AgentTile name={agent.name} svg={icons[agent.id]} size={36} testId={`acp-registry-logo-${agent.id}`} /></div>} description={<RegistryLines agent={agent} />}>
          {action(agent)}
        </Row>
        {own?.id === agent.id && <Inset>{ownForm(agent)}</Inset>}
        {shownPending?.agent.id === agent.id && confirm}
      </div>)}
      {all && !searching && <Row key="fewer" title=""><Button testId="acp-registry-fewer" variant="ghost" size="sm" onClick={() => setAll(false)}>Show popular agents</Button></Row>}
      {ownRow}
    </Section></>
  }

  const rows: AcpRegistryAgent[][] = []
  for (let i = 0; i < shown.length; i += GRID_COLUMNS) rows.push(shown.slice(i, i + GRID_COLUMNS))
  const card = { ...settingsCardStyle(t, g), borderRadius: 13 }
  return <>{announcer}{installAnnouncer}
    <SectionHeading id="acp-agents" title={heading} accessory={search} />
    {ordered.length === 0 && <PageBlock key="none"><div style={{ ...card, padding: 18, marginBottom: 30 }}><Label color={t.textSecondary} size={14}>{emptyText}</Label></div></PageBlock>}
    {rows.map((row, r) => <PageBlock key={`row-${r}`}><div style={{ display: 'flex', gap: 10, paddingBottom: 10 }}>
      {row.map((agent) => <div key={agent.id} testId={`acp-registry-${agent.id}`} style={{ ...card, display: 'flex', flexDirection: 'column', gap: 0, flexGrow: 1, flexBasis: 0, minWidth: 0, padding: 13 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
          <AgentTile name={agent.name} svg={icons[agent.id]} size={44} testId={`acp-registry-logo-${agent.id}`} />
          {action(agent)}
        </div>
        <div style={{ paddingTop: 10 }}><Label color={t.text} size={14} lineHeight={20} weight={600} truncate>{agent.name}</Label></div>
        {publisherName(agent) && <Label color={t.textTertiary} size={12} lineHeight={16} truncate>{publisherName(agent)!}</Label>}
        <div style={{ paddingTop: 5, minHeight: 37 }}><RegistryLines agent={agent} compact /></div>
        {own?.id === agent.id && <div style={{ paddingTop: 8 }}>{ownForm(agent)}</div>}
        {shownPending?.agent.id === agent.id && confirm}
      </div>)}
      {Array.from({ length: GRID_COLUMNS - row.length }, (_, i) => <div key={`gap-${i}`} style={{ flexGrow: 1, flexBasis: 0 }} />)}
    </div></PageBlock>)}
    <PageBlock key="footer"><div style={{ display: 'flex', flexDirection: 'column', paddingBottom: 30 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        {ordered.length > FIRST_PAGE ? <Button testId="acp-registry-all" variant="ghost" size="sm" onClick={() => setAll(true)}>{`Show all ${ordered.length} agents`}</Button> : <div />}
        {!adding && <Button testId="acp-add-local" variant="ghost" size="sm" icon={ADD_AGENT} motion="addAgent" onClick={() => setAdding(true)}>Add your own</Button>}
      </div>
      {adding && <div style={{ ...card, display: 'flex', flexDirection: 'column', paddingTop: 16, marginTop: 8 }}><LocalCommand onDone={(ok) => { setAdding(false); if (ok) onInstalled() }} /></div>}
    </div></PageBlock>
  </>
}

/** Under a registry agent's name: its description, a look-alike warning, or why it can't be installed here. */
function RegistryLines({ agent, compact }: { agent: AcpRegistryAgent; compact?: boolean }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
    {agent.description && <Label color={t.textSecondary} size={compact ? 12 : 13} lineHeight={compact ? 16 : 19.5} truncate={!compact} style={compact ? { lineClamp: 2 } : undefined}>{compact ? shortDescription(agent.description) : agent.description}</Label>}
    {agent.looks_like && <Label color={t.warning} size={12} lineHeight={16}>{`Not ${agent.looks_like}: only its name is similar. Check who publishes it.`}</Label>}
    {!agent.install && agent.unavailable_reason && <Label color={t.textTertiary} size={12} lineHeight={16}>{agent.allows_override ? 'Install it yourself first, then choose its program.' : agent.unavailable_reason}</Label>}
  </div>
}

/**
 * The install confirmation: the logo, the name and publisher, the facts as chips and one sentence. How Koko installs it (the
 * checks, no install scripts, no updates by itself) and what doesn't work yet are one click down. It is mounted in the row or
 * card it was opened from: as its own block at the end of the settings list, focusing it scrolled the page there.
 */
function InstallConfirm({ open, pending, icon, onClose, onInstall }: { open: boolean; pending: { agent: AcpRegistryAgent; program?: string }; icon?: string; onClose: () => void; onInstall: (agent: AcpRegistryAgent, program?: string) => void }) {
  const t = useTheme()
  const c = useControls()
  const [details, setDetails] = useState(false)
  const { agent, program } = pending
  const publisher = publisherName(agent)
  const link = (agent.repository ?? agent.website)?.replace(/^https:\/\//, '')
  return <AlertDialog open={open} onOpenChange={(next) => { if (!next) { onClose(); setDetails(false) } }} width={360} testId="acp-install-confirm">
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', paddingLeft: 22, paddingRight: 22, paddingTop: 26 }}>
      <AgentTile name={agent.name} svg={icon} size={64} testId="acp-install-logo" />
      <div style={{ paddingTop: 12 }}><Label color={t.text} size={19} lineHeight={24} weight={650}>{agent.name}</Label></div>
      <Label color={t.textSecondary} size={13} lineHeight={18}>{publisher ? `by ${publisher}` : 'Publisher not listed'}</Label>
      <div testId="acp-install-facts" style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 6, paddingTop: 12 }}>
        {installFacts(agent, program).map((fact) => <div key={fact} style={{ display: 'flex', alignItems: 'center', height: 22, paddingLeft: 8, paddingRight: 8, borderRadius: 6, backgroundColor: c.chip.bg }}><Label color={t.textSecondary} size={12} lineHeight={16} weight={500}>{fact}</Label></div>)}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%', maxWidth: 260, paddingTop: 10 }}>
        <Label color={t.textSecondary} size={13} lineHeight={18} style={{ textAlign: 'center', width: '100%' }}>{program ? 'Adds your own copy. Nothing is installed.' : `Installs on ${where()}. Updates only when you choose.`}</Label>
      </div>
      {agent.looks_like && <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%', maxWidth: 280, paddingTop: 8 }}><Label color={t.warning} size={12} lineHeight={16} style={{ textAlign: 'center', width: '100%' }}>{`Its name is close to ${agent.looks_like}, but it’s a different agent.`}</Label></div>}
      <div
        testId="acp-install-details"
        role="button"
        tabIndex={0}
        aria-expanded={details}
        onClick={() => setDetails(!details)}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setDetails(!details) }}
        style={{ display: 'flex', alignItems: 'center', gap: 5, height: 26, paddingLeft: 8, paddingRight: 8, marginTop: 10, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: c.chip.bg } }}
      >
        <Chevron open={details} size={11} color={t.textSecondary} />
        <Label color={t.textSecondary} size={12} lineHeight={16} weight={500}>How Koko installs it</Label>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', alignSelf: 'stretch' }}>
        <Collapse open={details}>
          <div testId="acp-install-steps" style={{ display: 'flex', flexDirection: 'column', gap: 7, marginTop: 6, padding: 10, borderRadius: 11, backgroundColor: c.chip.bg }}>
            {installSteps(agent, program).map((step) => <div key={step.text} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icon source={step.kind === 'safe' ? N.check : N.info} size={14} color={step.kind === 'safe' ? t.green : t.textTertiary} />
              <Label color={step.kind === 'safe' ? t.text : t.textSecondary} size={12} lineHeight={16}>{step.text}</Label>
            </div>)}
            {link && <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icon source={N.external} size={14} color={t.textTertiary} />
              <Label color={t.textSecondary} size={12} lineHeight={16} truncate>{link}</Label>
            </div>}
          </div>
        </Collapse>
      </div>
    </div>
    <AlertDialogFooter variant="bare">
      <AlertDialogClose variant="outline" testId="acp-install-cancel" block>Cancel</AlertDialogClose>
      <AlertDialogClose variant="default" testId="acp-install-go" block onClick={() => onInstall(agent, program)}>{program ? 'Add agent' : 'Install'}</AlertDialogClose>
    </AlertDialogFooter>
  </AlertDialog>
}

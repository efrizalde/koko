// Settings › Tools (#202): the MCP gateway (#201). A switch for the gateway, then the servers set up on this
// machine, the ones that need the person first, each with its state, its one fix and an enable switch. Pressing a
// row opens its sheet: the form, who may use it, its recent calls and Remove. Last, the servers the agents' own
// settings name; pressing one opens the same sheet prefilled and switched off. The switch and the fix stay outside
// the press area. The wording and checks are in `toolsModel.ts`.
import { useState, type ReactNode } from 'react'
import type { McpGatewayFoundServer, McpGatewayServerView, McpGatewayView, ProjectId, ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { PROVIDER_DISPLAY_NAME } from '../../../../packages/koko-client/src/types.ts'
import { requireClient, useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { TextField } from '../kit/Field.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Sheet, SheetClose, SheetDescription, SheetFooter, SheetHeader, SheetPanel, SheetTitle } from '../kit/Sheet.tsx'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { PageBlock, Row, Section } from './controls.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { useResource } from './resource.ts'
import { SKELETON_FADE, SkeletonBar, SkeletonRows } from './skeletons.tsx'
import { toolsSpoken } from './toolsSpoken.ts'
import { S } from './glyphs.ts'
import { emptyForm, filterTools, formFromServer, GATEWAY_HARNESSES, operationLine, processSummary, scopeSummary, serverFromForm, serverOrder, serverStatus, transportSummary, type ServerForm, type Tone } from './toolsModel.ts'
import { toolsActionSpoken, type ToolsAction } from './toolsActionSpoken.ts'
import { toolsServerSheetSpoken, type ServerSheetAction } from './toolsServerSheetSpoken.ts'

export function Tools() {
  const t = useTheme()
  const gateway = useResource('mcp_gateway.get', {})
  const [latest, setLatest] = useState<McpGatewayView | null>(null)
  const [busy, setBusy] = useState('')
  const [actionSpoken, setActionSpoken] = useState<ToolsAction | null>(null)
  const [error, setError] = useState<Failure | null>(null)
  const [editing, setEditing] = useState<McpGatewayServerView | 'new' | null>(null)
  const [adding, setAdding] = useState<McpGatewayFoundServer | null>(null)
  const [query, setQuery] = useState('')
  const found = useResource('mcp_gateway.found', {})
  const projects = useApp((s) => s.projects)
  const view = latest ?? gateway.data
  const projectName = (id: ProjectId) => projects.find((project) => project.id === id)?.name
  const run = async (key: string, action: string, busyLine: ToolsAction, call: () => Promise<{ view?: McpGatewayView; done: ToolsAction }>) => {
    setBusy(key); setActionSpoken(busyLine); setError(null)
    try {
      const { view: next, done } = await call()
      if (next) setLatest(next)
      setActionSpoken(done)
      gateway.refresh()
      found.refresh()
    } catch (e) { setActionSpoken(null); setError(failure(action, e)) } finally { setBusy('') }
  }
  const setEnabled = (enabled: boolean) => void run('gateway', enabled ? 'turn the gateway on' : 'turn the gateway off', { kind: 'gateway', enabled, done: false }, async () => {
    const view = await requireClient().call('mcp_gateway.set_enabled', { enabled })
    return { view, done: { kind: 'gateway', enabled: view.enabled, done: true } }
  })
  const toggleServer = (entry: McpGatewayServerView, enabled: boolean) => void run(entry.server.name, `turn ${entry.server.name} ${enabled ? 'on' : 'off'}`, { kind: 'server', name: entry.server.name, enabled, done: false }, async () => {
    const view = await requireClient().call('mcp_gateway.save_server', { server: { ...entry.server, enabled } })
    const landed = view.servers.find((server) => server.server.name === entry.server.name)
    return { view, done: { kind: 'server', name: entry.server.name, enabled: landed ? landed.server.enabled !== false : enabled, done: true } }
  })
  const check = (entry: McpGatewayServerView) => void run(entry.server.name, `start ${entry.server.name}`, { kind: 'check', name: entry.server.name }, async () => {
    const landed = await requireClient().call('mcp_gateway.check', { name: entry.server.name })
    return { done: { kind: 'check', name: entry.server.name, statusLine: serverStatus(landed, true).line } }
  })
  const on = view?.enabled ?? false
  const servers = view ? serverOrder(view.servers) : []
  const full = !!view && view.servers.length >= view.max_servers
  const newlyFound = (found.data?.servers ?? []).filter((entry) => !entry.added)
  const searching = query.trim() !== ''
  const filtered = filterTools(servers, newlyFound, query)
  const nothingMatches = searching && !!view && !!found.data && !filtered.servers.length && !filtered.found.length
  const emptyText = `No servers match “${query.trim()}”.`
  const spoken = toolsSpoken({ query, servers: filtered.servers.length, found: filtered.found.length, hiddenAttention: filtered.hiddenAttention, loading: (!view && !gateway.error) || (!found.data && !found.error), failed: !view || !found.data, emptyText })
  const saved = (next: McpGatewayView) => { setLatest(next); gateway.refresh(); found.refresh() }
  return <>
    <div testId="tools-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <div testId="tools-action-announcer" role="status" aria-live="polite" aria-label={toolsActionSpoken(actionSpoken)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <PageBlock><div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingBottom: 24 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{ display: 'flex', flexGrow: 1, minWidth: 0 }}><SearchField testId="tools-search" label="Search servers" placeholder="Search servers" value={query} onChange={setQuery} width="100%" interceptKeys={query ? ['escape'] : undefined} onKeyDown={(event) => { if (event.key === 'escape' && query) { event.preventDefault(); setQuery('') } }} /></div>
        <Button testId="tools-add-server" size="sm" variant="secondary" disabled={!view || full} onClick={() => setEditing('new')}>Add server</Button>
      </div>
      {searching && filtered.hiddenAttention > 0 && <div testId="tools-hidden-attention"><Label color={t.warning} size={13} lineHeight={19.5}>{`${filtered.hiddenAttention} hidden ${filtered.hiddenAttention === 1 ? 'server needs' : 'servers need'} attention.`}</Label></div>}
    </div></PageBlock>
    <Section id="tools-gateway" title="MCP gateway">
      <Row title="Offer these servers to agents" description="Set up an MCP server once and Koko gives its tools to the threads you choose, through Koko’s own connection. Agents never see its sign-ins or secret values. Changes apply from each thread’s next turn.">
        <Switch testId="tools-gateway-switch" aria-label="Offer MCP servers to agents" checked={on} disabled={!view || busy === 'gateway'} onCheckedChange={setEnabled} />
      </Row>
    </Section>
    {(!searching || filtered.servers.length > 0 || !view || !!error) && <Section id="tools-servers" title="Servers">
      {error && <div key="problem" style={{ padding: 16 }}><ProblemLine error={error.error} action={error.action} testId="tools-problem" /></div>}
      {gateway.error && !view && <div key="load-problem" style={{ padding: 16 }}><ProblemLine error={gateway.error} action="read the MCP gateway" retry={gateway.refresh} testId="tools-load-problem" /></div>}
      {!view && !gateway.error && (
        <SkeletonRows
          testId="tools-servers-loading"
          label="Reading the servers"
          rows={[
            { lead: 28, leadRadius: 7, titleWidth: 132, descWidth: 224, control: 'button' },
            { lead: 28, leadRadius: 7, titleWidth: 108, descWidth: 196, control: 'button' },
            { lead: 28, leadRadius: 7, titleWidth: 148, descWidth: 244, control: 'button' },
          ]}
        />
      )}
      {view && !servers.length && <Row key="empty" title="No servers yet" description="Add a server by the command that starts it, or by its web address." />}
      {filtered.servers.map((entry) => {
        const status = serverStatus(entry, on)
        const name = entry.server.name
        return <Row key={name} testId={`tools-server-${name}`} pressTestId={`tools-open-${name}`} pressLabel={`Edit ${name}`} pressDisabled={!!busy} onPress={() => setEditing(entry)} title={name} lead={<ServerTile />} description={<StatusLine line={status.line} tone={status.tone} dimmed={!!busy} />} status={[transportSummary(entry.server), processSummary(entry), scopeSummary(entry.server, projectName)].filter(Boolean).join(' · ')}>
          {status.fix === 'add_token' && <Button testId={`tools-fix-${name}`} size="sm" variant="secondary" disabled={!!busy} onClick={() => setEditing(entry)}>Add token</Button>}
          {status.fix === 'check' && on && entry.server.enabled !== false && <Button testId={`tools-check-${name}`} size="sm" variant="ghost" busy={busy === name} disabled={!!busy} onClick={() => check(entry)}>{entry.status.state === 'failed' ? 'Try again' : 'Start now'}</Button>}
          <Switch testId={`tools-enabled-${name}`} aria-label={`Use ${name}`} checked={entry.server.enabled !== false} disabled={!!busy} onCheckedChange={(enabled) => toggleServer(entry, enabled)} />
        </Row>
      })}
      {full && !searching && <Row key="full" title="" description={<Label color={t.textSecondary} size={14} lineHeight={21.7}>{`This machine has ${view!.max_servers} servers, the most it keeps. Remove one to add another.`}</Label>} />}
    </Section>}
    {(!searching || filtered.found.length > 0 || !found.data) && <Section id="tools-found" title="Found in your agents’ settings">
      {found.error && !found.data && <div key="found-problem" style={{ padding: 16 }}><ProblemLine error={found.error} action="read your agents’ MCP settings" retry={found.refresh} testId="tools-found-problem" /></div>}
      {!found.data && !found.error && (
        <SkeletonRows
          testId="tools-found-loading"
          label="Reading your agents' settings"
          rows={[
            { lead: 24, leadRadius: 6, titleWidth: 118, descWidth: 236, control: 'button' },
            { lead: 24, leadRadius: 6, titleWidth: 140, descWidth: 210, control: 'button' },
          ]}
        />
      )}
      {found.data && !newlyFound.length && <Row key="found-empty" title="Nothing new" description="Servers named in Claude Code, Codex, OpenCode, Omp or Pi settings show up here. Koko reads those files and changes nothing in them." />}
      {filtered.found.map((entry) => <Row key={`${entry.harness}:${entry.name}`} testId={`tools-found-${entry.harness}-${entry.name}`} pressTestId={`tools-found-open-${entry.harness}-${entry.name}`} pressLabel={`Add ${entry.name}`} pressDisabled={!view || full || !!busy} onPress={() => setAdding(entry)} title={entry.name} lead={<ServerTile />} description={`${PROVIDER_DISPLAY_NAME[entry.harness]} · ${transportSummary(entry.server)}`} />)}
    </Section>}
    {nothingMatches && <PageBlock><div testId="tools-no-matches" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 10, paddingBottom: 30 }}>
      <Label color={t.textSecondary} size={14} lineHeight={21.7}>{emptyText}</Label>
    </div></PageBlock>}
    {editing && <ServerSheet key={editing === 'new' ? 'new' : editing.server.name} entry={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={saved} />}
    {adding && <ServerSheet key={`found:${adding.harness}:${adding.name}`} entry={null} found={adding} onClose={() => setAdding(null)} onSaved={saved} />}
  </>
}

function ServerTile() {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 32, height: 32, borderRadius: 8, backgroundColor: t.buttonSecondary }}><Icon source={S.mcp} size={16} color={t.textSecondary} /></div>
}

function StatusLine({ line, tone, dimmed }: { line: string; tone: Tone; dimmed?: boolean }) {
  const t = useTheme()
  return <Label color={dimmed ? t.textTertiary : tone === 'danger' ? t.red : tone === 'warning' ? t.warning : t.textSecondary} size={14} lineHeight={21.7} style={{ maxWidth: 451 }}>{line}</Label>
}

/** Add or edit one server. Saving replaces the server; a secret left empty keeps the value already saved, or, for a
 *  server found in an agent's settings, takes that agent's value inside Koko. */
function ServerSheet({ entry, found, onClose, onSaved }: { entry: McpGatewayServerView | null; found?: McpGatewayFoundServer; onClose: () => void; onSaved: (view: McpGatewayView) => void }) {
  const t = useTheme()
  const projects = useApp((s) => s.projects)
  const [form, setForm] = useState<ServerForm>(() => entry ? formFromServer(entry.server) : found ? formFromServer(found.server) : emptyForm())
  const agent = found ? PROVIDER_DISPLAY_NAME[found.harness] : ''
  const [problem, setProblem] = useState('')
  const [error, setError] = useState<Failure | null>(null)
  const [saving, setSaving] = useState(false)
  const [action, setAction] = useState<ServerSheetAction | null>(null)
  const [confirming, setConfirming] = useState(false)
  const operations = useResource('mcp_gateway.operations', { server: entry?.server.name ?? '', limit: 5 }, !!entry)
  const patch = (next: Partial<ServerForm>) => { setForm((current) => ({ ...current, ...next })); setProblem('') }
  const setValue = (index: number, next: Partial<ServerForm['values'][number]>) => patch({ values: form.values.map((row, i) => i === index ? { ...row, ...next } : row) })
  const save = async () => {
    const built = serverFromForm(form)
    if ('problem' in built) { setAction(null); setProblem(built.problem); return }
    setSaving(true); setAction({ kind: entry ? 'save' : 'add', name: built.server.name }); setError(null)
    try {
      const server = found ? { ...built.server, enabled: false } : built.server
      const foundRef = found ? { harness: found.harness, name: found.name } : null
      onSaved(await requireClient().call('mcp_gateway.save_server', { server, previous_name: entry?.server.name ?? null, found: foundRef }))
      onClose()
    } catch (e) { setAction(null); setError(failure(`save ${built.server.name}`, e)) } finally { setSaving(false) }
  }
  const remove = async () => {
    if (!entry) return
    setSaving(true); setAction({ kind: 'remove', name: entry.server.name }); setError(null)
    try { onSaved(await requireClient().call('mcp_gateway.remove_server', { name: entry.server.name })); onClose() }
    catch (e) { setAction(null); setError(failure(`remove ${entry.server.name}`, e)) } finally { setSaving(false) }
  }
  const toggleProject = (id: ProjectId, on: boolean) => { const current = form.projects ?? []; patch({ projects: on ? [...current, id] : current.filter((value) => value !== id) }) }
  const toggleHarness = (kind: ProviderKind, on: boolean) => { const current = form.harnesses ?? []; patch({ harnesses: on ? [...current, kind] : current.filter((value) => value !== kind) }) }
  const valueNoun = form.kind === 'stdio' ? 'Environment' : 'Headers'
  const recent = !entry || !operations.data || operations.loading && !operations.data.operations.length ? null
    : operations.data.operations.length ? { state: 'shown' as const, count: operations.data.operations.length } : { state: 'empty' as const }
  return <Sheet open onOpenChange={(open) => { if (!open) onClose() }} width={520} testId="tools-server-sheet">
    <div testId="tools-server-sheet-announcer" role="status" aria-live="polite" aria-label={toolsServerSheetSpoken({ problem, action, recent })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <SheetHeader>
      <SheetTitle>{entry ? `Edit ${entry.server.name}` : found ? `Add ${found.name} from ${agent}` : 'Add server'}</SheetTitle>
      <SheetDescription>{entry ? 'Saving restarts the server. Threads pick up the change on their next turn.' : found ? `Check what ${agent}’s settings say, then add it. It stays off until you switch it on, and ${agent}’s settings stay as they are.` : 'Koko starts the server and lists its tools for the threads you choose.'}</SheetDescription>
    </SheetHeader>
    <SheetPanel testId="tools-server-form">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <Field title="Name" hint="Agents see its tools as name__tool.">
          <TextField testId="tools-form-name" label="Server name" value={form.name} onChange={(name) => patch({ name })} placeholder="github" mono />
        </Field>
        <Segmented testId="tools-form-kind" aria-label="How the server runs" value={form.kind} options={[{ value: 'stdio', label: 'Command' }, { value: 'http', label: 'Web address' }]} onChange={(kind) => patch({ kind: kind as ServerForm['kind'], values: [] })} />
        {form.kind === 'stdio' ? <>
          <Field title="Command" hint="A program on this computer’s PATH, or its full path. ${NAME} reads Koko’s environment.">
            <TextField testId="tools-form-command" label="Command" value={form.command} onChange={(command) => patch({ command })} placeholder="npx" mono />
          </Field>
          <Field title="Arguments" hint="One per line.">
            <TextArea testId="tools-form-args" label="Arguments" value={form.args} onChange={(args) => patch({ args })} minRows={2} maxRows={6} placeholder={'-y\n@modelcontextprotocol/server-github'} />
          </Field>
          <Field title="Working folder" hint="Optional. A full path.">
            <TextField testId="tools-form-cwd" label="Working folder" value={form.cwd} onChange={(cwd) => patch({ cwd })} mono />
          </Field>
          <Field title="Processes" hint="Automatic runs a browser server once per thread, so chats never share its tabs or sign-ins, and any other server once for every thread.">
            <Segmented testId="tools-form-process" aria-label="Processes" value={form.process} options={[{ value: 'auto', label: 'Automatic' }, { value: 'shared', label: 'One shared' }, { value: 'per_thread', label: 'One per thread' }]} onChange={(process) => patch({ process: process as ServerForm['process'] })} />
          </Field>
          <Field title="When idle" hint="Off: stopped after 30 minutes with no thread using it, and started again when one does. On: kept running, for a server that holds state that must stay warm.">
            <Switch testId="tools-form-keep-running" aria-label="Keep running when idle" checked={form.keepRunning} onCheckedChange={(keepRunning) => patch({ keepRunning })} />
          </Field>
        </> : <Field title="Address" hint="https://, or http:// for a server on this computer.">
          <TextField testId="tools-form-url" label="Address" value={form.url} onChange={(url) => patch({ url })} placeholder="https://example.com/mcp" mono />
        </Field>}
        <Field title={valueNoun} hint={form.kind === 'stdio' ? 'Mark tokens and keys secret: Koko keeps them in its encrypted store and never shows them again.' : 'Put a token in a secret header, such as Authorization.'}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {form.values.map((row, index) => <div key={index} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <TextField testId={`tools-form-key-${index}`} label={`${valueNoun} name`} value={row.key} onChange={(key) => setValue(index, { key })} width={150} mono placeholder={form.kind === 'stdio' ? 'GITHUB_TOKEN' : 'Authorization'} />
              <TextField testId={`tools-form-value-${index}`} label={`${row.key || 'Value'} value`} value={row.value} onChange={(value) => setValue(index, { value })} width={190} mono placeholder={row.saved ? (found ? `From ${agent}; type to replace` : 'Saved; type to replace') : ''} />
              <Checkbox testId={`tools-form-secret-${index}`} aria-label={`${row.key || 'Value'} is secret`} checked={row.secret} onCheckedChange={(secret) => setValue(index, { secret, saved: secret && row.saved })} />
              <Label color={t.textSecondary} size={12} lineHeight={18}>Secret</Label>
              <Button size="sm" variant="ghost" testId={`tools-form-remove-${index}`} onClick={() => patch({ values: form.values.filter((_, i) => i !== index) })}>Remove</Button>
            </div>)}
            <div style={{ display: 'flex' }}><Button size="sm" variant="ghost" testId="tools-form-add-value" onClick={() => patch({ values: [...form.values, { key: '', value: '', secret: form.kind === 'http', saved: false }] })}>{form.kind === 'stdio' ? 'Add variable' : 'Add header'}</Button></div>
          </div>
        </Field>
        <Field title="Projects" hint="Threads in these projects can use it.">
          <Segmented testId="tools-form-projects" aria-label="Which projects" value={form.projects ? 'some' : 'all'} options={[{ value: 'all', label: 'Every project' }, { value: 'some', label: 'Only some' }]} onChange={(value) => patch({ projects: value === 'all' ? null : form.projects ?? [] })} />
          {form.projects && <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8 }}>
            {projects.map((project) => <Check key={project.id} testId={`tools-form-project-${project.id}`} label={project.name} checked={form.projects!.includes(project.id)} onChange={(on) => toggleProject(project.id, on)} />)}
          </div>}
        </Field>
        <Field title="Agents" hint="Pi and Antigravity can’t use gateway servers yet.">
          <Segmented testId="tools-form-harnesses" aria-label="Which agents" value={form.harnesses ? 'some' : 'all'} options={[{ value: 'all', label: 'Every agent' }, { value: 'some', label: 'Only some' }]} onChange={(value) => patch({ harnesses: value === 'all' ? null : form.harnesses ?? [] })} />
          {form.harnesses && <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8 }}>
            {GATEWAY_HARNESSES.map((kind) => <Check key={kind} testId={`tools-form-harness-${kind}`} label={PROVIDER_DISPLAY_NAME[kind]} checked={form.harnesses!.includes(kind)} onChange={(on) => toggleHarness(kind, on)} />)}
          </div>}
        </Field>
        {entry && <Field title="Recent calls" hint="Each call is recorded before it is sent. A call cut off by a stop is never sent again.">
          {operations.data?.operations.length
            ? operations.data.operations.map((operation) => { const { line, tone } = operationLine(operation); return <StatusLine key={operation.id} line={line} tone={tone} /> })
            : operations.loading ? (
              <div aria-busy="true" paintTransform={SKELETON_FADE} style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 2, paddingBottom: 2 }}>
                <SkeletonBar width={260} height={12} radius={5} />
                <SkeletonBar width={196} height={12} radius={5} />
              </div>
            ) : <Label color={t.textSecondary} size={14} lineHeight={21.7}>No calls yet.</Label>}
        </Field>}
        {problem && <Label color={t.red} size={14} lineHeight={21.7}>{problem}</Label>}
        {error && <ProblemLine error={error.error} action={error.action} testId="tools-form-error" />}
      </div>
    </SheetPanel>
    <SheetFooter>
      {entry && <Button testId="tools-remove" variant="destructive" disabled={saving} onClick={() => setConfirming(true)}>Remove</Button>}
      <div style={{ flexGrow: 1 }} />
      <SheetClose testId="tools-cancel">Cancel</SheetClose>
      <Button testId="tools-save" variant="primary" busy={saving} onClick={() => void save()}>{entry ? 'Save' : found ? 'Add, switched off' : 'Add'}</Button>
    </SheetFooter>
    {entry && <AlertDialog open={confirming} onOpenChange={setConfirming} width={448} testId="tools-remove-confirm">
      <AlertDialogHeader>
        <AlertDialogTitle>{`Remove ${entry.server.name}?`}</AlertDialogTitle>
        <AlertDialogDescription>Koko stops the server and deletes its saved secrets. Your agents’ own settings stay as they are.</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose variant="outline" testId="tools-remove-cancel">Cancel</AlertDialogClose>
        <AlertDialogClose variant="destructive" testId="tools-remove-yes" onClick={() => void remove()}>{`Remove ${entry.server.name}`}</AlertDialogClose>
      </AlertDialogFooter>
    </AlertDialog>}
  </Sheet>
}

function Field({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
    <Label color={t.text} size={14} lineHeight={21} weight={500}>{title}</Label>
    {children}
    {hint && <Label color={t.textSecondary} size={12} lineHeight={18}>{hint}</Label>}
  </div>
}

function Check({ label, checked, onChange, testId }: { label: string; checked: boolean; onChange: (on: boolean) => void; testId: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Checkbox testId={testId} aria-label={label} checked={checked} onCheckedChange={onChange} /><Label color={t.text} size={14} lineHeight={21}>{label}</Label></div>
}

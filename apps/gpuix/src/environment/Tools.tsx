import { randomUUID } from 'node:crypto'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { isFreeChatProject, scheduleRepoState, type PortForward, type PreviewServer, type PreviewServersListResult, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { DOCK_ICONS } from '../dock/icons.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { N } from '../nav/glyphs.ts'
import { goPage } from '../nav/history.ts'
import { Dialog, DialogHeader, Menu, MenuItem, Tip } from '../nav/overlay.tsx'
import { writeClipboardText } from '../platform/os.ts'
import { discoveredServers, startServerDiscovery, type MachineServers } from '../preview/discovery.ts'
import { usePorts } from '../preview/ports.ts'
import { addressPath, forwardedAddress, forwardPort } from '../preview/remote.ts'
import { forwardOf } from '../preview/slow.ts'
import { openPreview, showPreview } from '../preview/store.ts'
import { machineNameOf, problemLine } from '../problems/describe.ts'
import { toastProblem } from '../problems/toast.ts'
import { listLine } from '../schedules/format.ts'
import { belongsToThread, listKey, type ListedSchedule } from '../schedules/homes.ts'
import { machinesNow, newSchedule, openSchedule, refreshSchedules, runScheduleNow, setScheduleEnabled, useSchedules, useSchedulesFeed } from '../schedules/store.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { load, save } from '../shell/persist.ts'
import { toast } from '../shell/toasts.tsx'
import { ownProjectId, requireClient, requireThreadClient, threadSyncKey, useApp, useThreadLive } from '../state.ts'
import { FONT_MONO } from '../theme.ts'
import { runInFreshTerminal } from '../transcript/runInTerminal.ts'
import { Label, useTheme } from '../ui.tsx'
import { DetailRow, DetailSection, EmptyDetail } from './detailParts.tsx'
import { PROJECT_SCRIPTS_FILE, readProjectScripts, scriptIssue, type ProjectScript } from './projectScripts.ts'
import { closeEnvironmentPanel } from './store.ts'
import { A } from '../motion/actionGlyphs.ts'

interface Props { thread: Thread; machineId?: string; scope: string }

function useOnline({ thread, machineId }: Props) {
  const connected = useApp((s) => s.status === 'open')
  const reachable = useThreadLive(thread.id, machineId)
  return machineId ? reachable : connected
}

export function ToolRow({ row, label, testId, children, icon = N.ellipsis }: {
  row: ReactNode; label: string; testId: string; children: ReactNode; icon?: string
}) {
  return <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
    <div style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{row}</div>
    <Menu align="end" fit="switch" width={232} panel={{ maxHeight: 320, overflowY: 'auto' }} testId={testId}
      trigger={() => <Tip label={label} side="left" size={24}><IconButton icon={icon} label={label} size="sm" /></Tip>}>
      {children}
    </Menu>
  </div>
}

type ScriptDialog = { kind: 'edit' | 'delete' | 'run'; script: ProjectScript } | { kind: 'import'; choices: Omit<ProjectScript, 'id'>[] }

export function ScriptsDetails(props: Props) {
  const project = ownProjectId(props.thread)
  if (isFreeChatProject(project)) return <EmptyDetail id="scripts" message="Scripts require a project" />
  const storage = `koko.env.projectScripts.${threadSyncKey(project, props.machineId)}`
  return <ProjectScripts key={storage} {...props} storage={storage} />
}

function ProjectScripts(props: Props & { storage: string }) {
  const t = useTheme()
  const { storage, thread, machineId } = props
  const [scripts, setScripts] = useState(() => load<ProjectScript[]>(storage, []))
  const [dialog, setDialog] = useState<ScriptDialog>()
  const [expanded, setExpanded] = useState(false)
  const [importError, setImportError] = useState<string>()
  const [reading, setReading] = useState(false)
  const online = useOnline(props)
  const runnable = online && !thread.read_only && !thread.moved && thread.status !== 'archived'
  const preferred = scripts[0]
  const add = (name = '', command = '') => setDialog({ kind: 'edit', script: { id: '', name, command } })
  const commit = (next: ProjectScript[]) => {
    save(storage, next)
    setScripts(next)
    setExpanded(false)
    setDialog(undefined)
  }
  const readScripts = async () => {
    setImportError(undefined)
    setReading(true)
    try {
      const file = await requireThreadClient(thread.id, machineId).call('threads.files.read', { thread_id: thread.id, path: PROJECT_SCRIPTS_FILE, max_bytes: 65536 })
      if (file.binary || file.truncated) throw new Error('Expected a text file no larger than 64 KB.')
      setDialog({ kind: 'import', choices: readProjectScripts(file.content) })
    } catch (error) {
      setImportError(error instanceof SyntaxError ? `Check the JSON syntax in ${PROJECT_SCRIPTS_FILE}.`
        : problemLine(error, { action: `read ${PROJECT_SCRIPTS_FILE} from the workspace root` }))
    } finally { setReading(false) }
  }
  const close = () => setDialog(undefined)
  return <>
    <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
      <div style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        {expanded ? <DetailRow icon={DOCK_ICONS.terminal} label="Project scripts" disabled={reading} onClick={() => setExpanded(false)} />
          : <DetailRow icon={preferred ? DOCK_ICONS.terminal : N.plus} label={preferred ? `Run ${preferred.name}` : 'Add project script'}
            testId={preferred ? 'environment-script-run' : 'environment-script-add'} disabled={!!preferred && !runnable}
            onClick={() => preferred ? setDialog({ kind: 'run', script: preferred }) : add()} />}
      </div>
      <IconButton testId="environment-scripts-menu" icon={expanded ? N.chevronDown : N.chevronRight} size="sm"
        label={expanded ? 'Collapse project scripts' : 'Show project scripts'} disabled={reading}
        onClick={() => { setImportError(undefined); setExpanded(!expanded) }} />
    </div>
    {expanded && <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 12, flexShrink: 0 }}>
      {scripts.map((script) => <ToolRow key={script.id} testId={`environment-script-${script.id}`} label={`Manage ${script.name}`} row={
        <DetailRow label={script.name} icon={DOCK_ICONS.terminal} tooltip={runnable ? script.command : 'This thread needs an available terminal'}
          trailing={script === preferred && <Label color={t.textSecondary} size={12}>Preferred</Label>}
          disabled={!runnable || reading} onClick={() => setDialog({ kind: 'run', script })} />
      }>
        <MenuItem id="prefer" label="Make preferred" disabled={script === preferred} testId={`environment-script-prefer-${script.id}`}
          onSelect={() => commit([script, ...scripts.filter((s) => s !== script)])} />
        <MenuItem id="edit" icon={A.editScript} label="Edit script…" testId={`environment-script-edit-${script.id}`} onSelect={() => setDialog({ kind: 'edit', script })} />
        <MenuItem id="delete" icon={A.deleteScript} label="Delete script…" destructive testId={`environment-script-delete-${script.id}`} onSelect={() => setDialog({ kind: 'delete', script })} />
      </ToolRow>)}
      <DetailRow icon={N.plus} label="Add project script…" testId="environment-scripts-add" disabled={reading} onClick={() => add()} />
      <DetailRow icon={N.download} label={`Import from ${PROJECT_SCRIPTS_FILE}…`} testId="environment-scripts-import"
        detail={online ? importError : 'Reconnect to import scripts.'} spinning={reading} disabled={reading || !online} onClick={() => void readScripts()} />
    </div>}
    {dialog?.kind === 'import' ? <Dialog width={400} onClose={close} testId="environment-scripts-choices">
      <DialogHeader title="Import a project script" description="Choose a command to review before saving it." onClose={close} />
      <div style={{ display: 'flex', flexDirection: 'column', padding: 12, maxHeight: 300, overflowY: 'scroll' }}>
        {dialog.choices.map(({ name, command }, i) => <DetailRow key={i} label={name} icon={DOCK_ICONS.terminal} detail={command}
          testId={`environment-scripts-choice-${i}`} onClick={() => add(name, command)} />)}
      </div>
    </Dialog> : dialog && <ScriptPrompt dialog={dialog} scripts={scripts} commit={commit} thread={thread} machineId={machineId} runnable={runnable} close={close} />}
  </>
}

function ScriptPrompt({ dialog, scripts, commit, close, thread, machineId, runnable }: {
  dialog: Exclude<ScriptDialog, { kind: 'import' }>; scripts: ProjectScript[]; commit: (scripts: ProjectScript[]) => void
  close: () => void; thread: Thread; machineId?: string; runnable: boolean
}) {
  const t = useTheme()
  const { kind, script } = dialog
  const [name, setName] = useState(script.name)
  const [command, setCommand] = useState(script.command)
  const running = useRef(false)
  const issue = scriptIssue(name, command) ?? (scripts.some((s) => s.id !== script.id && s.name === name.trim()) ? 'Choose a different script name.' : undefined)
  const title = kind === 'run' ? `Run ${name}?` : kind === 'delete' ? `Delete ${name}?` : script.id ? 'Edit project script' : 'Add project script'
  const description = kind === 'run' ? `${machineNameOf(machineId) ?? (machineId || 'This computer')} · ${thread.cwd}`
    : kind === 'delete' ? 'This removes the saved command, not the project files.' : 'Saved for this project. Runs only when you choose Run.'
  const submit = () => {
    if (kind === 'delete') return commit(scripts.filter((s) => s !== script))
    if (issue) return
    if (kind === 'edit') {
      const next = { id: script.id || randomUUID(), name: name.trim(), command }
      return commit(script.id ? scripts.map((s) => s === script ? next : s) : [...scripts, next])
    }
    if (!runnable || running.current) return
    running.current = true
    close()
    closeEnvironmentPanel()
    void runInFreshTerminal(thread.id, command, machineId).catch((error) => toastProblem(error, { action: 'run the script' }))
  }
  return <Dialog width={420} onClose={close} testId="environment-script-dialog">
    <DialogHeader title={title} description={description} onClose={close} />
    <div style={{ display: 'flex', flexDirection: 'column', padding: 16, paddingTop: 6, gap: 8 }}>
      {kind === 'edit' ? <>
        <Label color={t.textSecondary} size={12}>Name</Label>
        <TextField label="Name" testId="environment-script-name" autoFocus value={name} onChange={setName} />
        <Label color={t.textSecondary} size={12}>Command</Label>
        <TextArea label="Command" testId="environment-script-command" style={{ fontFamily: FONT_MONO }} minRows={2} maxRows={6} value={command} onChange={setCommand} />
      </> : <div style={{ maxHeight: 176, overflowY: 'scroll' }}><Label color={t.text} font={FONT_MONO} size={13} lineHeight={19}>{command}</Label></div>}
      {kind !== 'delete' && issue && !!name && !!command && <Label color={t.red} size={12}>{issue}</Label>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
        <Button variant="ghost" onClick={close}>Cancel</Button>
        <Button disabled={kind !== 'delete' && (!!issue || (kind === 'run' && !runnable))} variant={kind === 'delete' ? 'destructive' : 'secondary'}
          testId={`environment-script-${kind === 'edit' ? 'save' : `confirm-${kind}`}`} onClick={submit}>
          {kind === 'delete' ? 'Delete' : kind === 'run' ? 'Run in terminal' : 'Save'}
        </Button>
      </div>
    </div>
  </Dialog>
}

export function ServersDetails(props: Props & { showEmpty: boolean }) {
  const { thread: { id, cwd }, machineId } = props
  const online = useOnline(props)
  const visible = useSyncExternalStore(onWindowVisibility, isWindowVisible)
  const [results, setResults] = useState<MachineServers[]>([])
  const [reload, setReload] = useState(0)
  const [all, setAll] = useState(false)
  const name = machineNameOf(machineId) ?? (machineId || 'This computer')
  useEffect(() => {
    if (!visible || !online) return
    return startServerDiscovery([{ machineId: machineId ?? 'local', name, isLocal: !machineId, offline: false, roots: [cwd] }],
      () => requireThreadClient(id, machineId).callRaw('previews.servers.list', { thread_id: id }, 6000) as Promise<PreviewServersListResult>, setResults, { pollMs: props.showEmpty ? 3000 : 15000 })
  }, [id, cwd, machineId, name, reload, visible, online, props.showEmpty])
  const result = results[0]
  const discovered = discoveredServers(results)
  const servers = props.showEmpty ? discovered : discovered.filter(server => server.in_project)
  if (!props.showEmpty && (!online || !servers.length)) return <EmptyDetail id="servers" />
  const Rows = machineId && activeEnvironment().local ? RemoteServers : ServerList
  return <DetailSection id="servers" title="Servers" scope={props.scope} summary={servers.length ? String(servers.length) : undefined} defaultOpen={false}>
    {!online ? <DetailRow icon={N.laptop} label={`${name} is offline`} />
      : !result || result.phase === 'loading' ? <DetailRow icon={N.refresh} spinning label="Looking for servers…" />
      : result.phase === 'error' ? <DetailRow icon={N.refresh} label="Retry server discovery" detail={result.error} onClick={() => setReload((n) => n + 1)} testId="environment-servers-retry" />
      : !servers.length ? <DetailRow icon={N.globe} label="No running servers" tooltip={`No web servers detected on ${name}`} />
      : <Rows id={id} machineId={machineId} servers={all ? servers : servers.slice(0, 4)} />}
    {servers.length > 4 && <DetailRow label={all ? 'Show fewer' : `Show ${servers.length - 4} more`} testId="environment-servers-more" onClick={() => setAll(!all)} />}
  </DetailSection>
}

interface ServerProps { id: string; machineId?: string; servers: PreviewServer[] }

function RemoteServers(props: ServerProps) {
  const ports = usePorts(props.id)
  return <ServerList {...props} {...ports} />
}

function ServerList({ id, machineId, servers, forwards, stop }: ServerProps & { forwards?: PortForward[]; stop?: (id: string) => Promise<void> }) {
  const [busy, setBusy] = useState<number>()
  const open = (server: PreviewServer, launch: boolean) => {
    closeEnvironmentPanel()
    showPreview(id)
    void openPreview(id, server.url, false, launch)
  }
  return <>{servers.map((server) => {
    const { port, url } = server
    const forward = machineId && forwards ? forwardOf(forwards, { id: machineId, port }) : undefined
    const address = forward ? forwardedAddress(forward, addressPath(url), url.startsWith('https:') ? 'https' : 'http') : url
    const toggle = async () => {
      if (!machineId || !stop || busy !== undefined) return
      setBusy(port)
      try {
        if (forward) await stop(forward.id)
        else await forwardPort(requireClient(), machineId, port, 'manual')
      } catch (error) { toastProblem(error, { action: forward ? 'stop forwarding the port' : 'forward the port' }) }
      finally { setBusy(undefined) }
    }
    const label = `${port} · ${server.framework || server.title || server.process_name || server.host}`
    const where = server.in_project ? 'Project' : machineNameOf(machineId) ?? (machineId || 'This computer')
    return <ToolRow key={url} label={`Port ${port} actions`} testId={`environment-server-menu-${port}`} row={
      <DetailRow icon={server.in_project ? N.globe : N.laptop} label={label} tooltip={`${where} · ${url}${server.title ? ` · ${server.title}` : ''}`}
        spinning={busy === port} testId={`environment-server-${port}`} onClick={() => open(server, false)} detail={forward ? `Forwarded to localhost:${forward.local_port}` : undefined} />
    }>
      <MenuItem id="browser" icon={N.external} label="Open in browser" testId={`environment-server-browser-${port}`} onSelect={() => open(server, true)} />
      <MenuItem id="copy" icon={N.copy} label={forward ? 'Copy forwarded URL' : 'Copy URL'} testId={`environment-server-copy-${port}`}
        onSelect={() => void writeClipboardText(address).then(() => toast.success('URL copied'), (error) => toastProblem(error, { action: 'copy the URL' }))} />
      {forwards && <MenuItem id="forward" icon={N.globe} label={forward ? 'Stop forwarding' : 'Forward port'} testId={`environment-server-forward-${port}`}
        disabled={busy !== undefined} onSelect={() => void toggle()} />}
    </ToolRow>
  })}</>
}

export function AutomationDetails(props: Props & { showEmpty: boolean }) {
  const { thread, machineId, scope } = props
  const online = useOnline(props)
  useSchedulesFeed(machineId)
  const { schedules, loaded, error, holderErrors } = useSchedules((s) => s)
  const localId = machinesNow().localId
  const matching = Object.values(schedules).filter((s) => belongsToThread(s, thread.id, machineId, localId))
  const failure = (machineId && holderErrors[machineId]) || error
  const pending = !loaded || (machineId && !(machineId in holderErrors))
  if (!props.showEmpty && !matching.length) return <EmptyDetail id="automations" />
  const canCreate = online && !thread.read_only && !thread.moved && thread.status !== 'archived' && !isFreeChatProject(ownProjectId(thread))
  const create = () => {
    newSchedule('', ownProjectId(thread), { target: { thread, holder: machineId ?? '' } })
    closeEnvironmentPanel()
    goPage('schedules')
  }
  return <DetailSection id="automations" title="Automations" scope={scope} summary={matching.length ? String(matching.length) : undefined} defaultOpen={false} actions={<>
    <Tip label="Manage schedules" side="left" size={24}><IconButton size="sm" label="Manage schedules" testId="environment-automations-manage" icon={A.manageSchedule}
      onClick={() => { openSchedule(null); closeEnvironmentPanel(); goPage('schedules') }} /></Tip>
    <Tip label={canCreate ? 'New automation' : 'Requires an active project thread'} side="left" size={24}><IconButton size="sm" label="New automation" testId="environment-automations-add" icon={A.newAutomation} onClick={create} disabled={!canCreate} /></Tip>
  </>}>
    {matching.map((schedule) => <Automation key={listKey(schedule.holder, schedule.id)} schedule={schedule} />)}
    {failure ? <DetailRow icon={N.refresh} label="Retry loading schedules" detail={problemLine(failure.error, { action: failure.action })}
      testId="environment-automations-retry" onClick={() => void refreshSchedules(machineId)} />
      : !matching.length && <DetailRow icon={pending ? N.refresh : N.clock} spinning={!!pending} label={pending ? 'Loading schedules…' : 'No automations for this thread'} />}
  </DetailSection>
}

function Automation({ schedule }: { schedule: ListedSchedule }) {
  const [busy, setBusy] = useState(false)
  const key = listKey(schedule.holder, schedule.id)
  const { last_run: last, enabled, repo } = schedule
  const running = last?.outcome === 'starting' || (last?.outcome === 'started' && !last.ended_at)
  const blocked = !!repo && scheduleRepoState(repo) !== 'approved'
  const disabled = busy || schedule.unavailable || blocked || !!schedule.moved_thread
  const edit = () => {
    openSchedule(key)
    closeEnvironmentPanel()
    goPage('schedules')
  }
  const act = async (run: boolean) => {
    if (busy) return
    setBusy(true)
    try {
      if (run) await runScheduleNow(schedule)
      else await setScheduleEnabled(schedule, !enabled)
    } finally { setBusy(false) }
  }
  const detail = blocked ? 'Review shared schedule' : running ? 'Running' : listLine(schedule, { away: schedule.unavailable ? machineNameOf(schedule.holder) || schedule.holder : undefined }).text
  return <ToolRow label="Automation actions" testId={`environment-automation-menu-${key}`} row={
    <DetailRow label={schedule.name} tooltip={schedule.name} detail={detail} icon={N.clock} spinning={busy || running}
      onClick={edit} testId={`environment-automation-${key}`} />
  }>
    <MenuItem id="edit" icon={A.manageSchedule} label="Manage schedule" onSelect={edit} />
    <MenuItem id="run" label="Run now" disabled={disabled || running} testId={`environment-automation-run-${key}`} onSelect={() => void act(true)} />
    <MenuItem id="toggle" label={enabled ? 'Pause' : 'Resume'} disabled={disabled} testId={`environment-automation-toggle-${key}`} onSelect={() => void act(false)} />
  </ToolRow>
}

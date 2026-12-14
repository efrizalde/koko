import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { machineMemoryKey } from '../../../../packages/koko-client/src/machineTarget.ts'
import { isFreeChatProject, type MachineId, type ProviderStatus } from '../../../../packages/koko-client/src/types.ts'
import { getData } from '../composer/store.ts'
import { offlineSentence, orNullWhenAway } from '../machines/away.ts'
import { machineHub } from '../machines/index.ts'
import { machineNameOf } from '../problems/describe.ts'
import { problemSentence } from '../problems/sentence.ts'
import { getFocusedPaneId, getState, localClient, machineOfProjectId, subscribe, type StateThread } from '../state.ts'
import { getNav, setNav, type NavState } from './store.ts'

type Scope = NonNullable<NavState['sessions']>
export interface SessionSource {
  client: KokoClient | null
  machineId: MachineId | undefined
  providers: ProviderStatus[]
  loading: boolean
  error: string | null
  reload: () => void
}

const draftScopes = new Map<string, Scope>()
const NO_PROVIDERS: ProviderStatus[] = []
const noop = () => {}

function primaryMachineId(): MachineId | undefined {
  const info = localClient()?.info
  return info?.machine_id || info?.environment_id || machineHub().localMachineId
}

function logicalProject(projectId: string) {
  return machineHub().view().projects.find((project) => project.instances.some((instance) => instance.project.id === projectId))
}

export function openSessionScope(projectId?: string | null, machineId?: MachineId) {
  const project = projectId && !isFreeChatProject(projectId) ? projectId : null
  const owner = machineId ?? (project ? machineOfProjectId(project) ?? primaryMachineId() : undefined)
  const logical = project && machineId ? logicalProject(project) : undefined
  const primary = logical ? primaryMachineId() : undefined
  const listed = logical?.instances.find((instance) => instance.machineId === primary)?.project.id ?? logical?.primary.project.id ?? project
  setNav({ sessions: { projectId: listed, ...(owner ? { machineId: owner } : {}) } })
}

/** Launcher actions outside the composer use its effective machine, not its last remembered pick. */
export function registerDraftSessionScope(paneId: string, projectId: string | null, machineId: MachineId) {
  const scope = { projectId, machineId }
  draftScopes.set(paneId, scope)
  return () => { if (draftScopes.get(paneId) === scope) draftScopes.delete(paneId) }
}

export function openCurrentSessions() {
  const { selectedId, selectedMachineId, threads, open, draft: entry } = getState()
  if (selectedId) {
    const child = getNav().children[selectedId] as StateThread | undefined
    const thread = threads.find((t) => t.id === selectedId && t.machineId === selectedMachineId)
      ?? (child?.machineId === selectedMachineId ? child : undefined)
      ?? (open.thread?.id === selectedId ? open.thread : undefined)
    openSessionScope(thread?.project_id, selectedMachineId ?? primaryMachineId())
    return
  }
  const live = draftScopes.get(getFocusedPaneId())
  if (live) {
    openSessionScope(live.projectId, live.machineId)
    return
  }
  const draft = getData().draft
  const projectId = entry.projectId ?? draft.projectId
  const logical = projectId && !isFreeChatProject(projectId) ? logicalProject(projectId) : null
  const key = logical || !projectId || isFreeChatProject(projectId) ? machineMemoryKey(logical) : undefined
  const owner = key ? draft.machineManual?.[key] ?? draft.machines?.[key] : undefined
  openSessionScope(projectId, entry.purpose === 'coordinator' ? primaryMachineId() : owner)
}

/** The id on the source machine, which can differ from the merged sidebar row's id. */
export function sessionProjectId(projectId: string | null, machineId: MachineId | undefined): string | null {
  if (!projectId || isFreeChatProject(projectId)) return null
  if (!machineId) return projectId
  return logicalProject(projectId)?.instances.find((instance) => instance.machineId === machineId)?.project.id ?? projectId
}

function sessionHandle(machineId: MachineId | undefined): KokoClient | null {
  if (!machineId || machineId === primaryMachineId()) return localClient()
  return orNullWhenAway(() => machineHub().set.handleFor(machineId))
}

export function sessionClient(machineId: MachineId | undefined): KokoClient | null {
  const client = sessionHandle(machineId)
  return client?.status === 'open' ? client : null
}

export function useSessionSource(scope: Scope, projectId: string | null): SessionSource {
  const machineId = useMemo(() => scope.machineId ?? (scope.projectId ? machineOfProjectId(scope.projectId) : undefined) ?? primaryMachineId(), [scope])
  const subscribeHandles = useCallback((listener: () => void) => {
    const offApp = subscribe(listener)
    const offMachines = machineHub().onMachinesChanged(listener)
    return () => { offApp(); offMachines() }
  }, [])
  const handle = useSyncExternalStore(subscribeHandles, () => sessionHandle(machineId))
  const subscribeStatus = useCallback((listener: () => void) => handle?.onStatus(listener) ?? noop, [handle])
  const connection = useSyncExternalStore(subscribeStatus, () => handle?.status === 'open' ? handle.info ?? handle : null)
  const client = connection ? handle : null
  const ownProjectId = useMemo(() => sessionProjectId(projectId, machineId), [projectId, machineId, connection])
  const requests = useMemo(() => new Map<string | null, Promise<ProviderStatus[]>>(), [scope, client, connection])
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ request: Promise<ProviderStatus[]>; providers: ProviderStatus[]; error: string | null } | null>(null)
  const reload = useCallback(() => {
    requests.delete(ownProjectId)
    setAttempt((current) => current + 1)
  }, [requests, ownProjectId])

  useEffect(() => {
    if (!client) return
    let request = requests.get(ownProjectId)
    if (!request) {
      request = client.call('providers.list', ownProjectId ? { project_id: ownProjectId } : {}).then((response) => response.providers)
      requests.set(ownProjectId, request)
    }
    let live = true
    const pending = request
    void pending.then(
      (providers) => { if (live) setResult({ request: pending, providers, error: null }) },
      (error) => { if (live) setResult({ request: pending, providers: NO_PROVIDERS, error: problemSentence(error, { action: 'find agents with saved sessions' }) }) },
    )
    return () => { live = false }
  }, [attempt, client, requests, ownProjectId])

  const shown = result && result.request === requests.get(ownProjectId) ? result : null
  return {
    client,
    machineId,
    providers: shown?.providers ?? NO_PROVIDERS,
    loading: !!client && !shown,
    error: client ? shown?.error ?? null : offlineSentence(machineNameOf(machineId)),
    reload,
  }
}

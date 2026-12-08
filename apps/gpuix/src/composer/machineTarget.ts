// Where the composer's next new chat runs (design §6.1, Q35). With one machine none of this costs anything: `useMachineTarget`
// answers a shared, frozen "this machine" and the composer looks as it always did. With several, it works out the picker's rows,
// the default (the last machine used for the project, else the machine you are at) and the machine's own agent lists.
import { problemLine } from '../problems/describe.ts'
import { useEffect, useMemo, useState } from 'react'
import {
  machineChoices, machineMemoryKey, machineReachable, resolveMachine, showMachinePicker, type MachineChoice,
} from '../../../../packages/koko-client/src/machineTarget.ts'
import type { MachineId, ProjectId, ProvisionPlan } from '../../../../packages/koko-client/src/types.ts'
import { machineHub, useMachines } from '../machines/index.ts'
import { getFocusedPaneId, useApp, usePaneId } from '../state.ts'
import { getData, loadMachineLists, patchDraft, useComposer, type RemoteLists } from './store.ts'
import { groupPathsFromPlan, groupPathsKey, readGroupPaths } from './groupPaths.ts'
import { draftAccountOn } from './draftAccount.ts'

export interface MachineTarget {
  /** Show the picker chip: there is a real choice. */
  show: boolean
  choices: readonly MachineChoice[]
  /** The machine the next chat goes to; unset with one machine. */
  chosen?: MachineChoice
  /** The chosen machine, or `undefined` for the one the user is at (the common case). */
  machineId?: MachineId
  /** The chat is made on another machine (even without a picker: a project only that machine has). */
  remote: boolean
  /** The chosen machine can be reached now; if not, the send waits in the outbox. */
  reachable: boolean
  /** The key the pick is remembered under: the logical project, or the free chat's. */
  key: string
  projectId?: ProjectId
  sourceMachineId?: MachineId
  groupPathsReady?: boolean
  groupPathsError?: string
}

const SOLO: MachineTarget = Object.freeze({ show: false, choices: [], remote: false, reachable: true, key: 'free' })

/** `projectId` is the listed project (the machine you are at's when it has one); `null` is a free chat. */
export function useMachineTarget(projectId: ProjectId | null | undefined, enabled = true): MachineTarget {
  const paneId = usePaneId()
  const rows = useMachines()
  const picked = useComposer((d) => d.draft.machines)
  const paths = useComposer((d) => d.draft.groupPaths)
  const [mappingError, setMappingError] = useState<{ key: string; error: string } | null>(null)
  // A project's checkouts change with the lists; re-derive when they do.
  const projects = useApp((s) => s.projects)
  const target = useMemo(() => {
    if (!enabled || rows.length < 2) return SOLO
    const logical = projectId ? machineHub().view().projects.find((item) => item.instances.some((instance) => instance.project.id === projectId)) ?? null : null
    // A project the merged view does not know yet must not read as a free chat.
    if (projectId && !logical) return SOLO
    const source = logical?.instances.find((instance) => instance.project.id === projectId)
    const choices = machineChoices({ machines: rows, project: logical, sourceProject: source?.project })
    const key = machineMemoryKey(logical)
    const chosen = resolveMachine(choices, picked?.[key], picked?.[key])
    if (!chosen) return { ...SOLO, key }
    return {
      show: showMachinePicker(choices, logical),
      choices,
      ...(projectId ? { projectId } : {}),
      ...(source ? { sourceMachineId: source.machineId } : {}),
      chosen,
      ...(chosen.isLocal ? {} : { machineId: chosen.machineId }),
      remote: !chosen.isLocal,
      reachable: chosen.state === 'online',
      key,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, projectId, picked, projects, enabled])
  const mapKey = groupPathsKey(target.key, projectId ?? '', target.chosen?.machineId ?? '')
  const needsPaths = target.remote && target.chosen?.project?.kind === 'group' && target.chosen.machineId !== target.sourceMachineId
  const ready = !needsPaths || !!paths?.[mapKey]
  useEffect(() => {
    if (ready || !projectId || !target.chosen) return
    let live = true
    void loadGroupPaths(projectId, target.chosen.machineId, paneId).catch((error) => {
      if (live) setMappingError({ key: mapKey, error: problemLine(error, { action: 'reach the project on that machine' }) })
    })
    return () => { live = false }
  }, [ready, projectId, target.chosen?.machineId, mapKey, paneId, rows])
  return needsPaths ? { ...target, groupPathsReady: ready, ...(!ready && mappingError?.key === mapKey ? { groupPathsError: mappingError.error } : {}) } : target
}

const pathLoads = new Map<string, Promise<void>>()
/** Store mappings in the pane that requested them, even if focus moves during the probe. */
export function loadGroupPaths(projectId: string, machineId: string, paneId: string, plan?: ProvisionPlan): Promise<void> {
  const hub = machineHub()
  const logical = hub.view().projects.find((item) => item.instances.some((instance) => instance.project.id === projectId))
  if (!logical) return Promise.reject(new Error('The project list has not refreshed yet.'))
  const key = groupPathsKey(logical.key, projectId, machineId)
  if (getData(paneId).draft.groupPaths?.[key]) return Promise.resolve()
  const pendingKey = `${paneId}:${projectId}:${key}`
  const pending = pathLoads.get(pendingKey)
  if (pending) return pending
  const source = logical.instances.find((item) => item.project.id === projectId)
  const target = logical.instances.find((item) => item.machineId === machineId)
  const planned = plan?.project_id === projectId && plan.target.id === machineId && source?.project.kind === 'group' && target
    ? Promise.resolve().then(() => groupPathsFromPlan(source.project, target.project, plan)) : null
  const load = (planned ?? readGroupPaths(logical, projectId, machineId, (id) => hub.clientFor(id))).then((paths) => {
    if (paths) patchDraft({ groupPaths: { ...getData(paneId).draft.groupPaths, [key]: paths } }, paneId)
  }).finally(() => { pathLoads.delete(pendingKey) })
  pathLoads.set(pendingKey, load)
  return load
}

/** The accounts the composer holds for a machine: the machine you are at's own, another's as last read from it. */
function accountsOf(machineId: MachineId | undefined, paneId: string) {
  const data = getData(paneId)
  return !machineId || machineId === machineHub().localMachineId ? data.accounts : data.remote[machineId]?.accounts ?? []
}

/** Pick (and so remember) the machine for a project's next chats. `from` is the machine the chip showed until now. */
export function chooseMachine(key: string, machineId: MachineId, paneId = getFocusedPaneId(), from?: MachineId) {
  const draft = getData(paneId).draft
  const previous = from ?? draft.machines?.[key]
  // A branch picked from one machine's list means nothing on another's.
  patchDraft({ machines: { ...draft.machines, [key]: machineId }, baseBranch: null }, paneId)
  // Nor does an account id: the draft takes the same account there, else that machine's defaults.
  const provider = draft.provider
  // No pick yet is the machine you are at (`resolveMachine`); the send re-picks the same machine, which changes nothing.
  if (!provider || (previous ?? machineHub().localMachineId) === machineId) return
  const source = accountsOf(previous, paneId)
  const follow = () => {
    const now = getData(paneId).draft
    if (now.provider !== provider || now.machines?.[key] !== machineId) return true
    const mapped = draftAccountOn(provider, source, accountsOf(machineId, paneId))
    if (mapped) patchDraft({ provider: mapped }, paneId)
    return !!mapped
  }
  // Another machine's accounts may still be on their way: map once they are read.
  if (!follow() && machineId !== machineHub().localMachineId) void loadMachineLists(machineId).then(follow)
}

const NO_PROVIDERS: RemoteLists['providers'] = []
const NO_ACCOUNTS: RemoteLists['accounts'] = []

/**
 * The agents, accounts and settings the composer offers for a machine: the machine you are at reads the composer's own, another
 * machine's come from that machine (`providers.list` there), so changing the machine changes the harness and model chips.
 */
export function useMachineLists(machineId: MachineId | undefined) {
  const providers = useComposer((d) => (machineId ? d.remote[machineId]?.providers ?? NO_PROVIDERS : d.providers))
  const accounts = useComposer((d) => (machineId ? d.remote[machineId]?.accounts ?? NO_ACCOUNTS : d.accounts))
  const settings = useComposer((d) => (machineId ? d.remote[machineId]?.settings ?? null : d.settings))
  const loading = useComposer((d) => (machineId ? d.remote[machineId]?.loading ?? false : d.providersLoading))
  const loaded = useComposer((d) => (machineId ? d.remote[machineId]?.loaded ?? false : true))
  const status = useMachines().find((row) => row.machineId === machineId)?.status
  const reachable = status ? machineReachable(status) : false
  useEffect(() => {
    if (machineId && reachable) void loadMachineLists(machineId)
  }, [machineId, reachable])
  return { providers, accounts, settings, loading, loaded }
}

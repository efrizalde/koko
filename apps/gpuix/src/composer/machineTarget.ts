// Where the composer's next new chat runs (design §6.1, Q35). With one machine none of this costs anything: `useMachineTarget`
// answers a shared, frozen "this machine" and the composer looks as it always did. With several, it works out the picker's rows,
// the default (the last machine used for the project, else the machine you are at) and the machine's own agent lists.
import { problemLine } from '../problems/describe.ts'
import { useEffect, useMemo, useState } from 'react'
import { accountEligibility, type Eligibility } from '../../../../packages/koko-client/src/machineBalance.ts'
import {
  machineChoices, machineMemoryKey, machineReachable, resolveTarget, showMachinePicker, type MachineChoice,
} from '../../../../packages/koko-client/src/machineTarget.ts'
import type { MachineId, ProjectId, ProvisionPlan } from '../../../../packages/koko-client/src/types.ts'
import { useBalancePrefs } from '../machines/balancePrefs.ts'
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
  /** Balancing picked the machine (no manual pick stands): the chip says so, with `reason`. */
  auto?: boolean
  /** Why balancing picked it, one plain sentence. */
  reason?: string
  /** Balancing is on for this draft: the picker offers the Auto row. */
  balancing?: boolean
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
  const manual = useComposer((d) => d.draft.machineManual)
  const paths = useComposer((d) => d.draft.groupPaths)
  const prefs = useBalancePrefs()
  const providers = useComposer((d) => d.providers)
  const accounts = useComposer((d) => d.accounts)
  const remote = useComposer((d) => d.remote)
  const draftProvider = useComposer((d) => d.draft.provider)
  const draftModels = useComposer((d) => d.draft.models)
  const [mappingError, setMappingError] = useState<{ key: string; error: string } | null>(null)
  // A project's checkouts change with the lists; re-derive when they do.
  const projects = useApp((s) => s.projects)
  const target = useMemo(() => {
    if (!enabled || rows.length < 2) return SOLO
    const view = machineHub().view()
    const logical = projectId ? view.projects.find((item) => item.instances.some((instance) => instance.project.id === projectId)) ?? null : null
    // A project the merged view does not know yet must not read as a free chat.
    if (projectId && !logical) return SOLO
    const source = logical?.instances.find((instance) => instance.project.id === projectId)
    const choices = machineChoices({ machines: rows, project: logical, sourceProject: source?.project })
    const key = machineMemoryKey(logical)
    // Which machines can run the chosen model, and how busy each one is. Eligibility counts with
    // balancing off too, so a default known to lack an account does not strand the new thread.
    const kind = draftProvider?.kind ?? null
    const model = kind ? draftModels[kind]?.model ?? null : null
    const eligibility = new Map<MachineId, Eligibility>()
    const load = new Map<MachineId, number>()
    for (const entry of view.threads.all) {
      if (entry.thread.status === 'running') load.set(entry.machineId, (load.get(entry.machineId) ?? 0) + 1)
    }
    for (const choice of choices) {
      if (choice.isLocal) eligibility.set(choice.machineId, accountEligibility({ loaded: true, providers, accounts, kind, model }))
      else {
        const lists = remote[choice.machineId]
        eligibility.set(choice.machineId, accountEligibility({ loaded: !!lists?.loaded, providers: lists?.providers ?? [], accounts: lists?.accounts ?? [], kind, model }))
      }
    }
    const resolved = resolveTarget(choices, {
      manual: manual?.[key] ?? null,
      remembered: picked?.[key] ?? null,
      eligibility,
      ...(prefs.enabled ? { balance: { prefs, eligibility, load } } : {}),
    })
    const chosen = resolved.choice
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
      ...(resolved.auto ? { auto: true, reason: resolved.reason } : {}),
      ...(prefs.enabled ? { balancing: true } : {}),
      key,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, projectId, picked, manual, projects, enabled, prefs, providers, accounts, remote, draftProvider, draftModels])
  // Balancing weighs accounts it has not read yet as unknown: read every reachable candidate's
  // lists once, so the pick settles on knowledge instead of staying a guess.
  const candidates = prefs.enabled ? target.choices.filter((choice) => choice.selectable && choice.state === 'online' && !choice.isLocal).map((choice) => choice.machineId).join(',') : ''
  useEffect(() => { for (const id of candidates ? candidates.split(',') : []) void loadMachineLists(id) }, [candidates])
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

/**
 * Pick (and so remember) the machine for a project's next chats. `from` is the machine the chip showed until now.
 * A pick in the picker is manual: it wins over balancing for this draft. The send records where the chat went
 * (`manual: false`), which remembers the machine and lets the next draft balance again.
 */
export function chooseMachine(key: string, machineId: MachineId, paneId = getFocusedPaneId(), from?: MachineId, opts?: { manual?: boolean }) {
  const draft = getData(paneId).draft
  const previous = from ?? draft.machines?.[key]
  const machineManual = { ...draft.machineManual }
  if (opts?.manual === false) delete machineManual[key]
  else machineManual[key] = machineId
  // A branch picked from one machine's list means nothing on another's.
  patchDraft({ machines: { ...draft.machines, [key]: machineId }, machineManual, baseBranch: null }, paneId)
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

/** Hand the choice back to balancing: the manual pick for this draft is cleared, the remembered machine stays. */
export function clearManualMachine(key: string, paneId = getFocusedPaneId()) {
  const draft = getData(paneId).draft
  if (!draft.machineManual?.[key]) return
  const machineManual = { ...draft.machineManual }
  delete machineManual[key]
  patchDraft({ machineManual, baseBranch: null }, paneId)
}

const NO_PROVIDERS: RemoteLists['providers'] = []
const NO_ACCOUNTS: RemoteLists['accounts'] = []
const NO_ACP_AGENTS: RemoteLists['acpAgents'] = []

/**
 * The agents, accounts and settings the composer offers for a machine: the machine you are at reads the composer's own, another
 * machine's come from that machine (`providers.list` there), so changing the machine changes the harness and model chips.
 */
export function useMachineLists(machineId: MachineId | undefined) {
  const providers = useComposer((d) => (machineId ? d.remote[machineId]?.providers ?? NO_PROVIDERS : d.providers))
  const accounts = useComposer((d) => (machineId ? d.remote[machineId]?.accounts ?? NO_ACCOUNTS : d.accounts))
  const acpAgents = useComposer((d) => (machineId ? d.remote[machineId]?.acpAgents ?? NO_ACP_AGENTS : d.acpAgents))
  const settings = useComposer((d) => (machineId ? d.remote[machineId]?.settings ?? null : d.settings))
  const loading = useComposer((d) => (machineId ? d.remote[machineId]?.loading ?? false : d.providersLoading))
  const loaded = useComposer((d) => (machineId ? d.remote[machineId]?.loaded ?? false : true))
  const status = useMachines().find((row) => row.machineId === machineId)?.status
  const reachable = status ? machineReachable(status) : false
  useEffect(() => {
    if (machineId && reachable) void loadMachineLists(machineId)
  }, [machineId, reachable])
  return { providers, accounts, acpAgents, settings, loading, loaded }
}

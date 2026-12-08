// "Copy here" in the composer's `/` and `$` lists (#368): a skill only another online machine has is copied to the machine the
// chat runs on before it can be picked. `skills.copy` goes through the machine the user is at, which asks the source; the source
// queues the copy in its outbox and the row shows "Copying…" until that item is delivered. Then the target's `skills.list`
// cache is cleared so the composer's next list has the skill, and the composer inserts it.
import { useSyncExternalStore } from 'react'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { copyHereRequest, type ElsewhereSkill } from '../../../../packages/koko-client/src/skillSync.ts'
import { OUTBOX_CHANGED_NOTIFICATION, type MachineId, type OutboxItem, type ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { machineHub } from '../machines/index.ts'
import { copySkill, refreshSkills } from '../skills/store.ts'

/** Copies under way, by `copyKey`. */
const copying = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()
let version = 0
const emit = () => { version += 1; for (const listener of listeners) listener() }

export const copyKey = (target: MachineId, name: string) => `${target}\u0000${name.toLowerCase()}`

/** Re-renders when a copy starts or ends; `isCopying` reads the set. */
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
const idle = () => () => {}
export function useCopies(enabled: boolean): number {
  return useSyncExternalStore(enabled ? subscribe : idle, () => (enabled ? version : 0))
}
export const isCopying = (key: string) => copying.has(key)

/** How long a queued copy may wait for delivery before the row gives up and offers Try again. */
const DELIVERY_WAIT_MS = 3 * 60_000
const POLL_MS = 2_000

/** Seams for tests: the source's outbox and the machine set. */
export interface CopyDeps {
  copy: typeof copySkill
  /** The source machine's outbox item, read again (a missed `outbox.changed` must not leave the row copying). */
  outboxItem: (source: MachineId, target: MachineId, id: string) => Promise<OutboxItem | null>
  onOutbox: (source: MachineId, listener: (item: OutboxItem) => void) => () => void
}

const appDeps: CopyDeps = {
  copy: (params) => copySkill(params),
  outboxItem: async (source, target, id) => (await machineHub().clientFor(source).call('outbox.list', { target })).items.find((item) => item.id === id) ?? null,
  onOutbox: (source, listener) => machineHub().set.handleFor(source).onNotification(OUTBOX_CHANGED_NOTIFICATION, (params) => listener(params as OutboxItem)),
}

class CopyFailed extends Error {}

function delivered(deps: CopyDeps, source: MachineId, target: MachineId, id: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false
    const settle = (item: OutboxItem | null) => {
      if (done || !item || item.id !== id) return
      if (item.state === 'delivered') finish()
      else if (item.state === 'failed' || item.state === 'expired' || item.state === 'cancelled') finish(new CopyFailed(item.last_error || 'The copy was not delivered.'))
    }
    const stop = deps.onOutbox(source, settle)
    const poll = setInterval(() => { void deps.outboxItem(source, target, id).then(settle, () => {}) }, POLL_MS)
    const timeout = setTimeout(() => finish(new CopyFailed('The copy is still waiting to be delivered.')), DELIVERY_WAIT_MS)
    function finish(error?: Error) {
      done = true
      stop()
      clearInterval(poll)
      clearTimeout(timeout)
      if (error) reject(error)
      else resolve()
    }
  })
}

/**
 * Copies `skill` to `target` and resolves once it is there, with the target's skill list cache cleared. Rejects with what went
 * wrong (for `toastProblem`). A second call while that copy is under way gets the same promise.
 */
export function copySkillHere(skill: ElsewhereSkill, target: MachineId, targetClient: KokoClient | null, provider?: ProviderKind, deps: CopyDeps = appDeps): Promise<void> {
  const key = copyKey(target, skill.entry.name)
  const running = copying.get(key)
  if (running) return running
  const work = run(skill, target, targetClient, provider, deps).finally(() => { copying.delete(key); emit() })
  copying.set(key, work)
  emit()
  return work
}

async function run(skill: ElsewhereSkill, target: MachineId, targetClient: KokoClient | null, provider: ProviderKind | undefined, deps: CopyDeps): Promise<void> {
  const result = await deps.copy(copyHereRequest(skill.entry, skill.source, target, provider))
  const outcome = result.targets.find((item) => item.machine_id === target) ?? result.targets[0]
  if (!outcome || outcome.state === 'failed' || outcome.state === 'unsupported') throw new CopyFailed(outcome?.error || 'The skill was not copied.')
  if (outcome.state === 'queued') {
    if (!outcome.outbox_id) throw new CopyFailed('The copy was queued without an outbox item.')
    await delivered(deps, result.source, target, outcome.outbox_id)
  }
  targetClient?.clearSkillsCache()
  void refreshSkills()
}

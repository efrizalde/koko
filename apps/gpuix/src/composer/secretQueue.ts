// Identity for held pasted secrets (`Composer.tsx`). A store pins the queue
// head by id, so deleting its raw text cannot advance the queue or let a
// second key store underneath it. The value is never part of the identity
// passed between the form and its parent.
import type { SecretMatch } from './secretCatcher.ts'

export interface HeldSecret {
  id: number
  match: SecretMatch
  phase: 'detected' | 'name'
}

/** Relocate held keys after a text edit, keeping a storing head mounted. */
export function relocateHeldSecretQueue(
  queue: readonly HeldSecret[],
  relocated: readonly (SecretMatch | null | undefined)[],
  storingId: number | null,
): HeldSecret[] {
  return queue.flatMap((entry, index) => {
    const match = relocated[index]
    if (match) return [{ ...entry, match }]
    return entry.id === storingId ? [entry] : []
  })
}

/** Start a store only for the current name-form head, with none already running. */
export function beginHeldSecretStore(
  queue: readonly HeldSecret[],
  storingId: number | null,
  id: number,
): number | null {
  const head = queue[0]
  return storingId === null && head?.id === id && head.phase === 'name' ? id : null
}

export interface SecretStoreWorkspace {
  thread_id?: string
  project_id?: string
  /** The owning machine; unset is the machine the user is at. Thread and project ids repeat across machines. */
  machine_id?: string
}

/** The workspace a store belongs to, whichever composer instance shows it. */
export function secretStoreWorkspaceKey(workspace: SecretStoreWorkspace | null): string | null {
  const machine = workspace?.machine_id ?? 'local'
  if (workspace?.thread_id) return JSON.stringify([machine, 'thread', workspace.thread_id])
  if (workspace?.project_id) return JSON.stringify([machine, 'project', workspace.project_id])
  return null
}

export interface PendingSecretStore {
  /** Unique for this attempt. Held-secret ids restart with each composer. */
  token: string
  workspaceKey: string
  secretId: number
  /** The composer instance that started the store. */
  ownerId: string
  name: string
  file: string
}

/**
 * Stores that outlive their composer. Switching thread or project unmounts
 * the queue, so the pending identity lives here instead: a remounted composer
 * for the same workspace sees it, cannot start a second store, and the
 * completion can tell whether its owner is still mounted or must land on a
 * toast. The secret value is never stored here.
 */
export function createSecretStoreRegistry() {
  const pending = new Map<string, PendingSecretStore>()
  const mounted = new Map<string, Set<string>>()
  const blockedForms = new Map<string, Set<string>>()
  const listeners = new Set<() => void>()
  let nextToken = 1
  const notify = () => listeners.forEach(listener => listener())
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    current(workspaceKey: string | null): PendingSecretStore | null {
      return workspaceKey ? pending.get(workspaceKey) ?? null : null
    },
    begin(input: Omit<PendingSecretStore, 'token'>): PendingSecretStore | null {
      if (pending.has(input.workspaceKey)) return null
      const entry = { ...input, token: `secret-store-${nextToken++}` }
      pending.set(entry.workspaceKey, entry)
      notify()
      return entry
    },
    settle(token: string | null): PendingSecretStore | null {
      if (!token) return null
      for (const entry of pending.values()) {
        if (entry.token !== token) continue
        pending.delete(entry.workspaceKey)
        blockedForms.delete(entry.token)
        notify()
        return entry
      }
      return null
    },
    mount(workspaceKey: string | null, ownerId: string) {
      if (!workspaceKey) return () => {}
      const owners = mounted.get(workspaceKey) ?? new Set<string>()
      owners.add(ownerId)
      mounted.set(workspaceKey, owners)
      notify()
      return () => {
        owners.delete(ownerId)
        if (!owners.size) mounted.delete(workspaceKey)
        notify()
      }
    },
    ownerMounted(entry: PendingSecretStore | null): boolean {
      return !!entry && !!mounted.get(entry.workspaceKey)?.has(entry.ownerId)
    },
    /**
     * The one composer that may speak the pending line. The owner form speaks
     * while it is mounted. Once it leaves, the first remaining composer for
     * the workspace claims the line, so two panes never speak it twice and
     * the claim transfers when that pane leaves too.
     */
    pendingSpeaker(entry: PendingSecretStore | null, ownerId: string): boolean {
      if (!entry) return false
      const owners = mounted.get(entry.workspaceKey)
      if (!owners?.size) return false
      return owners.has(entry.ownerId) ? entry.ownerId === ownerId : owners.values().next().value === ownerId
    },
    /**
     * Register a name form blocked by this pending store. The wait line
     * stays visible in every blocked form, but only the first registered
     * form may speak it. Cancelling or leaving releases the claim to the
     * next blocked form.
     */
    mountBlockedForm(entry: PendingSecretStore, ownerId: string) {
      const forms = blockedForms.get(entry.token) ?? new Set<string>()
      forms.add(ownerId)
      blockedForms.set(entry.token, forms)
      notify()
      return () => {
        forms.delete(ownerId)
        if (!forms.size) blockedForms.delete(entry.token)
        notify()
      }
    },
    blockedSpeaker(entry: PendingSecretStore | null, ownerId: string): boolean {
      if (!entry || blockedForms.get(entry.token)?.values().next().value !== ownerId) return false
      // While the owner stores, its form speaks the storing line and one
      // blocked form speaks the wait line. Once the owner leaves, the
      // pending-line claim decides: a plain pane speaking the storing line
      // suppresses the wait line instead of doubling the pending result.
      // If that claiming pane opens its own blocked form, its pending line
      // hides, so the first blocked form speaks the wait line instead.
      const owners = mounted.get(entry.workspaceKey)
      if (!owners?.size) return false
      const claim = owners.values().next().value
      return owners.has(entry.ownerId) || claim === ownerId
        || (claim !== undefined && !!blockedForms.get(entry.token)?.has(claim))
    },
  }
}

export const secretStoreRegistry = createSecretStoreRegistry()

/**
 * Settle only the pinned store. Success removes that head; failure leaves it
 * mounted with its error. A stale completion changes neither queue nor lock.
 */
export function settleHeldSecretStore(
  queue: readonly HeldSecret[],
  storingId: number | null,
  id: number,
  stored: boolean,
): { queue: HeldSecret[]; storingId: number | null; accepted: boolean } {
  const head = queue[0]
  if (storingId !== id || head?.id !== id || head.phase !== 'name') {
    return { queue: [...queue], storingId, accepted: false }
  }
  return {
    queue: stored ? queue.slice(1) : [...queue],
    storingId: null,
    accepted: true,
  }
}

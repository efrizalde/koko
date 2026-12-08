// The skills on every machine (ADE-86): `skills.network_view` read from the machine the user is at, which asks the other
// members. Read while Settings → Skills shows it or a composer's `/` or `$` list is up (`watchSkills`), and again when the outbox
// or a machine changes; the answer is kept for the app session. Copies go to the same
// daemon (`skills.copy`), which forwards one to the machine that sends the skill.
import { problemSentence } from '../problems/sentence.ts'
import { normalizeSkillsView } from '../../../../packages/koko-client/src/skillSync.ts'
import { useEffect, useSyncExternalStore } from 'react'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { NETWORK_MACHINE_CHANGED_NOTIFICATION, OUTBOX_CHANGED_NOTIFICATION, type SkillsCopyParams, type SkillsCopyResult, type SkillsNetworkView } from '../../../../packages/koko-client/src/types.ts'
import { getClient } from '../state.ts'

interface SkillsState { view: SkillsNetworkView | null; error: string; loading: boolean }
let state: SkillsState = { view: null, error: '', loading: false }
const listeners = new Set<() => void>()
const emit = (patch: Partial<SkillsState>) => { state = { ...state, ...patch }; for (const listener of listeners) listener() }

/** Native fixtures only (`skills.fixture.tsx`): one in-memory client instead of the app's connection. */
let fixture: (() => KokoClient) | null = null
export function setSkillsFixture(next: typeof fixture) { fixture = next }
export const skillsClient = (): KokoClient | null => fixture?.() ?? getClient()

let reading = false
let again = false
export async function refreshSkills(): Promise<void> {
  const client = skillsClient()
  if (!client || (!fixture && client.status !== 'open')) return
  if (reading) { again = true; return }
  reading = true
  if (!state.view) emit({ loading: true })
  try {
    do {
      again = false
      try {
        // A partial or empty answer (an older daemon, a stub) is "no other machines", never a view that throws downstream.
        const view = normalizeSkillsView(await client.call('skills.network_view', {}))
        if (skillsClient() !== client) return
        emit({ view, error: '', loading: false })
      } catch (e) {
        if (skillsClient() === client) emit({ error: problemSentence(e, { action: 'read your skills' }), loading: false })
      }
    } while (again)
  } finally { reading = false }
}

export async function copySkill(params: SkillsCopyParams): Promise<SkillsCopyResult> {
  const client = skillsClient()
  if (!client) throw new Error('Koko is not connected. Check the connection and try again.')
  const result = await client.call('skills.copy', params)
  void refreshSkills()
  return result
}

export const getSkillsView = (): SkillsNetworkView | null => state.view
export function subscribeSkills(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * Keeps the view fresh for the rest of the app session: re-read when the outbox or a machine changes on the connection it was
 * read from. The first call reads it; later calls only re-attach after a reconnect made a new client.
 */
let watched: { client: KokoClient; stop: () => void } | null = null
/** True when this call started a read. */
export function watchSkills(): boolean {
  const client = skillsClient()
  if (!client || watched?.client === client) return false
  watched?.stop()
  let timer: ReturnType<typeof setTimeout> | undefined
  const soon = () => { clearTimeout(timer); timer = setTimeout(() => void refreshSkills(), 400) }
  const stops = [client.onNotification(OUTBOX_CHANGED_NOTIFICATION, soon), client.onNotification(NETWORK_MACHINE_CHANGED_NOTIFICATION, soon)]
  watched = { client, stop: () => { clearTimeout(timer); for (const stop of stops) stop() } }
  void refreshSkills()
  return true
}

export function useSkillsView(): SkillsState {
  const current = useSyncExternalStore(subscribeSkills, () => state)
  useEffect(() => {
    // Settings → Skills reads it fresh each time it opens.
    if (!watchSkills()) void refreshSkills()
  }, [])
  return current
}

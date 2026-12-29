// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Pal packages, moves and the Pals list across computers (#248), as plain rules and words with no screen, so they are tested
// alone. The sidebar shows one computer's Pals at a time behind a computer filter that appears only while another computer
// publishes Pals ("Multi-computer list shape"); a remote computer the user picked stays in the filter even with no Pals, and
// New Pal follows the selected computer.
import type { Pal, PalPackageRoutine, PalPackageSummary, PalTransferGap, PalsMoveResult, ScheduleTiming } from '../../../../../packages/koko-client/src/types.ts'

/** The Pals one other computer publishes; `null` until read, or when it has no Pals. */
export interface ComputerPals {
  machineId: string
  name: string
  pals: readonly Pal[] | null
}

/** A computer in the filter. `machineId` is null for this computer. */
export interface ComputerChoice {
  machineId: string | null
  name: string
  /** Pals shown in the list (not hidden). */
  count: number
  /** One of its Pals waits on the user. */
  waiting: boolean
}

const live = (pals: readonly Pal[]) => pals.filter((pal) => pal.status !== 'deleting')
const waits = (pal: Pal) => !!pal.attention && pal.status !== 'deleting'

/** This computer first, then each other computer that publishes Pals, and the selected one while it is connected. */
export function computerChoices(local: { name: string; pals: readonly Pal[] }, remotes: readonly ComputerPals[], selected: string | null): ComputerChoice[] {
  const choices: ComputerChoice[] = [
    { machineId: null, name: local.name, count: live(local.pals).filter((pal) => !pal.hidden).length, waiting: local.pals.some(waits) },
  ]
  for (const remote of remotes) {
    const pals = remote.pals ?? []
    if (pals.length === 0 && remote.machineId !== selected) continue
    choices.push({ machineId: remote.machineId, name: remote.name, count: live(pals).filter((pal) => !pal.hidden).length, waiting: pals.some(waits) })
  }
  return choices
}

/** The filter shows only while another computer is in it. */
export const showComputerFilter = (choices: readonly ComputerChoice[]): boolean => choices.length > 1

/** The selected computer while it is offered, else this computer. */
export function selectedChoice(choices: readonly ComputerChoice[], selected: string | null): ComputerChoice {
  return choices.find((choice) => choice.machineId === selected) ?? choices[0]!
}

/** Why a computer's list is empty: nobody yet, or only the built-in Pal. */
export type PalsEmpty = 'nobody' | 'built-in-only' | null

export function palsEmptyState(pals: readonly Pal[]): PalsEmpty {
  const shown = live(pals)
  if (shown.length === 0) return 'nobody'
  if (shown.every((pal) => pal.built_in)) return 'built-in-only'
  return null
}

export function emptyStateLine(state: Exclude<PalsEmpty, null>, computer: string, builtInName?: string): string {
  return state === 'nobody' ? `No Pals on ${computer} yet` : `Only ${builtInName || 'the built-in Pal'} lives on ${computer}`
}

/** The New Pal action's label, naming the selected computer when it is another one. */
export const newPalLabel = (choice: ComputerChoice): string => (choice.machineId ? `New Pal on ${choice.name}` : 'New Pal')

/** "2h", "3d": how long since a remote Pal was last active. */
export function activityAgo(at: string | null | undefined, now = Date.now()): string {
  if (!at) return ''
  const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000))
  if (!Number.isFinite(minutes)) return ''
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.round(hours / 24)
  return days < 7 ? `${days}d` : `${Math.round(days / 7)}w`
}

/** A computer a Pal can move to. */
export interface MoveTarget {
  machineId: string
  name: string
  /** It is online and takes Pals. */
  ready: boolean
  /** Why it is not ready. */
  reason?: string
}

export interface MachineFacts {
  machineId: string
  name: string
  offline: boolean
  member: boolean
  /** Its daemon's features, when known. */
  features?: readonly string[] | undefined
}

/** Every other member of the network, the ready ones first. `home` is the computer the Pal lives on. */
export function moveTargets(machines: readonly MachineFacts[], home: string, feature: string): MoveTarget[] {
  return machines
    .filter((machine) => machine.member && machine.machineId !== home)
    .map((machine): MoveTarget => {
      if (machine.offline) return { machineId: machine.machineId, name: machine.name, ready: false, reason: 'Offline' }
      if (machine.features && !machine.features.includes(feature)) return { machineId: machine.machineId, name: machine.name, ready: false, reason: 'Update Koko there first' }
      return { machineId: machine.machineId, name: machine.name, ready: true }
    })
    .sort((a, b) => Number(b.ready) - Number(a.ready) || a.name.localeCompare(b.name))
}

/** What a package asks to do, from its capability switches. */
export function packageAsks(summary: Pick<PalPackageSummary, 'capabilities'>): string[] {
  const asks: string[] = []
  if (summary.capabilities.memory) asks.push('Keeps its own memory')
  if (summary.capabilities.tasks) asks.push('Starts tasks and messages other Pals')
  if (summary.capabilities.automations) asks.push('Proposes routines for you to approve')
  if (summary.capabilities.own_skills) asks.push('Saves methods as its own skills')
  if (summary.capabilities.browser) asks.push('Opens sites in a private browser, when Browser use is on')
  return asks
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`

/** What a package brings, one short line each. */
export function packageContents(summary: PalPackageSummary): string[] {
  const lines: string[] = []
  const skills = summary.skills ?? []
  if (skills.length) lines.push(`${plural(skills.length, 'skill')}: ${skills.map((skill) => skill.name || skill.slug).join(', ')}`)
  const knowledge = summary.knowledge ?? []
  if (knowledge.length) lines.push(`${plural(knowledge.length, 'knowledge document')}: ${knowledge.join(', ')}`)
  if (summary.memories) lines.push(plural(summary.memories, 'memory', 'memories'))
  if (summary.includes_user_context) lines.push('What the Pal knew about the person who exported it')
  if (summary.has_system_prompt) lines.push('Its own system prompt')
  if (summary.has_image) lines.push('An avatar picture')
  return lines
}

/** A routine a package brings, which arrives off. `timing` reads a timing in words ("every day at 9:00 AM"). */
export function routineLine(routine: PalPackageRoutine, timing: (timing: ScheduleTiming) => string): string {
  return `${routine.name}, ${timing(routine.timing)}`
}

/** One line per thing left out. */
export function gapLines(gaps: readonly PalTransferGap[] | undefined): string[] {
  return (gaps ?? []).map((gap) => `${gap.item}: ${gap.reason}`)
}

/** A toast's second line after an export, install, update or move that left something out. */
export function gapSummary(gaps: readonly PalTransferGap[] | undefined): string | undefined {
  const count = gaps?.length ?? 0
  if (!count) return undefined
  const first = gaps![0]!
  return count === 1 ? `Left out ${first.item}. ${first.reason}` : `${plural(count, 'item')} left out, starting with ${first.item}. ${first.reason}`
}

/** The toast after a move. */
export function moveSummary(name: string, result: PalsMoveResult): { title: string; description?: string } {
  const carried = result.carried_messages ?? 0
  const lines = [carried ? `${plural(carried, 'recent message')} went along. The earlier conversation stays here as a chat.` : '', gapSummary(result.gaps) ?? '']
  const description = lines.filter(Boolean).join(' ')
  return { title: `${name} now lives on ${result.machine_name}`, ...(description ? { description } : {}) }
}

/** The update toast's second line. */
export function updateSummary(updated: readonly string[] | undefined, kept: readonly string[] | undefined, routinesAdded: number | undefined): string | undefined {
  const parts: string[] = []
  if (updated?.length) parts.push(`${plural(updated.length, 'change')} applied`)
  if (kept?.length) parts.push(`${plural(kept.length, 'edit')} of yours kept`)
  if (routinesAdded) parts.push(`${plural(routinesAdded, 'new routine')}, off until you turn ${routinesAdded === 1 ? 'it' : 'them'} on`)
  return parts.length ? `${parts.join(', ')}.` : undefined
}

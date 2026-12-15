// Which live member stands in for the computer the phone is at while it is away (#246). Pure; tested in
// `tests/stand-in.test.mjs`, wired up in `hub.ts` and `runtime.ts`.
//
// This extends the fallback notes, tasks, settings and usage already had (#245) to the rest of the app rather than
// adding a new "home" role. The paired computer keeps every request while it answers or is inside its reconnect
// grace (its connection still reads live then), so nothing changes while it is there. Past the grace, the nearest
// live member stands in: unrouted calls go to it, a new chat defaults to it, and a thread id no list knows is looked
// for on the live members. The stand-in is sticky while it stays live, so a member whose latency wobbles never takes
// over from another, and it is dropped the moment the paired computer answers again.
import type { MachineId } from "../../../../packages/koko-client/src/types";

export interface StandInCandidate {
  machineId: MachineId;
  /** Requests reach it now (its status reads live). */
  live: boolean;
  latencyMs?: number;
}

/**
 * The stand-in after a change: none while the paired computer answers (or is inside its grace); else the previous one
 * while it is still live; else the nearest live candidate.
 */
export function nextStandIn(previous: MachineId | undefined, primaryLive: boolean, candidates: readonly StandInCandidate[]): MachineId | undefined {
  if (primaryLive) return undefined;
  const live = candidates.filter((candidate) => candidate.live);
  if (previous && live.some((candidate) => candidate.machineId === previous)) return previous;
  return [...live].sort((a, b) => (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity))[0]?.machineId;
}

/** The order live machines are asked about a thread no list knows: the stand-in first, then the nearest. */
export function locateOrder(standIn: MachineId | undefined, candidates: readonly StandInCandidate[]): MachineId[] {
  return candidates
    .filter((candidate) => candidate.live)
    .sort((a, b) => Number(b.machineId === standIn) - Number(a.machineId === standIn) || (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity))
    .map((candidate) => candidate.machineId);
}

/**
 * Ask every machine at once whether it holds the thread, and take the first in `order` that says yes, so the answer
 * does not depend on which reply arrives first. `ask` resolves true when that machine has it; a failure counts as no.
 */
export async function firstOwner(order: readonly MachineId[], ask: (machineId: MachineId) => Promise<boolean>): Promise<MachineId | undefined> {
  const answers = await Promise.all(order.map((machineId) => ask(machineId).catch(() => false)));
  return order[answers.findIndex(Boolean)];
}

/**
 * The machine a new chat goes to by default when no pick for this draft stands (#246). A machine picked by hand in this
 * session keeps its place; otherwise, while a stand-in is set and can take the chat, the chat follows it, and the
 * machine last used for the project is the default again once the paired computer answers.
 */
export function rememberedForDraft(args: {
  remembered: MachineId | null | undefined;
  pickedThisSession: boolean;
  standIn: MachineId | undefined;
  /** Machines that can take this chat now (selectable and online). */
  usable: readonly MachineId[];
}): MachineId | null | undefined {
  const { remembered, pickedThisSession, standIn, usable } = args;
  if (pickedThisSession || !standIn || !usable.includes(standIn)) return remembered;
  return standIn;
}

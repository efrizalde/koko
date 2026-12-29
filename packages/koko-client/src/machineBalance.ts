// Balancing new threads across machines (issue #268). Pure and shared by the GPUIX and mobile
// composers: given the picker's choices, the per-client weights, which machines can run the chosen
// model, and how busy each machine is, pick where a new thread starts and say why in one sentence.
//
// The rules, in order:
// - A machine the user marked "Manual only" is never picked automatically (a manual pick still wins).
// - Only machines with the project (the choices already say so) and a usable account for the chosen
//   model are considered. A machine whose accounts are still being read is "unknown": considered,
//   but ranked below a machine known to work.
// - A machine that answers now beats one that is away (an away pick queues the send).
// - A machine learned often-offline is picked only when nothing else can take the thread: it ranks
//   below every other reachable machine, but still above an away one, because it can run the
//   thread now.
// - Inside a tier, the user's weight decides (Prefer, then Normal, then Less often), then the
//   machine with the fewest running threads, then the last machine used, then the machine the
//   user is at, then picker order. Deterministic: the same inputs always pick the same machine.

import type { MachineChoice } from "./machineTarget.ts";
import type { AccountSummary, MachineId, ProviderKind, ProviderStatus } from "./types.ts";

/** How strongly balancing favours a machine. `manual` keeps it out of automatic picks entirely. */
export type MachineWeight = "prefer" | "normal" | "less" | "manual";

export const MACHINE_WEIGHTS: readonly MachineWeight[] = ["prefer", "normal", "less", "manual"];

export const MACHINE_WEIGHT_LABELS: Record<MachineWeight, string> = {
  prefer: "Prefer",
  normal: "Normal",
  less: "Less often",
  manual: "Manual only",
};

/** The per-client balancing setting: opt-in, with a weight per machine (absent means Normal). */
export interface BalancePrefs {
  enabled: boolean;
  weights: Partial<Record<MachineId, MachineWeight>>;
}

export const NO_BALANCING: BalancePrefs = { enabled: false, weights: {} };

/** Whether a machine can run the draft's chosen model: known yes, known no, or not read yet. */
export type Eligibility = "yes" | "no" | "unknown";

export interface BalanceInput {
  prefs: BalancePrefs;
  /** Per machine: can it run the chosen model? Absent means unknown. */
  eligibility?: ReadonlyMap<MachineId, Eligibility>;
  /** Per machine: threads running there now. Absent means none counted. */
  load?: ReadonlyMap<MachineId, number>;
  /** The machine this project last started a thread on; the last tiebreak before picker order. */
  lastUsed?: MachineId | null;
}

export interface BalancedPick {
  machineId: MachineId;
  /** One plain sentence naming the machine and why it was picked. */
  reason: string;
}

const WEIGHT_RANK: Record<MachineWeight, number> = { prefer: 0, normal: 1, less: 2, manual: 3 };

interface Candidate {
  choice: MachineChoice;
  index: number;
  weight: MachineWeight;
  eligibility: Eligibility;
  load: number;
  /** Reachability tier: reachable and steady, reachable but often offline, away, away and often offline. */
  tier: number;
}

function tierOf(choice: MachineChoice): number {
  const online = choice.state === "online";
  if (online) return choice.oftenOffline ? 1 : 0;
  return choice.oftenOffline ? 3 : 2;
}

function compare(a: Candidate, b: Candidate, lastUsed: MachineId | null | undefined): number {
  return (
    a.tier - b.tier ||
    WEIGHT_RANK[a.weight] - WEIGHT_RANK[b.weight] ||
    (a.eligibility === "yes" ? 0 : 1) - (b.eligibility === "yes" ? 0 : 1) ||
    a.load - b.load ||
    Number(b.choice.machineId === lastUsed) - Number(a.choice.machineId === lastUsed) ||
    Number(b.choice.isLocal) - Number(a.choice.isLocal) ||
    a.index - b.index
  );
}

/** Why the winner won, against the runner-up: the first rule that separated them. */
function why(winner: Candidate, runnerUp: Candidate | undefined, lastUsed: MachineId | null | undefined): string {
  if (!runnerUp) return "the only machine that can take this";
  if (winner.tier !== runnerUp.tier) {
    if (winner.tier === 0 && runnerUp.tier === 1) return "the others are often offline";
    if (winner.tier <= 1) return "online now";
    return "every machine that can take this is away";
  }
  if (WEIGHT_RANK[winner.weight] !== WEIGHT_RANK[runnerUp.weight]) {
    return winner.weight === "prefer" ? "marked Prefer" : "the others are marked Less often";
  }
  if (winner.eligibility !== runnerUp.eligibility) return "has an account for this model";
  if (winner.load !== runnerUp.load) {
    return winner.load === 0 ? "idle" : `fewest running threads (${winner.load})`;
  }
  if (winner.choice.machineId === lastUsed) return "where this project last ran";
  if (winner.choice.isLocal && !runnerUp.choice.isLocal) return "the machine you are at";
  return "first in the list";
}

/**
 * The machine balancing picks, or `undefined` when balancing is off or no machine can take the
 * thread automatically (the caller then falls back to the ordinary default).
 */
export function balancedChoice(choices: readonly MachineChoice[], input: BalanceInput): BalancedPick | undefined {
  if (!input.prefs.enabled) return undefined;
  const candidates: Candidate[] = [];
  choices.forEach((choice, index) => {
    if (!choice.selectable) return;
    const weight = input.prefs.weights[choice.machineId] ?? "normal";
    if (weight === "manual") return;
    const eligibility = input.eligibility?.get(choice.machineId) ?? "unknown";
    if (eligibility === "no") return;
    candidates.push({ choice, index, weight, eligibility, load: input.load?.get(choice.machineId) ?? 0, tier: tierOf(choice) });
  });
  if (!candidates.length) return undefined;
  candidates.sort((a, b) => compare(a, b, input.lastUsed));
  const winner = candidates[0]!;
  return { machineId: winner.choice.machineId, reason: `Auto: ${winner.choice.name} — ${why(winner, candidates[1], input.lastUsed)}` };
}

/**
 * Can this machine run the chosen model? `providers`/`accounts` are the machine's own lists as
 * last read; `loaded` says they have been read at all. A model counts when the harness is
 * available, offers the model (an empty catalog offers whatever it runs), and has a signed-in
 * account. With no model chosen yet, any available harness with a signed-in account counts.
 */
export function accountEligibility(input: {
  loaded: boolean;
  providers: readonly ProviderStatus[];
  /** The machine's accounts, or `null` when this client has not read them (the phone reads providers only). */
  accounts: readonly AccountSummary[] | null;
  kind?: ProviderKind | null;
  model?: string | null;
}): Eligibility {
  if (!input.loaded) return "unknown";
  const accounts = input.accounts;
  const usable = (kind: ProviderKind) => accounts?.some((account) => account.provider.kind === kind && account.status === "signed_in");
  const offers = (provider: ProviderStatus) =>
    provider.available && (!input.model || !provider.models?.length || provider.models.some((model) => model.id === input.model));
  if (input.kind) {
    const provider = input.providers.find((candidate) => candidate.kind === input.kind);
    if (!provider || !offers(provider)) return "no";
    return usable(input.kind) === undefined ? "unknown" : usable(input.kind) ? "yes" : "no";
  }
  if (!input.providers.some(offers)) return "no";
  if (!accounts) return "unknown";
  return input.providers.some((provider) => offers(provider) && usable(provider.kind)) ? "yes" : "no";
}

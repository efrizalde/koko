// Armed harness switches on ordinary threads (#218): picking another harness
// arms the switch for the next send, shown on the composer with a cancel
// action; the switch record in the transcript carries the handoff summary
// and the facts Koko carried, expandable on the row.
import type { HandoffSource, JsonValue, ProviderInstance, SessionTarget, Thread, ThreadTargetState } from "./types.ts";
import { providerName } from "./pluginSync.ts";
import { settingsChangeParts } from "./transcript.ts";

export interface HarnessSwitchNotice {
  kind: "harness_switch";
  from: ProviderInstance;
  to: ProviderInstance;
  summary: string;
  source: HandoffSource | null;
  facts: string | null;
}

const isInstance = (value: unknown): value is ProviderInstance =>
  !!value && typeof value === "object" && typeof (value as ProviderInstance).kind === "string" && typeof (value as ProviderInstance).instance === "string";

/** The harness-switch record a notice row carries, or null. Partial data stays an ordinary notice. */
export function harnessSwitchNotice(data: JsonValue | null | undefined): HarnessSwitchNotice | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const value = data as unknown as Record<string, unknown>;
  if (value.kind !== "harness_switch" || !isInstance(value.from) || !isInstance(value.to) || typeof value.summary !== "string" || !value.summary) return null;
  return {
    kind: "harness_switch",
    from: value.from,
    to: value.to,
    summary: value.summary,
    source: value.source === "previous_harness" || value.source === "transcript" ? value.source : null,
    facts: typeof value.facts === "string" && value.facts ? value.facts : null,
  };
}

/** The expandable body of a switch record: the summary, then what Koko carried. */
export function harnessSwitchDetails(notice: HarnessSwitchNotice): string {
  const source =
    notice.source === "transcript"
      ? "Handoff summary, derived by Koko from the transcript"
      : `Handoff summary, written by ${providerName(notice.from.kind)}`;
  return notice.facts ? `${source}\n\n${notice.summary}\n\nCarried by Koko\n${notice.facts.trimEnd()}` : `${source}\n\n${notice.summary}`;
}

/** Two provider instances run the same harness when their kinds match, and for ACP their instances match too. */
export function sameHarness(a: ProviderInstance, b: ProviderInstance): boolean {
  return a.kind === b.kind && (a.kind !== "acp" || a.instance === b.instance);
}

/**
 * The armed switch on an ordinary thread: the stored next-message target is
 * another harness than the one the thread runs. A Coordinator switches at
 * once through its own flow, and an account or model change is not a harness
 * switch, so neither arms. Null when nothing is armed.
 */
export function armedHarnessSwitch(thread: Pick<Thread, "provider" | "coordinator_project_id">, target: SessionTarget | null | undefined): SessionTarget | null {
  if (!target || thread.coordinator_project_id) return null;
  return !sameHarness(thread.provider, target.provider) ? target : null;
}

/**
 * The pending next-turn pick on an ordinary thread (#496): a manually chosen
 * model, effort, account or harness stored for the next send, differing from
 * what the thread runs now. The daemon decides (`pending_next_turn`), so an
 * account that only follows defaults and a model alias the thread already
 * runs never read as pending. Older daemons report no flag; there only an
 * armed harness switch shows, as before. Null when nothing is pending.
 */
export function pendingNextTurn(
  thread: Pick<Thread, "provider" | "coordinator_project_id">,
  state: Pick<ThreadTargetState, "target" | "pending_next_turn"> | null | undefined,
): SessionTarget | null {
  if (!state || thread.coordinator_project_id) return null;
  if (state.pending_next_turn === undefined) return armedHarnessSwitch(thread, state.target);
  return state.pending_next_turn ? state.target : null;
}

/**
 * The thread list's pending line (#496): "Next: <model>" while a manual
 * next-turn pick is stored, so a listed thread shows where its next message
 * goes beside what it runs now. Only the changed part names itself: another
 * harness by name, else the model, else the effort, else the account. Null
 * when nothing is pending, and once the thread already runs the pick (the
 * send that consumed it), so a kept list value never outlives its send.
 */
export function nextTurnListLabel(
  thread: Pick<Thread, "provider" | "model" | "effort" | "next_turn_target">,
  nameOf: (provider: ProviderInstance) => string = (provider) => providerName(provider.kind),
): string | null {
  const target = thread.next_turn_target;
  if (!target) return null;
  if (!sameHarness(thread.provider, target.provider)) return `Next: ${nameOf(target.provider)}`;
  if ((target.model ?? null) !== (thread.model ?? null)) return target.model ? `Next: ${target.model}` : null;
  if ((target.effort ?? null) !== (thread.effort ?? null)) return target.effort ? `Next: ${target.effort} effort` : null;
  if (target.provider.instance !== thread.provider.instance) return "Next: another account";
  return null;
}

/** Turns ids into the words the client's pickers use. */
export interface PickNames {
  account: (provider: ProviderInstance) => string;
  model: (model: string) => string;
  effort: (effort: string) => string;
}

/** The composer's pending line: only what the next message changes, as "before → after". */
export function pendingNextTurnLabel(
  thread: Pick<Thread, "provider" | "model" | "effort">,
  target: SessionTarget,
  names: PickNames,
): string {
  const changes: string[] = [];
  const change = {
    provider: target.provider,
    model: target.model ?? null,
    effort: target.effort ?? null,
    previousModel: thread.model ?? null,
    previousEffort: thread.effort ?? null,
  };
  if (change.model !== change.previousModel || change.effort !== change.previousEffort) {
    const { label, before, after } = settingsChangeParts(change, names.model, names.effort);
    changes.push(`${label ? `${label.toLowerCase()} ` : ""}${before} → ${after}`);
  }
  if (target.provider.instance !== thread.provider.instance) {
    changes.push(`${names.account(thread.provider)} → ${names.account(target.provider)}`);
  }
  return `Next message: ${changes.join(", ")}`;
}

/** The composer's armed line: what happens on send, and that nothing has yet. */
export function armedHarnessSwitchLabel(
  thread: Pick<Thread, "provider">,
  target: SessionTarget,
  nameOf: (provider: ProviderInstance) => string = (provider) => providerName(provider.kind),
): string {
  const model = target.model ? ` (${target.model})` : "";
  return `Switch to ${nameOf(target.provider)}${model} on send. ${nameOf(thread.provider)} writes a handoff first.`;
}

/**
 * The switch is executing: a plain send is still in flight, and the daemon
 * writes the handoff inside that send, so it answers only once the switch
 * has run. A steer joins the running turn instead and never executes the
 * switch, and a settled send (accepted, waiting, failed) is no longer
 * executing it, so neither counts.
 */
export function harnessSwitchExecuting(pending: readonly { delivery: "send" | "steer" | "queue"; state: string }[]): boolean {
  return pending.some((send) => send.delivery === "send" && send.state === "sending");
}

/** The composer's line while the switch executes: the delay is the handoff, named plainly. */
export function harnessSwitchProgressLabel(
  target: SessionTarget,
  nameOf: (provider: ProviderInstance) => string = (provider) => providerName(provider.kind),
): string {
  const model = target.model ? ` (${target.model})` : "";
  return `Switching to ${nameOf(target.provider)}${model}. Writing the handoff…`;
}

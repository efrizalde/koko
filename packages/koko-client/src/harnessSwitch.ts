// Armed harness switches on ordinary threads (#218): picking another harness
// arms the switch for the next send, shown on the composer with a cancel
// action; the switch record in the transcript carries the handoff summary
// and the facts Koko carried, expandable on the row.
import type { HandoffSource, JsonValue, ProviderInstance, SessionTarget, Thread } from "./types.ts";
import { providerName } from "./pluginSync.ts";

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

/**
 * The armed switch on an ordinary thread: the stored next-message target is
 * another harness than the one the thread runs. A Coordinator switches at
 * once through its own flow, and an account or model change is not a harness
 * switch, so neither arms. Null when nothing is armed.
 */
export function armedHarnessSwitch(thread: Pick<Thread, "provider" | "coordinator_project_id">, target: SessionTarget | null | undefined): SessionTarget | null {
  if (!target || thread.coordinator_project_id) return null;
  return target.provider.kind !== thread.provider.kind ? target : null;
}

/** The composer's armed line: what happens on send, and that nothing has yet. */
export function armedHarnessSwitchLabel(thread: Pick<Thread, "provider">, target: SessionTarget): string {
  const model = target.model ? ` (${target.model})` : "";
  return `Switch to ${providerName(target.provider.kind)}${model} on send. ${providerName(thread.provider.kind)} writes a handoff first.`;
}

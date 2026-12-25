// The agents a new thread can use on the machine it will run on. The phone's own computer reads `app.providers`; another
// machine's come from that machine (`providers.list` there), so changing the machine chip changes the agent list.
// A machine that is away keeps the list it last answered, from disk after a cold start (#650); one with no known list borrows a live member's
// (`providerSource.ts`), so the composer can still pick agents and models for a send that waits in the outbox (#245).
import { useEffect, useMemo } from "react";
import type { ProviderStatus, Thread } from "../../../../packages/koko-client/src/types";
import { useDraft } from "./draft";
import { useMachineTarget } from "./machineTarget";
import { hasFreshProviders, loadProviders, providersList, rememberProviders, useProvidersVersion } from "./providerLists";
import { providerMachine, standInMachine, threadProviderMachine, type ProviderMachine } from "./providerSource";
import { machineHub, useApp, useMachineView, useThreadConnection } from "./runtime";
import { useLists } from "./useLists";
import { useSettingsChoice } from "./machineChoice";
import { selectableProviders } from "../../../../packages/koko-client/src/unifiedProviders";

const NONE: ProviderStatus[] = [];
const load = loadProviders;

/** `machine` is the chosen machine when it is not the phone's own; unset reads the computer the phone is at. */
export function useProviders(machine: ProviderMachine | undefined): ProviderStatus[] {
  const app = useApp();
  const view = useMachineView();
  const primaryId = machineHub().primaryMachineId;
  const seen = useProvidersVersion();
  // The computer the phone is at answered this launch: remember its list for when it goes away.
  useEffect(() => {
    if (primaryId && app.providers.length) rememberProviders(primaryId, app.providers);
  }, [primaryId, app.providers]);
  useEffect(() => {
    if (machine?.reachable) void load(machine.machineId);
  }, [machine?.machineId, machine?.reachable]);
  const own = machine ? providersList(machine.machineId) : app.providers.length ? app.providers : primaryId ? providersList(primaryId) : undefined;
  // An away machine with no known list: a live member's agents stand in until it answers.
  const stand = useMemo(
    () => (machine && !machine.reachable ? standInMachine(view.machines, machine.machineId, !!own?.length) : undefined),
    [own, view, machine?.machineId, machine?.reachable, seen],
  );
  useEffect(() => {
    // A stand-in with only a cached catalog still answers fresh; the cache never stands in for a read.
    if (stand && !hasFreshProviders(stand)) void load(stand);
  }, [stand]);
  if (own?.length) return own;
  return (stand && providersList(stand)) || own || NONE;
}

/**
 * The machine a composer sends to: an open thread's own machine, else the machine Home's next thread runs
 * on (`state/machineTarget.ts`). Undefined is the computer the phone is at while it answers. The model
 * picker reads its agents and its accounts from this machine, never the paired computer's lists alone.
 */
export function useComposerMachine(thread?: Thread | null): ProviderMachine | undefined {
  const { projects } = useLists();
  const draft = useDraft();
  const project = thread ? undefined : projects.find((p) => p.id === draft.projectId);
  const target = useMachineTarget(project);
  const connection = useThreadConnection(thread?.id);
  return thread ? threadProviderMachine(connection) : providerMachine(target);
}

/** The agents of the machine a composer sends to (`useComposerMachine`). */
export function useComposerProviders(thread?: Thread | null): ProviderStatus[] {
  return selectableProviders(useProviders(useComposerMachine(thread)), thread?.provider.kind);
}

/** The agents of the machine Settings shows (`machineChoice.ts`). */
export function useSettingsProviders(): ProviderStatus[] {
  const choice = useSettingsChoice();
  return useProviders(choice && !choice.primary ? { machineId: choice.machineId, reachable: choice.live } : undefined);
}

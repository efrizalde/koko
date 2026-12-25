// The agents' accounts on the computer (`providers.accounts.list`). Read when a
// surface that shows them opens and after every change; listing probes each
// account, so nothing polls. Sign-in and removal stay on the computer. The
// store below follows the machine Settings shows; the model picker reads its
// own machine through `useMachineAccounts` at the end of this file.
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { AccountSummary, KokoClient, ProviderKind, Settings } from "./protocol";
import { currentClient, errorText, machineHub, rawErrorMessage, onClientAttach, onEnvironmentReset } from "./runtime";
import { attachLate } from "./lateAttach";
import { createMachineAccountsCache } from "./machineAccounts";
import type { ProviderMachine } from "./providerSource";
import { saveSettings } from "./settings";
import { onSettingsMachineChange, settingsClient } from "./machineChoice";

type State = { accounts: AccountSummary[]; loaded: boolean; unsupported: boolean; error: string };
let state: State = { accounts: [], loaded: false, unsupported: false, error: "" };
const listeners = new Set<() => void>();
let client: KokoClient | null = null;
let inflight: Promise<void> | null = null;

function publish(patch: Partial<State>) {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}

function attach(next: KokoClient) {
  client = next;
  inflight = null;
  next.onNotification("providers.accounts.login.changed", (params) => {
    if ((params as { phase?: string } | null)?.phase !== "signed_in") return;
    void loadAccounts();
    // The picker's cached list for this computer is stale now; it re-reads on open.
    const primaryId = machineHub().primaryMachineId;
    if (primaryId) {
      pickerAccounts.forget(primaryId);
      pickerInflight.delete(primaryId);
      notifyPickerAccounts();
    }
  });
}
onClientAttach(attach);
onSettingsMachineChange(() => {
  inflight = null;
  publish({ accounts: [], loaded: false, unsupported: false, error: "" });
  void loadAccounts();
});
onEnvironmentReset(() => {
  client = null;
  inflight = null;
  publish({ accounts: [], loaded: false, unsupported: false, error: "" });
  pickerAccounts.clear();
  pickerInflight.clear();
  notifyPickerAccounts();
});

/** Read the list; concurrent asks share one call. */
export function loadAccounts(): Promise<void> {
  // The machine Settings shows (`machineChoice.ts`).
  const active = settingsClient() ?? client;
  if (!active) return Promise.resolve();
  if (inflight) return inflight;
  const request: Promise<void> = active
    .call("providers.accounts.list", {})
    .then((result) => {
      if ((settingsClient() ?? client) === active) publish({ accounts: result.accounts, loaded: true, unsupported: false, error: "" });
    })
    .catch((e) => {
      if ((settingsClient() ?? client) !== active) return;
      if (/method not found|-32601/i.test(rawErrorMessage(e))) publish({ loaded: true, unsupported: true, error: "" });
      else publish({ error: errorText(e, "load your accounts") });
    })
    .finally(() => {
      if (inflight === request) inflight = null;
    });
  inflight = request;
  return request;
}

/** Rename or recolour an account. Throws the daemon's error for the caller to word. */
export async function updateAccount(account: AccountSummary, patch: { name?: string; color?: string }) {
  const active = settingsClient() ?? client;
  if (!active) throw new Error("Connect to your computer to continue.");
  const updated = await active.call("providers.accounts.update", {
    kind: account.provider.kind,
    instance: account.provider.instance,
    ...patch,
  });
  publish({
    accounts: state.accounts.map((a) =>
      a.provider.kind === updated.provider.kind && a.provider.instance === updated.provider.instance ? updated : a,
    ),
  });
}

/** Make an account its agent's default. The CLI account clears `default_account`, so "default" is never stored. */
export async function makeDefaultAccount(settings: Settings, account: AccountSummary) {
  const kind: ProviderKind = account.provider.kind;
  const current = settings.providers[kind] ?? { env: {} };
  const instance = account.provider.instance;
  const saved = await saveSettings({
    ...settings,
    providers: { ...settings.providers, [kind]: { ...current, default_account: instance === "default" ? null : instance } },
  });
  if (saved) await loadAccounts();
  return saved;
}

/** Swatches an account can take (`ProviderAccount.color`). */
export const ACCOUNT_COLORS = ["blue", "green", "purple", "pink", "teal", "amber"] as const;

const read = () => state;
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
export function useAccounts() {
  return useSyncExternalStore(subscribe, read, read);
}

// ---- The model picker: accounts from the machine the chat runs on ----

const pickerAccounts = createMachineAccountsCache();
const pickerListeners = new Set<() => void>();
const pickerInflight = new Map<string, Promise<void>>();

function notifyPickerAccounts() {
  pickerListeners.forEach((fn) => fn());
}
const subscribePickerAccounts = (fn: () => void) => {
  pickerListeners.add(fn);
  return () => {
    pickerListeners.delete(fn);
  };
};

/** Read one machine's accounts; concurrent asks for the same machine share one call. */
function loadMachineAccounts(machineId: string, machine: ProviderMachine | undefined): Promise<void> {
  const running = pickerInflight.get(machineId);
  if (running) return running;
  let active: KokoClient | null = null;
  if (machine) {
    try {
      active = machineHub().clientFor(machine.machineId);
    } catch {
      active = null;
    }
  } else {
    // No machine named is the computer the phone is at while it answers
    // (`providerSource.ts`), never the machine Settings happens to show.
    active = currentClient() ?? client;
  }
  if (!active) return Promise.resolve();
  const token = pickerAccounts.begin(machineId);
  const request: Promise<void> = active
    .call("providers.accounts.list", {})
    .then((result) => {
      if (pickerAccounts.answer(machineId, token, result.accounts)) notifyPickerAccounts();
    })
    .catch(() => {
      // Cannot list accounts, or stopped answering: plain labels, no borrowed list.
      pickerAccounts.fail(machineId, token);
    })
    .finally(() => {
      if (pickerInflight.get(machineId) === request) pickerInflight.delete(machineId);
    });
  pickerInflight.set(machineId, request);
  return request;
}

/**
 * The accounts of the machine a composer's agents come from, for the model
 * picker. Reads on open while that machine answers and keeps its last answer
 * for the launch; until it answers the list is empty, so rows keep their
 * plain labels with no names or signed-out states from another machine.
 */
export function useMachineAccounts(machine: ProviderMachine | undefined): AccountSummary[] {
  const machineId = machine?.machineId ?? machineHub().primaryMachineId ?? "primary";
  const reachable = !machine || machine.reachable;
  useEffect(() => {
    if (reachable) void loadMachineAccounts(machineId, machine);
    // `machine` is rebuilt each render; its id and reachability are the inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machineId, reachable]);
  const readMachine = useCallback(() => pickerAccounts.list(machineId), [machineId]);
  return useSyncExternalStore(subscribePickerAccounts, readMachine, readMachine);
}

attachLate(attach, () => {});

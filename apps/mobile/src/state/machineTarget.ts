// Where Home's next new thread runs (design §6.1, Q35), on the phone. The rules are the shared ones
// (`packages/koko-client/src/machineTarget.ts`): the last machine used for the project, else the machine the phone is at
// (the paired member). With balancing on (`state/balancePrefs.ts`), a manual pick still wins; otherwise the shared
// balancer picks by weight, model eligibility and load, and the chip names the pick as automatic. With one machine
// nothing here shows. The pick is kept across launches, per logical project. While the paired computer is away, a new
// chat follows the member standing in for it (`machines/standIn.ts`, #246) unless a machine was picked by hand this session.
import { File, Paths } from "expo-file-system";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { accountEligibility, type Eligibility } from "../../../../packages/koko-client/src/machineBalance";
import {
  machineChoices,
  machineMemoryKey,
  resolveTarget,
  showMachinePicker,
  type MachineChoice,
} from "../../../../packages/koko-client/src/machineTarget";
import { isFreeChatProject, type MachineId, type Project } from "../../../../packages/koko-client/src/types";
import { useBalancePrefs } from "./balancePrefs";
import { useDraft } from "./draft";
import { rememberedForDraft } from "../machines/standIn";
import { hasFreshProviders, loadProviders, providersList, useProvidersVersion } from "./providerLists";
import { useMachineView, useStandIn } from "./runtime";

export interface MachineTarget {
  /** Show the chip: there is a real choice. */
  show: boolean;
  choices: readonly MachineChoice[];
  chosen?: MachineChoice;
  /** The chat is made on another machine (even without a chip: a project only that machine has). */
  remote: boolean;
  /** The chosen machine answers now; if not, the send waits in the outbox. */
  reachable: boolean;
  /** Balancing picked the machine (no manual pick stands): the chip says so, with `reason`. */
  auto?: boolean;
  /** Why balancing picked it, one plain sentence. */
  reason?: string;
  /** Balancing is on for this draft: the menu offers the Auto row. */
  balancing?: boolean;
  key: string;
}

const SOLO: MachineTarget = Object.freeze({ show: false, choices: [], remote: false, reachable: true, key: "free" });

// ---- the picks, by logical project ----

type Picks = Record<string, MachineId>;
const file = () => new File(Paths.document, "koko-machine-picks.json");
function readPicks(): Picks {
  if (Platform.OS === "web") return {};
  try {
    const f = file();
    if (!f.exists) return {};
    const value = JSON.parse(f.textSync()) as unknown;
    return value && typeof value === "object" ? (value as Picks) : {};
  } catch {
    return {};
  }
}
let picks: Picks = readPicks();
/** Machines picked by hand for the current draft, by logical project: they win over balancing until the send. */
let manual: Picks = {};
/** Logical projects whose machine was picked by hand since the app started: their pick outranks a stand-in (#246). */
let pickedThisSession = new Set<string>();
const listeners = new Set<() => void>();
let writeTimer: ReturnType<typeof setTimeout> | undefined;
const emit = () => listeners.forEach((fn) => fn());

function remember(key: string, machineId: MachineId) {
  if (picks[key] === machineId) return;
  picks = { ...picks, [key]: machineId };
  if (Platform.OS === "web") return;
  clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    try {
      const f = file();
      if (!f.exists) f.create();
      f.writeSync(JSON.stringify(picks));
    } catch {
      // The pick is a convenience; the next change writes it again.
    }
  }, 400);
}

/** Pick (and so remember) the machine for a project's next threads: a manual pick, winning over balancing. */
export function pickMachine(key: string, machineId: MachineId) {
  manual = { ...manual, [key]: machineId };
  if (!pickedThisSession.has(key)) pickedThisSession = new Set(pickedThisSession).add(key);
  remember(key, machineId);
  emit();
}

/** The send went to this machine: remember it, and let the next draft balance again. */
export function recordMachineUse(key: string, machineId: MachineId) {
  if (manual[key]) {
    manual = { ...manual };
    delete manual[key];
  }
  remember(key, machineId);
  emit();
}

/** Hand the choice back to balancing: the manual pick for this draft is cleared. */
export function clearManualMachine(key: string) {
  if (!manual[key]) return;
  manual = { ...manual };
  delete manual[key];
  emit();
}
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const readSnapshot = () => picks;
const readManual = () => manual;

/** `project` is the listed project (the paired machine's when it has one). */
export function useMachineTarget(project: Project | undefined): MachineTarget {
  const view = useMachineView();
  const picked = useSyncExternalStore(subscribe, readSnapshot, readSnapshot);
  const manualPicks = useSyncExternalStore(subscribe, readManual, readManual);
  const prefs = useBalancePrefs();
  const draft = useDraft();
  const providersVersion = useProvidersVersion();
  const standIn = useStandIn();
  const target = useMemo(() => {
    if (view.machines.length < 2) return SOLO;
    const isFree = !project || isFreeChatProject(project.id);
    const logical = isFree ? null : view.projects.find((item) => item.instances.some((i) => i.project.id === project.id)) ?? null;
    // A project the merged view does not know yet must not read as a free chat.
    if (!isFree && !logical) return SOLO;
    const choices = machineChoices({ machines: view.machines, project: logical });
    const key = machineMemoryKey(logical);
    // Which machines can run the chosen model, and how busy each one is. Eligibility counts with
    // balancing off too, so a default known to lack an account does not strand the new thread. The
    // phone reads providers per machine but accounts only on its own computer, so another
    // machine's eligibility is known-no or unknown, never a guessed yes.
    const eligibility = new Map<MachineId, Eligibility>();
    const load = new Map<MachineId, number>();
    for (const entry of view.threads.all) {
      if (entry.thread.status === "running") load.set(entry.machineId, (load.get(entry.machineId) ?? 0) + 1);
    }
    for (const choice of choices) {
      const providers = providersList(choice.machineId);
      eligibility.set(choice.machineId, accountEligibility({
        // A cached catalog (#650) is a pending choice, not eligibility: only a fresh answer counts as loaded.
        loaded: hasFreshProviders(choice.machineId),
        providers: providers ?? [],
        accounts: null,
        kind: draft.provider,
        model: draft.model || null,
      }));
    }
    // While the paired computer is away, a new chat follows the member standing in for it, unless a machine was
    // picked by hand in this session (#246).
    const remembered = rememberedForDraft({
      remembered: picked[key] ?? null,
      pickedThisSession: pickedThisSession.has(key),
      standIn,
      usable: choices.filter((choice) => choice.selectable && choice.state === "online").map((choice) => choice.machineId),
    });
    const resolved = resolveTarget(choices, {
      manual: manualPicks[key] ?? null,
      remembered: remembered ?? null,
      eligibility,
      ...(prefs.enabled ? { balance: { prefs, eligibility, load } } : {}),
    });
    const chosen = resolved.choice;
    if (!chosen) return { ...SOLO, key };
    return {
      show: showMachinePicker(choices, logical),
      choices,
      chosen,
      remote: !chosen.isLocal,
      reachable: chosen.state === "online",
      ...(resolved.auto ? { auto: true, reason: resolved.reason } : {}),
      ...(prefs.enabled ? { balancing: true } : {}),
      key,
    };
  }, [view, project?.id, picked, manualPicks, prefs, draft.provider, draft.model, providersVersion, standIn]);
  // Balancing weighs machines whose providers it has not read as unknown: read every reachable
  // candidate's list once, so the pick settles on knowledge instead of staying a guess.
  const candidates = prefs.enabled ? target.choices.filter((choice) => choice.selectable && choice.state === "online").map((choice) => choice.machineId).join(",") : "";
  useEffect(() => {
    for (const id of candidates ? candidates.split(",") : []) if (!hasFreshProviders(id)) loadProviders(id);
  }, [candidates]);
  return target;
}

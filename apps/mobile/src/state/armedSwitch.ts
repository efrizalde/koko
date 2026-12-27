// The armed harness switch a thread screen has seen (#218), by thread.
// Picking another harness arms it for the next send; leaving the thread
// without sending lapses exactly that arm (`threads.target.lapse_armed`),
// conditional on its identity so a pick made after reopening is never
// cancelled by the earlier close. A same-harness pending pick (#496)
// carries no identity and survives leaving, as before.
//
// A pick made on this phone is also saved on the device: killing the app
// sends no close signal, so on the next run the first read of that thread
// lapses the saved arm instead of reviving it. Picks only read here, made
// by another client, are never saved, so reopening the phone cannot cancel
// an arm that client still has open.
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import {
  parseArmedSwitches,
  serializeArmedSwitches,
  staleArmedSwitchId,
} from "./armedSwitchModel";
import type { ThreadTargetState } from "./protocol";

// SecureStore keys allow [A-Za-z0-9._-].
const KEY = "koko.armedSwitch";

const live = new Map<string, string>();
let saved: Record<string, string> = {};
let loading: Promise<void> | null = null;

function loadSaved(): Promise<void> {
  if (!loading) {
    loading =
      Platform.OS === "web"
        ? Promise.resolve()
        : SecureStore.getItemAsync(KEY)
            .then((raw) => {
              saved = parseArmedSwitches(raw);
            })
            .catch(() => {});
  }
  return loading;
}

function mutateSaved(change: (picks: Record<string, string>) => void) {
  void loadSaved().then(() => {
    change(saved);
    if (Platform.OS !== "web")
      void SecureStore.setItemAsync(KEY, serializeArmedSwitches(saved)).catch(() => {});
  });
}

/** Remember the arm a target read or pick just reported; a state with no arm forgets it. */
export function rememberArmedSwitch(threadId: string, state: ThreadTargetState | null | undefined) {
  if (state?.armed_switch_id) live.set(threadId, state.armed_switch_id);
  else if (state) {
    live.delete(threadId);
    mutateSaved((picks) => delete picks[threadId]);
  }
}

/** Remember a pick made on this phone, saved so a kill cannot revive it. */
export function rememberOwnArmedSwitch(threadId: string, state: ThreadTargetState | null | undefined) {
  rememberArmedSwitch(threadId, state);
  if (state?.armed_switch_id) {
    const armedId = state.armed_switch_id;
    mutateSaved((picks) => {
      picks[threadId] = armedId;
    });
  }
}

/**
 * The saved arm this thread reopened with from an earlier run, to lapse
 * before it is shown. Null when the arm is live in this run, was picked by
 * another client, or is already gone.
 */
export async function staleArmedSwitch(
  threadId: string,
  state: ThreadTargetState | null | undefined,
): Promise<string | null> {
  await loadSaved();
  return staleArmedSwitchId(saved, live.get(threadId), threadId, state?.armed_switch_id);
}

/** Drop a saved arm once its lapse landed; a newer saved pick stays. */
export function forgetArmedSwitch(threadId: string, armedId: string) {
  mutateSaved((picks) => {
    if (picks[threadId] === armedId) delete picks[threadId];
  });
}

/** The arm to lapse as the thread screen closes, forgotten either way. */
export function takeArmedSwitch(threadId: string): string | null {
  const id = live.get(threadId) ?? null;
  live.delete(threadId);
  return id;
}

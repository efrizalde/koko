// The actions on one machine, shared by its row's menu on Machines and its detail page. Rows that act through a member are
// built only when the member passes the version gate (ADE-99 §0); the phone-only Disconnect and Forget are never gated.
import { router } from "expo-router";
import { SCREEN_CONTROL_FEATURE, type MachineId } from "../../../../../packages/koko-client/src/types";
import { MACHINES_COPY } from "../../machines/settingsModel";
import { canAdminNetwork, memberParity, pauseOnNetwork, removeFromNetwork } from "../../state/machineActions";
import { connect, errorText, machineHub, removeMachine } from "../../state/runtime";
import { Alert, confirm } from "../../ui/Alert";
import { ListRow } from "../../ui/List";
import type { MenuItem } from "../../ui/menuModel";

export interface MachineRowState {
  id: MachineId;
  name: string;
  member: boolean;
  /** This phone's own connection is to this machine. */
  here: boolean;
  /** The phone disconnected it. */
  disconnected: boolean;
  /** The network paused it. */
  networkPaused: boolean;
  /** Status of the phone's connection to the machine. */
  open: boolean;
  offline: boolean;
  /**
   * A computer the phone saved itself and can reach now, while it is not the one the phone goes through: the phone can
   * switch to it (the way off a computer that stopped answering).
   */
  switchable?: boolean;
}

/** Runs `work`, reporting a failure through `onError`. */
export function useRunner(onError: (message: string) => void) {
  return (work: () => Promise<unknown>) => {
    onError("");
    work().catch((e) => onError(errorText(e, "change that machine")));
  };
}

/** Forget or remove a machine: the sentences and options of the existing Machines screen. */
export function removeMachineFlow(state: Pick<MachineRowState, "id" | "name" | "member">, run: (work: () => Promise<unknown>) => void, done?: () => void) {
  const forget = () => run(async () => { await removeMachine(state.id); done?.(); });
  if (!state.member || !canAdminNetwork())
    return confirm({
      title: `Forget “${state.name}”?`,
      message: "This removes the machine from this phone. Its projects and conversations stay on the machine.",
      confirm: "Forget machine",
      onConfirm: forget,
    });
  Alert.alert(`Remove “${state.name}”?`, "Removing it from your network takes it out of every machine's list. Its projects and conversations stay on it.", [
    { text: "Cancel", style: "cancel" },
    { text: "Forget on this phone only", onPress: forget },
    { text: "Remove from your network", style: "destructive", onPress: () => run(async () => { await removeFromNetwork(state.id, false); await removeMachine(state.id); done?.(); }) },
    { text: "Lost or stolen", style: "destructive", onPress: () => run(async () => { await removeFromNetwork(state.id, true); await removeMachine(state.id); done?.(); }) },
  ]);
}

export function pauseFlow(state: Pick<MachineRowState, "id" | "name">, run: (work: () => Promise<unknown>) => void) {
  confirm({
    title: MACHINES_COPY.pauseConfirmTitle(state.name),
    message: MACHINES_COPY.pauseConfirmBody,
    confirm: MACHINES_COPY.pauseConfirmButton,
    destructive: false,
    onConfirm: () => run(() => pauseOnNetwork(state.id, true)),
  });
}

/** The menu of one machine, on its row and on its page. */
export function machineMenu(state: MachineRowState, run: (work: () => Promise<unknown>) => void, options: { activeId: string | null; onDeleted?: () => void }): MenuItem[] {
  const hub = machineHub();
  const gated = state.member && canAdminNetwork() && memberParity();
  const connection = hub.connections().find((item) => item.record.machineId === state.id);
  const screen = (connection?.status === "online" || connection?.status === "relaying") && connection.info?.features?.includes(SCREEN_CONTROL_FEATURE);
  return [
    ...(screen
      ? [{ title: "Remote control", icon: "display" as const, onPress: () => router.push({ pathname: "/remote-control", params: { id: state.id } }) }]
      : []),
    ...(state.switchable
      ? [{ title: MACHINES_COPY.switchTo, icon: "arrow.triangle.swap" as const, onPress: () => run(async () => { connect(state.id); }) }]
      : []),
    ...(state.here
      ? !state.open
        ? [{ title: "Reconnect", icon: "wifi" as const, onPress: () => run(async () => { connect(options.activeId); }) }]
        : []
      : [
          ...(!state.disconnected ? [{ title: "Try again", icon: "arrow.counterclockwise" as const, onPress: () => run(() => hub.retry(state.id)) }] : []),
          state.disconnected
            ? { title: MACHINES_COPY.reconnect, icon: "wifi" as const, onPress: () => run(() => hub.setPaused(state.id, false)) }
            : { title: MACHINES_COPY.disconnect, icon: "wifi.slash" as const, onPress: () => run(() => hub.setPaused(state.id, true)) },
        ]),
    ...(gated
      ? [
          { title: "Rename…", icon: "pencil.line" as const, onPress: () => router.push({ pathname: "/machine-rename", params: { id: state.id, name: state.name } }) },
          state.networkPaused
            ? { title: MACHINES_COPY.resume, icon: "play.circle" as const, onPress: () => run(() => pauseOnNetwork(state.id, false)) }
            : { title: MACHINES_COPY.pause, icon: "pause.circle" as const, onPress: () => pauseFlow(state, run) },
        ]
      : []),
    {
      title: state.member && canAdminNetwork() ? "Remove…" : "Forget machine",
      icon: state.member && canAdminNetwork() ? ("minus.circle" as const) : ("eraser" as const),
      destructive: true,
      onPress: () => removeMachineFlow(state, run, options.onDeleted),
    },
  ];
}

/** The machine page's Actions group: the menu's items as rows. */
export function machineActionRows(state: MachineRowState, options: { activeId: string | null; onDeleted?: () => void }, onError: (message: string) => void) {
  const run = (work: () => Promise<unknown>) => {
    onError("");
    work().catch((e) => onError(errorText(e, "change that machine")));
  };
  return machineMenu(state, run, options).map((item) => (
    <ListRow key={item.title} title={item.title} leading={item.icon} destructive={item.destructive} onPress={item.onPress} />
  ));
}

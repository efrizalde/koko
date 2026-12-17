// Whether Home can work. The computer the phone is at (its own connection) answering is the usual case. With several
// machines the phone also reaches the others itself, so one computer that stopped answering does not turn Home into
// the "Open connections" screen while the rest of the network is up: threads, spaces and new chats go through them,
// and a new chat for the computer that is away waits in a member's outbox.
//
// A brief drop is not an outage (#434): while the computer the phone is at is settling or reconnecting, Home stays
// as it was, last lists and all, instead of flipping to the connections screen for the exact grace meant to hide
// the drop. Settling shows nothing; reconnecting shows one quiet line. Only the offline and final phases replace
// Home. The grace keeps the surface, not the actions: sending still waits for something to answer, the same split
// the thread screen makes between its banner and its composer.
import type { ConnectionStatus } from "../../../../packages/koko-client/src/client";
import { machineReachable } from "../../../../packages/koko-client/src/machineTarget";
import type { MachineSummary } from "../../../../packages/koko-client/src/machines";

export interface HomeReach {
  /** The computer the phone is at answers. */
  connected: boolean;
  /** Something answers now, so requests and sends can go out: that computer, or another machine of the network. */
  answering: boolean;
  /** Home stays up: something answers, or the computer the phone is at is inside its reconnect grace. */
  reachable: boolean;
  /** Show the one quiet reconnecting line: past the settling grace, and nothing else answers in its place. */
  reconnecting: boolean;
}

export function homeReach(status: ConnectionStatus, machines: readonly Pick<MachineSummary, "status" | "isLocal" | "phase">[]): HomeReach {
  const connected = status === "open";
  const network = machines.length > 1 && machines.some((machine) => !machine.isLocal && machineReachable(machine.status));
  const answering = connected || network;
  // The phase decides what a drop shows; a final failure of the socket itself wins over a stale grace, the same
  // order `displayConnectionStatus` reads in.
  const phase = machines.find((machine) => machine.isLocal)?.phase;
  const grace = !answering && status !== "failed" && status !== "closed" && (phase === "settling" || phase === "reconnecting");
  return { connected, answering, reachable: answering || grace, reconnecting: grace && phase === "reconnecting" };
}

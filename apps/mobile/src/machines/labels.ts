// Words for a machine's state (design §5.2 "status", §5.3). Pure, so the Machines
// screen, the filter menu and the tests share one set of sentences.
import type { MachineConnectionStatus, ReconnectPhase } from "../../../../packages/koko-client/src/machines";

/** "just now", "5 min ago", "2 h ago", "3 d ago". */
export function lastSeenText(at: number | undefined, now = Date.now()): string {
  // An unreadable stored time is absent, never "NaNd ago" or "Infinity d ago".
  if (at === undefined || !Number.isFinite(at) || !Number.isFinite(now)) return "";
  const minutes = Math.max(0, (now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${Math.floor(minutes)} min ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h ago`;
  return `${Math.floor(minutes / 1440)} d ago`;
}

export interface MachineLine {
  status: MachineConnectionStatus;
  /** How a drop reads right now: settling shows nothing new, reconnecting one quiet line. */
  phase?: ReconnectPhase;
  /** The connection's own explanation (identity mismatch, unpaired…). */
  error?: string;
  lastSeenAt?: number;
  /** The member a relaying machine goes through, by name. */
  relayVia?: string;
  version?: string;
  connecting?: boolean;
}

/** One line under a machine's name. */
export function machineStatusLine(machine: MachineLine, now = Date.now()): string {
  const version = machine.version ? ` · ${machine.version}` : "";
  // A final state (paused, unpaired) is not retrying, whatever a stale phase or attempt flag says:
  // only a machine actually in its reconnect window reads as reconnecting.
  const final = machine.status === "paused" || machine.status === "unpaired" || machine.phase === "final";
  if (!final && machine.phase === "settling" && machine.status !== "online" && machine.status !== "relaying" && machine.status !== "needs-update") return "Connecting…";
  // The phase wins over a stale status: once the window runs out (offline) a
  // socket still calling itself reconnecting no longer reads as reconnecting.
  if (!final && (machine.phase === "reconnecting" || (machine.status === "reconnecting" && machine.phase !== "offline"))) return "Reconnecting…";
  switch (machine.status) {
    case "online":
      return `Online${version}`;
    case "relaying":
      return `Relaying${machine.relayVia ? ` via ${machine.relayVia}` : ""}${version}`;
    case "needs-update":
      return `Online${version} · Update Koko to use it fully`;
    case "paused":
      return "Disconnected on this phone";
    case "unpaired":
      return machine.error ?? "Not paired with this phone";
    default: {
      if (!final && machine.connecting) return "Connecting…";
      const seen = lastSeenText(machine.lastSeenAt, now);
      const base = seen ? `Offline · last seen ${seen}` : "Offline";
      // "Unable to connect to X: Network request failed" is the transport talking; Offline already says it.
      return machine.error && !/^Unable to connect to /i.test(machine.error) ? `${base} · ${machine.error}` : base;
    }
  }
}

/**
 * The short line in the machine filter menu. It reads the phase, not the raw
 * status, so a resumed grace settles quietly instead of flashing the offline
 * or reconnecting state the machine was in before the app came back.
 */
export function machineMenuLine(machine: Pick<MachineLine, "status" | "phase"> & { isLocal?: boolean }): string {
  if (machine.status === "paused") return "Paused";
  if (machine.status === "unpaired" || machine.phase === "final") return "Offline";
  if (machine.phase === "settling") {
    if (machine.status === "online" || machine.status === "needs-update") return machine.isLocal ? "Online · Paired with this phone" : "Online";
    if (machine.status === "relaying") return "Relaying";
    return "Connecting…";
  }
  if (machine.phase === "reconnecting" || (machine.status === "reconnecting" && machine.phase !== "offline")) return "Reconnecting…";
  if (machine.status === "online" || machine.status === "needs-update") return machine.isLocal ? "Online · Paired with this phone" : "Online";
  if (machine.status === "relaying") return "Relaying";
  return "Offline";
}

/** The dot beside a machine in menus: green online, amber relaying or connecting, grey otherwise. */
export function statusTone(status: MachineConnectionStatus, connecting?: boolean, phase?: ReconnectPhase): "positive" | "warning" | "muted" {
  if (status === "paused" || status === "unpaired" || phase === "final" || phase === "offline") return "muted";
  if (phase === "settling" && (status === "online" || status === "needs-update")) return "positive";
  if (status === "online" || status === "needs-update") return "positive";
  if (status === "relaying" || status === "reconnecting" || phase === "settling" || phase === "reconnecting" || connecting) return "warning";
  return "muted";
}

/**
 * The primary connection as it should read: settling shows nothing new (still "open"), then one
 * quiet reconnecting stretch, then the raw status. Actions keep reading the raw status.
 */
export function displayConnectionStatus(status: string, phase?: ReconnectPhase): string {
  if (phase === "final" || status === "failed") return status;
  if (phase === "settling") return "open";
  if (phase === "reconnecting") return "reconnecting";
  return status;
}

/**
 * "4 machines · 1 offline". A machine inside its reconnect grace is not
 * counted offline: the count changes only when the window runs out or the
 * state is final, matching the rows under it.
 */
export function machinesSummary(machines: readonly Pick<MachineLine, "status" | "phase">[]): string {
  const offline = machines.filter(
    (m) => m.status !== "paused" && (m.phase === "offline" || m.phase === "final" || (m.phase === undefined && (m.status === "offline" || m.status === "unpaired"))),
  ).length;
  const paused = machines.filter((m) => m.status === "paused").length;
  const parts = [`${machines.length} ${machines.length === 1 ? "machine" : "machines"}`];
  if (offline) parts.push(`${offline} offline`);
  if (paused) parts.push(`${paused} paused`);
  return parts.join(" · ");
}

/** A saved computer's address as people read it: `192.168.1.5:4291`, from its first direct route. */
export function machineAddress(routes: readonly { kind: string; url: string }[]): string {
  const route = routes.find((r) => r.kind !== "relay" && r.url);
  if (!route) return "";
  try {
    return new URL(route.url).host;
  } catch {
    return "";
  }
}

/**
 * Addresses for the machines that share a name with another one (three saved "Treshnandas-Macbook.local" daemons), so
 * their rows can be told apart. Machines with a name of their own get none.
 */
export function sameNameAddresses(machines: readonly { id: string; name: string; routes: readonly { kind: string; url: string }[] }[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const machine of machines) counts.set(machine.name.toLowerCase(), (counts.get(machine.name.toLowerCase()) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const machine of machines) {
    if ((counts.get(machine.name.toLowerCase()) ?? 0) < 2) continue;
    const address = machineAddress(machine.routes);
    if (address) out.set(machine.id, address);
  }
  return out;
}

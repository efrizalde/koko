import { THREAD_SWARM_FEATURE, type SwarmMember, type SwarmMessage, type ThreadSwarmSnapshot } from "./types.ts";

export const SWARM_TOOL_NAMES = new Set(["swarm", "swarm_wait", "post_message", "read_board"]);

/** Whether a daemon advertises `threads.swarm.v1` in `daemon.info`. */
export function supportsThreadSwarm(features?: readonly string[] | null): boolean {
  return !!features?.includes(THREAD_SWARM_FEATURE);
}

/** Whether a tool name belongs to Antigravity's `/swarm` coordination surface. */
export function isSwarmToolName(name: string | null | undefined): boolean {
  if (!name) return false;
  const lower = name.trim().toLowerCase();
  const leaf = lower.includes(":") ? lower.slice(lower.lastIndexOf(":") + 1) : lower;
  const normalized = leaf.includes(".") ? leaf.slice(leaf.lastIndexOf(".") + 1) : leaf;
  return SWARM_TOOL_NAMES.has(normalized);
}

/** True for non-coordinator members (workers, narrators, monitors, helpers). */
export function isSwarmRoleWorker(member: Pick<SwarmMember, "role">): boolean {
  return member.role.toLowerCase() !== "coordinator";
}

export interface SwarmMemberCounts {
  total: number;
  live: number;
  working: number;
  waiting: number;
  killed: number;
  attention: number;
}

export function swarmMemberCounts(swarm: ThreadSwarmSnapshot | null | undefined): SwarmMemberCounts {
  const members = swarm?.members ?? [];
  let working = 0;
  let waiting = 0;
  let killed = 0;
  for (const member of members) {
    if (member.status === "working") working += 1;
    else if (member.status === "killed") killed += 1;
    else waiting += 1;
  }
  return {
    total: members.length,
    live: working + waiting,
    working,
    waiting,
    killed,
    attention: swarm?.attention?.length ?? 0,
  };
}

export function swarmHasWorking(swarm: ThreadSwarmSnapshot | null | undefined): boolean {
  return swarmMemberCounts(swarm).working > 0;
}

/** Calm single-line summary for the Swarm pane header and mobile subtitle. */
export function swarmStatusSummary(swarm: ThreadSwarmSnapshot | null | undefined): string {
  const counts = swarmMemberCounts(swarm);
  if (!counts.total) return "No members yet";
  const parts: string[] = [];
  parts.push(counts.live === 1 ? "1 member" : `${counts.live} members`);
  if (counts.working > 0) parts.push(`${counts.working} working`);
  if (counts.attention > 0) parts.push(`${counts.attention} need attention`);
  if (counts.killed > 0) parts.push(`${counts.killed} stopped`);
  return parts.join(" · ");
}

/** Compact header chip / capsule label for desktop and mobile. */
export function swarmChipLabel(swarm: ThreadSwarmSnapshot | null | undefined): string {
  const counts = swarmMemberCounts(swarm);
  if (counts.working > 0) return `Swarm · ${counts.working} working`;
  if (counts.attention > 0) return `Swarm · ${counts.attention} alert`;
  if (counts.live > 0) return `Swarm · ${counts.live}`;
  return "Swarm";
}

/** Coordinator first, then working, waiting, and killed, alphabetical within each group. */
export function sortSwarmMembers(members: readonly SwarmMember[]): SwarmMember[] {
  const statusRank = (status: SwarmMember["status"]) =>
    status === "working" ? 0 : status === "waiting" ? 1 : 2;
  return [...members].sort((a, b) => {
    const roleA = isSwarmRoleWorker(a) ? 1 : 0;
    const roleB = isSwarmRoleWorker(b) ? 1 : 0;
    if (roleA !== roleB) return roleA - roleB;
    const rankDiff = statusRank(a.status) - statusRank(b.status);
    if (rankDiff !== 0) return rankDiff;
    return a.name.localeCompare(b.name);
  });
}

export interface SwarmMessageFilter {
  channel?: string | null;
  member?: string | null;
  query?: string | null;
}

/** Filter board messages by channel, author/mention, and case-insensitive substring query. */
export function filterSwarmMessages(
  messages: readonly SwarmMessage[],
  filter: SwarmMessageFilter = {},
): SwarmMessage[] {
  const channel = filter.channel?.trim() || "";
  const member = filter.member?.trim().toLowerCase() || "";
  const query = filter.query?.trim().toLowerCase() || "";
  return messages.filter((message) => {
    if (channel && message.channel !== channel) return false;
    if (member) {
      const fromMatch = message.agent.toLowerCase() === member;
      const mentionMatch = (message.mentions ?? []).some((m) => m.toLowerCase() === member);
      if (!fromMatch && !mentionMatch && !message.all) return false;
    }
    if (query) {
      const hay = `${message.agent}\n${message.channel}\n${message.text}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}

/**
 * Match ONLY the exact local command `/swarm board` (trimmed, case-insensitive).
 * Any `/swarm <prompt>` message must pass through untouched to Antigravity.
 */
export function parseSwarmBoardCommand(text: string): boolean {
  return /^\/swarm\s+board$/i.test(text.trim());
}

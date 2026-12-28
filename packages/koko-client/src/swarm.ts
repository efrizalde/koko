import {
  THREAD_SWARM_FEATURE,
  type SwarmMember,
  type SwarmMessage,
  type SwarmOverviewWorkstream,
  type ThreadSwarmSnapshot,
} from "./types.ts";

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

/** Pluralize a simple unit label (fixes "1 posts" -> "1 post"). */
export function pluralizeSwarmUnit(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

const ATTENTION_LABELS: Record<string, string> = {
  error: "Error",
  quota: "Quota",
  failure: "Failure",
  stuck: "Stuck",
  decision: "Decision",
  review: "Review",
};

/** Calm sentence-case label for attention card kinds (never all-caps eyebrows). */
export function formatAttentionKind(kind: string): string {
  const key = kind.trim().toLowerCase();
  if (!key) return "Alert";
  return ATTENTION_LABELS[key] ?? `${key[0]!.toUpperCase()}${key.slice(1)}`;
}

export interface SwarmEdge {
  id: string;
  from: string;
  to: string;
  weight: number;
  recent: boolean;
  lastSeq: number;
  kind: "hierarchy" | "handoff";
}

export interface SwarmConstellationNode {
  member: SwarmMember;
  x: number;
  y: number;
  isHub: boolean;
  angle: number;
}

export interface SwarmConstellationLayout {
  width: number;
  height: number;
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  nodes: SwarmConstellationNode[];
}

/**
 * Derive hierarchy links (coordinator -> workers) and directed @mention handoffs
 * between visible swarm members for the live constellation graph.
 */
export function deriveSwarmEdges(
  swarm: ThreadSwarmSnapshot | null | undefined,
  visibleNames?: ReadonlySet<string>,
): SwarmEdge[] {
  const members = swarm?.members ?? [];
  if (members.length === 0) return [];

  const memberByLower = new Map<string, SwarmMember>();
  for (const member of members) {
    if (visibleNames && !visibleNames.has(member.name)) continue;
    memberByLower.set(member.name.toLowerCase(), member);
  }
  if (memberByLower.size < 2) return [];

  const coordinator = [...memberByLower.values()].find((m) => !isSwarmRoleWorker(m));
  const edgeMap = new Map<string, SwarmEdge>();

  const upsert = (from: string, to: string, kind: SwarmEdge["kind"], seq: number, recent: boolean) => {
    if (from === to) return;
    const id = `${kind}:${from}->${to}`;
    const existing = edgeMap.get(id);
    if (existing) {
      existing.weight += 1;
      existing.lastSeq = Math.max(existing.lastSeq, seq);
      existing.recent = existing.recent || recent;
    } else {
      edgeMap.set(id, { id, from, to, weight: 1, recent, lastSeq: seq, kind });
    }
  };

  if (coordinator) {
    for (const member of memberByLower.values()) {
      if (member.name === coordinator.name) continue;
      const touchingWorking = member.status === "working" || coordinator.status === "working";
      upsert(coordinator.name, member.name, "hierarchy", 0, touchingWorking);
    }
  }

  const messages = swarm?.messages ?? [];
  const maxSeq = messages.reduce((max, msg) => Math.max(max, msg.seq), 0);
  const liveTargets = [...memberByLower.values()].filter((m) => m.status !== "killed");

  for (const msg of messages) {
    const sender = memberByLower.get(msg.agent.toLowerCase());
    if (!sender) continue;
    const isRecentMsg = maxSeq > 0 && msg.seq >= maxSeq - 3;
    const targets: SwarmMember[] = [];
    if (msg.all) {
      for (const candidate of liveTargets) {
        if (candidate.name !== sender.name) targets.push(candidate);
      }
    } else {
      for (const mention of msg.mentions ?? []) {
        const target = memberByLower.get(mention.trim().replace(/^@/, "").toLowerCase());
        if (target && target.name !== sender.name) targets.push(target);
      }
    }
    const seen = new Set<string>();
    for (const target of targets) {
      if (seen.has(target.name)) continue;
      seen.add(target.name);
      const recent = isRecentMsg || sender.status === "working" || target.status === "working";
      upsert(sender.name, target.name, "handoff", msg.seq, recent);
    }
  }

  return [...edgeMap.values()].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "hierarchy" ? -1 : 1;
    if (a.recent !== b.recent) return a.recent ? -1 : 1;
    return b.lastSeq - a.lastSeq || a.id.localeCompare(b.id);
  });
}

/**
 * Deterministic hub-and-spoke ellipse layout for desktop and mobile constellations.
 * Coordinator occupies the center when present; other members distribute evenly around it.
 */
export function computeConstellationLayout(
  members: readonly SwarmMember[],
  width: number,
  height: number,
  options: { showKilled?: boolean; padX?: number; padY?: number } = {},
): SwarmConstellationLayout {
  const showKilled = options.showKilled ?? false;
  const padX = options.padX ?? 68;
  const padY = options.padY ?? 34;
  const cx = width / 2;
  const cy = height / 2;
  const rx = Math.max(48, width / 2 - padX);
  const ry = Math.max(36, height / 2 - padY);

  const sorted = sortSwarmMembers(showKilled ? members : members.filter((m) => m.status !== "killed"));
  if (sorted.length === 0) {
    return { width, height, cx, cy, rx, ry, nodes: [] };
  }

  const hubIndex = sorted.findIndex((m) => !isSwarmRoleWorker(m));
  if (hubIndex >= 0 && sorted.length === 1) {
    return {
      width,
      height,
      cx,
      cy,
      rx,
      ry,
      nodes: [{ member: sorted[0]!, x: cx, y: cy, isHub: true, angle: 0 }],
    };
  }

  const clamp = (x: number, y: number) => ({
    x: Math.min(width - padX, Math.max(padX, x)),
    y: Math.min(height - padY, Math.max(padY, y)),
  });

  const nodes: SwarmConstellationNode[] = [];
  if (hubIndex >= 0) {
    const hub = sorted[hubIndex]!;
    const ring = sorted.filter((_, idx) => idx !== hubIndex);
    if (ring.length === 1) {
      const left = clamp(cx - rx * 0.56, cy);
      const right = clamp(cx + rx * 0.56, cy);
      nodes.push({ member: hub, x: left.x, y: left.y, isHub: true, angle: 0 });
      nodes.push({ member: ring[0]!, x: right.x, y: right.y, isHub: false, angle: 0 });
    } else if (ring.length === 2) {
      // Balanced triangle so coordinator never sits on the edge between the two workers.
      const top = clamp(cx, cy - ry * 0.62);
      const bottomLeft = clamp(cx - rx * 0.78, cy + ry * 0.58);
      const bottomRight = clamp(cx + rx * 0.78, cy + ry * 0.58);
      nodes.push({ member: hub, x: top.x, y: top.y, isHub: true, angle: 0 });
      nodes.push({ member: ring[0]!, x: bottomLeft.x, y: bottomLeft.y, isHub: false, angle: Math.PI * 0.75 });
      nodes.push({ member: ring[1]!, x: bottomRight.x, y: bottomRight.y, isHub: false, angle: Math.PI * 0.25 });
    } else {
      nodes.push({ member: hub, x: cx, y: cy, isHub: true, angle: 0 });
      const startAngle = ring.length === 3 ? -Math.PI / 2 : -Math.PI * 0.75;
      ring.forEach((member, idx) => {
        const angle = startAngle + (idx * 2 * Math.PI) / ring.length;
        const pos = clamp(cx + rx * Math.cos(angle), cy + ry * Math.sin(angle));
        nodes.push({
          member,
          x: pos.x,
          y: pos.y,
          isHub: false,
          angle,
        });
      });
    }
  } else {
    const startAngle = sorted.length >= 2 && sorted.length <= 6 && sorted.length !== 3 ? -Math.PI * 0.75 : -Math.PI / 2;
    sorted.forEach((member, idx) => {
      const angle = startAngle + (idx * 2 * Math.PI) / sorted.length;
      const pos = clamp(cx + rx * Math.cos(angle), cy + ry * Math.sin(angle));
      nodes.push({
        member,
        x: pos.x,
        y: pos.y,
        isHub: false,
        angle,
      });
    });
  }

  return { width, height, cx, cy, rx, ry, nodes };
}

export interface ClippedConstellationEdge {
  start: { x: number; y: number };
  ctrl: { x: number; y: number };
  end: { x: number; y: number };
}

/**
 * Compute a quadratic Bezier edge whose endpoints stop cleanly outside both node pills.
 */
export function clipConstellationEdge(
  from: { x: number; y: number; isHub?: boolean },
  to: { x: number; y: number; isHub?: boolean },
  options: {
    cx: number;
    cy: number;
    pillWidth: number;
    pillHeight: number;
    fromWidth?: number;
    toWidth?: number;
    gap?: number;
    index?: number;
    betweenWorkers?: boolean;
  },
): ClippedConstellationEdge {
  const gap = options.gap ?? 5;
  const index = options.index ?? 0;
  const fromHalfW = (options.fromWidth ?? options.pillWidth) / 2 + gap;
  const toHalfW = (options.toWidth ?? options.pillWidth) / 2 + gap;
  const halfH = options.pillHeight / 2 + gap;

  const mx = (from.x + to.x) / 2;
  const my = (from.y + to.y) / 2;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const sign = index % 2 === 0 ? 1 : -1;

  let bendX = 0;
  let bendY = 0;
  if (options.betweenWorkers) {
    const outX = mx - options.cx;
    const outY = my - options.cy;
    const outLen = Math.hypot(outX, outY);
    const arc = Math.min(36, len * 0.22);
    if (outLen > 10) {
      bendX = (outX / outLen) * arc;
      bendY = (outY / outLen) * arc;
    } else {
      const dirSign = ny >= 0 ? 1 : -1;
      bendX = nx * dirSign * arc;
      bendY = ny * dirSign * arc;
    }
  } else {
    const outX = mx - options.cx;
    const outY = my - options.cy;
    const outLen = Math.hypot(outX, outY);
    const arc = Math.min(18, len * 0.12);
    if (outLen > 10) {
      bendX = (outX / outLen) * arc * 0.7;
      bendY = (outY / outLen) * arc * 0.7;
    } else {
      bendX = nx * sign * arc;
      bendY = ny * sign * arc;
    }
  }

  const rawCtrl = { x: mx + bendX, y: my + bendY };
  const intersect = (origin: { x: number; y: number }, target: { x: number; y: number }, boxHalfW: number) => {
    const vx = target.x - origin.x;
    const vy = target.y - origin.y;
    const denom = Math.max(Math.abs(vx) / boxHalfW, Math.abs(vy) / halfH, 1e-6);
    const t = Math.min(1 / denom, 0.98);
    return { x: origin.x + vx * t, y: origin.y + vy * t };
  };

  const start = intersect(from, rawCtrl, fromHalfW);
  const end = intersect(to, rawCtrl, toHalfW);
  const clippedLen = Math.hypot(end.x - start.x, end.y - start.y);
  const ratio = Math.min(1, clippedLen / len);
  const ctrl = {
    x: (start.x + end.x) / 2 + bendX * Math.max(0.35, ratio) * 0.85,
    y: (start.y + end.y) / 2 + bendY * Math.max(0.35, ratio) * 0.85,
  };

  return { start, ctrl, end };
}

export interface SwarmWorkstreamProgress {
  ratio: number;
  tone: "done" | "active" | "blocked" | "idle";
  label: string;
}

/** Map a workstream's reported state and active owners to a visual progress rail. */
export function deriveWorkstreamProgress(
  stream: Pick<SwarmOverviewWorkstream, "state" | "owners">,
  members: readonly SwarmMember[] = [],
): SwarmWorkstreamProgress {
  const state = stream.state.trim();
  if (/done|complete|merged|shipped/i.test(state)) {
    return { ratio: 1, tone: "done", label: state };
  }
  if (/block|fail|error|stuck/i.test(state)) {
    return { ratio: 0.45, tone: "blocked", label: state };
  }
  if (/review|verify|testing/i.test(state)) {
    return { ratio: 0.8, tone: "active", label: state };
  }
  const ownerSet = new Set((stream.owners ?? []).map((owner) => owner.toLowerCase()));
  const ownerWorking = members.some((m) => ownerSet.has(m.name.toLowerCase()) && m.status === "working");
  if (/active|progress|running|working/i.test(state) || ownerWorking) {
    return { ratio: 0.58, tone: "active", label: state || "Active" };
  }
  return { ratio: 0.18, tone: "idle", label: state || "Planned" };
}

/** Format a quick-steer message directed at the coordinator thread. */
export function formatSwarmSteerPrompt(targetMember: string | null | undefined, text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const target = targetMember?.trim().replace(/^@/, "");
  if (!target || target.toLowerCase() === "coordinator") return trimmed;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mentionPattern = new RegExp(`(^|\\s)@${escaped}(\\b|$)`, "i");
  if (mentionPattern.test(trimmed)) return trimmed;
  return `Regarding @${target} in the active swarm: ${trimmed}`;
}

// How many calls one connection keeps in flight, and which calls may jump the line.
//
// The daemon allows each connection a bounded number of calls per lane (crates/koko-daemon/src/ws_lanes.rs). A
// client that sends everything at once (startup, navigation) trips that cap, and a few slow calls (git, GitHub, a
// live usage read) used to starve the cheap reads a page needs. Here the client stays below the daemon's caps by
// queueing the rest, keeps slow calls from taking the budget of cheap ones, reserves part of each lane for task
// reads so a reconnect burst cannot starve them (#434), and lets control calls (subscribe, interrupt, answer,
// approve, cancel) go straight out. The lists mirror the daemon's; a test keeps them equal.

export type CallLane = "control" | "standard" | "slow";

/** Methods that must answer while every read is stuck. */
export const CONTROL_METHODS: readonly string[] = [
  "daemon.info",
  "daemon.activity",
  "events.subscribe",
  "events.unsubscribe",
  "threads.send",
  "threads.steer",
  "threads.workspace_skip",
  "threads.answer",
  "threads.interrupt",
  "threads.release",
  "subagents.send",
  "subagents.send_to_parent",
  "browser.command",
  "browser.input",
  "approvals.respond",
  "approvals.list",
  "requests.act",
  "tasks.stop",
  "tasks.background",
  "terminals.resize",
  "terminals.close",
  "terminals.subscribe",
  "terminals.unsubscribe",
  "terminals.visibility",
  "terminals.activity.set",
  "previews.close",
  "ports.stop",
  "ports.keep",
  "screen.answer",
  "screen.stop",
];

/** Methods that run a subprocess, probe the network or wait on another machine. */
export const SLOW_METHODS: readonly string[] = [
  "usage.summary",
  "usage.quota_sources.set",
  "usage.reset_credit.redeem",
  "providers.list",
  "providers.accounts.list",
  "providers.accounts.usage",
  "providers.accounts.catalog",
  "git.status",
  "git.log",
  "git.branches",
  "git.switch_branch",
  "git.commit",
  "git.commit_draft",
  "git.push",
  "git.stage",
  "git.unstage",
  "git.discard",
  "git.stash_create",
  "git.stash_list",
  "git.stash_apply",
  "git.stash_pop",
  "git.stash_drop",
  "threads.diff",
  "threads.fork",
  "threads.checkpoints",
  "threads.revert",
  "threads.worktree.inspect",
  "threads.worktree.remove",
  "threads.worktree.merge_preview",
  "threads.worktree.merge",
  "files.search",
  "files.search_content",
  "threads.search",
  "threads.read",
  "threads.find",
  "threads.export",
  "previews.probe",
  "previews.servers.list",
  "projects.scan_repos",
  "projects.map",
  "projects.roots.preview",
  "projects.roots.apply",
  "projects.locate_main",
  "machines.info",
  "machines.load",
  "cursor.status",
  "cursor.setup",
  "acp.registry.list",
  "acp.registry.icons",
  "acp.agents.list",
  "acp.agents.install",
  "acp.agents.add_local",
  "acp.agents.update",
  "acp.agents.set_secret",
  "computer.status",
  "computer.setup",
  "screen.status",
  "screen.allow",
  "screen.grant",
  "screen.start",
  "screen.clipboard",
  "network.doctor",
  "network.update_all",
  "network.join",
  "network.add",
  "network.rejoin",
  "network.merge",
  "skills.list",
  "skills.read",
  "projects.members.status",
  "threads.fork_to_machine",
  "threads.move_to_machine",
  "threads.move_abandon",
  "schedules.run",
  "schedules.create",
  "schedules.update",
  "schedules.move",
];

/** Every method with one of these prefixes is slow. */
export const SLOW_PREFIXES: readonly string[] = [
  "github.",
  "peer.",
  "plugins.",
  "skills.inventory",
  "skills.network",
  "skills.copy",
  "integrations.",
  "harness_updates.",
  "daemon_update.",
  "sessions.",
  "projects.provision",
  "login.broker.",
  // An MCP App's tool calls and reads go to its MCP server.
  "threads.mcp_apps.",
  "cleanup.",
];

/** Lists that also ask other machines when the call names one. */
export const FEDERATED_LISTS: readonly string[] = ["tasks.items.list", "notes.list", "notes.search", "threads.list"];

/** Task reads: the calls the reserved part of each lane is kept for (#434). */
export const TASK_READ_METHODS: readonly string[] = ["tasks.items.list", "tasks.items.get"];

export function isTaskRead(method: string): boolean {
  return TASK_READ_METHODS.includes(method);
}

/** List reads: identical ones still waiting in the queue may share one call (#434). */
export function isListRead(method: string): boolean {
  return method.endsWith(".list") && !CONTROL_METHODS.includes(method);
}

/**
 * Identity of one list request for queue coalescing: the method plus its params with object keys
 * sorted, so two callers asking the same thing in a different key order still match. Params that
 * are not plain JSON (a function, a cycle) get no key and are never coalesced.
 */
export function listCallKey(method: string, params: unknown): string | undefined {
  const seen = new Set<object>();
  const encode = (value: unknown): string | undefined => {
    if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
    if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
    if (typeof value !== "object") return undefined;
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const items = value.map((item) => (item === undefined ? "null" : encode(item)));
        return items.includes(undefined) ? undefined : `[${items.join(",")}]`;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return undefined;
      const entries: string[] = [];
      for (const key of Object.keys(value).sort()) {
        const item = (value as Record<string, unknown>)[key];
        if (item === undefined) continue;
        const encoded = encode(item);
        if (encoded === undefined) return undefined;
        entries.push(`${JSON.stringify(key)}:${encoded}`);
      }
      return `{${entries.join(",")}}`;
    } finally {
      seen.delete(value);
    }
  };
  const encoded = encode(params ?? null);
  return encoded === undefined ? undefined : `${method} ${encoded}`;
}

export function laneFor(method: string, params?: unknown): CallLane {
  if (CONTROL_METHODS.includes(method) || method.endsWith("cancel")) return "control";
  const input = params && typeof params === "object" ? (params as { machine?: unknown; cached?: unknown }) : {};
  if (method === "usage.limits") return input.cached === true ? "standard" : "slow";
  if (FEDERATED_LISTS.includes(method)) return input.machine != null ? "slow" : "standard";
  if (SLOW_METHODS.includes(method) || SLOW_PREFIXES.some((prefix) => method.startsWith(prefix))) return "slow";
  return "standard";
}

export interface CallBudget {
  /** Calls in flight at once for everything that is not slow or control. The daemon allows 16. */
  standard: number;
  /** Calls in flight at once for slow work. The daemon allows 8. */
  slow: number;
}

export const DEFAULT_CALL_BUDGET: CallBudget = { standard: 12, slow: 6 };

/** The normal request timeout when none is configured. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

/**
 * Calls that can start a turn first wait for their agent to finish updating, and the daemon holds
 * that wait for up to ten minutes. Their client timeout must outlast the daemon's bound, or the
 * person sees a failed send the daemon may still deliver, and a retry can send twice.
 */
export const TURN_START_METHODS: readonly string[] = ["threads.send", "threads.steer", "threads.create"];
export const TURN_START_TIMEOUT_MS = 12 * 60_000;

/**
 * The timeout for one call: the configured timeout, raised to the turn-start floor for calls that
 * may wait on an agent update. A configured timeout longer than the floor still wins.
 */
export function requestTimeoutFor(method: string, configuredMs?: number): number {
  const base = configuredMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  return TURN_START_METHODS.includes(method) ? Math.max(base, TURN_START_TIMEOUT_MS) : base;
}

/** How long a refused call keeps trying, and how many times, however long its own deadline is. */
export const BUSY_RETRY_WINDOW_MS = 5_000;
export const BUSY_RETRY_ATTEMPTS = 6;
const BUSY_RETRY_CAP_MS = 4_000;
const BUSY_RETRY_DEFAULT_MS = 400;

/** Wait before retry number `attempt` (0-based): the daemon's hint, doubled each time, capped, with jitter. */
export function busyDelay(attempt: number, hintMs: number | undefined, random: () => number = Math.random): number {
  const hint = hintMs && hintMs > 0 ? hintMs : BUSY_RETRY_DEFAULT_MS;
  return Math.min(BUSY_RETRY_CAP_MS, hint * 2 ** attempt) * (0.75 + random() * 0.5);
}

interface Waiter {
  start: (release: () => void) => void;
  fail: (error: Error) => void;
  /** Read at each check: a coalesced list call extends it as later callers join (#434). */
  deadline: () => number;
  onTimeout: () => Error;
  timer: ReturnType<typeof setTimeout>;
  /** A task read: may use the reserved part of the lane (#434). */
  reserved: boolean;
}

/**
 * Admits calls up to a limit per lane and queues the rest in arrival order. Part of each lane at production
 * scale is reserved for task reads: other calls stop short of the limit, so a task read arriving in a burst
 * (every machine reconnecting at once) still goes out, and a queued task read takes a reserved slot ahead of
 * queued calls that may not use it. A call that waits past its deadline fails without ever having been sent.
 * Control calls are never queued.
 */
export class CallScheduler {
  private readonly limits: Record<Exclude<CallLane, "control">, number>;
  private readonly active = { standard: 0, slow: 0 };
  private readonly queues: Record<Exclude<CallLane, "control">, Waiter[]> = { standard: [], slow: [] };

  constructor(budget: CallBudget = DEFAULT_CALL_BUDGET) {
    this.limits = { standard: Math.max(1, budget.standard), slow: Math.max(1, budget.slow) };
  }

  /**
   * Runs `start` once the lane has room (at once, when it does), passing the `release` to call when the call has
   * settled. `fail` receives `onTimeout()` if `deadline` passes first, or the error given to `abortAll`.
   */
  admit(
    lane: CallLane,
    deadline: number | (() => number),
    start: (release: () => void) => void,
    fail: (error: Error) => void,
    onTimeout: () => Error,
    reserved = false,
  ): void {
    if (lane === "control") {
      start(() => {});
      return;
    }
    if (this.active[lane] < this.cap(lane, reserved)) {
      this.active[lane]++;
      start(this.releaser(lane));
      return;
    }
    const bound = typeof deadline === "function" ? deadline : () => deadline;
    const waiter: Waiter = {
      start,
      fail,
      deadline: bound,
      onTimeout,
      reserved,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
    };
    const expire = () => {
      // A coalesced call may have gained a later deadline while queued: wait for that one.
      const left = bound() - Date.now();
      if (left > 0) {
        waiter.timer = setTimeout(expire, left);
        return;
      }
      const queue = this.queues[lane];
      const at = queue.indexOf(waiter);
      if (at >= 0) queue.splice(at, 1);
      fail(onTimeout());
    };
    waiter.timer = setTimeout(expire, Math.max(0, bound() - Date.now()));
    this.queues[lane].push(waiter);
  }

  /** Fails everything still queued (the connection dropped). Calls already sent settle on their own. */
  abortAll(error: Error): void {
    for (const lane of ["standard", "slow"] as const) {
      const queue = this.queues[lane].splice(0);
      for (const waiter of queue) {
        clearTimeout(waiter.timer);
        waiter.fail(error);
      }
    }
  }

  /** For tests and diagnostics: calls in flight and waiting. */
  stats(lane: Exclude<CallLane, "control">): { active: number; queued: number } {
    return { active: this.active[lane], queued: this.queues[lane].length };
  }

  /**
   * How many calls of one kind the lane admits at once. Task reads may fill the lane; other calls stop two
   * short at production scale (standard 12, slow 6), leaving room a task read can always take. Small budgets
   * keep no reserve: two slots held back from a lane of three would starve everything else.
   */
  private cap(lane: Exclude<CallLane, "control">, reserved: boolean): number {
    const limit = this.limits[lane];
    return reserved || limit < 6 ? limit : limit - 2;
  }

  private releaser(lane: Exclude<CallLane, "control">): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active[lane]--;
      const queue = this.queues[lane];
      for (;;) {
        // The first queued call that may use a free slot: a task read may take a reserved slot ahead of
        // queued calls that may not, everything else keeps arrival order.
        const at = queue.findIndex((waiter) => this.active[lane] < this.cap(lane, waiter.reserved));
        if (at < 0) return;
        const [next] = queue.splice(at, 1);
        clearTimeout(next!.timer);
        // Its own timer may be about to fire: a call past its deadline is failed, never sent.
        if (Date.now() >= next!.deadline()) {
          next!.fail(next!.onTimeout());
          continue;
        }
        this.active[lane]++;
        next!.start(this.releaser(lane));
        return;
      }
    };
  }
}

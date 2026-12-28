// One transport implementation for desktop and mobile. Socket opening,
// authentication, identity verification, and state synchronization are distinct.
import {
  PROTOCOL_VERSION,
  EVENT_NOTIFICATION,
  EVENTS_LAGGED_NOTIFICATION,
  EVENTS_READY_NOTIFICATION,
  type EventsLaggedNotification,
  type EventsReadyNotification,
  codes,
  type DaemonInfo,
  type EventNotification,
  type EventsSubscribeParams,
  type MethodName,
  type ParamsOf,
  type ResultOf,
  type RpcError,
  type RpcNotification,
  type RpcResponse,
  type SubscriptionId,
  type ThreadEvent,
  type ThreadId,
  type ThreadsGetResult,
  type Problem,
  type Settings,
} from "./types.ts";
import { httpBase } from "./address.ts";
import { routeRefusal } from "./machineRoutes.ts";
import { problemOf } from "./problem.ts";
import { normalizeSettings } from "./settingsShape.ts";
import { isMutatingMethod, mintCommandId } from "./commandId.ts";
import {
  BUSY_RETRY_ATTEMPTS,
  BUSY_RETRY_WINDOW_MS,
  CallScheduler,
  busyDelay,
  isListRead,
  isTaskRead,
  laneFor,
  listCallKey,
  requestTimeoutFor,
  type CallBudget,
} from "./callLanes.ts";

export interface Endpoint {
  url: string;
  token: string;
  environmentId?: string;
  allowLanCleartext?: boolean;
}
export type ConnectionStatus =
  "idle" | "connecting" | "open" | "reconnecting" | "failed" | "closed";
export class RpcCallError extends Error {
  readonly code: number;
  readonly data: unknown;
  /** What went wrong in terms a person can act on (`data.problem`), when the daemon sent one. */
  readonly problem?: Problem;
  constructor(error: RpcError) {
    super(error.message);
    this.name = "RpcCallError";
    this.code = error.code;
    this.data = error.data;
    const problem = problemOf(error);
    if (problem) this.problem = problem;
  }
  /** Only the message, so a stray `String(error)` never shows "RpcCallError:" to a person. */
  toString(): string {
    return this.message;
  }
}
/** The daemon refused the call because the connection was full. The call never started, so repeating it is safe. */
export function isBusyRefusal(error: unknown): error is RpcCallError {
  if (!(error instanceof RpcCallError)) return false;
  if (error.code === codes.CAPACITY_EXCEEDED) return true;
  // A daemon from before the distinct code refused the same way, as an internal error with this text.
  return error.code === codes.INTERNAL_ERROR && /^Too many concurrent requests/.test(error.message);
}
export class ConnectionClosedError extends Error {
  constructor(message = "Connection closed") {
    super(message);
    this.name = "ConnectionClosedError";
  }
}

/**
 * A request that was sent and never answered: it timed out, or the connection dropped while it
 * was in flight. The machine may have acted on it, so the outcome is unknown and repeating the
 * call blind can do the work twice (#497). A failure before sending (offline, queued past its
 * deadline, refused as busy) is a plain `ConnectionClosedError` or `OfflineError` instead.
 */
export class OutcomeUnknownError extends ConnectionClosedError {
  constructor(message = "This computer did not answer this request. Reconnect and check its state before retrying") {
    super(message);
    this.name = "OutcomeUnknownError";
  }
}

/** Whether `error` is a sent-but-unanswered request, whose outcome is unknown (#497). */
export function isOutcomeUnknown(error: unknown): boolean {
  return error instanceof OutcomeUnknownError
    || (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "OutcomeUnknownError");
}

/**
 * Why a client stopped for good. `auth`: the machine refused its credential.
 * The rest are permanent refusals background sync pauses on (`machines.ts`):
 * `version` (protocol mismatch, or remote connections need an update),
 * `identity` (the address belongs to a different computer), and `refused`
 * (the channel or address policy will not allow this connection).
 */
export type ClientFailure = "auth" | "version" | "identity" | "refused";

export interface ClientOptions {
  /** Native runtimes without Web Crypto supply their platform UUID generator. */
  commandId?: () => string;
  expectedEnvironmentId?: string;
  allowLanCleartext?: boolean;
  /** Native platforms can authenticate the upgrade with a header. Browsers
   * exchange the credential for a short-lived, single-use socket ticket. */
  createSocket?: (url: string, token: string) => WebSocket;
  /**
   * A native socket that is refused at the upgrade reports only "closed before open": the HTTP
   * status (401) never reaches the page. After such a close this asks the machine directly whether
   * the credential is what it refused. `"rejected"` fails the client with `failure === "auth"`;
   * anything else keeps retrying.
   */
  probeAuth?: () => Promise<"rejected" | "accepted" | "unknown">;
  requestTimeoutMs?: number;
  heartbeatMs?: number;
  /** How long a heartbeat probe waits for its reply before frame activity decides (default 10s). */
  probeTimeoutMs?: number;
  /**
   * A standard or slow call with no inbound frame at all for this long reads as a link stall
   * and probes at once instead of waiting for the heartbeat tick (default 10s). Any frame
   * means the transfer started, and the call keeps its original timeout (#434).
   */
  firstResponseMs?: number;
  /** A replay that delivers none of its own frames for this long is stuck (default 30s). */
  replayProgressMs?: number;
  /** A replay still running after this long reconnects and resumes from its advanced cursor (default 5min). */
  replayCapMs?: number;
  /** Where liveness bounds report which one fired; defaults to `console.warn`. */
  log?: (message: string) => void;
  /** Clock for liveness stamps, injectable so a test can simulate a stalled client. */
  now?: () => number;
  /**
   * Calls this client keeps in flight at once, below what the daemon allows a connection. The rest wait their
   * turn; control calls (subscribe, interrupt, answer, approve, cancel) never wait.
   */
  callBudget?: CallBudget;
  /** How long and how often a call the daemon refused for being busy is tried again. */
  busyRetry?: { windowMs?: number; attempts?: number };
  /**
   * Where `fetch` sends HTTP requests, when it is not the socket address's own base: a relay route
   * reaches the target under the member's `/relay/<id>/http`, and needs the member's own `headers`.
   */
  http?: { base: string; headers?: Record<string, string> };
  /**
   * Serves one of the machine's ticket routes on a loopback origin of its own (`openPage`). Set by an
   * app for a connection to another machine: a web view or the system browser cannot send the relay
   * member's header, so the opener adds whatever the route needs and the page never sees it.
   */
  pageRelay?: PageRelay;
}

/** An authenticated request a native loader makes itself (`KokoClient.request`). */
export interface DaemonRequest {
  url: string;
  headers: Record<string, string>;
}

/** A page of the machine a web view or browser can load: `close` ends its relay, if it has one. */
export interface DaemonPage {
  url: string;
  close(): void;
}
export interface PageOptions {
  /** A preview's WebSocket (hot reload) was refused on the way. */
  onWebSocketFailure?: () => void;
}
/** Opens a loopback relay to `upstream`, a ticket route on the client's own route. */
export type PageRelay = (upstream: string, options: PageOptions) => Promise<DaemonPage>;

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** First-response stall watch for standard and slow calls (#434). */
  stallTimer?: ReturnType<typeof setTimeout>;
};
type StatusHandler = (status: ConnectionStatus, detail?: string) => void;
export type EventHandler = (event: ThreadEvent) => void;
export interface ReplayState {
  /** A previous delivery cursor was used, rather than a new live-only subscription. */
  resumed: boolean;
  /** The server will signal replay completion with events.ready. */
  supported: boolean;
}
interface EventSubscription {
  params: EventsSubscribeParams;
  handler: EventHandler;
  lastSeq: number | undefined;
  remoteId: SubscriptionId | undefined;
  generation: number;
  onSubscribed?: (headSeq: number, replay: ReplayState) => void;
  onReady?: (headSeq: number, resumed: boolean) => void;
  /** The daemon answered `gap_snapshot` with a fresh page instead of a replay. */
  onSnapshot?: SnapshotHandler;
  ready: { headSeq: number; resumed: boolean } | undefined;
  /** The replay pass between the subscribe answer and `events.ready`, while one is running. */
  replay: ReplayPass | undefined;
  /** An `events.subscribe` call is in flight; a lagged burst reissues once, not per frame. */
  issuing: boolean;
  lagged: boolean;
  /** Nobody is showing this thread: kept for its cursor, but not subscribed, so a reconnect reads no snapshot for it (#434). */
  paused: boolean;
}
/** One subscription's replay, bounded by its own progress and by an overall cap. */
interface ReplayPass {
  socket: WebSocket;
  generation: number;
  startedAt: number;
  lastProgressAt: number;
  /** Frames addressed to this subscription since the pass started. */
  frames: number;
  progressTimer: ReturnType<typeof setTimeout> | undefined;
  capTimer: ReturnType<typeof setTimeout>;
}
/** A fresh `threads.get` page as of `headSeq`; live events after it follow. */
export type SnapshotHandler = (snapshot: ThreadsGetResult, headSeq: number) => void;
export interface Subscription {
  unsubscribe(): void;
  /**
   * Pause a subscription nobody is showing: the remote subscription ends and a reconnect does not
   * resubscribe it, so an exited thread's snapshot read cannot delay home reconciliation (#434).
   * The cursor is kept; unpausing resubscribes from it, snapshot included when the gap is large.
   */
  setPaused(paused: boolean): void;
  readonly lastSeq: number | undefined;
}

/**
 * One list call still waiting for a lane slot, shared by identical callers (#434). Each caller
 * keeps its own deadline: one expiring fails only that caller, and the shared call stays queued
 * while any caller remains. Once it is sent it takes no new callers, so a later identical list
 * reads fresh state instead of joining a read that started before it was asked for.
 */
class QueuedListCall {
  /** The latest caller deadline: the shared call is worth sending until then. */
  deadline: number;
  sent = false;
  private readonly waiters = new Set<{
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(deadline: number) {
    this.deadline = deadline;
  }

  join(deadline: number, onTimeout: () => Error): Promise<unknown> {
    this.deadline = Math.max(this.deadline, deadline);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          // A timer can fire just before the clock reaches the deadline: with nobody left, don't send.
          if (this.waiters.size === 0) this.deadline = 0;
          reject(onTimeout());
        }, Math.max(0, deadline - Date.now())),
      };
      this.waiters.add(waiter);
    });
  }

  settle(value: unknown): void {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(value);
    }
    this.waiters.clear();
  }

  fail(error: Error): void {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters.clear();
  }
}

/** How long a foreground resume waits for an open socket to answer (#434). */
const RESUME_PROBE_MS = 3_000;
/** A socket attempt younger than this may still finish, so a resume keeps it. */
const RESUME_FRESH_SOCKET_MS = 2_000;

export class KokoClient {
  readonly endpoint: Endpoint;
  private readonly options: ClientOptions;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private notifications = new Map<string, Set<(params: unknown) => void>>();
  private statuses = new Set<StatusHandler>();
  private subscriptions = new Set<EventSubscription>();
  private byRemoteId = new Map<SubscriptionId, EventSubscription>();
  private _status: ConnectionStatus = "idle";
  private _failure: ClientFailure | undefined;
  private _info: DaemonInfo | null = null;
  private stopped = true;
  private attempt = 0;
  private openedAt?: number;
  /** When the current socket attempt began, so a resume can tell a fresh attempt from a suspended one. */
  private socketStartedAt?: number;
  private generation = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setTimeout> | undefined;
  /** When the next heartbeat tick was scheduled for, so a late tick reads as a client stall. */
  private heartbeatDueAt = 0;
  /** Inbound frames on the current socket: any of them is proof the link is alive. */
  private inboundFrames = 0;
  private lastInboundAt: number | undefined;
  /** The heartbeat probe in flight, shared so a stall burst cannot stack probes. */
  private probe: Promise<void> | undefined;
  /** The resume probe in flight, kept apart so it never waits out a heartbeat probe. */
  private resumeProbe: Promise<void> | undefined;
  private openTimer: ReturnType<typeof setTimeout> | undefined;
  private opening: AbortController | undefined;
  // Discovery starts provider processes. Share concurrent requests and reuse
  // recent results across pickers and sends, scoped to this verified endpoint.
  private skills = new Map<string, { expires: number; value: Promise<unknown> }>();
  private readonly scheduler: CallScheduler;
  /** Busy refusals waiting out their backoff, failed with the queue when the socket drops. */
  private readonly busyRetries = new Map<ReturnType<typeof setTimeout>, (error: Error) => void>();
  /** Identical list calls still queued, by request identity, for coalescing (#434). */
  private readonly queuedLists = new Map<string, QueuedListCall>();

  constructor(endpoint: Endpoint, options: ClientOptions = {}) {
    this.endpoint = endpoint;
    this.options = options;
    this.scheduler = new CallScheduler(options.callBudget);
  }
  get status() {
    return this._status;
  }
  get info() {
    return this._info;
  }
  /** Set when the client failed because the credential was refused (revoked or never valid). */
  get failure() {
    return this._failure;
  }

  connect() {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this._failure = undefined;
    void this.open();
  }

  close(reason = "Connection closed") {
    this.stopped = true;
    this.generation++;
    clearTimeout(this.reconnectTimer);
    this.dropSocket(new ConnectionClosedError(reason));
    this.skills.clear();
    this.subscriptions.clear();
    this.byRemoteId.clear();
    this.setStatus("closed", reason);
  }

  onStatus(handler: StatusHandler) {
    this.statuses.add(handler);
    return () => {
      this.statuses.delete(handler);
    };
  }
  onNotification(method: string, handler: (params: unknown) => void) {
    let handlers = this.notifications.get(method);
    if (!handlers) {
      handlers = new Set();
      this.notifications.set(method, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  }

  call<M extends MethodName>(
    method: M,
    params: ParamsOf<M>,
  ): Promise<ResultOf<M>> {
    if (method === "skills.list" && this._status === "open") {
      const input = params as ParamsOf<"skills.list">;
      const key = JSON.stringify([input.project_id, input.provider, input.instance ?? null, !!input.include_other_agents, !!input.skills_only]);
      const cached = this.skills.get(key);
      if (cached && cached.expires > Date.now())
        return cached.value as Promise<ResultOf<M>>;
      const entry = { expires: Infinity, value: this.callRaw(method, params) };
      this.skills.delete(key);
      this.skills.set(key, entry);
      while (this.skills.size > 24) this.skills.delete(this.skills.keys().next().value!);
      void entry.value.then(() => { entry.expires = Date.now() + 60_000; }, () => {
        if (this.skills.get(key) === entry) this.skills.delete(key);
      });
      return entry.value as Promise<ResultOf<M>>;
    }
    // Configuration/installation changes must be visible on the next open.
    if (method === "settings.update" || method === "integrations.change") this.skills.clear();
    const result = this.callRaw(method, params) as Promise<ResultOf<M>>;
    if (method === "settings.get" || method === "settings.update") return result.then((settings) => normalizeSettings(settings as Settings) as ResultOf<M>);
    return result;
  }

  /** Forget every cached `skills.list`: a skill was added on this machine (a copy from another one landed). */
  clearSkillsCache(): void {
    this.skills.clear();
  }

  /** Stop one active Pal consultation on a thread, or all active consultations when omitted. */
  stopPalConsultation(threadId: ThreadId, consultationId?: string): Promise<ResultOf<"threads.pal.stop">> {
    return this.call("threads.pal.stop", {
      thread_id: threadId,
      ...(consultationId !== undefined ? { consultation_id: consultationId } : {}),
    });
  }

  /** Retry a stopped or failed Pal consultation on a thread. */
  retryPalConsultation(threadId: ThreadId, consultationId: string): Promise<ResultOf<"threads.pal.retry">> {
    return this.call("threads.pal.retry", {
      thread_id: threadId,
      consultation_id: consultationId,
    });
  }

  /**
   * An authenticated HTTP request to one of this machine's routes (`/assets`, `/threads/…`), on the
   * route this client is connected through. `path` is relative to the daemon; the address and the
   * token stay in the client.
   */
  fetch(path: string, init: RequestInit = {}): Promise<Response> {
    let target: DaemonRequest;
    try {
      target = this.request(path);
    } catch (error) {
      return Promise.reject(error);
    }
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(target.headers)) headers.set(name, value);
    try {
      return fetch(target.url, { ...init, headers, redirect: "error" });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * The URL and headers of an authenticated request to one of this machine's routes, for a loader
   * that makes the request itself (an `Image` source, a file download, a native upload). On a relay
   * route the URL goes through the member and the headers carry its token beside this machine's.
   * Hand both to the loader as they are; never put them in a page or a log.
   */
  request(path: string): DaemonRequest {
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error("A daemon request needs a path that starts with /");
    const http = this.options.http;
    return {
      url: `${http?.base ?? httpBase(this.endpoint.url)}${path}`,
      headers: { ...http?.headers, authorization: `Bearer ${this.endpoint.token}` },
    };
  }

  /**
   * A ticket route of this machine (`/visual-frame/<ticket>`, `/artifact-preview/<ticket>`,
   * `/preview-proxy/<ticket>/`) as an address a web view or browser can load. Without a `pageRelay`
   * it is the daemon's own address, as for the machine the app runs beside; with one, a loopback
   * relay to the client's route. Tickets carry no credential, and the address never does.
   */
  openPage(path: string, options: PageOptions = {}): Promise<DaemonPage> {
    if (!path.startsWith("/") || path.startsWith("//"))
      return Promise.reject(new Error("A daemon page needs a path that starts with /"));
    try {
      const upstream = `${this.options.http?.base ?? httpBase(this.endpoint.url)}${path}`;
      if (this.options.pageRelay) return this.options.pageRelay(upstream, options);
      return Promise.resolve({ url: upstream, close() {} });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  callRaw(method: string, params: unknown, explicitTimeoutMs?: number): Promise<unknown> {
    // An explicit per-call timeout is the caller's own bound and stands as given. Otherwise the
    // configured timeout applies, raised for calls that may wait on an agent update (see
    // TURN_START_METHODS) so the client never gives up before the daemon's own wait bound.
    const timeoutMs = explicitTimeoutMs ?? requestTimeoutFor(method, this.options.requestTimeoutMs);
    if (!this.canSend(method)) return Promise.reject(this.notConnected());
    const lane = laneFor(method, params);
    // One command id per logical mutating call, resent unchanged on every
    // retry below: the daemon runs it at most once and replays the outcome
    // when a reply is lost. Reads mint none and always read fresh state.
    const commandId = isMutatingMethod(method) ? (this.options.commandId ?? mintCommandId)() : undefined;
    let resends = 0;
    const started = Date.now();
    const deadline = started + timeoutMs;
    const attempts = this.options.busyRetry?.attempts ?? BUSY_RETRY_ATTEMPTS;
    // Identical list reads still queued share one call, each keeping its own deadline (#434).
    // A reconnect burst asks for the same lists from several surfaces at once; sending each copy
    // fills the lane the reserved task reads are meant to survive.
    const key =
      lane !== "control" && isListRead(method) && !isMutatingMethod(method) ? listCallKey(method, params) : undefined;
    const queued = key ? this.queuedLists.get(key) : undefined;
    if (queued && !queued.sent) return queued.join(deadline, () => this.unanswered(queued.sent));
    const shared = key ? new QueuedListCall(deadline) : undefined;
    if (key && shared) this.queuedLists.set(key, shared);
    // The bound the shared call runs to: it grows as identical callers join while it queues.
    const bound = () => shared?.deadline ?? deadline;
    const run = new Promise<unknown>((resolve, reject) => {
      const attempt = (n: number) => {
        this.scheduler.admit(
          lane,
          bound,
          (release) => {
            if (shared && key) {
              shared.sent = true;
              if (this.queuedLists.get(key) === shared) this.queuedLists.delete(key);
            }
            this.send(method, params, bound() - Date.now(), commandId, lane !== "control").then(
              (value) => {
                release();
                resolve(value);
              },
              (error) => {
                release();
                // Only a refusal that says the call never started is repeated; any other failure may have run.
                const delay = isBusyRefusal(error)
                  ? busyDelay(n, (error.data as { retry_after_ms?: number } | undefined)?.retry_after_ms)
                  : undefined;
                const retryUntil = Math.min(bound(), started + (this.options.busyRetry?.windowMs ?? BUSY_RETRY_WINDOW_MS));
                if (delay === undefined || n + 1 >= attempts || Date.now() + delay >= retryUntil) {
                  // Sent but never answered, and the call carries a command
                  // id: resending the same id after reconnect cannot run it
                  // twice, so recover the outcome instead of failing. The
                  // deadline still bounds the whole call. A timeout on a
                  // socket that is still open is not a reconnect: the timer
                  // can fire just before the deadline, and waitForOpen would
                  // return at once and repeat the call on the same socket.
                  if (
                    commandId &&
                    isOutcomeUnknown(error) &&
                    resends < 3 &&
                    this._status !== "open" &&
                    Date.now() < bound()
                  ) {
                    resends++;
                    void this.waitForOpen(bound() - Date.now()).then((open) => {
                      if (open && !this.stopped && Date.now() < bound()) attempt(n);
                      else reject(error);
                    });
                    return;
                  }
                  reject(error);
                  return;
                }
                const timer = setTimeout(() => {
                  this.busyRetries.delete(timer);
                  attempt(n + 1);
                }, delay);
                this.busyRetries.set(timer, reject);
              },
            );
          },
          reject,
          // Queued past its deadline: never sent, so a plain failure, not an unknown outcome.
          () => this.unanswered(false),
          // Task reads may use the reserved part of the lane (#434).
          isTaskRead(method),
        );
      };
      attempt(0);
    });
    if (!shared || !key) return run;
    const forget = () => {
      if (this.queuedLists.get(key) === shared) this.queuedLists.delete(key);
    };
    run.then(
      (value) => {
        forget();
        shared.settle(value);
      },
      (error: Error) => {
        forget();
        shared.fail(error);
      },
    );
    return shared.join(deadline, () => this.unanswered(shared.sent));
  }

  private canSend(method: string): boolean {
    const socket = this.ws;
    return !!socket && socket.readyState === 1 && (this._status === "open" || method === "daemon.info");
  }
  private notConnected() {
    return new ConnectionClosedError("Reconnect to this computer before trying again");
  }
  private unanswered(sent: boolean) {
    return sent ? new OutcomeUnknownError() : new ConnectionClosedError(
      "This computer did not answer this request. Reconnect and check its state before retrying",
    );
  }

  /** Resolves true when the connection is open again, false at the bound. */
  private waitForOpen(timeoutMs: number): Promise<boolean> {
    if (this._status === "open") return Promise.resolve(true);
    if (this.stopped || this._status === "closed" || this._status === "failed") return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        off();
        resolve(false);
      }, Math.max(1, timeoutMs));
      const off = this.onStatus((status) => {
        if (status === "open") {
          clearTimeout(timer);
          off();
          resolve(true);
        } else if (status === "closed" || status === "failed") {
          clearTimeout(timer);
          off();
          resolve(false);
        }
      });
    });
  }

  /**
   * Writes one request to the socket and waits for its answer, at most `timeoutMs`. A standard
   * or slow call whose first response segment never arrives, with no inbound frame at all on
   * the socket, is a link stall: probe at once to trigger recovery instead of waiting for the
   * next heartbeat tick or the full request timeout. Once any frame arrives the transfer has
   * started, so the call keeps its original timeout and no stall is declared (#434).
   */
  private send(
    method: string,
    params: unknown,
    timeoutMs: number,
    commandId?: string,
    watchFirstResponse = false,
  ): Promise<unknown> {
    if (!this.canSend(method)) return Promise.reject(this.notConnected());
    const socket = this.ws!;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(this.unanswered(true));
        },
        Math.max(1, timeoutMs),
      );
      const pending: Pending = { resolve, reject, timer };
      const firstResponseMs = this.options.firstResponseMs ?? 10_000;
      if (watchFirstResponse && firstResponseMs < timeoutMs) {
        const framesAtSend = this.inboundFrames;
        pending.stallTimer = setTimeout(() => {
          if (this.ws !== socket || this.stopped || this._status !== "open") return;
          if (!this.pending.has(id) || this.inboundFrames !== framesAtSend) return;
          if (this.probe || this.resumeProbe) return;
          this.log(
            `koko-client: first response stall bound fired after ${firstResponseMs}ms with 0 frames received since ${method} was sent; probing now`,
          );
          void this.checkConnection();
        }, Math.max(1, firstResponseMs));
      }
      this.pending.set(id, pending);
      try {
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params, ...(commandId ? { command_id: commandId } : {}) }));
      } catch (e) {
        clearTimeout(timer);
        clearTimeout(pending.stallTimer);
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  subscribeEvents(
    params: EventsSubscribeParams,
    handler: EventHandler,
    onSubscribed?: (headSeq: number, replay: ReplayState) => void,
    onReady?: (headSeq: number, resumed: boolean) => void,
    onSnapshot?: SnapshotHandler,
  ): Subscription {
    // A snapshot nobody takes would silently skip events: ask for one only with a handler.
    const { gap_snapshot, ...rest } = params;
    const base = onSnapshot && gap_snapshot ? params : rest;
    // New clients understand grouped live deltas, so they opt in unless the
    // caller turned it off. Older daemons ignore the unknown param; a false or
    // absent value keeps the legacy one-notification-per-subscription stream.
    const subscribeParams: EventsSubscribeParams = { ...base };
    if (base.shared_live_tool_output_deltas ?? true) subscribeParams.shared_live_tool_output_deltas = true;
    else delete subscribeParams.shared_live_tool_output_deltas;
    const sub: EventSubscription = {
      params: subscribeParams,
      handler,
      onSubscribed,
      onReady,
      onSnapshot,
      ready: undefined,
      replay: undefined,
      issuing: false,
      lagged: false,
      paused: false,
      lastSeq: params.after_seq,
      remoteId: undefined,
      generation: 0,
    };
    this.subscriptions.add(sub);
    if (this._status === "open") void this.issueSubscribe(sub);
    return {
      unsubscribe: () => {
        this.subscriptions.delete(sub);
        this.endReplay(sub);
        sub.generation++;
        if (sub.remoteId) {
          this.byRemoteId.delete(sub.remoteId);
          void this.call("events.unsubscribe", {
            subscription_id: sub.remoteId,
          }).catch(() => {});
          sub.remoteId = undefined;
        }
      },
      setPaused: (paused) => {
        if (sub.paused === paused || !this.subscriptions.has(sub)) return;
        sub.paused = paused;
        if (!paused) {
          if (this._status === "open") void this.issueSubscribe(sub);
          return;
        }
        // End the remote side now; a subscribe still in flight is invalidated by the generation
        // bump, and its answer unsubscribes itself instead of reviving a paused thread.
        sub.generation++;
        this.endReplay(sub);
        sub.ready = undefined;
        if (sub.remoteId) {
          this.byRemoteId.delete(sub.remoteId);
          void this.call("events.unsubscribe", {
            subscription_id: sub.remoteId,
          }).catch(() => {});
          sub.remoteId = undefined;
        }
      },
      get lastSeq() {
        return sub.lastSeq;
      },
    };
  }

  /**
   * Check the socket now. The heartbeat mode is the periodic bound. The resume mode is for a
   * return to the foreground (#434): an open socket gets a short probe instead of the heartbeat
   * bound, an attempt that was opening while the app was suspended restarts at once unless it
   * only just began, and nothing waits out a reconnect backoff.
   */
  checkConnection(mode: "heartbeat" | "resume" = "heartbeat"): Promise<void> {
    if (this.stopped || this._status === "failed") return Promise.resolve();
    if (this._status !== "open") {
      if (mode === "resume") {
        const fresh =
          (this.ws || this.opening) &&
          this.socketStartedAt !== undefined &&
          this.now() - this.socketStartedAt < RESUME_FRESH_SOCKET_MS;
        if (fresh) return Promise.resolve();
        this.attempt = 0;
        clearTimeout(this.reconnectTimer);
        this.generation++;
        this.dropSocket(new ConnectionClosedError("Connection interrupted"));
        void this.open();
      } else if (!this.ws && !this.opening) {
        clearTimeout(this.reconnectTimer);
        void this.open();
      }
      return Promise.resolve();
    }
    if (mode === "resume") {
      this.resumeProbe ??= this.runProbe(Math.min(RESUME_PROBE_MS, this.options.probeTimeoutMs ?? RESUME_PROBE_MS), true).finally(() => {
        this.resumeProbe = undefined;
      });
      return this.resumeProbe;
    }
    // One probe at a time: timers bursting after a stall share the probe already running,
    // and a heartbeat tick never stacks a second probe beside a resume probe.
    if (this.resumeProbe) return this.resumeProbe;
    this.probe ??= this.runProbe().finally(() => {
      this.probe = undefined;
    });
    return this.probe;
  }

  /**
   * A heartbeat probe. Its reply can sit queued behind replay frames on a busy socket, so a
   * timed-out reply alone never closes the link: any inbound frame after the probe was sent is
   * proof of life, and only silence fails. A probe whose own timeout fires far late means this
   * client was stalled, so frames queued during the stall get a short grace to answer first.
   */
  private async runProbe(timeoutMs = this.options.probeTimeoutMs ?? 10_000, immediateRetry = false): Promise<void> {
    const socket = this.ws;
    const sentAt = this.now();
    const framesAtSend = this.inboundFrames;
    try {
      await this.callRaw("daemon.info", {}, timeoutMs);
      return;
    } catch {
      if (this.ws !== socket || this.stopped || this._status !== "open") return;
    }
    const framesSinceProbe = () => this.inboundFrames - framesAtSend;
    const aliveSinceProbe = () =>
      framesSinceProbe() > 0 || (this.lastInboundAt !== undefined && this.lastInboundAt > sentAt);
    if (!aliveSinceProbe() && this.now() - (sentAt + timeoutMs) > timeoutMs) {
      // The timeout itself arrived far later than scheduled: this client stalled (a long
      // render, a backgrounded tab), and frames queued meanwhile may not have run yet.
      await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, timeoutMs)));
      if (this.ws !== socket || this.stopped || this._status !== "open") return;
    }
    if (aliveSinceProbe()) return; // Busy, not dead: the reply is queued behind frames.
    this.log(
      `koko-client: ${immediateRetry ? "resume" : "heartbeat"} silence bound fired after ${this.now() - sentAt}ms with 0 frames received since the probe; reconnecting`,
    );
    if (immediateRetry) {
      this.attempt = 0;
      this.retry("Connection interrupted", true);
    } else this.retry("Connection interrupted");
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private log(message: string): void {
    (this.options.log ?? console.warn)(message);
  }

  /**
   * Heartbeat ticks on a timeout chain, so a tick that arrives far late is visible as a stall.
   * A far-late tick is also how a wake from sleep shows up where no foreground event reaches
   * the client (desktop): the socket can look open while replies are dead, so it gets the
   * short resume probe and an immediate retry on silence instead of the heartbeat bound,
   * while any frame after the probe still proves the old socket healthy (#434).
   */
  private scheduleHeartbeat(): void {
    const intervalMs = this.options.heartbeatMs ?? 20_000;
    this.heartbeatDueAt = this.now() + intervalMs;
    this.heartbeat = setTimeout(() => {
      const lateMs = this.now() - this.heartbeatDueAt;
      const stalled = lateMs > intervalMs;
      if (stalled)
        this.log(
          `koko-client: heartbeat tick arrived ${lateMs}ms late, treating the gap as a client stall and probing now`,
        );
      void this.checkConnection(stalled ? "resume" : "heartbeat");
      if (!this.stopped && this._status === "open") this.scheduleHeartbeat();
    }, intervalMs);
  }

  private async open() {
    if (this.stopped) return;
    const refusal = routeRefusal(
      { kind: "direct_advertised", url: this.endpoint.url },
      { allowLanCleartext: Boolean(this.endpoint.allowLanCleartext || this.options.allowLanCleartext) },
    );
    if (refusal) {
      this.fail(refusal, "refused");
      return;
    }
    const generation = ++this.generation;
    this.socketStartedAt = this.now();
    this.setStatus(this.attempt ? "reconnecting" : "connecting");
    const controller = new AbortController();
    this.opening?.abort();
    this.opening = controller;
    this.openTimer = setTimeout(() => {
      if (this.generation === generation)
        this.retry("Connection timed out; check that the computer is on and online");
    }, 15_000);
    try {
      let socket: WebSocket;
      if (this.options.createSocket) {
        socket = this.options.createSocket(
          this.endpoint.url,
          this.endpoint.token,
        );
      } else {
        const response = await fetch(`${httpBase(this.endpoint.url)}/session`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.endpoint.token}` },
          signal: controller.signal,
          redirect: "error",
        });
        if (this.stopped || generation !== this.generation) return;
        if (response.status === 401) {
          this.fail(
            "Access to this computer was revoked or is no longer valid. Pair it again",
            "auth",
          );
          return;
        }
        if (response.status === 403) {
          // A 403 here refuses the origin or the scope, not the credential: it is not
          // revocation, so the token is kept. The channel itself is not allowed, so
          // background sync pauses instead of knocking on the same refusal.
          this.fail("This computer refused the connection", "refused");
          return;
        }
        if (response.status === 404) {
          this.fail(
            "Update Koko on this machine to enable remote connections",
            "version",
          );
          return;
        }
        if (!response.ok)
          throw new Error(`Connection setup failed (${response.status})`);
        const { ticket } = (await response.json()) as { ticket: string };
        if (typeof ticket !== "string" || !ticket)
          throw new Error(
            "This computer sent an unexpected reply. Update Koko on it, then reconnect",
          );
        if (this.stopped || generation !== this.generation) return;
        const url = new URL(this.endpoint.url);
        url.searchParams.set("ticket", ticket);
        socket = new WebSocket(url.toString());
      }
      if (this.stopped || generation !== this.generation) {
        socket.close();
        return;
      }
      this.ws = socket;
      this.inboundFrames = 0;
      this.lastInboundAt = undefined;
      socket.onmessage = (event) => {
        if (this.ws === socket) this.frame(String(event.data));
      };
      socket.onerror = () => {}; // onclose owns retries; never expose a credential-bearing URL.
      let opened = false;
      socket.onclose = (event) => {
        if (this.ws !== socket || this.stopped) return;
        if (event.code === 4401)
          this.fail("Access to this computer was revoked. Pair it again", "auth");
        else if (!opened && this.options.createSocket && this.options.probeAuth)
          void this.probeRefusal(socket, generation);
        else
          this.retry(
            "Connection interrupted; reconnecting to this computer",
          );
      };
      socket.onopen = async () => {
        opened = true;
        try {
          const info = (await this.callRaw(
            "daemon.info",
            {},
            10_000,
          )) as DaemonInfo;
          if (this.ws !== socket) return;
          if (info.protocol_version !== PROTOCOL_VERSION) {
            this.fail(
              "This computer runs a different version of Koko. Update Koko on both, then reconnect",
              "version",
            );
            return;
          }
          const expected =
            this.options.expectedEnvironmentId ??
            this.endpoint.environmentId ??
            this._info?.environment_id;
          if (
            !info.environment_id ||
            (expected && info.environment_id !== expected)
          ) {
            this.fail(
              "This address now belongs to a different computer. Add it as a new computer",
              "identity",
            );
            return;
          }
          this.opening = undefined;
          this._info = info;
          clearTimeout(this.openTimer);
          this.openedAt = this.now();
          this.setStatus("open");
          for (const sub of this.subscriptions) if (!sub.paused) void this.issueSubscribe(sub);
          this.scheduleHeartbeat();
        } catch {
          if (this.ws === socket && !this.stopped)
            this.retry("Unable to verify this computer; reconnecting");
        }
      };
    } catch (e) {
      if (!this.stopped && generation === this.generation)
        this.retry(
          e instanceof Error && e.name !== "AbortError"
            ? e.message
            : "Connection interrupted",
        );
    }
  }

  private dropSocket(error: Error) {
    // A flapping socket can finish daemon.info on every retry. Reset only after a stable interval.
    if (this.openedAt !== undefined && this.now() - this.openedAt >= 20_000) this.attempt = 0;
    this.openedAt = undefined;
    this.socketStartedAt = undefined;
    this.opening?.abort();
    this.opening = undefined;
    clearTimeout(this.openTimer);
    clearTimeout(this.heartbeat);
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
    }
    // Calls already sent may have been acted on: their outcome is unknown, unlike the queued
    // and backing-off calls below, which were never sent (#497).
    const sentError = error instanceof OutcomeUnknownError ? error : new OutcomeUnknownError(error.message);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      clearTimeout(pending.stallTimer);
      pending.reject(sentError);
    }
    this.pending.clear();
    this.scheduler.abortAll(error);
    // A call backing off after a busy refusal was never started; it fails with the queue, not on a later socket.
    for (const [timer, reject] of this.busyRetries) {
      clearTimeout(timer);
      reject(error);
    }
    this.busyRetries.clear();
    this.byRemoteId.clear();
    for (const sub of this.subscriptions) {
      this.endReplay(sub);
      sub.remoteId = undefined;
      sub.ready = undefined;
      sub.generation++;
    }
  }

  private retry(detail: string, immediate = false) {
    if (this.stopped) return;
    this.generation++;
    this.dropSocket(new ConnectionClosedError(detail));
    clearTimeout(this.reconnectTimer);
    this.setStatus("reconnecting", detail);
    if (immediate) {
      void this.open();
      return;
    }
    const delay =
      Math.min(15_000, 500 * 2 ** this.attempt++) * (0.5 + Math.random() / 2);
    this.reconnectTimer = setTimeout(() => {
      void this.open();
    }, delay);
  }

  /** The upgrade was refused without a status: find out whether the credential is why. */
  private async probeRefusal(socket: WebSocket, generation: number) {
    let verdict: "rejected" | "accepted" | "unknown" = "unknown";
    try {
      verdict = await this.options.probeAuth!();
    } catch {
      // unreachable or timed out: an ordinary retry
    }
    if (this.stopped || this.ws !== socket || generation !== this.generation) return;
    if (verdict === "rejected")
      this.fail(
        "Access to this computer was revoked or is no longer valid. Pair it again",
        "auth",
      );
    else this.retry("Connection interrupted; reconnecting to this computer");
  }

  private fail(detail: string, failure?: ClientFailure) {
    this._failure = failure;
    this.close(detail);
    this.setStatus("failed", detail);
  }

  private setStatus(status: ConnectionStatus, detail?: string) {
    this._status = status;
    for (const handler of this.statuses) handler(status, detail);
  }

  private frame(text: string) {
    let frame: RpcResponse | RpcNotification;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    // Any inbound frame is proof of life for the heartbeat, whatever it carries.
    this.inboundFrames++;
    this.lastInboundAt = this.now();
    if ("id" in frame && typeof frame.id === "number") {
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      this.pending.delete(frame.id);
      clearTimeout(pending.timer);
      clearTimeout(pending.stallTimer);
      if (frame.error) pending.reject(new RpcCallError(frame.error));
      else pending.resolve(frame.result);
    } else if ("method" in frame) {
      if (frame.method === EVENT_NOTIFICATION) {
        const params = frame.params as EventNotification;
        const event = params?.event;
        const additional = params?.additional_subscription_ids;
        // Only a live tool output delta groups subscriptions. A frame naming
        // extra IDs for anything else is treated as a legacy single-target frame.
        if (event && event.kind === "tool_call_output_delta" && additional && additional.length > 0) {
          // One grouped live delta for several of this socket's subscriptions:
          // deliver to each current one, keeping its own replay progress, seq
          // dedup and handler isolation. Resolve byRemoteId before each target
          // so an earlier handler's unsubscribe or disconnect skips stale ones.
          // The delta event is flat, so a shallow clone isolates each handler
          // from another handler's mutation of seq, delta or tool_call_id.
          const seq = event.seq;
          let failure: { error: unknown } | undefined;
          const seen = new Set<SubscriptionId>();
          for (const id of [params.subscription_id, ...additional]) {
            if (seen.has(id)) continue;
            seen.add(id);
            const target = this.byRemoteId.get(id);
            if (!target) continue;
            this.replayProgress(target);
            if (target.lastSeq !== undefined && seq <= target.lastSeq) continue;
            target.lastSeq = seq;
            try {
              target.handler({ ...event });
            } catch (error) {
              failure ??= { error };
            }
          }
          if (failure) throw failure.error;
        } else if (event) {
          const sub = this.byRemoteId.get(params.subscription_id);
          // Only this subscription's own frames are its replay progress; other traffic is
          // socket liveness and must not keep a stuck replay alive.
          if (sub) this.replayProgress(sub);
          if (sub && (sub.lastSeq === undefined || event.seq > sub.lastSeq)) {
            sub.lastSeq = event.seq;
            sub.handler(event);
          }
        }
      } else if (frame.method === EVENTS_READY_NOTIFICATION) {
        const ready = frame.params as EventsReadyNotification;
        const sub = ready && this.byRemoteId.get(ready.subscription_id);
        if (sub?.ready && ready.head_seq === sub.ready.headSeq) {
          const { resumed } = sub.ready;
          sub.ready = undefined;
          this.endReplay(sub);
          // For a filtered subscription there may be no event at the global
          // head. The barrier still advances its safe reconnect cursor.
          sub.lastSeq = Math.max(sub.lastSeq ?? 0, ready.head_seq);
          sub.onReady?.(ready.head_seq, resumed);
        }
      } else if (frame.method === EVENTS_LAGGED_NOTIFICATION) {
        const named = (frame.params as EventsLaggedNotification | null)?.subscription_id;
        // A named subscription resyncs alone; one that is already gone has nothing to resync.
        const scoped = named ? this.byRemoteId.get(named) : undefined;
        for (const sub of named ? (scoped ? [scoped] : []) : this.subscriptions) {
          if (sub.lagged) continue;
          sub.lagged = true;
          // Batch a synchronous burst. A pending subscribe drains the flag on reply
          // so even a lag warning during the handshake gets a fresh cursor request.
          if (sub.issuing) continue;
          const generation = sub.generation;
          queueMicrotask(() => {
            if (sub.generation === generation && sub.lagged) void this.issueSubscribe(sub);
          });
        }
      }
      if (frame.method === "settings.changed") normalizeSettings((frame.params as { settings?: Settings } | null)?.settings);
      for (const handler of this.notifications.get(frame.method) ?? [])
        handler(frame.params);
    }
  }

  /**
   * Bound one replay pass. The no-progress timer re-arms only on this subscription's own
   * frames; the overall cap never re-arms, so one stuck or endless replay cannot hold the
   * connection forever. Either bound reconnects, and the subscription resumes from the
   * cursor its delivered frames already advanced.
   */
  private startReplay(sub: EventSubscription, socket: WebSocket, generation: number): void {
    const startedAt = performance.now();
    const pass: ReplayPass = {
      socket,
      generation,
      startedAt,
      lastProgressAt: startedAt,
      frames: 0,
      progressTimer: undefined,
      capTimer: setTimeout(() => this.replayBoundFired(sub, pass, "overall cap"), this.options.replayCapMs ?? 300_000),
    };
    sub.replay = pass;
    this.scheduleReplayProgress(sub, pass);
  }

  /** One timer per quiet interval, not one per frame: high-frequency replay never clears and re-arms per event. */
  private scheduleReplayProgress(sub: EventSubscription, pass: ReplayPass): void {
    const progressMs = this.options.replayProgressMs ?? 30_000;
    const remaining = Math.max(1, progressMs - (performance.now() - pass.lastProgressAt));
    pass.progressTimer = setTimeout(() => {
      if (sub.replay !== pass || sub.generation !== pass.generation) return;
      if (performance.now() - pass.lastProgressAt >= progressMs)
        this.replayBoundFired(sub, pass, "no-progress");
      else
        this.scheduleReplayProgress(sub, pass);
    }, remaining);
  }

  private replayProgress(sub: EventSubscription): void {
    const pass = sub.replay;
    if (!pass) return;
    pass.frames++;
    pass.lastProgressAt = performance.now();
  }

  private endReplay(sub: EventSubscription): void {
    const pass = sub.replay;
    if (!pass) return;
    sub.replay = undefined;
    clearTimeout(pass.progressTimer);
    clearTimeout(pass.capTimer);
  }

  private replayBoundFired(sub: EventSubscription, pass: ReplayPass, bound: "no-progress" | "overall cap"): void {
    if (sub.replay !== pass || sub.generation !== pass.generation) return;
    if (this.ws !== pass.socket || this.stopped || this._status !== "open") return;
    const now = performance.now();
    this.log(
      `koko-client: replay ${bound} bound fired after ${Math.round(now - pass.startedAt)}ms (${Math.round(now - pass.lastProgressAt)}ms without progress) with ${pass.frames} replay frames received; reconnecting`,
    );
    this.endReplay(sub);
    this.retry("Unable to sync with this computer; retrying");
  }

  private async issueSubscribe(sub: EventSubscription) {
    if (sub.paused) return;
    const generation = ++sub.generation;
    sub.issuing = true;
    sub.lagged = false;
    const socket = this.ws;
    const resumed = sub.lastSeq !== undefined;
    sub.ready = undefined;
    this.endReplay(sub);
    if (sub.remoteId) {
      this.byRemoteId.delete(sub.remoteId);
      void this.call("events.unsubscribe", {
        subscription_id: sub.remoteId,
      }).catch(() => {});
      sub.remoteId = undefined;
    }
    try {
      const result = await this.call("events.subscribe", {
        ...sub.params,
        after_seq: sub.lastSeq,
      });
      if (
        !this.subscriptions.has(sub) ||
        sub.generation !== generation ||
        this.ws !== socket
      ) {
        if (this.ws === socket)
          void this.call("events.unsubscribe", {
            subscription_id: result.subscription_id,
          }).catch(() => {});
        return;
      }
      sub.remoteId = result.subscription_id;
      this.byRemoteId.set(result.subscription_id, sub);
      // A live-only subscription starts at its acknowledged head even if no
      // new events arrive before the first disconnect.
      sub.lastSeq ??= result.head_seq;
      if (result.snapshot) {
        // The replay was skipped: the snapshot covers everything through head.
        sub.lastSeq = Math.max(sub.lastSeq, result.head_seq);
        sub.onSnapshot?.(result.snapshot, result.head_seq);
      }
      if (result.replay_ready) {
        sub.ready = { headSeq: result.head_seq, resumed };
        // A resumed subscription without a snapshot now replays; bound that pass by its
        // own progress from here. A live-only or snapshot answer expects no replay
        // frames, so it gets no pass: its `events.ready` may sit queued behind another
        // subscription's replay on a busy socket. The wait for this answer itself stays
        // on the request timeout, with the heartbeat keeping a busy socket alive.
        if (socket && resumed && !result.snapshot) this.startReplay(sub, socket, generation);
      }
      sub.onSubscribed?.(result.head_seq, { resumed, supported: result.replay_ready === true });
    } catch (error) {
      if (
        this.ws !== socket ||
        this._status !== "open" ||
        !this.subscriptions.has(sub) ||
        sub.generation !== generation
      )
        return;
      if (
        error instanceof RpcCallError &&
        error.code === codes.INVALID_PARAMS
      ) {
        if (sub.lastSeq !== undefined) {
          // A restored database can move the event head backwards. Start a
          // live-only subscription and let callers replace their stale snapshots.
          sub.lastSeq = undefined;
          void this.issueSubscribe(sub);
        } else {
          this.fail("Unable to stay in sync with this computer. Update Koko and reconnect", "version");
        }
      } else {
        this.retry("Unable to sync with this computer; retrying");
      }
    } finally {
      if (sub.generation === generation) {
        sub.issuing = false;
        if (sub.lagged && this._status === "open") void this.issueSubscribe(sub);
      }
    }
  }
}

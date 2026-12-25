// The one client an app holds per machine. It stays the same object while the
// route under it changes: when the machine set moves to a better route or
// fails over, subscriptions, notification handlers and status handlers move to
// the new connection and event replay resumes from each subscription's cursor
// (design §3.4: "without dropping subscriptions").
import {
  ConnectionClosedError,
  KokoClient,
  type ConnectionStatus,
  type DaemonPage,
  type DaemonRequest,
  type EventHandler,
  type PageOptions,
  type ReplayState,
  type Subscription,
} from "./client.ts";
import type { EventsSubscribeParams, MethodName, ParamsOf, ResultOf } from "./types.ts";

/** What the machine set needs from a connection; `KokoClient` is one. */
export type MachineClient = Pick<
  KokoClient,
  "connect" | "close" | "status" | "failure" | "info" | "endpoint" | "onStatus" | "onNotification" | "call" | "callRaw" | "fetch" | "request" | "openPage" | "subscribeEvents" | "checkConnection"
>;

/** The machine cannot be reached now. `cached` says whether its last lists are still available. */
export class OfflineError extends ConnectionClosedError {
  readonly machineId: string;
  readonly cached: boolean;
  constructor(machineId: string, cached: boolean, message = "This machine is offline") {
    super(message);
    this.name = "OfflineError";
    this.machineId = machineId;
    this.cached = cached;
  }
}

interface RoutedSubscription {
  params: EventsSubscribeParams;
  handler: EventHandler;
  onSubscribed?: (headSeq: number, replay: ReplayState) => void;
  onReady?: (headSeq: number, resumed: boolean) => void;
  inner: Subscription | undefined;
  /** Nobody is showing this thread: no inner subscription is issued until it is shown again (#434). */
  paused: boolean;
  /** The cursor handed on when the connection changes. */
  lastSeq: number | undefined;
}

type StatusHandler = (status: ConnectionStatus, detail?: string) => void;

/**
 * How long an HTTP request may wait for the device session's socket sign-in to finish before it
 * fails instead of sending on a half-established session. Matches the machine set's connect
 * bound, so a dead sign-in cannot hold requests past the attempt that would have settled it.
 */
export const SESSION_HOLD_TIMEOUT_MS = 15_000;

interface HeldRequest {
  /** Send on the now-established session; called at most once, in issue order. */
  run: (inner: MachineClient) => Promise<unknown>;
  signal: AbortSignal | undefined;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  onAbort: (() => void) | undefined;
}

/**
 * A `KokoClient` that delegates to whichever connection the machine set has
 * open for one machine. Its `endpoint` carries no address and no token, so
 * nothing that holds it can read a credential; `fetch` and `openPage` reach the machine's
 * HTTP routes through the connection instead, and `request` hands a native loader the one
 * request it makes. `connect` and `close` do
 * nothing: the machine set owns the lifecycle.
 */
export class MachineClientProxy extends KokoClient {
  itemCall?: (method: string, params: unknown, live: (() => Promise<unknown>) | undefined) => Promise<unknown>;

  private inner: MachineClient | undefined;
  private readonly routedSubs = new Set<RoutedSubscription>();
  private readonly routedHandlers = new Map<string, Set<(params: unknown) => void>>();
  private readonly routedStatus = new Set<StatusHandler>();
  private detachInner: (() => void)[] = [];
  /** Notification methods already hooked on the attached connection. */
  private readonly hooked = new Set<string>();
  private readonly routedIsCached: () => boolean;
  private readonly routedName: () => string;
  /** HTTP requests in flight on the attached connection; a route change aborts them. */
  private readonly requests = new Set<AbortController>();
  /** HTTP requests and page opens waiting, in order, for the socket sign-in to finish; none has been sent yet. */
  private held: HeldRequest[] = [];
  /** The machine set has a sign-in attempt in flight that has not attached a connection yet. */
  private signInPending = false;
  private readonly holdTimeoutMs: number;
  private id: string;

  constructor(
    machineId: string,
    isCached: () => boolean = () => false,
    name: () => string = () => "This machine",
    holdTimeoutMs: number = SESSION_HOLD_TIMEOUT_MS,
  ) {
    super({ url: "", token: "", environmentId: machineId });
    this.id = machineId;
    this.routedIsCached = isCached;
    this.routedName = name;
    this.holdTimeoutMs = holdTimeoutMs;
  }

  get machineId(): string {
    return this.id;
  }

  /** The machine was re-keyed (a stand-in id became the real one). Subscriptions and handlers stay. */
  rename(machineId: string): void {
    this.id = machineId;
    this.endpoint.environmentId = machineId;
  }

  override get status(): ConnectionStatus {
    return this.inner?.status ?? "closed";
  }
  override get info() {
    return this.inner?.info ?? null;
  }

  override connect(): void {}
  override close(): void {}

  override onStatus(handler: StatusHandler) {
    this.routedStatus.add(handler);
    return () => {
      this.routedStatus.delete(handler);
    };
  }

  override onNotification(method: string, handler: (params: unknown) => void) {
    let handlers = this.routedHandlers.get(method);
    if (!handlers) {
      handlers = new Set();
      this.routedHandlers.set(method, handlers);
    }
    handlers.add(handler);
    if (this.inner) this.hook(this.inner, method);
    return () => {
      handlers.delete(handler);
    };
  }

  override call<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    if (this.itemCall && ['notes.list', 'notes.get', 'tasks.items.list', 'tasks.items.get', 'notes.update', 'tasks.items.update'].includes(method)) {
      const inner = this.inner?.status === "open" ? this.inner : undefined;
      return this.itemCall(method, params, inner ? () => inner.call(method, params) : undefined) as Promise<ResultOf<M>>;
    }
    if (!this.reachable(method)) return Promise.reject(this.offline());
    return this.inner!.call(method, params);
  }

  override callRaw(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (!this.reachable(method)) return Promise.reject(this.offline());
    return this.inner!.callRaw(method, params, timeoutMs);
  }

  /**
   * Whether a call can go out now. A socket that is reconnecting cannot send, so the call fails at once
   * with the named `OfflineError` instead of the connection's generic one — the machine may still be
   * reported live inside its status grace, but no request waits on it. `daemon.info` is the handshake
   * probe a connecting socket answers, so it still goes through.
   */
  private reachable(method: string): boolean {
    return !!this.inner && (this.inner.status === "open" || method === "daemon.info");
  }

  /**
   * The machine set started (or finished) a sign-in attempt that has not attached a connection
   * yet. While one is in flight, `fetch` holds its requests instead of failing them early or
   * sending on a half-established session; when it finishes without an open connection, every
   * held request fails once with `failure` (the revoked or unpaired reason, when there is one).
   */
  signInAttempt(pending: boolean, failure?: string): void {
    this.signInPending = pending;
    if (pending) return;
    if (this.established()) this.releaseHeld();
    else this.failHeld(failure ? new OfflineError(this.machineId, this.routedIsCached(), failure) : this.offline());
  }

  /** The attempt attached its connection: held requests now follow that connection's own sign-in. */
  signInHandedOff(): void {
    this.signInPending = false;
    if (this.established()) this.releaseHeld();
    else if (this.inner && (this.inner.status === "failed" || this.inner.status === "closed")) this.failHeld(this.signInFailure());
  }

  /**
   * Whether HTTP may go out now: the session is open, or the connection is idle and was never
   * asked to sign in, so its HTTP routes answer on the credential alone, as they always have.
   */
  private established(): boolean {
    return !!this.inner && (this.inner.status === "open" || this.inner.status === "idle");
  }

  /** Whether a sign-in is in flight that held requests should wait for instead of failing early. */
  private signingIn(): boolean {
    return this.signInPending || (!!this.inner && (this.inner.status === "connecting" || this.inner.status === "reconnecting"));
  }

  private signInFailure(detail?: string): OfflineError {
    return this.inner?.failure === "auth"
      ? new OfflineError(this.machineId, this.routedIsCached(), detail ?? `${this.routedName()} refused this device. Pair it again.`)
      : this.offline();
  }

  /**
   * `KokoClient.fetch` on the attached connection: direct, or through the relay member with its
   * headers. A request issued before the socket sign-in completes is held, in order, and sent
   * once the session is open; if sign-in fails or the device is revoked it fails once with that
   * reason, and the hold is bounded by `SESSION_HOLD_TIMEOUT_MS`. Rejects with `OfflineError`
   * while the machine is offline with no sign-in in flight, and when the connection changes
   * before the response arrives (the request may not have reached the machine).
   */
  override async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    if (this.established()) return this.sendFetch(this.inner!, path, init);
    if (this.signingIn()) return this.hold((inner) => this.sendFetch(inner, path, init), init.signal ?? undefined);
    throw this.offline();
  }

  /** Hold one HTTP request or page open until sign-in completes; it is never sent early or late. */
  private hold<T>(run: (inner: MachineClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const held: HeldRequest = {
        run: run as (inner: MachineClient) => Promise<unknown>,
        signal,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: setTimeout(() => {
          this.held = this.held.filter((entry) => entry !== held);
          held.onAbort && signal?.removeEventListener("abort", held.onAbort);
          reject(new OfflineError(this.machineId, this.routedIsCached(), `${this.routedName()} did not finish connecting. Try again when it reconnects.`));
        }, this.holdTimeoutMs),
        onAbort: undefined,
      };
      if (signal) {
        held.onAbort = () => {
          this.held = this.held.filter((entry) => entry !== held);
          clearTimeout(held.timer);
          reject(signal.reason);
        };
        signal.addEventListener("abort", held.onAbort, { once: true });
      }
      this.held.push(held);
    });
  }

  /** Send every held request on the now-established session, in the order they were issued. */
  private releaseHeld(): void {
    const inner = this.inner;
    if (!inner || !this.established() || !this.held.length) return;
    const held = this.held;
    this.held = [];
    for (const entry of held) {
      clearTimeout(entry.timer);
      entry.onAbort && entry.signal?.removeEventListener("abort", entry.onAbort);
      entry.run(inner).then(entry.resolve, entry.reject);
    }
  }

  /** Fail every held request once; none was sent, so none is retried here. */
  private failHeld(error: Error): void {
    const held = this.held;
    this.held = [];
    for (const entry of held) {
      clearTimeout(entry.timer);
      entry.onAbort && entry.signal?.removeEventListener("abort", entry.onAbort);
      entry.reject(error);
    }
  }

  private async sendFetch(inner: MachineClient, path: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const outer = init.signal;
    const forward = () => controller.abort(outer?.reason);
    if (outer?.aborted) forward();
    else outer?.addEventListener("abort", forward, { once: true });
    this.requests.add(controller);
    try {
      return await inner.fetch(path, { ...init, signal: controller.signal });
    } catch (error) {
      if (this.inner !== inner && !outer?.aborted) throw this.offline();
      throw error;
    } finally {
      this.requests.delete(controller);
      outer?.removeEventListener("abort", forward);
    }
  }

  /**
   * `KokoClient.request` on the attached connection: the URL and headers a native loader (an image,
   * a download) needs for the route in use now. This one is synchronous, so it cannot wait for
   * sign-in: while sign-in is in flight it throws `OfflineError` instead of handing a native
   * loader a request to send on a half-established session. Ask again once the session is open,
   * and after a route change; a stale one may point at a route that is gone.
   */
  override request(path: string): DaemonRequest {
    if (!this.established()) throw this.offline();
    return this.inner!.request(path);
  }

  /**
   * `KokoClient.openPage` on the attached connection. Like `fetch`, a page issued before the
   * socket sign-in completes is held in the same order and opened once the session is
   * established; a failed or revoked sign-in fails it once with that reason, bounded by
   * `SESSION_HOLD_TIMEOUT_MS`. Rejects with `OfflineError` while offline with no sign-in in flight.
   */
  override async openPage(path: string, options: PageOptions = {}): Promise<DaemonPage> {
    if (this.established()) return this.inner!.openPage(path, options);
    if (this.signingIn()) return this.hold((inner) => inner.openPage(path, options));
    throw this.offline();
  }

  private offline(): OfflineError {
    return new OfflineError(this.machineId, this.routedIsCached(), `${this.routedName()} is offline. Try again when it reconnects.`);
  }

  override async checkConnection(mode: "heartbeat" | "resume" = "heartbeat"): Promise<void> {
    await this.inner?.checkConnection(mode);
  }

  override subscribeEvents(
    params: EventsSubscribeParams,
    handler: EventHandler,
    onSubscribed?: (headSeq: number, replay: ReplayState) => void,
    onReady?: (headSeq: number, resumed: boolean) => void,
  ): Subscription {
    const sub: RoutedSubscription = { params, handler, onSubscribed, onReady, inner: undefined, paused: false, lastSeq: params.after_seq };
    this.routedSubs.add(sub);
    if (this.inner) this.subscribeOn(this.inner, sub);
    return {
      unsubscribe: () => {
        this.routedSubs.delete(sub);
        sub.inner?.unsubscribe();
        sub.inner = undefined;
      },
      setPaused: (paused) => {
        if (sub.paused === paused) return;
        sub.paused = paused;
        if (paused) {
          if (sub.inner) sub.lastSeq = sub.inner.lastSeq ?? sub.lastSeq;
          sub.inner?.setPaused?.(true);
        } else if (sub.inner) sub.inner.setPaused?.(false);
        else if (this.inner) this.subscribeOn(this.inner, sub);
      },
      get lastSeq() {
        return sub.inner?.lastSeq ?? sub.lastSeq;
      },
    };
  }

  /** Whether a connection is attached. */
  get attached(): boolean {
    return this.inner !== undefined;
  }

  /**
   * Point the proxy at `next` (or at nothing). Subscriptions are re-issued on
   * `next` from the cursor they had reached; handlers follow. The caller closes
   * the connection it replaced.
   */
  attach(next: MachineClient | undefined): void {
    if (next !== this.inner) {
      for (const request of this.requests) request.abort(this.offline());
      this.requests.clear();
    }
    for (const off of this.detachInner) off();
    this.detachInner = [];
    this.hooked.clear();
    for (const sub of this.routedSubs) {
      if (sub.inner) sub.lastSeq = sub.inner.lastSeq ?? sub.lastSeq;
      sub.inner = undefined;
    }
    this.inner = next;
    if (!next) {
      this.emitStatus("closed", "This machine is offline");
      return;
    }
    this.detachInner.push(
      next.onStatus((status, detail) => {
        if (status === "open" || status === "idle") this.releaseHeld();
        else if ((status === "failed" || status === "closed") && !this.signInPending) this.failHeld(this.signInFailure(detail));
        this.emitStatus(status, detail);
      }),
    );
    for (const method of this.routedHandlers.keys()) this.hook(next, method);
    for (const sub of this.routedSubs) this.subscribeOn(next, sub);
    this.releaseHeld();
    this.emitStatus(next.status);
  }

  private hook(inner: MachineClient, method: string) {
    if (this.hooked.has(method)) return;
    this.hooked.add(method);
    this.detachInner.push(
      inner.onNotification(method, (params) => {
        for (const handler of [...(this.routedHandlers.get(method) ?? [])]) handler(params);
      }),
    );
  }

  private subscribeOn(inner: MachineClient, sub: RoutedSubscription) {
    if (sub.paused) return;
    sub.inner = inner.subscribeEvents(
      { ...sub.params, after_seq: sub.lastSeq },
      (event) => {
        sub.lastSeq = event.seq;
        sub.handler(event);
      },
      sub.onSubscribed,
      sub.onReady,
    );
  }

  private emitStatus(status: ConnectionStatus, detail?: string) {
    for (const handler of [...this.routedStatus]) handler(status, detail);
  }
}

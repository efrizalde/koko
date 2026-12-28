// One connection per machine, merged by the app (design §3.4 and §5.1). The
// machine set owns each machine's lifecycle: ordered routes with failover,
// identity checks before the target's credential is sent, relay routes through
// a member, lazily minted per-machine tokens, and each machine's last lists for
// when it is offline. It is framework-agnostic: sockets, HTTP, storage, clocks
// and Ed25519 are all injected, so GPUIX, React Native and the tests share it.
import { httpBase, normalizeDaemonUrl } from "./address.ts";
import { KokoClient, type ClientFailure, type ClientOptions } from "./client.ts";
import { ItemCache, isItemRead, isItemEdit, mergeOfflineItems } from "./itemCache.ts";
import { MachineCache } from "./machineCache.ts";
import { MachineClientProxy, OfflineError, type MachineClient } from "./machineClient.ts";
import {
  machineGlyph,
  machineGlyphs,
  mergeProjects,
  mergeThreads,
  showMachineGlyph,
  type LogicalProject,
  type MachineGlyph,
  type MachineThread,
  type MergedThreads,
} from "./machineMerge.ts";
import { friendlyMachineName } from "./forkMachine.ts";
import { replayThreadPositions, threadListChanged } from "./listReplay.ts";
import { listsStayLive, nextPhaseChange, reconnectPhase, resumedDrop, type ReconnectPhase } from "./reconnectPhase.ts";
import {
  IDENTITY_MISMATCH_MESSAGE,
  MAX_ROUTES_PER_MACHINE,
  checkWellKnown,
  orderRoutes,
  probeTimeoutMs,
  relayRoute,
  routeHost,
  routeId,
  routeRefusal,
  wellKnownUrl,
  type ProofInput,
  type WellKnownAnswer,
} from "./machineRoutes.ts";
import {
  NETWORK_FEATURES,
  type DaemonInfo,
  type MachineCard,
  type MachineId,
  type NetworkClientGrantResult,
  type NetworkStatus,
  type Project,
  type Route,
  type Thread,
  type ThreadActivitySummary,
} from "./types.ts";

export { OfflineError } from "./machineClient.ts";
export type { MachineClient } from "./machineClient.ts";
export type { ReconnectPhase } from "./reconnectPhase.ts";

// ---- records, stores, transport ----

/** What a client remembers about one machine. Persisted by the app. */
export interface MachineRecord {
  machineId: MachineId;
  name: string;
  os?: string;
  /** Configured routes, such as a saved SSH tunnel or an advertised URL. */
  routes: Route[];
  /** The machine's Ed25519 key, pinned from the first verified well-known answer or given by the network. */
  signingKey?: string;
  /** In the user's network. A saved daemon older than the network is not a member. */
  member: boolean;
  paused?: boolean;
  legacyProfileId?: string;
  /** Routes the network reported; replaced whole each time it reports. */
  learned?: Route[];
  /** Route ids that answered as another machine. They are never tried again until cleared. */
  blockedRoutes?: string[];
  /** The glyph letters ("S", "Sa") given to this machine; kept so a rename never changes them. */
  glyph?: string;
  /** Tailscale's own name for the machine, as the network last reported it. */
  tsName?: string;
  /** Explicit user opt-in allowing plain HTTP/WS on private RFC1918/LAN routes saved for this machine. */
  allowLanCleartext?: boolean;
  /** Learned often-offline, as the member list last reported it: connecting does not block loading. */
  oftenOffline?: boolean;
  /** The machine's local IANA time zone, as its presence last reported it (#732). */
  timeZone?: string;
}

type MaybePromise<T> = T | Promise<T>;

export interface MachineStore {
  load(): MaybePromise<MachineRecord[]>;
  save(records: MachineRecord[]): MaybePromise<void>;
}

/** Device tokens, one per machine, in the platform's secure store. */
export interface CredentialStore {
  get(machineId: MachineId): MaybePromise<string | null | undefined>;
  set(machineId: MachineId, token: string): MaybePromise<void>;
  delete(machineId: MachineId): MaybePromise<void>;
  /**
   * Drop a token the machine rejected so `get` stops returning it, without removing a copy an older app
   * still reads. Falls back to `delete` when the store keeps no such copy.
   */
  discard?(machineId: MachineId): MaybePromise<void>;
}

/**
 * Opens the socket of one route. `headers` are extra upgrade headers the platform must send beside
 * `Authorization`: a relay route needs the relay member's own token in `X-Koko-Relay-Auth`,
 * because `Authorization` is the end-to-end token the target checks (design §3.4).
 */
export type SocketFactory = (url: string, token: string, headers?: Record<string, string>) => WebSocket;

/** The header a relay member reads its caller's token from. */
export const RELAY_AUTH_HEADER = "X-Koko-Relay-Auth";

export interface Clock {
  now(): number;
  /** Monotonic reading for durations (the reconnect phase window); defaults to `now`. */
  monotonic?(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemClock: Clock = {
  now: () => Date.now(),
  // Phase windows are durations: a wall-clock step must not stretch or shrink them.
  monotonic: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The effects a machine set needs. Every one has a default except the proof check. */
export interface MachineTransport {
  /**
   * `GET` the identity document at `url`. `headers` is set only on a relay route, where it carries
   * this device's token for the relay member (never the target's): the member refuses callers it
   * cannot authenticate, the identity check included. Throws when nothing answers in time.
   */
  probe(url: string, options: { timeoutMs: number; headers?: Record<string, string> }): Promise<unknown>;
  /**
   * A client that, once `connect()`ed, talks to `route` with `token`. Called only after the route verified.
   * For a relay route `relayToken` is this device's token for the member the route goes through.
   */
  createClient(args: { record: MachineRecord; route: Route; token: string; relayToken?: string; allowLanCleartext?: boolean }): MachineClient;
  /** 32 random bytes, base64url. */
  nonce(): string;
}

/** `fetch` for the identity document: no redirects, a hard timeout. */
export async function fetchProbe(url: string, options: { timeoutMs: number; headers?: Record<string, string> }): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: controller.signal,
      headers: { accept: "application/json", ...options.headers },
    });
    if (!response.ok) throw new Error(`The machine answered ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/** Fills `bytes` with cryptographically random values. */
export type RandomFill = (bytes: Uint8Array<ArrayBuffer>) => void;
const webCryptoFill: RandomFill = (bytes) => {
  // Hermes (React Native) has no Web Crypto: a phone passes its own `fill` (expo-crypto) instead.
  if (!globalThis.crypto?.getRandomValues) throw new Error("This runtime has no secure random source");
  globalThis.crypto.getRandomValues(bytes);
};
/** 32 random bytes, base64url: the identity check's nonce. `fill` defaults to Web Crypto. */
export function randomNonce(fill: RandomFill = webCryptoFill): string {
  const bytes = new Uint8Array(32);
  fill(bytes);
  let out = "";
  for (let at = 0; at < bytes.length; at += 3) {
    const n = (bytes[at]! << 16) | ((bytes[at + 1] ?? 0) << 8) | (bytes[at + 2] ?? 0);
    out += B64URL[(n >> 18) & 63]! + B64URL[(n >> 12) & 63]! + B64URL[(n >> 6) & 63]! + B64URL[n & 63]!;
  }
  return out.slice(0, 43);
}

/** The headers a relay route's upgrade carries for the relay member, or undefined without a token. */
export function relayHeadersFor(relayToken: string | undefined): Record<string, string> | undefined {
  return relayToken ? { [RELAY_AUTH_HEADER]: `Bearer ${relayToken}` } : undefined;
}

/**
 * How a client on `route` reaches the machine's HTTP routes: directly at the route's base, or through
 * the relay member under `/relay/<id>/http` with the member's own token beside the target's.
 */
export function routeHttp(route: Route, relayToken?: string): { base: string; headers?: Record<string, string> } {
  if (route.kind !== "relay") return { base: httpBase(route.url) };
  const headers = relayHeadersFor(relayToken);
  return { base: `${httpBase(route.url)}/http`, ...(headers ? { headers } : {}) };
}

/**
 * Ask the machine whether it accepts `token`, with the `POST /session` a browser socket would make.
 * A native socket refused at the upgrade shows no status, so this is how a revoked token is told
 * from a machine that is merely down. On a relay route a refusal that names the relay is the relay
 * member's own token being refused, which a fresh token for the target would not fix.
 */
export async function probeAuth(
  url: string,
  token: string,
  headers: Record<string, string> | undefined,
  relay: boolean,
  timeoutMs = 5_000,
): Promise<"rejected" | "accepted" | "unknown"> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${httpBase(url)}/session`, {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${token}` },
      signal: controller.signal,
      redirect: "error",
    });
    if (response.ok) return "accepted";
    // Only a 401 confirms the credential itself was refused. A 403 refuses the origin or
    // the scope, which is not revocation and must not discard the token as removed.
    if (response.status !== 401) return "unknown";
    if (relay && /relay/i.test(await response.text().catch(() => ""))) return "unknown";
    return "rejected";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/** Allow unencrypted traffic only for explicitly opted-in saved direct routes. */
export function allowLanCleartextForRoute(
  record: Pick<MachineRecord, "allowLanCleartext" | "routes">,
  route: Route,
): boolean {
  return route.kind !== "relay" && Boolean(record.allowLanCleartext && record.routes.some((saved) => routeId(saved) === routeId(route)));
}

/** The default `createClient`: a `KokoClient` on the route, checking the machine id again on open. */
export function kokoClientFactory(createSocket?: SocketFactory, base: ClientOptions = {}): MachineTransport["createClient"] {
  return ({ record, route, token, relayToken, allowLanCleartext: consent }) => {
    // The relay member authenticates its caller from its own header; the target's token travels in
    // `Authorization` end to end. A browser cannot set either on an upgrade, so a relay route needs a
    // platform socket.
    const relayHeaders = route.kind === "relay" ? relayHeadersFor(relayToken) : undefined;
    if (route.kind === "relay" && (!relayHeaders || !createSocket)) throw new Error("A relay route needs the relay member's token and a native socket");
    const socket: SocketFactory | undefined =
      createSocket && relayHeaders ? (url, bearer) => createSocket(url, bearer, relayHeaders) : createSocket;
    const url = normalizeDaemonUrl(route.url);
    const allowLanCleartext = consent ?? allowLanCleartextForRoute(record, route);
    return new KokoClient(
      {
        url,
        token,
        environmentId: record.machineId,
        ...(allowLanCleartext ? { allowLanCleartext } : {}),
      },
      {
        ...base,
        expectedEnvironmentId: record.machineId,
        http: routeHttp(route, relayToken),
        ...(socket ? { createSocket: socket, probeAuth: () => probeAuth(url, token, relayHeaders, route.kind === "relay") } : {}),
      },
    );
  };
}

// ---- connection view ----

export type MachineConnectionStatus = "online" | "relaying" | "reconnecting" | "offline" | "paused" | "needs-update" | "unpaired";

export type MachineErrorCode =
  /** An address proved it is a different machine. The route is blocked until the user clears it. */
  | "identity_mismatch"
  /** An address could not prove its identity (bad or malformed proof). Retried; nothing is blocked. */
  | "identity_unproven"
  /** `pinPolicy: "require"` and this machine's key was never pinned. Nothing was sent. */
  | "unpinned"
  /** The identity proof was too old or too new: check the clock. */
  | "clock"
  | "unreachable"
  | "insecure_route"
  | "no_route"
  /** No token for this machine and no member could mint one. */
  | "unpaired"
  /** The machine runs a version that refuses this client, or its lists need a newer daemon. */
  | "version_mismatch"
  /** The machine refused this channel (origin or scope), not the credential. */
  | "channel_refused"
  | "refresh_failed";

export interface MachineError {
  code: MachineErrorCode;
  message: string;
  route?: Route;
}

export interface MachineConnection {
  record: MachineRecord;
  /** One per machine, for the life of the set; its route changes underneath. Calls reject with `OfflineError` while offline. */
  client: KokoClient;
  status: MachineConnectionStatus;
  /** How the drop reads right now (`reconnectPhase.ts`): settling shows nothing, reconnecting one quiet line. */
  phase: ReconnectPhase;
  info?: DaemonInfo;
  features: Set<string>;
  /** The route in use, while connected. */
  route?: Route;
  /** The member a `relaying` machine goes through. */
  relayVia?: MachineId;
  error?: MachineError;
  /** A connection attempt is running. */
  connecting: boolean;
  /** Failed attempts since the machine last answered; diagnosis detail, never a row claim. */
  attempts?: number;
  latencyMs?: number;
  /** When this machine last answered, in ms. Shown as "Offline · last seen 2 h ago". */
  lastSeenAt?: number;
  /** Cached lists are available for this machine. */
  hasCache: boolean;
}

export type MachineSetEvent = {
  type: "status" | "lists" | "records" | "routes";
  machineId?: MachineId;
};

/** A machine did not send its lists in time. Its cached lists are untouched. */
export class RefreshTimeoutError extends Error {
  readonly machineId: string;
  constructor(machineId: string, machine: string) {
    super(`${machine} did not send its lists in time. Try again`);
    this.name = "RefreshTimeoutError";
    this.machineId = machineId;
  }
}

export class UnknownMachineError extends Error {
  readonly machineId: string;
  constructor(machineId: string) {
    super("This machine is not in your list");
    this.name = "UnknownMachineError";
    this.machineId = machineId;
  }
}

/** The merged lists one `merged()` call returns. Entries that did not change keep their identity. */
export interface MergedView {
  version: number;
  machines: MachineSummary[];
  projects: LogicalProject[];
  threads: MergedThreads;
  /** More than one machine is known: show the machine glyph on threads. */
  showGlyphs: boolean;
}

export interface MachineSummary {
  machineId: MachineId;
  name: string;
  status: MachineConnectionStatus;
  /** How the drop reads right now (`reconnectPhase.ts`). */
  phase: ReconnectPhase;
  /** The machine's lists are cached copies. */
  offline: boolean;
  /** Learned often-offline by a member daemon: online less than about 22 hours on most recent days. */
  oftenOffline?: boolean;
  /** The machine's local IANA time zone (#732), when its presence has reported one. */
  timeZone?: string;
  lastSeenAt?: number;
  isLocal: boolean;
  glyph: MachineGlyph;
  /** Show the glyph on this machine's threads. */
  showGlyph: boolean;
}

export interface MachineSetOptions {
  store: MachineStore;
  credentials: CredentialStore;
  /** This device's id, sent to `network.client_grant`. Stable across launches. */
  deviceId: string;
  /** Checks an Ed25519 signature. Required: the identity check is the whole point of the pinned key. */
  verifyProof: (input: ProofInput) => MaybePromise<boolean>;
  /** The machine the user is at: the desktop's own daemon, or the member a phone paired with. */
  localMachineId?: MachineId;
  cache?: MachineCache;
  itemCache?: ItemCache;
  /** Native clients supply their secure UUID source. */
  operationId?: () => string;
  /** Used by the default `createClient`. Native platforms authenticate the upgrade with a header here. */
  socket?: SocketFactory;
  transport?: Partial<MachineTransport>;
  clock?: Clock;
  /** Accept the first key a machine proves as its own when none was given (default). `"require"` refuses to connect to a machine whose key is not pinned. */
  pinPolicy?: "first-use" | "require";
  /** How long a connection may sit reconnecting before the set tries the other routes (default 8 s). */
  reconnectGraceMs?: number;
  /**
   * How long a dropped machine settles before it reads "Reconnecting…" (default 4 s). Status only:
   * calls still fail at once, but a brief drop (a Wi-Fi roam, a tunnel rekey, returning from the
   * camera) shows nothing and the last lists stay.
   */
  statusGraceMs?: number;
  /** How long from the drop before a machine reads offline (default 15 s). */
  reconnectWindowMs?: number;
  /** How long one route may take to open (default 15 s). */
  connectTimeoutMs?: number;
  /** Better routes are probed this often (default 5 min). */
  probeIntervalMs?: number;
  /** How long reading one machine's lists may take before `refresh` gives up on it (default 30 s). */
  refreshTimeoutMs?: number;
  /** Newest threads kept in memory per machine (default 2000). */
  maxThreadsPerMachine?: number;
  /** Machines kept (default 32). */
  maxMachines?: number;
}

const MAX_PROJECTS_PER_MACHINE = 1000;
const FAILURE_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 300_000];
/** A connection must stay live this long before it clears the failure count, so a machine that
 * opens and drops in a loop keeps backing off instead of retrying at the first delay forever.
 * Mirrors the socket client's own stable interval in `client.ts`. */
const STABLE_LIVE_MS = 20_000;
/**
 * A connect attempt older than this is abandoned when another is asked for: every step of one has its own timeout,
 * so an attempt this old is stuck, and waiting on it would keep the machine offline until the app restarts.
 */
const ATTEMPT_STALE_MS = 120_000;
/** How often a sync may dial a member the daemon saw come back, out of its backoff. */
const REDIAL_MS = 30_000;
/**
 * The longest wait between attempts at a member the daemon the user is at reports online. It answers there, so this
 * device should keep trying, but not with a full route search every sync (a phone off the tailnet, ADE-121).
 */
const ONLINE_RETRY_MAX_MS = 120_000;
/** How long `reach` waits for a machine to connect before it gives up (default). */
const REACH_TIMEOUT_MS = 20_000;
const LIVE: ReadonlySet<MachineConnectionStatus> = new Set(["online", "relaying", "needs-update"]);
/**
 * How long background sync stays paused after a permanent refusal before one
 * bounded fallback attempt, so a machine that gets fixed (updated, unblocked,
 * reconfigured) recovers without anyone touching it, and never deadlocks.
 */
export const PERMANENT_REFUSAL_FALLBACK_MS = 15 * 60_000;
/**
 * The narrow, explicit permanent-refusal classes. Everything else (unproven
 * identity, a stale clock, unreachable, no route yet, an ordinary mint refusal)
 * is transient and keeps its backoff: pausing a recoverable machine hides its
 * recovery, so a class only joins this set when retrying cannot change it.
 */
const PERMANENT_REFUSALS: ReadonlySet<MachineErrorCode> = new Set([
  "identity_mismatch",
  "unpinned",
  "insecure_route",
  "version_mismatch",
  "channel_refused",
]);
/** The permanent class a stopped client reported, if any. `auth` is revocation, handled apart. */
function refusalCodeOf(failure: ClientFailure | undefined): MachineErrorCode | undefined {
  switch (failure) {
    case "version": return "version_mismatch";
    case "identity": return "identity_mismatch";
    case "refused": return "channel_refused";
    default: return undefined;
  }
}
/** A list read the daemon refused as a version problem: the method itself is not there. */
function isVersionRefusal(error: unknown): boolean {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (code === -32601) return true;
  const message = error instanceof Error ? error.message : "";
  return /^method not found:/i.test(message);
}

interface Opened {
  inner: MachineClient;
  route: Route;
  latencyMs?: number;
  /** The set closes `inner` when it replaces or drops it (default). An app's own connection is not owned. */
  owned?: boolean;
}

/** How an app-owned connection joins the set (`adoptConnection`). */
export interface AdoptOptions {
  /** The set closes the client when it replaces or drops it. Default false: the app opened it and closes it. */
  owned?: boolean;
  /** The route the client is on, for display. Default: the record's first route, else the client's own address. */
  route?: Route;
  /** Lists the app already has; the machine starts with them and they are cached. */
  lists?: { projects?: readonly Project[]; threads?: readonly Thread[]; activity?: readonly ThreadActivitySummary[] };
  /**
   * Read the machine's lists when the connection opens or reopens, and in `refresh()` without an id
   * (default true). Turn it off when the app reads them itself and hands them over with `ingest`; an
   * explicit `refresh(machineId)` still reads.
   */
  autoRefresh?: boolean;
}

interface Slot {
  record: MachineRecord;
  proxy: MachineClientProxy;
  inner?: MachineClient;
  offInner?: () => void;
  route?: Route;
  status: MachineConnectionStatus;
  error?: MachineError;
  latencyMs?: number;
  lastSeenAt?: number;
  /** Bumped to cancel whatever is in flight for this slot. */
  gen: number;
  attempt?: Promise<void>;
  probing?: boolean;
  refreshing?: Promise<void>;
  /** A change notice or a confirmed row arrived during the read: read once more after it. */
  refreshAgain?: boolean;
  /** Rows confirmed while a read is in flight, replayed over its snapshot (`listReplay.ts`). */
  confirmedThreads?: Map<string, Thread>;
  /** Ids of the routes the last attempt looked at. */
  tried?: Set<string>;
  failures: number;
  /** When the current connection became live (monotonic ms); judged in `goOffline`. */
  liveSince?: number;
  retryTimer?: unknown;
  /** When `retryTimer` fires (clock ms). */
  retryAt?: number;
  /** When the attempt in `attempt` started (clock ms). */
  attemptAt?: number;
  /** When a sync last dialed it because the daemon saw it come back (clock ms). */
  redialAt?: number;
  /** Its status in the last member list the daemon reported (`syncMembers`); `undefined` before the first. */
  daemonSaw?: MachineCard["status"];
  graceTimer?: unknown;
  /** Fires at the next phase change: settling to reconnecting, reconnecting to offline. */
  phaseTimer?: unknown;
  /** When the current drop began (clock ms); the phase model judges from here. */
  droppedAt?: number;
  /** It cannot return on its own (revoked, a refused version): the problem shows at once, no grace. */
  final?: boolean;
  /**
   * A member confirmed this device was revoked (or its access came through a removed machine):
   * background work makes no new automatic attempts for it until the user reconnects or
   * reauthorizes it by hand. An ordinary refusal never sets this.
   */
  deauthorized?: boolean;
  /**
   * A permanent refusal (see `PERMANENT_REFUSALS`): every background entry point
   * for this machine pauses behind this one state until a resume condition
   * fires (manual retry or refresh, a verified transport, a new link from the
   * app, or the bounded fallback timer). User-triggered work still attempts.
   */
  refusal?: { code: MachineErrorCode };
  /** Fires the one bounded fallback attempt after a permanent refusal. */
  refusalTimer?: unknown;
  /** Bumped on every pause and resume, so a failure from before a resume cannot re-pause. */
  refusalSeq?: number;
  lists?: { projects: Project[]; threads: MachineThread[]; activity?: ThreadActivitySummary[] };
  /**
   * Archive/restore receipts the host confirmed (#909), by thread id, until a
   * list read that started after the receipt supersedes them. A snapshot read
   * before the receipt folds under them instead of resurrecting (or dropping)
   * the thread; ordering is by `last_seq`, never arrival guesswork.
   */
  confirmed?: Map<string, { archived: boolean; floorSeq: number; thread?: Thread; gen: number }>;
  /** Bumped on every confirmed receipt, so a read can tell whether it started before one. */
  receiptGen?: number;
  view?: MachineConnection;
  /** The set closes `inner` when it lets go of it. False for a connection the app owns. */
  owned: boolean;
  /** The app opened this machine's connection: the set never dials, retries or fails it over. */
  external: boolean;
  /** Read the lists on connect and in a whole-set `refresh()`. */
  autoRefresh: boolean;
  /** When this set last minted a token for the machine (clock ms), and how long it waits before the next. */
  mintedAt?: number;
  mintWaitMs?: number;
}

/**
 * A minted token revokes the one this device held there, so mints are limited per machine: at most one a minute, and
 * the wait doubles (to a quarter of an hour) while mints keep following each other, as they would if two windows kept
 * replacing each other's token. A quiet stretch resets it.
 */
export const MINT_MIN_INTERVAL_MS = 60_000;
export const MINT_MAX_INTERVAL_MS = 15 * 60_000;
/** `token` found no saved token but minted one for this machine too recently; the attempt is retried later. */
const MINT_LATER = Symbol("mint later");
/** `token` was told by a member that this device's access is confirmed revoked: stop knocking. */
const REVOKED = Symbol("revoked");
/** No member is reachable to mint through, so a refusal cannot be confirmed or repaired by minting. */
const NO_MEMBER = Symbol("no member");

/**
 * Whether a mint refusal is a confirmed revocation, narrowly: the daemon's own words for a
 * revoked device or access through a removed machine. Every other refusal (paused, offline,
 * unknown machine, a worker failure) is ordinary and keeps the usual retry.
 */
export function isConfirmedRevocation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\bdevice was revoked\b/i.test(message) || /access came through a removed machine/i.test(message);
}

/** The `http(s)` base of a daemon address, for showing the route of a connection the app opened. */
function httpUrlOf(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.protocol = parsed.protocol === "wss:" || parsed.protocol === "https:" ? "https:" : "http:";
    return parsed.href.replace(/\/ws\/?$/, "").replace(/\/+$/, "");
  } catch {
    return "http://localhost";
  }
}

/** An address as one comparable `http(s)://host:port` base, whether it was written as `ws://…/ws` or `http://…`. */
function baseUrl(url: string): string {
  try {
    return httpBase(url).replace(/\/+$/, "");
  } catch {
    return url;
  }
}

/** A new token for the machine was minted a moment ago; the next attempt (after the usual retry wait) tries again. */
function mintLaterError(machine: string): MachineError {
  return { code: "unreachable", message: `${machine} did not accept this device's sign-in. Koko will try again in a minute` };
}

/** A transport failure that only means the machine could not be reached (a dropped network, a dead address, a timeout). */
const NETWORK_FAILURE = /network request failed|failed to fetch|fetch failed|network error|networkerror|load failed|timed? ?out|econn\w*|enotfound|ehostunreach|enetunreach|socket hang up/i;

/** What a machine row says when an attempt to connect threw: plain words for an unreachable machine, the reason otherwise. */
export function connectFailureMessage(machine: string, detail: string): string {
  if (NETWORK_FAILURE.test(detail)) return `${machine} is offline. Make sure it is awake and online; Koko keeps trying`;
  return `Unable to connect to ${machine}: ${detail}`;
}

function errorMessage(code: MachineErrorCode, machine: string): string {
  switch (code) {
    case "identity_mismatch":
      return IDENTITY_MISMATCH_MESSAGE;
    case "identity_unproven":
      return `${machine} could not prove its identity. Koko will try again`;
    case "unpinned":
      return `${machine} has not been verified yet. Add it again from a machine that is in your network`;
    case "clock":
      return `${machine} answered with a time that is off. Check the date and time on both`;
    case "insecure_route":
      return `Public addresses must use HTTPS. Add a secure address for ${machine}`;
    case "no_route":
      return `No address for ${machine} yet`;
    case "unpaired":
      return `Pair this device with ${machine}`;
    case "version_mismatch":
      return `${machine} runs a different version of Koko. Update Koko on both, then reconnect`;
    case "channel_refused":
      return `${machine} refused this connection`;
    case "refresh_failed":
      return `Could not read ${machine}'s lists`;
    default:
      return `${machine} is not answering`;
  }
}

const ERROR_RANK: Record<MachineErrorCode, number> = {
  identity_mismatch: 8,
  identity_unproven: 7,
  unpinned: 6,
  clock: 5,
  insecure_route: 4,
  unreachable: 3,
  no_route: 2,
  version_mismatch: 9,
  channel_refused: 9,
  unpaired: 1,
  refresh_failed: 0,
};

async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export class MachineSet {
  private readonly options: MachineSetOptions;
  private readonly transport: MachineTransport;
  private readonly clock: Clock;
  private readonly cache: MachineCache;
  private readonly slots = new Map<MachineId, Slot>();
  private readonly listeners = new Set<(event: MachineSetEvent) => void>();
  private localId: MachineId | undefined;
  private loaded: Promise<void> | undefined;
  private saving: Promise<void> = Promise.resolve();
  private saveQueued = false;
  private probeTimer: unknown;
  private syncTimer: unknown;
  private syncing: Promise<void> | undefined;
  /** The status the last `network.changed` carried, and the member that sent it, until a sync uses it. */
  private pushed: { slot: Slot; status: NetworkStatus } | undefined;
  private syncAgain = false;
  private disposed = false;
  /** Machines this loading round dials in the background, decided before any dial starts. */
  private backgroundDials = new Set<MachineId>();
  private _version = 0;
  private mergedView: MergedView | undefined;
  private owners: { version: number; threads: Map<string, MachineId[]>; projects: Map<string, MachineId[]> } | undefined;

  constructor(options: MachineSetOptions) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
    this.cache = options.cache ?? new MachineCache();
    this.localId = options.localMachineId;
    this.transport = {
      probe: options.transport?.probe ?? fetchProbe,
      createClient: options.transport?.createClient ?? kokoClientFactory(options.socket),
      nonce: options.transport?.nonce ?? randomNonce,
    };
  }

  // ---- reading ----

  get version(): number {
    return this._version;
  }

  /** The machine the user is at. */
  get localMachineId(): MachineId | undefined {
    return this.localId;
  }

  setLocalMachine(machineId: MachineId | undefined): void {
    if (this.localId === machineId) return;
    this.localId = machineId;
    this.touch(undefined, "records");
  }

  /** Every machine, the local one first, then in the order they were added. */
  connections(): readonly MachineConnection[] {
    return this.orderedSlots().map((slot) => this.viewOf(slot));
  }

  connection(machineId: MachineId): MachineConnection | undefined {
    const slot = this.slots.get(machineId);
    return slot && this.viewOf(slot);
  }

  /**
   * The machine's client. Throws `OfflineError` (with `cached`, naming the machine) when it cannot be
   * reached now. Inside the status grace after a drop the client is still handed out, but its calls
   * reject with that same named `OfflineError` until the socket is back.
   */
  clientFor(machineId: MachineId): KokoClient {
    const slot = this.slots.get(machineId);
    if (!slot) throw new UnknownMachineError(machineId);
    if (!slot.inner || !LIVE.has(slot.status)) throw this.offlineError(slot);
    return slot.proxy;
  }

  /** The `OfflineError` for a machine that cannot be reached now, naming it the way the app shows it. */
  private offlineError(slot: Slot): OfflineError {
    return new OfflineError(slot.record.machineId, this.hasCache(slot), `${this.displayName(slot.record.machineId)} is offline. Try again when it reconnects.`);
  }

  /**
   * The machine's client even while it is offline. Subscriptions and handlers
   * made on it are kept and attached when the machine connects; calls reject
   * with `OfflineError` until then.
   */
  handleFor(machineId: MachineId): KokoClient {
    const slot = this.slots.get(machineId);
    if (!slot) throw new UnknownMachineError(machineId);
    return slot.proxy;
  }

  /**
   * The machine that owns a thread. Thread ids are unique per machine, not
   * across machines: when two machines list the same id, `hint` decides, then
   * the local machine, then the first machine in order. Use `scopedKey` to
   * avoid the question.
   */
  machineOfThread(id: string, hint?: MachineId): MachineId | undefined {
    return this.pick(this.ownerIndex().threads.get(id), hint);
  }

  machineOfProject(id: string, hint?: MachineId): MachineId | undefined {
    return this.pick(this.ownerIndex().projects.get(id), hint);
  }

  /** Every machine that lists this thread id. */
  machinesOfThread(id: string): MachineId[] {
    return [...(this.ownerIndex().threads.get(id) ?? [])];
  }

  onChange(fn: (event: MachineSetEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  // ---- lifecycle ----

  /** Load saved machines and lists, connect to every machine, learn the rest of the network from any member, and read each machine's lists. */
  async ensureAll(): Promise<void> {
    await this.load();
    if (this.disposed) return;
    await this.connectAll();
    await this.syncMembers();
    // A machine that had no token may be mintable now that a member is up. An often-offline one
    // is dialed without holding loading up, as in `connectAll`.
    const unpaired = [...this.slots.values()].filter((slot) => slot.status === "unpaired" && !slot.record.paused && !slot.deauthorized && !slot.refusal);
    for (const slot of unpaired) if (this.dialsInBackground(slot)) void this.connectSlot(slot);
    await mapLimit(
      unpaired.filter((slot) => !this.dialsInBackground(slot)),
      4,
      (slot) => this.connectSlot(slot),
    );
    await this.refresh();
    this.scheduleProbe();
  }

  /** Add a machine the user just paired with, keeping its token, and connect to it. */
  async addMachine(
    input: Pick<MachineRecord, "machineId" | "name"> & Partial<Omit<MachineRecord, "machineId" | "name">>,
    token?: string,
  ): Promise<MachineConnection> {
    await this.load();
    const existing = this.slots.get(input.machineId);
    if (token) await this.options.credentials.set(input.machineId, token);
    if (existing) {
      Object.assign(existing.record, input, { routes: input.routes ?? existing.record.routes });
      this.persist();
      this.touch(existing, "records");
      await this.connectSlot(existing, true);
      return this.viewOf(existing);
    }
    if (this.slots.size >= (this.options.maxMachines ?? 32)) throw new Error("Remove a machine before adding another");
    const slot = this.createSlot({ routes: [], member: true, ...input });
    this.persist();
    this.touch(slot, "records");
    await this.connectSlot(slot, true);
    return this.viewOf(slot);
  }

  /**
   * Add a machine whose connection the app already holds (its primary socket) and make it the machine's
   * connection. The set uses it as is: it never dials, retries or fails it over, and unless `owned` it never
   * closes it. Adopting a machine that is already listed merges the record and replaces its connection;
   * adopt again when the app opens a new client.
   */
  async adoptConnection(
    input: Pick<MachineRecord, "machineId" | "name"> & Partial<Omit<MachineRecord, "machineId" | "name">>,
    client: MachineClient,
    options: AdoptOptions = {},
  ): Promise<MachineConnection> {
    await this.load();
    if (this.disposed) throw new Error("The machine set was closed");
    let slot = this.slots.get(input.machineId);
    if (slot) {
      Object.assign(slot.record, input, { routes: input.routes ?? slot.record.routes });
    } else {
      if (this.slots.size >= (this.options.maxMachines ?? 32)) throw new Error("Remove a machine before adding another");
      slot = this.createSlot({ routes: [], member: false, ...input });
    }
    slot.record.paused = false;
    slot.deauthorized = undefined;
    this.clearRefusal(slot);
    slot.gen++;
    slot.attempt = undefined;
    slot.external = true;
    slot.autoRefresh = options.autoRefresh ?? true;
    this.persist();
    this.adopt(slot, {
      inner: client,
      route: options.route ?? slot.record.routes[0] ?? { kind: "direct_advertised", url: httpUrlOf(client.endpoint.url) },
      owned: options.owned ?? false,
    });
    if (options.lists) this.ingest(input.machineId, options.lists);
    return this.viewOf(slot);
  }

  /**
   * A machine has a new id (a stand-in became the daemon's real one). Its record, cached lists, connection and
   * token move to `newId` in one step with one change event, and it keeps its place in the order. Rejects
   * when `oldId` is unknown or `newId` is already listed; nothing changes then.
   */
  async rekeyMachine(oldId: MachineId, newId: MachineId): Promise<MachineConnection> {
    await this.load();
    const slot = this.slots.get(oldId);
    if (!slot) throw new UnknownMachineError(oldId);
    if (oldId === newId) return this.viewOf(slot);
    const taken = () => new Error(`${newId} is already in your list. Remove it first`);
    if (this.slots.has(newId)) throw taken();
    // The token goes first: if it cannot be saved under the new id nothing else has moved.
    let token: string | null | undefined;
    try {
      token = await this.options.credentials.get(oldId);
    } catch {
      token = undefined;
    }
    if (token) await this.options.credentials.set(newId, token);
    if (this.slots.get(oldId) !== slot || this.slots.has(newId)) {
      if (token && !this.slots.has(newId)) await Promise.resolve(this.options.credentials.delete(newId)).catch(() => {});
      if (this.slots.get(oldId) !== slot) throw new UnknownMachineError(oldId);
      throw taken();
    }
    // From here on nothing awaits, so no reader sees the machine half moved.
    const entries = [...this.slots.entries()].map(([id, other]): [MachineId, Slot] => [other === slot ? newId : id, other]);
    this.slots.clear();
    for (const [id, other] of entries) this.slots.set(id, other);
    slot.record.machineId = newId;
    slot.proxy.rename(newId);
    const snapshot = this.cache.get(oldId);
    if (snapshot) {
      this.cache.delete(oldId);
      this.cache.put(newId, { projects: snapshot.projects, threads: snapshot.threads }, snapshot.savedAt);
    }
    if (this.localId === oldId) this.localId = newId;
    this.persist();
    this.touch(slot, "records");
    if (token) {
      try {
        // The copy under the stand-in id only; a store that keeps the older app's copy leaves it (see `discard`).
        const { credentials } = this.options;
        await (credentials.discard ? credentials.discard(oldId) : credentials.delete(oldId));
      } catch {
        // The old id has no record any more; its token is never used.
      }
    }
    return this.viewOf(slot);
  }

  /**
   * Discovery learned a machine before its saved profile answered with that id. Keep the
   * canonical member's proxy and trust pin, and move the saved profile's routes and metadata
   * onto it. Discard only the obsolete machine-id credential, never the saved profile token.
   */
  async mergeSavedMachine(oldId: MachineId, newId: MachineId): Promise<MachineConnection> {
    const saved = this.slots.get(oldId);
    const member = this.slots.get(newId);
    if (!saved || !member) throw new UnknownMachineError(!saved ? oldId : newId);
    if (saved === member) return this.viewOf(member);
    const { credentials } = this.options;
    const token = await credentials.get(oldId);
    const currentToken = await credentials.get(newId);
    if (this.slots.get(oldId) !== saved || this.slots.get(newId) !== member) {
      if (!this.slots.has(oldId) && this.slots.get(newId) === member) return this.viewOf(member);
      throw new UnknownMachineError(oldId);
    }
    if (!currentToken && token) await credentials.set(newId, token);
    if (this.slots.get(oldId) !== saved || this.slots.get(newId) !== member) throw new UnknownMachineError(oldId);
    member.record = {
      ...saved.record, ...member.record,
      routes: orderRoutes(saved.record.routes, member.record.routes).slice(0, MAX_ROUTES_PER_MACHINE),
      learned: orderRoutes(saved.record.learned, member.record.learned).slice(0, MAX_ROUTES_PER_MACHINE),
      blockedRoutes: [...new Set([...(saved.record.blockedRoutes ?? []), ...(member.record.blockedRoutes ?? [])])].slice(-MAX_ROUTES_PER_MACHINE),
      ...(saved.record.legacyProfileId ? { legacyProfileId: saved.record.legacyProfileId } : {}),
    };
    const cached = this.cache.get(oldId);
    if (cached && !this.cache.get(newId)) this.cache.put(newId, { projects: cached.projects, threads: cached.threads }, cached.savedAt);
    member.lists ??= saved.lists;
    this.cache.delete(oldId);
    this.dropSlot(saved);
    this.slots.delete(oldId);
    if (this.localId === oldId) this.localId = newId;
    this.persist();
    this.touch(member, "records");
    // A desktop store with legacy profiles supplies discard. Other stores have only
    // machine-id credentials, so deleting the old id cannot delete a profile account.
    await (credentials.discard ? credentials.discard(oldId) : credentials.delete(oldId));
    return this.viewOf(member);
  }

  /** Forget a machine: close it and delete its token, cached lists and record. */
  async removeMachine(machineId: MachineId): Promise<void> {
    const slot = this.slots.get(machineId);
    if (!slot) return;
    this.dropSlot(slot);
    this.slots.delete(machineId);
    this.cache.delete(machineId);
    this.persist();
    this.touch(undefined, "records");
    await this.options.itemCache?.removeMachine(machineId);
    try {
      await this.options.credentials.delete(machineId);
    } catch {
      // The record is gone; a leftover token is never used without one.
    }
  }

  /** Clear cached project/thread snapshots and offline item caches across all machines. */
  async clearCaches(): Promise<void> {
    this.cache.clear();
    await this.cache.flush();
    await this.options.itemCache?.clear();
    let changed = false;
    for (const slot of this.slots.values()) {
      const live = LIVE.has(slot.status);
      if (!live && (slot.lists !== undefined || slot.lastSeenAt !== undefined)) {
        slot.lists = undefined;
        slot.lastSeenAt = undefined;
        changed = true;
      }
      if (slot.view) {
        const nextHasCache = this.hasCache(slot);
        if (slot.view.hasCache !== nextHasCache || (!live && slot.view.lastSeenAt !== undefined)) {
          slot.view = undefined;
          changed = true;
        }
      }
    }
    if (changed) this.touch(undefined, "lists");
  }

  /** Pause: keep the machine listed from its cache and stop talking to it. */
  async setPaused(machineId: MachineId, paused: boolean): Promise<void> {
    const slot = this.slots.get(machineId);
    if (!slot || !!slot.record.paused === paused) return;
    slot.record.paused = paused;
    this.persist();
    if (paused) this.goOffline(slot, "paused");
    else if (slot.external) {
      // Only the app can reopen its own connection: it adopts a new client when it has one.
      this.clearPhase(slot);
      slot.status = "offline";
      this.touch(slot, "status");
    } else await this.connectSlot(slot, true);
    this.touch(slot, "records");
  }

  /** The user chose to trust a blocked address again (or one machine's blocks entirely). */
  async clearBlockedRoutes(machineId: MachineId, route?: Route): Promise<void> {
    const slot = this.slots.get(machineId);
    if (!slot) return;
    slot.record.blockedRoutes = route ? (slot.record.blockedRoutes ?? []).filter((id) => id !== routeId(route)) : [];
    this.persist();
    await this.connectSlot(slot, true);
  }

  /**
   * The app returned to the foreground. A short absence (`probe`) only gives every live machine
   * the short resume check, so a half-dead socket is replaced in seconds while a drop still
   * inside its grace keeps that grace. A long absence (`full`) also restarts the grace for
   * every machine that is not live (the suspended stretch does not count against it), then
   * reconnects what dropped. A final state (revoked, paused, unpaired) shows at once however
   * often the app resumes.
   */
  async foreground(kind: "probe" | "full" = "full"): Promise<void> {
    if (kind === "full") {
      const now = this.monotonic();
      for (const slot of this.slots.values()) {
        const before = this.phaseOf(slot);
        const droppedAt = resumedDrop({ live: before === "live", final: before === "final", droppedAt: slot.droppedAt, now });
        if (droppedAt === slot.droppedAt) continue;
        slot.droppedAt = droppedAt;
        this.armPhaseTimer(slot);
        if (this.phaseOf(slot) !== before) this.touch(slot, "status");
      }
    }
    const live = [...this.slots.values()].filter((slot) => slot.inner && LIVE.has(slot.status) && !slot.record.paused && !slot.refusal);
    await Promise.all([
      ...live.map((slot) => slot.inner!.checkConnection("resume").catch(() => {})),
      ...(kind === "full" ? [this.networkChanged()] : []),
    ]);
  }

  /**
   * The person asked this machine to reconnect now (the offline screen's
   * Reconnect): a manual attempt, so a machine whose background retries
   * stopped after a revocation refusal is tried again instead of the
   * action doing nothing. A paused machine stays paused and reads so.
   */
  async retry(machineId: MachineId): Promise<void> {
    const slot = this.slots.get(machineId);
    if (!slot) return;
    if (this.phaseOf(slot) === "live") {
      // Live but its lists permanently refused: a manual retry re-reads them.
      if (slot.refusal) await this.refresh(machineId, { manual: true });
      return;
    }
    slot.failures = 0;
    this.cancelRetry(slot);
    await this.connectSlot(slot, true);
  }

  /** The OS reported a network change: retry offline machines now and look for better routes. */
  async networkChanged(): Promise<void> {
    for (const slot of this.slots.values()) {
      // A permanent refusal stays paused through a network change: only a
      // resume condition (manual, verified, new link, fallback) restarts it.
      if (slot.deauthorized || slot.refusal) continue;
      slot.failures = 0;
      this.cancelRetry(slot);
    }
    await Promise.all(
      [...this.slots.values()]
        .filter((slot) => !slot.deauthorized && !slot.refusal)
        .map((slot) => (this.phaseOf(slot) === "live" ? this.probeBetter(slot) : this.connectSlot(slot))),
    );
  }

  /**
   * Connect to a machine now, out of its backoff, and wait until it is up: what the app does when the user opens
   * something that lives there. Resolves true when the machine is connected (at once if it already is), false when
   * it is paused, opened by the app itself, or still not connected after `timeoutMs`. Opening something is not a
   * manual reconnect: automatic opens (a restored pane, a window shown again, the machines page) reach here too,
   * so a machine whose access was confirmed revoked, or that permanently refused, is never dialed and its state
   * is never cleared by this path. Only `retry`, a manual refresh, re-enabling, pairing again, a new app-owned
   * link, or the bounded fallback clears that state.
   */
  async reach(machineId: MachineId, timeoutMs = REACH_TIMEOUT_MS): Promise<boolean> {
    await this.load();
    const slot = this.slots.get(machineId);
    if (!slot) throw new UnknownMachineError(machineId);
    const live = () => !!slot.inner && LIVE.has(slot.status) && slot.droppedAt === undefined && this.slots.get(slot.record.machineId) === slot;
    if (live()) return true;
    if (slot.external || slot.record.paused || slot.deauthorized || slot.refusal || this.disposed) return false;
    let timer: unknown;
    let timedOut = false;
    const waited = new Promise<void>((resolve) => {
      timer = this.clock.setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
    });
    try {
      // The attempt under way (or a new one), then one more if that one failed: the first can be an attempt that
      // started before the machine came back. A machine that is up sooner ends the wait at once.
      // A round that confirms revocation or a permanent refusal ends the wait: the next round must not clear it and knock again.
      for (let round = 0; round < 2 && !live() && !timedOut && !this.disposed && !slot.record.paused && !slot.deauthorized && !slot.refusal; round++) {
        slot.failures = 0;
        await Promise.race([this.connectSlot(slot, true), waited]);
      }
    } finally {
      this.clock.clearTimeout(timer);
    }
    return live();
  }

  /**
   * The direct routes of a machine, other than the addresses in `except`, that answer as that machine now, in the order
   * they should be tried. For a connection the app owns (`adoptConnection`) whose saved address stopped reaching the
   * machine (its port moved, or an old daemon still holds the address and refuses sessions): the app reopens it on one of
   * these. A member's routes pass the identity check before they are returned, so no credential goes to an address that
   * did not prove it is the machine. Relay and SSH routes are left out: the app's own client cannot use them.
   * A paused machine, or one whose access was confirmed revoked, is not probed at all: handing the
   * app a fresh address to reopen would restart the knocking both states exist to stop. A manual
   * reconnect or re-enable clears the state first, and only then are alternates looked for again.
   */
  async alternateRoutes(machineId: MachineId, except: readonly string[] = []): Promise<Route[]> {
    await this.load();
    const slot = this.slots.get(machineId);
    if (!slot || this.disposed || slot.record.paused || slot.deauthorized) return [];
    const skip = new Set(except.map((url) => baseUrl(url)));
    const routes = orderRoutes(slot.record.routes, slot.record.learned).filter(
      (route) =>
        (route.kind === "direct_tailnet" || route.kind === "direct_advertised") &&
        !skip.has(baseUrl(route.url)) &&
        !slot.record.blockedRoutes?.includes(routeId(route)) &&
        !routeRefusal(route, { allowLanCleartext: allowLanCleartextForRoute(slot.record, route) }),
    );
    const verified: Route[] = [];
    for (const route of routes) {
      if (this.disposed || this.slots.get(machineId) !== slot || slot.record.paused || slot.deauthorized) return [];
      if ((await this.verifyRoute(slot, route)).ok) verified.push(route);
    }
    // A route that proves it is this machine is a verified transport: the
    // permanent-refusal pause ends and background sync may resume on it.
    if (verified.length) this.clearRefusal(slot);
    return verified;
  }

  /** Close every connection and stop every timer. The set cannot be used afterwards. */
  dispose(): void {
    this.disposed = true;
    this.clock.clearTimeout(this.probeTimer);
    this.clock.clearTimeout(this.syncTimer);
    for (const slot of this.slots.values()) this.dropSlot(slot);
    this.listeners.clear();
  }

  // ---- lists ----

  /** Replace what is known of a machine's lists with a read the app made itself, and cache it. */
  ingest(
    machineId: MachineId,
    lists: { projects?: readonly Project[]; threads?: readonly Thread[]; activity?: readonly ThreadActivitySummary[] },
    options: { readGen?: number } = {},
  ): void {
    const slot = this.slots.get(machineId);
    if (!slot) return;
    // Bounded in memory: the newest threads only, however many a machine has.
    const max = this.options.maxThreadsPerMachine ?? 2000;
    const projects = lists.projects ? lists.projects.slice(0, MAX_PROJECTS_PER_MACHINE) : (slot.lists?.projects ?? []);
    const read = lists.threads
      ? lists.threads.length > max
        ? [...lists.threads].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at)).slice(0, max)
        : [...lists.threads]
      : (slot.lists?.threads ?? []);
    // A snapshot read before an archive/restore receipt folds under it (#909):
    // the confirmed state wins over the stale rows, in the list and the cache.
    const threads = lists.threads ? this.applyConfirmed(slot, read, options.readGen) : read;
    // The activity belongs to the threads it was read with: replaced with them, kept when only projects change.
    const activity = lists.threads ? lists.activity : slot.lists?.activity;
    slot.lists = { projects, threads, ...(activity ? { activity: [...activity] } : {}) };
    if (LIVE.has(slot.status)) this.cache.put(machineId, { projects, threads }, this.clock.now());
    this.touch(slot, "lists");
  }

  /** Record a host-confirmed archive/restore receipt (#909), newest receipt per thread. */
  private noteConfirmed(slot: Slot, threadId: string, archived: boolean, floorSeq: number, thread?: Thread) {
    slot.confirmed ??= new Map();
    slot.receiptGen = (slot.receiptGen ?? 0) + 1;
    slot.confirmed.delete(threadId);
    slot.confirmed.set(threadId, { archived, floorSeq, ...(thread ? { thread } : {}), gen: slot.receiptGen });
    // Receipts normally clear on the next post-receipt read; bound a machine
    // that stays away so the map cannot grow without limit.
    while (slot.confirmed.size > 512) slot.confirmed.delete(slot.confirmed.keys().next().value!);
  }

  /**
   * Fold confirmed receipts over a thread snapshot (#909). A read that started
   * after a receipt (`readGen` at or past it) is the truth and clears it. A
   * row newer than the receipt (`last_seq` past its floor) also supersedes
   * it: restored or archived again since. Anything older is a stale pre-read
   * snapshot and the confirmed state stands.
   */
  private applyConfirmed(slot: Slot, threads: Thread[], readGen?: number): Thread[] {
    if (!slot.confirmed?.size) return threads;
    let next = threads;
    for (const [threadId, receipt] of [...slot.confirmed]) {
      if (readGen !== undefined && readGen >= receipt.gen) {
        slot.confirmed.delete(threadId);
        continue;
      }
      const row = next.find((t) => t.id === threadId);
      if (receipt.archived) {
        if (row && row.status !== "archived" && row.last_seq > receipt.floorSeq) slot.confirmed.delete(threadId);
        else if (row) next = next.filter((t) => t.id !== threadId);
      } else if (receipt.thread) {
        if (row && row.status === "archived" && row.last_seq > receipt.floorSeq) slot.confirmed.delete(threadId);
        else if (!row) next = [receipt.thread, ...next];
        else if (row.last_seq < receipt.thread.last_seq) next = next.map((t) => (t.id === threadId ? receipt.thread! : t));
      }
    }
    return next;
  }

  /**
   * A live event changed one thread of a machine (`thread_created`, `thread_updated`): replace its row in the
   * machine's list, or add it, without another `threads.list`. An archived thread leaves the list and the
   * startup cache at once (#909), and a restore past a confirmed archive puts it back in both; other updates
   * are not cached, the next list read is. Stale events (an older `last_seq` than the listed row, or than a
   * confirmed archive) and machines without lists yet change nothing. Events carry no latest reply preview,
   * so a listed row's preview survives a replacement that has none; an incoming preview always wins.
   */
  patchThread(machineId: MachineId, thread: Thread): boolean {
    const slot = this.slots.get(machineId);
    if (!slot) return false;
    // A record thread only audits tool calls another machine made on that machine: list reads hide it,
    // and a live event must never surface it either.
    if (thread.inbound) return this.removeThread(machineId, thread.id, { confirm: false });
    if (thread.status === "archived") return this.removeThread(machineId, thread.id, { seq: thread.last_seq });
    const receipt = slot.confirmed?.get(thread.id);
    if (receipt?.archived && thread.last_seq <= receipt.floorSeq) return false;
    if (!slot.lists) {
      // No lists yet, but a restore past a confirmed archive still lands in the cache (#909).
      if (receipt?.archived) return this.confirmRestore(machineId, thread);
      return false;
    }
    const threads = slot.lists.threads;
    const index = threads.findIndex((t) => t.id === thread.id);
    if (index >= 0 && threads[index]!.last_seq > thread.last_seq) return false;
    const listed = index >= 0 ? threads[index]! : undefined;
    const row =
      listed && thread.latest_reply_preview == null && listed.latest_reply_preview != null
        ? { ...thread, latest_reply_preview: listed.latest_reply_preview }
        : thread;
    const next = index >= 0 ? threads.map((t, at) => (at === index ? row : t)) : [row, ...threads];
    slot.lists = { ...slot.lists, threads: next };
    if (slot.refreshing && threadListChanged(listed, row)) {
      (slot.confirmedThreads ??= new Map()).set(row.id, row);
      slot.refreshAgain = true;
    }
    // Back from a confirmed archive (or an archived listed row): a restore
    // receipt, so the startup cache holds it again before any list read.
    if (receipt?.archived || listed?.status === "archived") {
      this.noteConfirmed(slot, thread.id, false, row.last_seq, row);
      this.cache.upsertThread(machineId, row, this.clock.now());
    }
    this.touch(slot, "lists");
    return true;
  }

  /**
   * `thread_archived` on a machine: the thread leaves its list and the startup
   * cache immediately (#909), confirmed so a stale snapshot cannot put it
   * back. Returns whether anything changed; a repeat changes nothing.
   */
  removeThread(machineId: MachineId, threadId: string, options: { seq?: number; confirm?: boolean } = {}): boolean {
    const slot = this.slots.get(machineId);
    if (!slot) return false;
    const listed = slot.lists?.threads.find((t) => t.id === threadId);
    const cached = this.cache.get(machineId)?.threads.find((t) => t.id === threadId);
    const held = slot.confirmed?.get(threadId);
    if (!listed && !cached && (options.confirm === false || held?.archived)) return false;
    if (options.confirm !== false) {
      const floorSeq = Math.max(options.seq ?? 0, listed?.last_seq ?? 0, cached?.last_seq ?? 0, held?.archived ? held.floorSeq : 0);
      this.noteConfirmed(slot, threadId, true, floorSeq);
    }
    if (listed && slot.lists) slot.lists = { ...slot.lists, threads: slot.lists.threads.filter((t) => t.id !== threadId) };
    const cacheChanged = this.cache.removeThread(machineId, threadId, this.clock.now());
    if (slot.refreshing && options.confirm !== false) {
      // The receipt above keeps a stale snapshot from restoring it; one
      // follow-up read settles the change, and no position replay may
      // speak for a thread confirmed gone during the read.
      slot.confirmedThreads?.delete(threadId);
      slot.refreshAgain = true;
    }
    if (listed || cacheChanged) this.touch(slot, "lists");
    return !!(listed || cacheChanged || options.confirm !== false);
  }

  /**
   * A local archive the host just confirmed (#909), children archived with it
   * included: the startup cache drops them now, before the refresh that
   * follows the write, so a force-close in between cannot resurrect them.
   * Only call on the receipt; a failed or cancelled archive confirms nothing.
   */
  confirmArchive(machineId: MachineId, threadIds: readonly string[]): boolean {
    let changed = false;
    for (const threadId of threadIds) changed = this.removeThread(machineId, threadId) || changed;
    return changed;
  }

  /**
   * A local restore the host just confirmed (#909): the thread returns to the
   * list and the startup cache now, the mirror of `confirmArchive`. Only call
   * on the receipt; a failed or cancelled restore confirms nothing.
   */
  confirmRestore(machineId: MachineId, thread: Thread): boolean {
    const slot = this.slots.get(machineId);
    if (!slot || thread.status === "archived") return false;
    this.noteConfirmed(slot, thread.id, false, thread.last_seq, thread);
    if (slot.lists) {
      const threads = slot.lists.threads;
      const index = threads.findIndex((t) => t.id === thread.id);
      slot.lists = {
        ...slot.lists,
        threads: index >= 0 ? threads.map((t, at) => (at === index ? thread : t)) : [thread, ...threads],
      };
    }
    this.cache.upsertThread(machineId, thread, this.clock.now());
    this.touch(slot, "lists");
    return true;
  }

  /** What `threads.list` reported as live activity for a machine, as of its last read. */
  activityOf(machineId: MachineId): readonly ThreadActivitySummary[] | undefined {
    return this.slots.get(machineId)?.lists?.activity;
  }

  /**
   * Read projects and threads from every machine that is online (or one machine) and replace its lists and
   * cached copy. Reading one machine rejects with `RefreshTimeoutError` when its lists do not arrive in time,
   * leaving what it had; reading all of them never rejects.
   */
  async refresh(machineId?: MachineId, options: { manual?: boolean } = {}): Promise<void> {
    const manual = options.manual === true;
    const wanted = [...this.slots.values()].filter((slot) => (machineId ? slot.record.machineId === machineId : slot.autoRefresh));
    if (manual) {
      // A user-triggered refresh attempts even a permanently refusing machine:
      // dial it first when it is down, then read. Success clears the pause in
      // `refreshSlot`; a fresh permanent refusal pauses it again. A confirmed
      // revocation is not a refresh's to clear: only `retry`, re-enabling,
      // pairing again, or a new app-owned link dials that machine.
      await mapLimit(wanted.filter((slot) => !LIVE.has(slot.status) && !slot.external && !slot.record.paused && !slot.deauthorized), 4, (slot) => this.connectSlot(slot, true));
    }
    const targets = wanted.filter(
      // `inner.status` is the socket itself: inside the status grace a machine still reads live, but its
      // lists cannot be read until the socket is back (the reopen reads them).
      // Background reads skip a permanently refusing machine; manual ones attempt.
      (slot) => (manual || !slot.refusal) && slot.inner && LIVE.has(slot.status) && slot.inner.status === "open",
    );
    if (machineId) await Promise.all(targets.map((slot) => this.refreshSlot(slot, manual)));
    else await mapLimit(targets, 4, (slot) => this.refreshSlot(slot, manual).catch(() => {}));
    const offlineWanted = [...this.slots.values()].filter((slot) => !machineId || slot.record.machineId === machineId);
    await mapLimit(offlineWanted.filter((slot) => manual || !slot.refusal), 4, (s) => this.readOfflineLists(s, manual));
  }

  private async readOfflineLists(slot: Slot, manual = false): Promise<void> {
    // Locally disabling a machine, or a confirmed revocation, stops its mirror recovery and
    // background refresh too, not only its own connection, until it is re-enabled by hand.
    // A permanent refusal stops the background mirror read; a manual refresh may still ask
    // a healthy member for the snapshot, since that sends nothing to the refusing machine.
    if (slot.lists || LIVE.has(slot.status) || this.disposed || slot.record.paused || slot.deauthorized || (slot.refusal && !manual)) return;
    for (const source of this.slots.values()) {
      const inner = source.inner;
      // A refusing machine is not asked to help either: the pause covers every
      // background request to it, not only sync aimed at it.
      if (!inner || source.refusal || !LIVE.has(source.status) || inner.status !== "open") continue;
      try {
        const { snapshot } = await inner.call("network.cached_lists", { machine_id: slot.record.machineId });
        if (!snapshot || snapshot.machine_id !== slot.record.machineId) continue;
        if (this.disposed || this.slots.get(slot.record.machineId) !== slot || slot.lists || LIVE.has(slot.status)) return;
        const savedAt = Date.parse(snapshot.fetched_at);
        if (!Number.isFinite(savedAt)) continue;
        // A member's snapshot can predate a confirmed receipt (#909): fold it under the receipt.
        const folded = { projects: snapshot.projects, threads: this.applyConfirmed(slot, [...snapshot.threads]) };
        const cached = this.cache.put(slot.record.machineId, folded, savedAt);
        slot.lists = { projects: cached.projects, threads: cached.threads };
        slot.lastSeenAt = savedAt;
        this.touch(slot, "lists");
        return;
      } catch { /* Older members do not offer this additive fallback. */ }
    }
  }

  private async itemCall(machineId: string, method: string, params: unknown, live?: () => Promise<unknown>): Promise<unknown> {
    const cache = this.options.itemCache!;
    const isGet = method === 'notes.get' || method === 'tasks.items.get';
    if (isGet) {
      const saved = await cache.read(machineId, method, params) as Record<string, Record<string, unknown>> | undefined;
      const key = method === 'notes.get' ? 'note' : 'task';
      const pending = saved?.[key];
      if (pending?.pending_operation_id) {
        const source = this.slots.get(pending.pending_source_machine as string);
        if (source?.inner && LIVE.has(source.status) && source.inner.status === "open") {
          try {
            const { items } = await source.inner.call('outbox.list', { target: machineId });
            const item = items.find(i => i.operation_id === pending.pending_operation_id);
            if (item?.state === 'delivered' && item.result) {
              const result = { [key]: item.result };
              await cache.put(machineId, method, params, result);
              return result;
            }
            if (item && ['failed', 'expired', 'cancelled'].includes(item.state)) {
              if (live) {
                const owner = await live() as Record<string, unknown>;
                await cache.put(machineId, method, params, owner);
                return { [key]: { ...pending, pending_owner: owner[key], pending_error: item.last_error || 'The queued edit was not delivered.' } };
              }
              const result = { [key]: { ...pending, pending_error: item.last_error || 'The queued edit was not delivered. Compare the owner version and save again.' } };
              await cache.put(machineId, method, params, result);
              return result;
            }
          } catch { /* Retain the draft until its delivery is known. */ }
        }
        return saved;
      }
    }
    if (isItemEdit(method)) {
      const patch = params as Record<string, unknown>;
      const get = method === 'notes.update' ? 'notes.get' : 'tasks.items.get';
      const identity = patch.id ? { id: patch.id } : patch.key ? { key: patch.key } : { thread_id: patch.thread_id };
      const cached = await cache.read(machineId, get, identity) as Record<string, Record<string, unknown>> | undefined;
      const pending = cached?.[method === 'notes.update' ? 'note' : 'task'];
      if (pending?.pending_operation_id) {
        const resolved = await this.itemCall(machineId, get, identity) as Record<string, Record<string, unknown>>;
        const owner = resolved[method === 'notes.update' ? 'note' : 'task'];
        if (owner?.pending_error) throw Object.assign(new Error(String(owner.pending_error)), { code: -32004 });
        if (owner && !owner.pending_operation_id) params = { ...patch, expected_revision: owner.revision };
        live = undefined;
      }
    }
    if (live) {
      let value = await live();
      if (method === 'notes.list' || method === 'tasks.items.list') {
        value = mergeOfflineItems(value, await cache.read(machineId, method, params), method);
        const result = value as { federation?: { skipped?: { machine_id: string; machine_name: string }[] } };
        for (const skipped of result.federation?.skipped ?? []) {
          const old = await cache.read(skipped.machine_id, method, {}) as Record<string, { id: string }[]> | undefined;
          const key = method === 'notes.list' ? 'notes' : 'tasks';
          if (old?.[key]) value = mergeOfflineItems(value, { ...old, federation: { sections: [{ machine_id: skipped.machine_id,
            machine_name: skipped.machine_name, is_self: false, ids: old[key].map(row => row.id) }] } }, method);
        }
      }
      if (isItemRead(method)) await cache.put(machineId, method, params, value);
      if (isItemEdit(method)) {
        const note = method === 'notes.update';
        const item = value as { id: string };
        const patch = params as { thread_id?: string };
        const readMethod = note ? 'notes.get' : 'tasks.items.get';
        const saved = { [note ? 'note' : 'task']: value };
        await cache.put(machineId, readMethod, { id: item.id }, saved);
        if (note && patch.thread_id) await cache.put(machineId, readMethod, { thread_id: patch.thread_id }, saved);
      }
      return value;
    }
    if (isItemRead(method)) {
      const value = await cache.read(machineId, method, params);
      if (value !== undefined) return value;
    }
    if (isItemEdit(method)) {
      const patch = params as Record<string, unknown>;
      const note = method === 'notes.update';
      const readMethod = note ? 'notes.get' : 'tasks.items.get';
      const readParams = patch.id ? { id: patch.id } : patch.key ? { key: patch.key } : { thread_id: patch.thread_id };
      const saved = await cache.read(machineId, readMethod, readParams) as Record<string, Record<string, unknown>> | undefined;
      const previous = saved?.[note ? 'note' : 'task'];
      if (!previous?.updated_at) throw new Error('Open the note or task while its machine is online before editing it offline.');
      const source = previous.pending_source_machine
        ? this.slots.get(previous.pending_source_machine as string)
        : [...this.slots.values()].find(s => s.inner && LIVE.has(s.status));
      if (!source?.inner || !LIVE.has(source.status) || source.inner.status !== "open") throw new OfflineError(machineId, true, 'Connect to a network member to queue this edit.');
      const operationId = this.options.operationId?.() ?? crypto.randomUUID();
      const item = await source.inner.call('outbox.enqueue', { target: machineId, operation: { kind: 'item_edit', operation_id: operationId,
        payload: { operation_id: operationId, method, params, expected_updated_at: previous.updated_at } } });
      // Keep the owner's revision/time while retaining the latest queued draft across navigation.
      const pending = { ...previous, ...patch, pending_operation_id: item.operation_id, pending_source_machine: source.record.machineId };
      await cache.put(machineId, readMethod, readParams, { [note ? 'note' : 'task']: pending });
      if (previous.id) await cache.put(machineId, readMethod, { id: previous.id }, { [note ? 'note' : 'task']: pending });
      return pending;
    }
    throw new OfflineError(machineId, true, `${this.displayName(machineId)} is offline. Try again when it reconnects.`);
  }

  private refreshQuietly(machineId: MachineId): void {
    this.refresh(machineId).catch(() => {});
  }

  /**
   * One read per machine at a time. A caller that arrives during a read (a
   * change notice, say) does not join it: the read may predate the change,
   * so one follow-up read runs after it, however many callers arrived.
   * Rows confirmed during a read replay their position over its snapshot.
   */
  private refreshSlot(slot: Slot, manual = false): Promise<void> {
    if (slot.refreshing) {
      slot.refreshAgain = true;
      const running = slot.refreshing;
      if (!manual) return running;
      // A manual refresh that joins a background read still attempts after it
      // if that read paused the machine: joining alone is not an attempt.
      return running.catch(() => {}).then(async () => {
        if (slot.refusal && slot.inner && LIVE.has(slot.status) && slot.inner.status === "open") await this.refreshSlot(slot, true);
      });
    }
    const inner = slot.inner;
    if (!inner) return Promise.resolve();
    const run = (async () => {
      do {
        slot.refreshAgain = false;
        const seq = slot.refusalSeq ?? 0;
        slot.confirmedThreads = undefined;
        let timer: unknown;
        let timedOut = false;
        try {
          // Receipts confirmed after this read starts outrank its snapshot (#909).
          const readGen = slot.receiptGen ?? 0;
          const reads = Promise.all([inner.call("projects.list", {}), inner.call("threads.list", {})]);
          reads.catch(() => {});
          const timeout = new Promise<never>((_, reject) => {
            timer = this.clock.setTimeout(() => {
              timedOut = true;
              reject(new RefreshTimeoutError(slot.record.machineId, slot.record.name));
            }, this.options.refreshTimeoutMs ?? 30_000);
          });
          const [projects, threads] = await Promise.race([reads, timeout]);
          if (slot.inner !== inner) return;
          // A read that lands clears any permanent-refusal pause.
          this.clearRefusal(slot);
          const confirmed: Iterable<Thread> = (slot.confirmedThreads as Map<string, Thread> | undefined)?.values() ?? [];
          this.ingest(
            slot.record.machineId,
            {
              projects: projects.projects,
              threads: replayThreadPositions(threads.threads, confirmed),
              activity: threads.activity,
            },
            { readGen },
          );
        } catch (error) {
          if (slot.inner === inner && isVersionRefusal(error)) {
            // The daemon does not have the list methods: retrying on a beat
            // cannot change that. Pause background sync for this machine
            // (manual refresh still attempts) instead of flooding it.
            slot.error = { code: "version_mismatch", message: errorMessage("version_mismatch", slot.record.name) };
            this.pauseRefusal(slot, "version_mismatch", manual ? undefined : seq);
            this.touch(slot, "status");
          } else if (slot.inner === inner && !slot.error) {
            slot.error = { code: "refresh_failed", message: errorMessage("refresh_failed", slot.record.name) };
            this.touch(slot, "status");
          }
          if (timedOut && slot.inner === inner) throw error;
        } finally {
          this.clock.clearTimeout(timer);
        }
      } while (slot.refreshAgain && slot.inner === inner && !this.disposed && !slot.refusal);
    })().finally(() => {
      if (slot.refreshing === run) slot.refreshing = undefined;
      slot.refreshAgain = false;
      slot.confirmedThreads = undefined;
    });
    slot.refreshing = run;
    return run;
  }

  /** The merged projects and threads of every machine. Cached until something changes. */
  merged(): MergedView {
    if (this.mergedView?.version === this._version) return this.mergedView;
    const slots = this.orderedSlots();
    const offline = new Set<MachineId>();
    const lastSeenAt = new Map<MachineId, number>();
    const projects = new Map<MachineId, readonly Project[]>();
    const threads = new Map<MachineId, readonly MachineThread[]>();
    for (const slot of slots) {
      const id = slot.record.machineId;
      // While a drop settles or reconnects, the last lists stay as they were: not greyed as cached
      // copies until the reconnect window runs out (or the state is final).
      if (!listsStayLive(this.phaseOf(slot))) {
        offline.add(id);
        const seen = slot.lastSeenAt ?? this.cache.get(id)?.savedAt;
        if (seen !== undefined) lastSeenAt.set(id, seen);
      }
      if (slot.lists) {
        projects.set(id, slot.lists.projects);
        threads.set(id, slot.lists.threads);
      }
    }
    const machineOrder = slots.map((slot) => slot.record.machineId);
    const logical = mergeProjects(projects, {
      localMachineId: this.localId,
      machineOrder,
      offline,
      previous: this.mergedView?.projects,
    });
    const merged = mergeThreads(threads, logical, {
      offline,
      lastSeenAt,
      previous: this.mergedView?.threads,
      maxPerMachine: this.options.maxThreadsPerMachine ?? 2000,
    });
    const count = slots.length;
    const glyphs = this.glyphs();
    this.mergedView = {
      version: this._version,
      projects: logical,
      threads: merged,
      showGlyphs: count > 1,
      machines: slots.map((slot) => {
        const machineId = slot.record.machineId;
        return {
          machineId,
          // The name people use: a host name loses `.local` and its tailnet suffix ("Treshnandas-Macbook.local").
          name: friendlyMachineName(slot.record.name, slot.record.tsName) || slot.record.name,
          status: slot.status,
          phase: this.phaseOf(slot),
          offline: offline.has(machineId),
          ...(slot.record.oftenOffline ? { oftenOffline: true } : {}),
          ...(slot.record.timeZone ? { timeZone: slot.record.timeZone } : {}),
          lastSeenAt: lastSeenAt.get(machineId),
          isLocal: machineId === this.localId,
          glyph: glyphs.get(machineId) ?? machineGlyph({ machineId, name: slot.record.name }),
          showGlyph: showMachineGlyph({ machineCount: count, machineId, localMachineId: this.localId }),
        };
      }),
    };
    return this.mergedView;
  }

  /**
   * Every machine's glyph. A machine keeps the letter it was first given (saved in its record), so renaming
   * a machine or adding another never reshuffles the badges; a new machine takes the first free candidate of its name.
   */
  glyphs(): Map<MachineId, MachineGlyph> {
    const slots = [...this.slots.values()];
    const assigned = new Map<MachineId, string>();
    for (const slot of slots) if (slot.record.glyph) assigned.set(slot.record.machineId, slot.record.glyph);
    const glyphs = machineGlyphs(slots.map((slot) => ({ machineId: slot.record.machineId, name: friendlyMachineName(slot.record.name, slot.record.tsName) || slot.record.name })), assigned);
    if (glyphs.fresh.size) {
      for (const [id, letter] of glyphs.fresh) this.slots.get(id)!.record.glyph = letter;
      this.persist();
    }
    return glyphs;
  }

  /** What a machine is called on screen (`friendlyMachineName`), or the id of a machine this set does not know. */
  displayName(machineId: MachineId): string {
    const record = this.slots.get(machineId)?.record;
    return record ? friendlyMachineName(record.name, record.tsName) || record.name : machineId;
  }

  // ---- loading and persistence ----

  /** Load the saved machines and their cached lists (once). Every other call that needs them does this itself. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      let records: MachineRecord[] = [];
      try {
        records = (await this.options.store.load()) ?? [];
      } catch {
        records = [];
      }
      for (const record of records.slice(0, this.options.maxMachines ?? 32)) {
        if (!record?.machineId || this.slots.has(record.machineId)) continue;
        this.createSlot({ ...record, routes: [...(record.routes ?? [])] });
      }
      await this.cache.load();
      for (const slot of this.slots.values()) {
        const snapshot = this.cache.get(slot.record.machineId);
        if (snapshot && !slot.lists) {
          slot.lists = { projects: snapshot.projects, threads: snapshot.threads };
          slot.lastSeenAt ??= snapshot.savedAt;
        }
      }
      this.touch(undefined, "records");
    })();
    return this.loaded;
  }

  private persist() {
    if (this.saveQueued) return;
    this.saveQueued = true;
    this.saving = this.saving.then(async () => {
      this.saveQueued = false;
      try {
        await this.options.store.save([...this.slots.values()].map((slot) => slot.record));
      } catch {
        // The next change saves again.
      }
    });
  }

  /** Resolves when everything changed so far is saved. */
  async flush(): Promise<void> {
    await this.saving;
    await this.cache.flush();
  }

  private createSlot(record: MachineRecord): Slot {
    const slot: Slot = {
      record,
      proxy: new MachineClientProxy(record.machineId, () => this.hasCache(slot), () => this.displayName(slot.record.machineId)),
      status: record.paused ? "paused" : "offline",
      gen: 0,
      failures: 0,
      owned: true,
      external: false,
      autoRefresh: true,
    };
    // Members tell clients when the network changes. The proxy keeps these handlers across route changes.
    slot.proxy.onNotification("network.changed", (params) => this.scheduleSync(slot, params));
    slot.proxy.onNotification("network.machine.changed", () => this.scheduleSync());
    this.slots.set(record.machineId, slot);
    if (this.options.itemCache) slot.proxy.itemCall = (method, params, live) => this.itemCall(slot.record.machineId, method, params, live);
    return slot;
  }

  private dropSlot(slot: Slot) {
    slot.gen++;
    this.cancelRetry(slot);
    this.clearRefusal(slot);
    this.clock.clearTimeout(slot.graceTimer);
    this.clearPhase(slot);
    slot.offInner?.();
    slot.offInner = undefined;
    slot.proxy.attach(undefined);
    slot.proxy.signInAttempt(false);
    if (slot.owned) slot.inner?.close("Machine removed");
    slot.inner = undefined;
  }

  private hasCache(slot: Slot): boolean {
    return !!slot.lists || !!this.cache.get(slot.record.machineId);
  }

  private orderedSlots(): Slot[] {
    const all = [...this.slots.values()];
    const local = all.find((slot) => slot.record.machineId === this.localId);
    return local ? [local, ...all.filter((slot) => slot !== local)] : all;
  }

  private pick(owners: readonly MachineId[] | undefined, hint: MachineId | undefined): MachineId | undefined {
    if (!owners?.length) return undefined;
    if (hint && owners.includes(hint)) return hint;
    if (this.localId && owners.includes(this.localId)) return this.localId;
    return owners[0];
  }

  private ownerIndex() {
    if (this.owners?.version === this._version) return this.owners;
    const threads = new Map<string, MachineId[]>();
    const projects = new Map<string, MachineId[]>();
    const add = (index: Map<string, MachineId[]>, id: string, machineId: MachineId) => {
      const list = index.get(id);
      if (!list) index.set(id, [machineId]);
      else if (!list.includes(machineId)) list.push(machineId);
    };
    for (const slot of this.orderedSlots()) {
      for (const thread of slot.lists?.threads ?? []) add(threads, thread.id, slot.record.machineId);
      for (const project of slot.lists?.projects ?? []) add(projects, project.id, slot.record.machineId);
    }
    this.owners = { version: this._version, threads, projects };
    return this.owners;
  }

  private monotonic(): number {
    return this.clock.monotonic?.() ?? this.clock.now();
  }

  /** How this machine's drop reads right now (`reconnectPhase.ts`). */
  private phaseOf(slot: Slot): ReconnectPhase {
    return reconnectPhase({
      live: LIVE.has(slot.status) && slot.droppedAt === undefined,
      final: slot.final === true || slot.status === "paused" || slot.status === "unpaired",
      droppedAt: slot.droppedAt,
      now: this.monotonic(),
      settlingMs: this.options.statusGraceMs,
      windowMs: this.options.reconnectWindowMs,
    });
  }

  /** Arm the one timer for the next phase change; the transition updates the reported status. */
  private armPhaseTimer(slot: Slot) {
    this.clock.clearTimeout(slot.phaseTimer);
    slot.phaseTimer = undefined;
    const at = nextPhaseChange({
      live: LIVE.has(slot.status) && slot.droppedAt === undefined,
      final: slot.final === true || slot.status === "paused" || slot.status === "unpaired",
      droppedAt: slot.droppedAt,
      now: this.monotonic(),
      settlingMs: this.options.statusGraceMs,
      windowMs: this.options.reconnectWindowMs,
    });
    if (at === undefined) {
      // No later phase change is coming. If the window already ran out while this
      // was being armed, land the offline change now or the status stays
      // reconnecting with no timer left to move it.
      if (this.phaseOf(slot) === "offline" && (LIVE.has(slot.status) || slot.status === "reconnecting")) slot.status = "offline";
      return;
    }
    slot.phaseTimer = this.clock.setTimeout(() => {
      slot.phaseTimer = undefined;
      if (this.disposed || this.slots.get(slot.record.machineId) !== slot) return;
      // A timer can fire a hair before the boundary it was armed for. Applying the
      // transition then reads the phase before the boundary: at the offline boundary
      // that is still reconnecting, so a live status would only drop to reconnecting
      // and no later timer would ever land the offline change. Arm again instead.
      if (this.monotonic() < at) {
        const before = slot.status;
        this.armPhaseTimer(slot);
        if (slot.status !== before) this.touch(slot, "status");
        return;
      }
      const phase = this.phaseOf(slot);
      if (phase === "reconnecting" && LIVE.has(slot.status)) slot.status = "reconnecting";
      else if (phase === "offline" && (LIVE.has(slot.status) || slot.status === "reconnecting")) slot.status = "offline";
      else if (phase !== "reconnecting" && phase !== "offline") {
        // The timer fired before the boundary it was armed for (timer granularity, a clock step):
        // arm it again for what is left, or no later phase change would ever land.
        this.armPhaseTimer(slot);
        return;
      }
      this.touch(slot, "status");
      this.armPhaseTimer(slot);
    }, Math.max(0, at - this.monotonic()));
  }

  private clearPhase(slot: Slot) {
    this.clock.clearTimeout(slot.phaseTimer);
    slot.phaseTimer = undefined;
    slot.droppedAt = undefined;
    slot.final = undefined;
  }

  private touch(slot: Slot | undefined, type: MachineSetEvent["type"]) {
    if (slot) slot.view = undefined;
    this._version++;
    const event: MachineSetEvent = slot ? { type, machineId: slot.record.machineId } : { type };
    for (const fn of [...this.listeners]) fn(event);
  }

  private viewOf(slot: Slot): MachineConnection {
    if (slot.view) return slot.view;
    const info = slot.inner?.info ?? undefined;
    const view: MachineConnection = {
      record: slot.record,
      client: slot.proxy,
      status: slot.status,
      phase: this.phaseOf(slot),
      features: new Set(info?.features ?? []),
      connecting: slot.attempt !== undefined,
      ...(slot.failures > 0 ? { attempts: slot.failures } : {}),
      hasCache: this.hasCache(slot),
    };
    if (info) view.info = info;
    if (slot.route && LIVE.has(slot.status)) {
      view.route = slot.route;
      if (slot.route.kind === "relay" && slot.route.via) view.relayVia = slot.route.via;
    }
    if (slot.error) view.error = slot.error;
    if (slot.latencyMs !== undefined) view.latencyMs = slot.latencyMs;
    if (slot.lastSeenAt !== undefined) view.lastSeenAt = slot.lastSeenAt;
    slot.view = view;
    return view;
  }

  // ---- connecting ----

  /**
   * Dialed without holding loading up: a machine learned often-offline, and, while another machine
   * is already live, one with no cached threads. A sleeping second machine then cannot hold the
   * list in a syncing state; it still connects, and its lists read when it answers. With nothing
   * live yet the dial is awaited, so a first connection still completes loading.
   */
  private dialsInBackground(slot: Slot): boolean {
    return slot.record.oftenOffline === true || this.backgroundDials.has(slot.record.machineId);
  }

  private async connectAll(): Promise<void> {
    const todo = [...this.slots.values()].filter((slot) => !slot.record.paused && !slot.deauthorized && !slot.refusal && !LIVE.has(slot.status));
    // Decided before any dial starts: a machine that comes up during this round does not turn the
    // machines loading beside it into background work (their relay and token rounds still complete).
    const anyLive = [...this.slots.values()].some((slot) => LIVE.has(slot.status));
    this.backgroundDials = new Set(
      todo.filter((slot) => slot.record.oftenOffline || (anyLive && !slot.lists?.threads.length)).map((slot) => slot.record.machineId),
    );
    const awaited = todo.filter((slot) => !this.dialsInBackground(slot));
    for (const slot of todo) if (this.dialsInBackground(slot)) void this.connectSlot(slot);
    await mapLimit(awaited, 4, (slot) => this.connectSlot(slot));
    // A machine only reachable through a member waits for that member to be up.
    // Only machines that now have a relay route they have not tried; the direct routes that failed are not probed again.
    const waiting = todo.filter(
      (slot) =>
        slot.record.member &&
        slot.status === "offline" &&
        this.candidates(slot).some((route) => !slot.tried?.has(routeId(route))),
    );
    for (const slot of waiting) if (this.dialsInBackground(slot)) void this.connectSlot(slot);
    const awaitedWaiting = waiting.filter((slot) => !this.dialsInBackground(slot));
    if (awaitedWaiting.length) await mapLimit(awaitedWaiting, 4, (slot) => this.connectSlot(slot));
  }

  /**
   * Find a route that verifies and opens, and move the machine onto it. Concurrent calls share
   * one attempt. `manual` is the user asking (pairing again, re-enabling, opening something
   * there): only that, never background work, clears a confirmed revocation.
   */
  private connectSlot(slot: Slot, manual = false): Promise<void> {
    if (manual) {
      slot.deauthorized = undefined;
      this.clearRefusal(slot);
    } else if (slot.deauthorized || slot.refusal) return Promise.resolve();
    if (slot.record.paused) {
      this.goOffline(slot, "paused");
      return Promise.resolve();
    }
    if (slot.external) return Promise.resolve();
    if (slot.attempt && this.clock.now() - (slot.attemptAt ?? 0) < ATTEMPT_STALE_MS) return slot.attempt;
    // A stuck attempt is superseded: the new generation makes whatever it still finds close itself.
    this.cancelRetry(slot);
    const gen = ++slot.gen;
    slot.attemptAt = this.clock.now();
    // HTTP requests issued from here wait for this sign-in instead of failing early.
    slot.proxy.signInAttempt(true);
    const attempt = (async () => {
      try {
        const result = await this.findRoute(slot, gen, {});
        if (gen !== slot.gen || this.disposed) {
          if (result.kind === "open") result.opened.inner.close("Superseded");
          return;
        }
        if (result.kind === "open") this.adopt(slot, result.opened);
        else {
          if (result.kind === "revoked") slot.deauthorized = true;
          if (result.permanent) this.pauseRefusal(slot, result.permanent);
          // Held HTTP requests fail once with this reason; they were never sent.
          slot.proxy.signInAttempt(false, result.error?.message);
          // An often-offline machine being away is expected, not a failure: no error on its row.
          this.goOffline(slot, result.kind === "unpaired" || result.kind === "revoked" ? "unpaired" : "offline", slot.record.oftenOffline ? undefined : result.error);
        }
      } catch (error) {
        // Never offline without a reason: the row shows what went wrong, so a broken attempt is not a silent "Offline".
        // An often-offline machine is the exception: away is its normal state, and its row says so.
        if (gen === slot.gen) {
          const detail = error instanceof Error && error.message ? error.message : String(error);
          slot.proxy.signInAttempt(false, connectFailureMessage(slot.record.name, detail));
          this.goOffline(slot, "offline", slot.record.oftenOffline ? undefined : { code: "unreachable", message: connectFailureMessage(slot.record.name, detail) });
        }
      }
    })().finally(() => {
      if (slot.attempt === attempt) slot.attempt = undefined;
      if (gen === slot.gen) this.touch(slot, "status");
    });
    slot.attempt = attempt;
    this.touch(slot, "status");
    return attempt;
  }

  /** Candidate routes in the order they are tried: tailnet, advertised, SSH, then relays through connected members. */
  private candidates(slot: Slot): Route[] {
    const { record } = slot;
    const own = orderRoutes(record.routes, record.learned);
    if (!record.member) return own;
    const relays: Route[] = [];
    const members = [...this.slots.values()]
      .filter(
        (other) =>
          other !== slot &&
          !other.refusal &&
          other.record.member &&
          other.route &&
          other.route.kind !== "relay" &&
          (other.status === "online" || other.status === "needs-update") &&
          other.inner?.info?.features?.includes(NETWORK_FEATURES.relay) !== false,
      )
      .sort((a, b) => (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity));
    for (const member of members) relays.push(relayRoute(member.route!.url, member.record.machineId, record.machineId));
    return orderRoutes(own, relays);
  }

  private allowsCleartext(record: MachineRecord, route: Route): boolean {
    if (route.kind !== "relay") return allowLanCleartextForRoute(record, route);
    const member = route.via ? this.slots.get(route.via) : undefined;
    if (!member?.record.member || !member.route || (member.status !== "online" && member.status !== "needs-update")) return false;
    return routeId(relayRoute(member.route.url, member.record.machineId, record.machineId)) === routeId(route)
      && allowLanCleartextForRoute(member.record, member.route);
  }

  private async findRoute(
    slot: Slot,
    gen: number,
    scope: { before?: string },
  ): Promise<{ kind: "open"; opened: Opened } | { kind: "unpaired" | "revoked" | "none"; error?: MachineError; permanent?: MachineErrorCode }> {
    const { record } = slot;
    const first = await this.token(slot, gen);
    if (gen !== slot.gen) return { kind: "none" };
    if (first === REVOKED) return { kind: "revoked", error: { code: "unpaired", message: errorMessage("unpaired", record.name) } };
    if (first === MINT_LATER) return { kind: "none", error: mintLaterError(record.name) };
    if (first === NO_MEMBER || !first)
      return { kind: "unpaired", error: { code: "unpaired", message: errorMessage("unpaired", record.name) } };
    let token: string = first;
    let routes = this.candidates(slot);
    if (scope.before === undefined) slot.tried = new Set(routes.map(routeId));
    if (scope.before !== undefined) {
      const at = routes.findIndex((route) => routeId(route) === scope.before);
      routes = at < 0 ? [] : routes.slice(0, at);
    }
    let worst: MachineError | undefined;
    // Permanent only when every route tried refused permanently: one route
    // that merely could not be reached may recover, so it keeps the backoff.
    let triedRoutes = 0;
    let permanentRoutes = 0;
    const note = (code: MachineErrorCode, route?: Route) => {
      triedRoutes++;
      if (PERMANENT_REFUSALS.has(code)) permanentRoutes++;
      if (!worst || ERROR_RANK[code] > ERROR_RANK[worst.code])
        worst = { code, message: errorMessage(code, record.name), ...(route ? { route } : {}) };
    };
    if (!routes.length) note("no_route");
    for (const route of routes) {
      if (gen !== slot.gen || this.disposed) return { kind: "none" };
      if (record.blockedRoutes?.includes(routeId(route))) {
        note("identity_mismatch", route);
        continue;
      }
      if (routeRefusal(route, { allowLanCleartext: this.allowsCleartext(record, route) })) {
        note("insecure_route", route);
        continue;
      }
      const identity = await this.verifyRoute(slot, route);
      if (gen !== slot.gen) return { kind: "none" };
      if (!identity.ok) {
        note(identity.code, route);
        continue;
      }
      let retried = false;
      for (;;) {
        const outcome = await this.open(slot, route, token, identity.latencyMs);
        if (gen !== slot.gen) {
          if (outcome.kind === "open") outcome.opened.inner.close("Superseded");
          return { kind: "none" };
        }
        if (outcome.kind === "open") return outcome;
        if (outcome.kind === "revoked" && !retried) {
          // The machine no longer accepts this device's token. Another window may already have saved a fresh one
          // (minting revoked the token this one held): use that. Only the refused token is discarded, and then a
          // fresh one is minted through a member, once.
          retried = true;
          const { credentials } = this.options;
          const stored = await credentials.get(record.machineId);
          if (gen !== slot.gen) return { kind: "none" };
          if (stored && stored !== token) {
            token = stored;
            continue;
          }
          // Re-read before discarding: a token saved since (a reauthorization) is newer than
          // this refusal and must not be thrown away by the stale attempt.
          const current = await credentials.get(record.machineId);
          if (gen !== slot.gen) return { kind: "none" };
          if (current && current !== token) {
            token = current;
            continue;
          }
          await (credentials.discard ? credentials.discard(record.machineId) : credentials.delete(record.machineId));
          const fresh = await this.token(slot, gen);
          if (gen !== slot.gen) return { kind: "none" };
          if (fresh === REVOKED) return { kind: "revoked", error: { code: "unpaired", message: errorMessage("unpaired", record.name) } };
          // The host itself refused this device's key and no member can mint a replacement
          // or confirm a rotation: that refusal is terminal, not an unreachable route.
          // The dead key is already discarded above; background retries stop until the
          // person pairs again or reconnects by hand.
          if (fresh === NO_MEMBER) return { kind: "revoked", error: { code: "unpaired", message: errorMessage("unpaired", record.name) } };
          if (fresh === MINT_LATER) return { kind: "none", error: mintLaterError(record.name) };
          if (!fresh) return { kind: "unpaired", error: { code: "unpaired", message: errorMessage("unpaired", record.name) } };
          token = fresh;
          continue;
        }
        if (outcome.kind === "revoked") {
          // A freshly minted key was refused too. Drop it instead of holding a dead key,
          // and read as unpaired (pair again), never as an unreachable route. The next
          // attempt is governed by the mint rate limit, so two windows replacing each
          // other's key still recover without knocking on every route in turn.
          const { credentials } = this.options;
          const current = await credentials.get(record.machineId);
          if (gen !== slot.gen) return { kind: "none" };
          if (current === token)
            await (credentials.discard ? credentials.discard(record.machineId) : credentials.delete(record.machineId));
          return { kind: "unpaired", error: { code: "unpaired", message: errorMessage("unpaired", record.name) } };
        }
        note(outcome.kind === "permanent" ? outcome.code : "unreachable", route);
        break;
      }
    }
    const permanent = worst && triedRoutes > 0 && permanentRoutes === triedRoutes && PERMANENT_REFUSALS.has(worst.code) ? worst.code : undefined;
    return { kind: "none", ...(worst ? { error: worst } : {}), ...(permanent ? { permanent } : {}) };
  }

  /**
   * The identity check of design §3.2. The target's credential is never sent to
   * an address before this passes. On a relay route the probe itself carries
   * this device's token for the relay member, in the same header the socket
   * upgrade uses: the member authenticates every caller, so without it the
   * check is refused before it reaches the target. That token goes only to
   * the connected member's own address, the machine that minted it; a relay
   * route naming any other address is not probed at all. A machine that is
   * not a member (a daemon older than the network) has no identity document;
   * it is left to the client's own environment id check.
   */
  private async verifyRoute(
    slot: Slot,
    route: Route,
  ): Promise<{ ok: true; latencyMs?: number } | { ok: false; code: MachineErrorCode }> {
    const { record } = slot;
    if (!record.member) return { ok: true };
    if (this.options.pinPolicy === "require" && !record.signingKey) return { ok: false, code: "unpinned" };
    let headers: Record<string, string> | undefined;
    if (route.kind === "relay") {
      const member = route.via ? this.slots.get(route.via) : undefined;
      const mintedHere =
        member?.record.member &&
        !member.refusal &&
        member.route &&
        member.route.kind !== "relay" &&
        (member.status === "online" || member.status === "needs-update") &&
        routeId(relayRoute(member.route.url, member.record.machineId, record.machineId)) === routeId(route);
      if (!mintedHere) return { ok: false, code: "unreachable" };
      let relayToken: string | null | undefined;
      try {
        relayToken = await this.options.credentials.get(route.via!);
      } catch {
        return { ok: false, code: "unreachable" };
      }
      headers = relayHeadersFor(relayToken || undefined);
      // No stored token for the member: unreachable without probing, as opening the route already is.
      if (!headers) return { ok: false, code: "unreachable" };
    }
    const nonce = this.transport.nonce();
    const started = this.clock.now();
    let answer: unknown;
    try {
      answer = await this.transport.probe(wellKnownUrl(route, nonce), {
        timeoutMs: probeTimeoutMs(route),
        ...(headers ? { headers } : {}),
      });
    } catch {
      return { ok: false, code: "unreachable" };
    }
    const latencyMs = this.clock.now() - started;
    const check = await checkWellKnown(answer as WellKnownAnswer, {
      nonce,
      host: routeHost(route),
      now: this.clock.now(),
      expected: { machineId: record.machineId, ...(record.signingKey ? { signingKey: record.signingKey } : {}) },
      verifyProof: this.options.verifyProof,
    });
    if (check.ok) {
      if (!record.signingKey) {
        record.signingKey = check.signingKey;
        this.persist();
      }
      return { ok: true, latencyMs };
    }
    if (check.fatal) {
      // Never retried silently: block this address until the user clears it.
      const id = routeId(route);
      if (!record.blockedRoutes?.includes(id)) {
        record.blockedRoutes = [...(record.blockedRoutes ?? []), id].slice(-MAX_ROUTES_PER_MACHINE);
        this.persist();
      }
      return { ok: false, code: "identity_mismatch" };
    }
    // Unproven identity (bad or malformed proof) blocks nothing and marks nothing removed:
    // the route is retried with the usual backoff and a later healthy answer connects.
    return { ok: false, code: check.reason === "stale" ? "clock" : "identity_unproven" };
  }

  private async open(
    slot: Slot,
    route: Route,
    token: string,
    latencyMs: number | undefined,
  ): Promise<{ kind: "open"; opened: Opened } | { kind: "revoked" | "failed" } | { kind: "permanent"; code: MachineErrorCode }> {
    let inner: MachineClient;
    // A relay route is authenticated twice: the target's token end to end, and the member's own
    // token for the relay itself (design §3.4).
    let relayToken: string | undefined;
    if (route.kind === "relay") {
      relayToken = (route.via ? await this.options.credentials.get(route.via) : undefined) || undefined;
      if (!relayToken) return { kind: "failed" };
    }
    const allowLanCleartext = this.allowsCleartext(slot.record, route);
    if (routeRefusal(route, { allowLanCleartext })) return { kind: "failed" };
    try {
      inner = this.transport.createClient({ record: slot.record, route, token, ...(relayToken ? { relayToken } : {}), allowLanCleartext });
    } catch {
      return { kind: "failed" };
    }
    const outcome = await new Promise<"open" | "revoked" | "failed" | "permanent">((resolve) => {
      let settled = false;
      let timer: unknown;
      const done = (value: "open" | "revoked" | "failed" | "permanent") => {
        if (settled) return;
        settled = true;
        this.clock.clearTimeout(timer);
        off();
        resolve(value);
      };
      const off = inner.onStatus((status) => {
        if (status === "open") done("open");
        else if (status === "failed" || status === "closed")
          done(inner.failure === "auth" ? "revoked" : refusalCodeOf(inner.failure) ? "permanent" : "failed");
      });
      timer = this.clock.setTimeout(() => done("failed"), this.options.connectTimeoutMs ?? 15_000);
      inner.connect();
      if (inner.status === "open") done("open");
    });
    if (outcome !== "open") {
      inner.close("Route did not open");
      if (outcome === "permanent") return { kind: "permanent", code: refusalCodeOf(inner.failure) ?? "channel_refused" };
      return { kind: outcome };
    }
    return { kind: "open", opened: { inner, route, ...(latencyMs !== undefined ? { latencyMs } : {}) } };
  }

  /** Make `opened` the machine's connection. The one it replaces is closed after subscriptions have moved. */
  private adopt(slot: Slot, opened: Opened) {
    const previous = slot.inner;
    const previousOwned = slot.owned;
    const wasLive = LIVE.has(slot.status) && slot.droppedAt === undefined;
    // A connection the app owns may not be open yet: it is listed offline until it opens.
    const live = opened.owned !== false || opened.inner.status === "open";
    slot.offInner?.();
    this.clock.clearTimeout(slot.graceTimer);
    this.clearPhase(slot);
    this.cancelRetry(slot);
    this.clearRefusal(slot);
    slot.inner = opened.inner;
    slot.route = opened.route;
    slot.latencyMs = opened.latencyMs ?? slot.latencyMs;
    slot.error = undefined;
    // Opening alone does not clear the failure count: `goOffline` clears it only once this
    // connection has stayed live for STABLE_LIVE_MS, so a flapping machine keeps backing off.
    // A route swap while live keeps the original stamp; it is the same stable stretch.
    if (live && !wasLive) slot.liveSince = this.monotonic();
    if (!live) slot.liveSince = undefined;
    slot.lastSeenAt = this.clock.now();
    slot.owned = opened.owned !== false;
    slot.status = live ? this.liveStatus(slot) : "offline";
    slot.offInner = opened.inner.onStatus((status) => this.onInnerStatus(slot, opened.inner, status));
    slot.proxy.attach(opened.inner);
    slot.proxy.signInHandedOff();
    if (previous && previous !== opened.inner && previousOwned) previous.close("Moved to another route");
    this.touch(slot, "status");
    // What the cache holds for this machine is replaced with a fresh read.
    if (!wasLive && live && slot.autoRefresh) this.refreshQuietly(slot.record.machineId);
    if (!wasLive && (slot.record.member || slot.inner.info?.features?.includes(NETWORK_FEATURES.network))) this.scheduleSync();
  }

  private liveStatus(slot: Slot): MachineConnectionStatus {
    if (slot.route?.kind === "relay") return "relaying";
    const features = slot.inner?.info?.features;
    return features?.includes(NETWORK_FEATURES.network) ? "online" : "needs-update";
  }

  private onInnerStatus(slot: Slot, inner: MachineClient, status: string) {
    if (slot.inner !== inner || this.disposed) return;
    if (status === "open") {
      this.clock.clearTimeout(slot.graceTimer);
      // A reopen after a drop starts a new stable stretch; a first open stamps it too.
      if (slot.droppedAt !== undefined || slot.liveSince === undefined) slot.liveSince = this.monotonic();
      this.clearPhase(slot);
      slot.lastSeenAt = this.clock.now();
      slot.error = undefined;
      slot.status = this.liveStatus(slot);
      this.touch(slot, "status");
      if (slot.autoRefresh) this.refreshQuietly(slot.record.machineId);
      if (slot.record.member || inner.info?.features?.includes(NETWORK_FEATURES.network)) this.scheduleSync();
    } else if (status === "reconnecting" || status === "connecting") {
      if (LIVE.has(slot.status) && slot.droppedAt === undefined) {
        // The socket dropped: settling first (nothing shown, last lists stay), then one quiet
        // "Reconnecting…" line, then offline only when the window runs out. Calls still fail at
        // once (the proxy rejects them while the socket is down); only the reported status waits.
        // The drop is stamped once, so repeated reports cannot stretch the grace.
        slot.lastSeenAt = this.clock.now();
        slot.droppedAt = this.monotonic();
        this.armPhaseTimer(slot);
        this.touch(slot, "status");
      }
      this.clock.clearTimeout(slot.graceTimer);
      if (slot.external) return;
      // The client keeps trying its own route; after the grace period try the others.
      slot.graceTimer = this.clock.setTimeout(() => {
        if (slot.inner === inner && slot.status !== "paused") void this.failover(slot);
      }, this.options.reconnectGraceMs ?? 8_000);
    } else if (status === "failed" || status === "closed") {
      // It cannot return on its own (revoked, a refused version, closed by the app): the offline
      // problem shows at once, with no grace.
      this.clearPhase(slot);
      slot.final = true;
      const refusal = refusalCodeOf(inner.failure);
      if (refusal) {
        slot.error = { code: refusal, message: errorMessage(refusal, slot.record.name) };
        this.pauseRefusal(slot, refusal);
      }
      slot.lastSeenAt = this.clock.now();
      if (LIVE.has(slot.status) || slot.status === "reconnecting") {
        slot.status = "offline";
      }
      this.touch(slot, "status");
      if (refusal && !slot.external) this.goOffline(slot, "offline", slot.error);
      else if (!slot.external) void this.failover(slot);
    }
  }

  private async failover(slot: Slot): Promise<void> {
    if (slot.attempt) return;
    await this.connectSlot(slot);
  }

  /** The machine cannot be reached: keep its lists as the cache, close what was open, retry with backoff. */
  private goOffline(slot: Slot, status: "offline" | "unpaired" | "paused", error?: MachineError) {
    if (status === "paused") slot.gen++;
    this.clock.clearTimeout(slot.graceTimer);
    this.cancelRetry(slot);
    // A failed attempt inside the reconnect window does not end the grace early: the phase keeps
    // reading settling/reconnecting until the window runs out. Paused and unpaired are final.
    const phase = this.phaseOf(slot);
    // Only a connection that stayed live long enough clears the failure count. The stretch
    // ends at the drop, not after the grace and failover that followed it.
    if (slot.liveSince !== undefined && (slot.droppedAt ?? this.monotonic()) - slot.liveSince >= STABLE_LIVE_MS) slot.failures = 0;
    slot.liveSince = undefined;
    const inWindow = status === "offline" && (phase === "settling" || phase === "reconnecting");
    if (!inWindow) this.clearPhase(slot);
    const inner = slot.inner;
    if (inner) slot.lastSeenAt ??= this.clock.now();
    slot.offInner?.();
    slot.offInner = undefined;
    slot.inner = undefined;
    slot.route = undefined;
    slot.proxy.attach(undefined);
    slot.proxy.signInAttempt(false, error?.message);
    if (slot.owned) inner?.close("Machine unreachable");
    slot.status = slot.record.paused ? "paused" : inWindow && phase === "reconnecting" ? "reconnecting" : inWindow ? slot.status : status;
    if (inWindow && !LIVE.has(slot.status) && slot.status !== "reconnecting") slot.status = "offline";
    slot.error = slot.record.paused ? undefined : error;
    if (inWindow) this.armPhaseTimer(slot);
    if (status === "offline" && !inWindow) void this.readOfflineLists(slot);
    this.touch(slot, "status");
    if (slot.record.paused || slot.deauthorized || slot.refusal || slot.external || this.disposed) return;
    let delay = FAILURE_DELAYS_MS[Math.min(slot.failures++, FAILURE_DELAYS_MS.length - 1)]!;
    // The daemon the user is at reaches it: keep trying more often than for a machine nobody sees.
    if (slot.daemonSaw === "online") delay = Math.min(delay, ONLINE_RETRY_MAX_MS);
    this.retryIn(slot, delay);
  }

  /**
   * Pause every background entry point for this machine after a permanent
   * refusal. `seq` is the pause generation the failing work started in: a
   * late failure from before a resume carries an older one and must not
   * re-pause a recovered machine.
   */
  private pauseRefusal(slot: Slot, code: MachineErrorCode, seq?: number) {
    if (seq !== undefined && seq !== (slot.refusalSeq ?? 0)) return;
    slot.refusalSeq = (slot.refusalSeq ?? 0) + 1;
    slot.refusal = { code };
    this.cancelRetry(slot);
    this.clock.clearTimeout(slot.refusalTimer);
    slot.refusalTimer = this.clock.setTimeout(() => {
      slot.refusalTimer = undefined;
      if (this.disposed || this.slots.get(slot.record.machineId) !== slot || !slot.refusal) return;
      // The bounded fallback: one background attempt, then it pauses again if
      // the refusal is still permanent. A live machine re-reads its lists; an
      // app-owned connection is left to the app, which adopts a new link.
      this.clearRefusal(slot);
      if (slot.record.paused || slot.deauthorized) return;
      if (LIVE.has(slot.status) && slot.inner?.status === "open") this.refreshQuietly(slot.record.machineId);
      else if (!slot.external) void this.connectSlot(slot);
    }, PERMANENT_REFUSAL_FALLBACK_MS);
  }

  /** A resume condition fired: background work may try this machine again. */
  private clearRefusal(slot: Slot) {
    if (!slot.refusal && slot.refusalTimer === undefined) return;
    slot.refusal = undefined;
    slot.refusalSeq = (slot.refusalSeq ?? 0) + 1;
    this.clock.clearTimeout(slot.refusalTimer);
    slot.refusalTimer = undefined;
  }

  private cancelRetry(slot: Slot) {
    this.clock.clearTimeout(slot.retryTimer);
    slot.retryTimer = undefined;
    slot.retryAt = undefined;
  }

  private retryIn(slot: Slot, delay: number) {
    this.cancelRetry(slot);
    slot.retryAt = this.clock.now() + delay;
    slot.retryTimer = this.clock.setTimeout(() => {
      slot.retryAt = undefined;
      void this.connectSlot(slot);
    }, delay);
  }

  // ---- routes: better ones, learned ones ----

  private scheduleProbe() {
    this.clock.clearTimeout(this.probeTimer);
    if (this.disposed) return;
    this.probeTimer = this.clock.setTimeout(async () => {
      try {
        await Promise.all(
          [...this.slots.values()].map((slot) => (LIVE.has(slot.status) ? this.probeBetter(slot) : undefined)),
        );
      } finally {
        this.scheduleProbe();
      }
    }, this.options.probeIntervalMs ?? 300_000);
  }

  /** Probe the routes ranked ahead of the one in use and move to the first that verifies, keeping subscriptions. */
  private async probeBetter(slot: Slot): Promise<void> {
    if (slot.external || slot.attempt || slot.probing || slot.record.paused || slot.deauthorized || slot.refusal || !slot.route || !slot.inner || !LIVE.has(slot.status)) return;
    slot.probing = true;
    const gen = slot.gen;
    const current = slot.inner;
    try {
      const result = await this.findRoute(slot, gen, { before: routeId(slot.route) });
      if (result.kind !== "open") {
        // A probe can be the first to learn access was withdrawn: the better
        // route refuses the saved token and a member confirms the revocation.
        // That answer is final for the working route too. Keeping it would
        // leave the machine online and knock again on every probe tick.
        if (result.kind === "revoked" && gen === slot.gen && slot.inner === current && !this.disposed && this.slots.get(slot.record.machineId) === slot) {
          slot.deauthorized = true;
          slot.proxy.signInAttempt(false, result.error?.message);
          this.goOffline(slot, "unpaired", result.error);
        }
        return;
      }
      if (gen !== slot.gen || slot.inner !== current) {
        result.opened.inner.close("Superseded");
        return;
      }
      this.adopt(slot, result.opened);
    } catch {
      // The route in use keeps working.
    } finally {
      slot.probing = false;
    }
  }

  private learn(slot: Slot, routes: readonly Route[] | undefined) {
    if (!routes) return;
    const usable = routes.filter((route) => !!route && typeof route.url === "string" && (route.kind !== "relay" || !!route.via));
    const kept = orderRoutes(usable).slice(0, MAX_ROUTES_PER_MACHINE);
    const same = JSON.stringify(slot.record.learned ?? []) === JSON.stringify(kept);
    slot.record.learned = kept;
    if (!same) {
      this.persist();
      this.touch(slot, "routes");
    }
  }

  // ---- the network: members, tokens ----

  /**
   * A live saved computer that speaks the network protocol though it is not (yet) known as a member: what the set asks
   * when the machine the user is at is down, so one dead computer does not hide the whole network.
   */
  private networkSpeaker(): Slot | undefined {
    return [...this.slots.values()]
      // A connection the app owns is the machine the user is at (asked first, above), never a fallback.
      .filter((slot) => slot.inner && !slot.external && !slot.record.paused && !slot.refusal && LIVE.has(slot.status) && slot.inner.info?.features?.includes(NETWORK_FEATURES.network))
      .sort((a, b) => (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity))[0];
  }

  /** The connected member to ask: the local machine, else the nearest. */
  private bestMember(except?: Slot): Slot | undefined {
    return [...this.slots.values()]
      .filter(
        (slot) =>
          slot !== except &&
          slot.inner &&
          !slot.refusal &&
          slot.record.member &&
          (slot.status === "online" || slot.status === "relaying") &&
          slot.inner.info?.features?.includes(NETWORK_FEATURES.network) !== false,
      )
      .sort((a, b) => {
        const local = Number(b.record.machineId === this.localId) - Number(a.record.machineId === this.localId);
        return local || (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity);
      })[0];
  }

  /**
   * This device's token for a machine: the saved one, else one minted through a member (§3.4), at most as often as
   * `MINT_MIN_INTERVAL_MS` and its backoff allow (`MINT_LATER` otherwise).
   */
  private async token(
    slot: Slot,
    gen?: number,
  ): Promise<string | undefined | typeof MINT_LATER | typeof REVOKED | typeof NO_MEMBER> {
    const saved = await this.options.credentials.get(slot.record.machineId);
    if (saved) return saved;
    const member = this.bestMember(slot);
    if (!member?.inner) return NO_MEMBER;
    const now = this.clock.now();
    const wait = slot.mintWaitMs ?? MINT_MIN_INTERVAL_MS;
    if (slot.mintedAt !== undefined && now - slot.mintedAt < wait) return MINT_LATER;
    // Mints that follow each other within twice the wait are churn: wait longer next time. Otherwise start over.
    slot.mintWaitMs =
      slot.mintedAt !== undefined && now - slot.mintedAt < wait * 2 ? Math.min(wait * 2, MINT_MAX_INTERVAL_MS) : MINT_MIN_INTERVAL_MS;
    slot.mintedAt = now;
    try {
      const grant = (await member.inner.call("network.client_grant", {
        machine_id: slot.record.machineId,
        device_id: this.options.deviceId,
      })) as NetworkClientGrantResult;
      if (!grant?.token) return undefined;
      // A late reply must not overwrite a newer grant saved while the mint was in flight
      // (a reauthorization), nor revive a slot a newer attempt has superseded.
      const savedNow = await this.options.credentials.get(slot.record.machineId);
      if (savedNow && savedNow !== grant.token) return savedNow;
      if (gen !== undefined && gen !== slot.gen) return grant.token;
      await this.options.credentials.set(slot.record.machineId, grant.token);
      if (grant.signing_key && !slot.record.signingKey) slot.record.signingKey = grant.signing_key;
      this.learn(slot, grant.routes);
      this.persist();
      return grant.token;
    } catch (error) {
      // A refusal that lands after a reauthorization saved a newer token
      // describes the older trust state: the newer grant wins, so a stale
      // revocation answer cannot mark the machine deauthorized. There was
      // no saved token when this mint started, so any saved now is newer.
      let savedNow: string | undefined;
      try {
        savedNow = (await this.options.credentials.get(slot.record.machineId)) || undefined;
      } catch { /* The refusal below stands. */ }
      if (savedNow) return savedNow;
      return isConfirmedRevocation(error) ? REVOKED : undefined;
    }
  }

  private scheduleSync(from?: Slot, params?: unknown) {
    if (this.disposed) return;
    // `network.changed` carries the whole status: the sync uses it instead of asking again when it asks that member.
    if (from && isNetworkStatus(params)) this.pushed = { slot: from, status: params };
    if (this.syncing) { this.syncAgain = true; return; }
    this.clock.clearTimeout(this.syncTimer);
    this.syncTimer = this.clock.setTimeout(() => void this.syncMembers(), 300);
  }

  /**
   * Ask a member for the network and make the machine list match: new members
   * are added, ones removed anywhere are forgotten here, names, pauses and
   * routes follow. Machines that are not members (older daemons saved by the
   * user) are never touched.
   */
  async syncMembers(): Promise<void> {
    if (this.syncing) { this.syncAgain = true; return this.syncing; }
    const run = (async () => {
      do {
        this.syncAgain = false;
        await this.syncMembersOnce();
      } while (this.syncAgain && !this.disposed);
    })();
    this.syncing = run.finally(() => {
      this.syncing = undefined;
    });
    return this.syncing;
  }

  private async syncMembersOnce(): Promise<void> {
    // The authenticated primary may have enabled networking since it opened. Ask it even when
    // every saved record says member:false; only its answer can promote those records.
    const local = this.localId ? this.slots.get(this.localId) : undefined;
    const source = local?.inner && !local.refusal && LIVE.has(local.status) && local.inner.info?.features?.includes(NETWORK_FEATURES.network)
      ? local : this.bestMember() ?? this.networkSpeaker();
    if (!source?.inner) return;
    // Only the machine the user is at, or one already known to be in the network, may forget machines. A saved
    // computer asked because the local one is down may belong to another network: it adds and updates, never removes.
    const authoritative = source === local || source.record.member;
    const inner = source.inner;
    const gen = source.gen;
    const localId = this.localId;
    const current = () => !this.disposed && this.localId === localId && this.slots.get(source.record.machineId) === source && source.inner === inner && source.gen === gen && LIVE.has(source.status);
    let members: MachineCard[];
    const pushed = this.pushed;
    this.pushed = undefined;
    try {
      const status = pushed?.slot === source ? pushed.status : await inner.call("network.status", {});
      if (!current() || this.syncAgain || status.self_machine.machine_id !== source.record.machineId) return;
      // Turning the switch off keeps the saved network, routes and credentials. It must not
      // become an authoritative empty member list (or mint grants through this connection).
      if (!status.enabled || status.removed || !status.members.some((card) => card.machine_id === source.record.machineId)) {
        if (source.record.member) {
          source.record.member = false;
          this.persist();
          this.touch(source, "records");
        }
        return;
      }
      members = status.members;
    } catch {
      return;
    }
    const ids = new Set(members.map((card) => card.machine_id));
    const fresh: Slot[] = [];
    for (const card of members) {
      let slot = this.slots.get(card.machine_id);
      // A saved profile can still carry a stand-in id while its authenticated socket has
      // already answered with the real id. Move it before creating a duplicate network row.
      if (!slot) {
        const saved = [...this.slots.values()].find((other) => !other.record.member &&
          (other.inner?.info?.machine_id || other.inner?.info?.environment_id) === card.machine_id);
        if (saved) {
          try { await this.rekeyMachine(saved.record.machineId, card.machine_id); } catch { /* the hub may have re-keyed it first */ }
          if (!current() || this.syncAgain) return;
          slot = this.slots.get(card.machine_id);
        }
      }
      if (!slot) {
        if (this.slots.size >= (this.options.maxMachines ?? 32)) continue;
        slot = this.createSlot({
          machineId: card.machine_id,
          name: card.name,
          os: card.os,
          routes: [],
          member: true,
          paused: card.status === "paused",
          ...(card.signing_key ? { signingKey: card.signing_key } : {}),
          ...(card.ts_name ? { tsName: card.ts_name } : {}),
          ...(card.often_offline ? { oftenOffline: true } : {}),
          ...(card.time_zone ? { timeZone: card.time_zone } : {}),
        });
        fresh.push(slot);
      } else {
        const record = slot.record;
        const paused = card.status === "paused";
        const tsName = card.ts_name ?? undefined;
        const oftenOffline = card.often_offline ? true : undefined;
        const timeZone = card.time_zone ?? undefined;
        const changed = record.name !== card.name || record.os !== card.os || !record.member || !!record.paused !== paused || record.tsName !== tsName || record.oftenOffline !== oftenOffline || record.timeZone !== timeZone;
        if (oftenOffline) record.oftenOffline = true;
        else delete record.oftenOffline;
        if (timeZone) record.timeZone = timeZone;
        else delete record.timeZone;
        record.name = card.name;
        if (tsName) record.tsName = tsName;
        else delete record.tsName;
        record.os = card.os;
        record.member = true;
        if (card.signing_key && !record.signingKey) record.signingKey = card.signing_key;
        if (!!record.paused !== paused) {
          record.paused = paused;
          if (paused) this.goOffline(slot, "paused");
          else {
            // The machine was switched back on: a new link state, so a
            // permanent-refusal pause from before it does not hold it down.
            this.clearRefusal(slot);
            fresh.push(slot);
          }
        }
        if (changed) this.touch(slot, "records");
      }
    }
    for (const slot of authoritative ? [...this.slots.values()] : [])
      if (slot.record.member && !ids.has(slot.record.machineId)) {
        await this.removeMachine(slot.record.machineId);
        if (!current() || this.syncAgain) return;
      }
    for (const slot of this.slots.values()) {
      // No background route refresh for a paused machine or one whose access was confirmed
      // revoked: its addresses are learned again only after a manual reconnect or re-enable.
      if (!slot.record.member || slot === source || slot.record.paused || slot.deauthorized || slot.refusal) continue;
      try {
        const result = await inner.call("network.routes", { machine_id: slot.record.machineId });
        if (!current() || this.syncAgain) return;
        this.learn(slot, result.routes);
      } catch {
        // Routes are refreshed on the next sync.
      }
    }
    // The machine the user is at saw these members come back (offline at the last sync, online now): one that is
    // offline here (waiting out its backoff, or with routes learned while it was away) is dialed now, so it comes back
    // without an app restart. A member the daemon has reported online all along and this device cannot reach (a phone
    // off the tailnet) keeps its backoff; only an attempt of its that is stuck is replaced (`connectSlot`). Not
    // awaited: a dial that hangs must not hold up the next sync.
    const redial: Slot[] = [];
    for (const card of members) {
      const slot = this.slots.get(card.machine_id);
      if (!slot) continue;
      const cameBack = card.status === "online" && slot.daemonSaw !== undefined && slot.daemonSaw !== "online";
      slot.daemonSaw = card.status;
      // Reported online while this device has it offline and waiting longer than the online cap (it failed before the
      // daemon's first answer, at launch say): its next attempt moves up to the cap. Never sooner, so a member this
      // device cannot reach is not searched every sync.
      if (card.status === "online" && slot !== source && wantsDial(slot) && !slot.attempt && slot.retryAt !== undefined &&
        slot.retryAt - this.clock.now() > ONLINE_RETRY_MAX_MS) this.retryIn(slot, ONLINE_RETRY_MAX_MS);
      const stuck = card.status === "online" && slot.attempt !== undefined && this.clock.now() - (slot.attemptAt ?? 0) >= ATTEMPT_STALE_MS;
      if (!(cameBack || stuck) || slot === source || !wantsDial(slot) || fresh.includes(slot)) continue;
      // At most every REDIAL_MS, however often it flaps.
      if (cameBack && slot.redialAt !== undefined && this.clock.now() - slot.redialAt < REDIAL_MS) continue;
      if (cameBack) {
        slot.redialAt = this.clock.now();
        slot.failures = 0;
        this.cancelRetry(slot);
      }
      redial.push(slot);
    }
    this.persist();
    this.touch(undefined, "records");
    for (const slot of redial) void this.connectSlot(slot);
    await mapLimit(fresh, 4, (slot) => this.connectSlot(slot));
  }
}

/** A machine the set dials itself that is not connected. One with an attempt under way joins it (`connectSlot`). */
function wantsDial(slot: Slot): boolean {
  return !slot.external && !slot.record.paused && !slot.deauthorized && !slot.refusal && !LIVE.has(slot.status) && slot.status !== "unpaired";
}

/** A `network.changed` payload that is a whole `NetworkStatus` (older daemons send `{}`). */
export function isNetworkStatus(value: unknown): value is NetworkStatus {
  const status = value as Partial<NetworkStatus> | null | undefined;
  return !!status && typeof status === "object" && typeof status.enabled === "boolean" && Array.isArray(status.members) &&
    typeof status.self_machine?.machine_id === "string";
}

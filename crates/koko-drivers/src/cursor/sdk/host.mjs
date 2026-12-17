// The official Cursor SDK runs in this process, never in the Koko daemon.
// Keep the SDK package on disk: its lazy chunks and platform helpers cannot be
// folded into our Rust binary. Rust embeds this small host, not the SDK.
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { format } from "node:util";

export const SDK_VERSION = "1.4.2";
export const SETTING_SOURCES = ["project", "user", "team", "mdm", "plugins"];
const runtimeSecrets = [process.env.CURSOR_API_KEY];
const processStarted = performance.now();
function timing(phase, started, extra = {}) {
  process.stderr.write(`cursor_timing ${JSON.stringify({phase, ms: Math.round((performance.now() - started) * 100) / 100, ...extra})}\n`);
}

/**
 * Known harmless unhandled rejections emitted by `@cursor/sdk` from fire-and-forget
 * internal promises. Only these are swallowed; anything else must crash the host so
 * the Rust supervisor restarts it.
 */
export function ignorableSdkRejection(reason) {
  if (!(reason instanceof Error)) return null;
  if (reason.name === "WriteIterableClosedError") {
    return "Cursor SDK wrote to a closed stream. Keeping the host running.";
  }
  if (
    reason.name === "ConnectError" &&
    reason.cause instanceof Error &&
    reason.cause.code === "ERR_STREAM_WRITE_AFTER_END"
  ) {
    return "Cursor SDK wrote after its request stream ended. Keeping the host running.";
  }
  if (
    reason.name === "AbortError" &&
    (reason.cursorStallCut === true ||
      (typeof reason.stack === "string" && /^\s+at (?:\S+\.)?(?:onStall|reportStall|onStallDetected)\b/m.test(reason.stack)))
  ) {
    return "Cursor SDK aborted a stalled request. Keeping the host running.";
  }
  return null;
}

export function handleUnhandledRejection(reason, { log = (...args) => process.stderr.write(`${format(...args)}\n`), exit = process.exit } = {}) {
  const ignored = ignorableSdkRejection(reason);
  if (ignored) {
    log(ignored);
    return;
  }
  log(reason);
  exit(1);
}

/** Proxies without HTTP/2 need this Cursor CLI setting, which the SDK never reads itself. */
export async function readCliUseHttp1ForAgent({ env = process.env, home = homedir(), warn = () => {} } = {}) {
  const configDir = env.CURSOR_CONFIG_DIR?.trim()
    ? env.CURSOR_CONFIG_DIR.trim()
    : env.XDG_CONFIG_HOME?.trim()
      ? join(env.XDG_CONFIG_HOME.trim(), "cursor")
      : join(home, ".cursor");
  const configPath = join(configDir, "cli-config.json");
  let raw;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    warn(`Cursor CLI config could not be read (${configPath}); using default agent transport.`);
    return false;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed?.network?.useHttp1ForAgent === true;
  } catch {
    warn(`Cursor CLI config could not be parsed (${configPath}); using default agent transport.`);
    return false;
  }
}

export async function configureAgentTransport(sdk, options) {
  if (await readCliUseHttp1ForAgent(options)) {
    sdk.Cursor?.configure?.({ local: { useHttp1ForAgent: true } });
    return true;
  }
  return false;
}

export function runtimePolicy(mode, platform = process.platform) {
  switch (mode) {
    case "auto":
      // The Windows SDK has no filesystem sandbox; keep Auto-review on and disable the sandbox there.
      return { sandboxOptions: { enabled: platform !== "win32" }, autoReview: true };
    case "full-access":
      return { sandboxOptions: { enabled: false }, autoReview: false };
    default:
      throw new Error("Cursor SDK has no interactive approvals. Choose Auto-review (auto) or Full access.");
  }
}

// Params travel in the model selector so the existing Koko model picker can
// offer native variants without dropping a Cursor-specific parameter.
const EFFORT_PARAMS = new Set(["effort", "reason_effort", "reasoning_effort", "reasoningEffort", "reasoning"]);
const selectorFor = (selection) => `cursor-model:${Buffer.from(JSON.stringify(selection)).toString("base64url")}`;

export function modelSelection(selector, effort) {
  if (!selector || selector === "auto" || selector === "default") {
    if (effort) throw new Error("Select a model with an effort control first.");
    return { id: "default" };
  }
  if (selector.startsWith("cursor-model:")) {
    const parsed = JSON.parse(Buffer.from(selector.slice(13), "base64url").toString("utf8"));
    if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.params) ||
        parsed.params.some((p) => typeof p.id !== "string" || typeof p.value !== "string")) {
      throw new Error("Invalid Cursor model variant. Refresh the model list and select it again.");
    }
    const legacyEffort = parsed.params.find((p) => EFFORT_PARAMS.has(p.id));
    const effortParam = parsed.effortParam ?? legacyEffort?.id;
    // Old catalogs copied this hidden, constant SDK default into every Opus
    // selector. It was never a user choice. Keep all explicit context/fast values.
    const params = parsed.params.filter((p) => !(p.id === "cyber" && p.value === "false") &&
      !parsed.defaultParams?.some((value) => value.id === p.id && value.value === p.value) &&
      (!effort || !EFFORT_PARAMS.has(p.id))).map((p) => ({ ...p }));
    if (effort) {
      if (!EFFORT_PARAMS.has(effortParam) || (parsed.effortValues && !parsed.effortValues.includes(effort))) {
        throw new Error("This Cursor model does not offer that effort. Refresh models and select an available effort.");
      }
      params.push({ id: effortParam, value: effort });
    }
    return { id: parsed.id, ...(params.length ? { params } : {}) };
  }
  if (effort) throw new Error("This Cursor model has no effort control.");
  return { id: selector };
}

const ON_VALUES = { true: "false", on: "off" };
const sentence = (text) => { const words = text.replaceAll("_", " ").trim(); return /^zdr$/i.test(words) ? "ZDR" : words.charAt(0).toUpperCase() + words.slice(1); };
function valueLabel(parameter, value, named) {
  // Cursor sends sizes as `300k`/`1m` or as plain numbers; show `300K`/`1M`.
  if (/context/i.test(parameter)) return value.replace(/000000$/, "M").replace(/000$/, "K").replace(/[km]$/, (unit) => unit.toUpperCase());
  if (value === "true" || value === "on") return "On";
  if (value === "false" || value === "off") return "Off";
  if (value === "xhigh") return "X-High";
  return named || sentence(value);
}

/**
 * One row per model. Parameters other than effort become structured traits
 * (`parameters`) and each combination that exists is a `variants` entry whose
 * id is the selector the session receives, so the picker never lists a row
 * per combination. The row's own id is the default combination's selector.
 */
export function modelCatalog(models) {
  const out = [{ id: "default", display_name: "Default", description: "Cursor’s default model", is_default: true, efforts: [] }];
  for (const model of models) {
    if (model.id === "default") continue;
    const base = model.displayName || model.id;
    const groups = new Map();
    for (const variant of model.variants ?? []) {
      if (!variant.params?.length) continue;
      const effort = variant.params.find((p) => EFFORT_PARAMS.has(p.id));
      const params = variant.params.filter((p) => !EFFORT_PARAMS.has(p.id));
      const key = JSON.stringify([...params].sort((a, b) => a.id.localeCompare(b.id))) + (effort?.id ?? "");
      let group = groups.get(key);
      if (!group) {
        group = { params, effortParam: effort?.id, efforts: [], isDefault: false, allMax: true };
        groups.set(key, group);
      }
      group.isDefault ||= !!variant.isDefault;
      group.allMax &&= !!variant.isMaxMode;
      if (effort && !group.efforts.includes(effort.value)) group.efforts.push(effort.value);
    }
    if (!groups.size) {
      const id = model.aliases?.length ? selectorFor({id:model.id,params:[],nativeParams:[],maxMode:false,aliases:model.aliases}) : model.id;
      out.push({ id, ...(id !== model.id ? {resolved_id:model.id} : {}), display_name: base, description: model.description, is_default: false, efforts: [], efforts_reported: true });
      continue;
    }
    const list = [...groups.values()];
    const initial = list.find((g) => g.isDefault) ?? list[0];

    // Parameter order and labels come from the SDK; values seen only in
    // variants are appended. A variant that omits a parameter is its off state.
    const declared = new Map((model.parameters ?? []).map((p) => [p.id, p]));
    const order = [];
    const seen = new Map();
    for (const group of list) for (const { id, value } of group.params) {
      if (!seen.has(id)) { seen.set(id, new Set()); order.push(id); }
      seen.get(id).add(value);
    }
    const missing = (id) => list.some((g) => !g.params.some((p) => p.id === id));
    const absent = (id) => {
      const values = [...seen.get(id)];
      return values.length && values.every((v) => v in ON_VALUES) ? ON_VALUES[values[0]] : "default";
    };
    const parameters = [];
    for (const id of order) {
      const def = declared.get(id);
      const values = [...seen.get(id)];
      if (missing(id)) values.push(absent(id));
      const known = (def?.values ?? []).map((v) => v.value).filter((v) => values.includes(v));
      const sorted = [...known, ...values.filter((v) => !known.includes(v))];
      if (sorted.length < 2) continue;
      const named = new Map((def?.values ?? []).map((v) => [v.value, v.displayName]));
      const initialValue = initial.params.find((p) => p.id === id)?.value ?? absent(id);
      parameters.push({
        id, label: def?.displayName || sentence(id), default: initialValue,
        values: sorted.map((value) => ({ value, label: value === "default" ? "Default" : valueLabel(id, value, named.get(value)) })),
      });
    }

    const variantFor = (group) => {
      const defaultEffort = group.efforts.includes("medium") ? "medium" : group.efforts[0];
      // Only traits different from the native default are explicit choices.
      // Constant hidden SDK parameters (e.g. cyber=false) have no picker control.
      const defaultParams = group.params.filter((p) => !parameters.some((parameter) => parameter.id === p.id) ||
        initial.params.find((value) => value.id === p.id)?.value === p.value);
      // Keep full params in the opaque ID so existing clients still recognize
      // saved selectors. defaultParams records what Koko inferred, not chose.
      const selection = { id: model.id, params: group.params, defaultParams, nativeParams: group.params, maxMode: group.allMax, ...(model.aliases?.length ? {aliases:model.aliases} : {}),
        ...(group.effortParam ? { effortParam: group.effortParam, effortValues: group.efforts, defaultEffort } : {}) };
      const values = {};
      for (const { id } of parameters) values[id] = group.params.find((p) => p.id === id)?.value ?? absent(id);
      return { id: selectorFor(selection), params: values, efforts: group.efforts, default_effort: defaultEffort };
    };
    const variants = list.map(variantFor);
    const first = variants[list.indexOf(initial)];
    out.push({
      id: first.id, display_name: base, resolved_id: model.id, description: model.description, is_default: false,
      efforts: first.efforts, efforts_reported: true, ...(first.default_effort ? { default_effort: first.default_effort } : {}),
      ...(parameters.length ? { parameters, variants } : {}),
    });
  }
  return out;
}

export function modelError(error, selection) {
  const message = error instanceof Error ? error.message : String(error);
  if (!/invalid parameters|model not found|unsupported.*(?:model|parameter)|invalid.*(?:model|parameter)/i.test(message)) return error;
  const settings = selection.params?.map(({ id, value }) => `${id}=${value}`).join(", ");
  return new Error(`Cursor rejected model "${selection.id}"${settings ? ` with ${settings}` : ""}: ${message}. ` +
    (settings ? "Change the named context, fast, or effort setting in the model picker and try again." : "Refresh models and select an available model."));
}

function isAbort(error) {
  const seen = new Set();
  while (error && typeof error === "object" && !seen.has(error)) {
    if (error.name === "AbortError") return true;
    seen.add(error);
    error = error.cause;
  }
  return false;
}

export function errorText(error, secrets = []) {
  let text = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) if (secret) text = text.split(secret).join("[redacted]");
  return text.slice(0, 4000);
}

// A workspace's executor (rules, skills, plugins, MCP, the sandbox) is the
// slowest part of a first turn: dozens of sequential requests to Cursor. The
// SDK caches it by workspace, account, settings and policy, so every agent in
// that workspace shares one. A lease outlives its last session by this long so
// the next conversation there starts warm.
export const WORKSPACE_LINGER_MS = 10 * 60_000;
// Bounded well under pool.rs's 60 s call deadline so a steer waiting on a long
// tool run returns "pending" promptly and reports its final outcome via `steer_settled`.
export const STEER_TIMEOUT_MS = 5_000;
// Bounds how long `run_completed` / `run_failed` waits for unsettled steers after
// `run.wait()` ends (the SDK's `steer` awaits `submitConversationAction` before its
// own ack timer, so a stalled RPC could otherwise hang forever). Stragglers are
// reverted to follow-ups once this budget expires.
export const STEER_SETTLE_TIMEOUT_MS = 20_000;
// Brief settle re-read on cancel because the SDK's cancelled branch resolves
// run.wait() without awaiting agent.checkpointPersistChain.
export const CHECKPOINT_SETTLE_MS = 50;

/** Koko's per-conversation MCP tools, run in this host as SDK custom tools.
 * Agent-level MCP servers are part of the executor cache key, so a scoped
 * capability there would give every conversation its own cold executor. */
export async function kokoTools(spec, { fetch = globalThis.fetch, remember = () => {} } = {}) {
  const authorization = spec.authorization;
  remember(authorization, authorization.replace(/^Bearer\s+/i, ""));
  const call = async (method, params) => {
    const response = await fetch(spec.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: authorization },
      body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),
    });
    const body = await response.json().catch(() => undefined);
    if (body?.error) throw new Error(body.error.message ?? "Koko tool request failed.");
    if (!response.ok || !body) throw new Error(`Koko tools are unavailable (HTTP ${response.status}). Send again to reconnect this conversation.`);
    return body.result;
  };
  const { tools } = await call("tools/list", {});
  return Object.fromEntries(tools.map((tool) => [tool.name, {
    ...(tool.description ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema ?? { type: "object" },
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
    async execute(args) {
      try { return toolResult(await call("tools/call", { name: tool.name, arguments: args ?? {} })); }
      catch (error) { return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] }; }
    },
  }]));
}

export function toolResult(result) {
  const content = (result?.content ?? []).map((block) =>
    block.type === "text" ? { type: "text", text: block.text } :
    block.type === "image" ? { type: "image", data: block.data, ...(block.mimeType ? { mimeType: block.mimeType } : {}) } :
    { type: "text", text: JSON.stringify(block) });
  return { content, ...(result?.isError ? { isError: true } : {}), ...(result?.structuredContent ? { structuredContent: result.structuredContent } : {}) };
}

async function readContextUsage(platform, agentId) {
  try {
    const checkpoint = await platform?.checkpointStore?.loadLatest?.(agentId);
    const details = checkpoint?.tokenDetails;
    if (!details || typeof details !== "object") return undefined;
    const usedTokens = Number(details.usedTokens);
    const maxTokens = Number(details.maxTokens);
    // An unset protobuf message reads as zeros.
    if (!Number.isFinite(usedTokens) || !Number.isFinite(maxTokens) || usedTokens < 0 || maxTokens <= 0) {
      return undefined;
    }
    return { usedTokens: Math.trunc(usedTokens), maxTokens: Math.trunc(maxTokens) };
  } catch {
    return undefined;
  }
}

async function readAgentCheckpoint(platform, agentId) {
  if (typeof platform?.store?.getAgent !== "function") return { available: false };
  try {
    const record = await platform.store.getAgent(agentId);
    return { available: true, blobId: record?.latestCheckpointRef?.blobId ?? null };
  } catch {
    return { available: true, failed: true };
  }
}

async function checkRunCheckpointed(platform, agentId, runId, beforeAgent) {
  let observed = false;
  let failed = Boolean(beforeAgent?.failed);
  if (typeof platform?.store?.getRun === "function") {
    observed = true;
    try {
      const run = await platform.store.getRun(agentId, runId);
      const checkpoint = run?.latestCheckpointRef?.blobId;
      if (checkpoint && checkpoint !== run?.startCheckpointRef?.blobId) return true;
    } catch {
      failed = true;
    }
  }
  if (beforeAgent?.available && !beforeAgent.failed && typeof platform?.store?.getAgent === "function") {
    observed = true;
    try {
      const record = await platform.store.getAgent(agentId);
      const latest = record?.latestCheckpointRef?.blobId ?? null;
      if (latest && latest !== beforeAgent.blobId) return true;
    } catch {
      failed = true;
    }
  }
  if (failed || !observed) return "unknown";
  return false;
}

async function readRunCheckpointed(platform, turnAgent, agentId, runId, beforeAgent, settleMs = CHECKPOINT_SETTLE_MS) {
  // In @cursor/sdk 1.4.2, the cancelled path in sendImpl still does not await
  // agent.checkpointPersistChain before run.wait() settles.
  const chain = turnAgent?.checkpointPersistChain;
  if (chain && typeof chain.then === "function") {
    let timer;
    try {
      await Promise.race([
        Promise.resolve(chain).catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(settleMs * 4, 200));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const state = await checkRunCheckpointed(platform, agentId, runId, beforeAgent);
  if (state === true) return true;
  const hasStore =
    typeof platform?.store?.getRun === "function" ||
    (beforeAgent?.available && !beforeAgent.failed && typeof platform?.store?.getAgent === "function");
  if (settleMs > 0 && hasStore) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, settleMs);
    });
    return checkRunCheckpointed(platform, agentId, runId, beforeAgent);
  }
  return state;
}

/** One agent per logical session. emit is ordered and applies stdout backpressure. */
export function createHost(sdk, emit, { apiKey, store, secrets = [], shared = {}, sessionId, ensureCatalog, fetch, platform: hostPlatform = process.platform, steerTimeoutMs = STEER_TIMEOUT_MS, steerSettleTimeoutMs = STEER_SETTLE_TIMEOUT_MS, checkpointSettleMs = CHECKPOINT_SETTLE_MS } = {}) {
  let agent;
  let activePlatform;
  let options;
  let modelSelector;
  let selectedEffort;
  let tools;
  let active;
  let opening = false;
  let opened = Promise.resolve();
  let closing = false;
  let recoverAbandonedRun = false;
  let warnedWindowsSandbox = false;
  let lease;
  const localReadOptions = (cwd) => ({ runtime: "local", cwd, ...(store ? { store } : {}) });
  secrets = [...new Set([...secrets, apiKey])];
  const remember = (...values) => { for (const value of values) if (value && !secrets.includes(value)) secrets.push(value); };
  const trace = (phase, started, extra) => timing(phase, started, {...(sessionId ? {session:sessionId} : {}), ...extra});
  const safeError = (error) => errorText(error, secrets);

  let currentPlatform;
  function releasePlatform() {
    if (!currentPlatform) return;
    const {cwd,entry} = currentPlatform;
    if (--entry.refs === 0 && shared.platforms.get(cwd) === entry) shared.platforms.delete(cwd);
    currentPlatform = undefined;
  }
  function platformFor(cwd) {
    if (currentPlatform?.cwd === cwd) return currentPlatform.entry.loading;
    releasePlatform();
    shared.platforms ??= new Map();
    let entry = shared.platforms.get(cwd);
    if (!entry) {
      entry = {refs:0,loading:sdk.createAgentPlatform({workspaceRef:cwd, ...(store ? {localStore:store} : {})})};
      shared.platforms.set(cwd, entry);
      entry.loading.catch(()=>{ if (shared.platforms.get(cwd) === entry) shared.platforms.delete(cwd); });
    }
    entry.refs++;
    currentPlatform = {cwd,entry};
    return entry.loading;
  }

  // Shared, reference-counted workspace executors. The key mirrors the SDK's
  // own cache key for what varies here; everything else is per account.
  function acquireWarm(platform, local) {
    shared.warm ??= new Map();
    const key = JSON.stringify([local.cwd, local.sandboxOptions, local.autoReview]);
    let entry = shared.warm.get(key);
    if (!entry) {
      const started = performance.now();
      entry = { refs: 0, timer: undefined };
      entry.ready = platform.prewarmLocalWorkspace({ apiKey, local }).then(
        (release) => { trace("prewarm", started); return release; },
        (error) => { trace("prewarm_failed", started, {error: safeError(error)}); if (shared.warm.get(key) === entry) shared.warm.delete(key); });
      entry.release = async () => { if (shared.warm.get(key) === entry) shared.warm.delete(key); await (await entry.ready)?.(); };
      shared.warm.set(key, entry);
    } else trace("prewarm_shared", performance.now());
    clearTimeout(entry.timer);
    entry.refs++;
    let held = true;
    return {
      ready: entry.ready.then(() => {}),
      release() {
        if (!held) return;
        held = false;
        if (--entry.refs > 0) return;
        entry.timer = setTimeout(() => { if (!entry.refs) void entry.release().catch(() => {}); }, shared.lingerMs ?? WORKSPACE_LINGER_MS);
        entry.timer.unref?.();
      },
    };
  }

  async function primeSandbox(cwd) {
    // Cursor caches sandbox availability per process. T3 primes the sandbox
    // before the first Full access run so a later restricted run still works.
    shared.sandboxPrimed ??= (async () => {
      const platform = await platformFor(cwd);
      const release = await platform.prewarmLocalWorkspace({ apiKey, local: { cwd, settingSources: [], sandboxOptions: { enabled: true } } });
      await release();
    })().catch(() => undefined);
    await shared.sandboxPrimed;
  }

  function idle() {
    if (closing) throw new Error("Cursor session is closing.");
    if (active || opening) throw new Error("Cursor is busy. Stop the turn before changing its settings.");
  }

  async function open(request) {
    idle();
    opening = true;
    const openingDone = Promise.withResolvers();
    opened = openingDone.promise;
    let next;
    try {
      const local = { cwd: request.cwd, settingSources: SETTING_SOURCES, ...runtimePolicy(request.mode, hostPlatform), enableAgentRetries: true, ...(store ? { store } : {}) };
      const platform = await platformFor(request.cwd);
      if (!local.sandboxOptions.enabled && hostPlatform !== "win32") await primeSandbox(request.cwd);
      // Start the workspace scan before anything else: it needs neither the
      // model catalog nor the agent, so their requests overlap it.
      next = acquireWarm(platform, local);
      const toolsStarted = performance.now();
      const loadingTools = request.nativeTools && (request.nativeTools === tools?.spec ? Promise.resolve(tools)
        : kokoTools(request.nativeTools, { remember, ...(fetch ? { fetch } : {}) }).then((value) => { trace("tools", toolsStarted); return { spec: request.nativeTools, value }; }));
      const checkStarted = performance.now();
      await ensureCatalog?.(request);
      const requested = modelSelection(request.model, request.effort);
      let selected;
      try { selected = await platform.resolveLocalModelSelection(requested, apiKey); }
      catch (error) { throw modelError(error, requested); }
      trace("model_check", checkStarted);
      const nextTools = await loadingTools;
      const nextOptions = { apiKey, model: selected, mode: "agent", local: { ...local, ...(nextTools ? { customTools: nextTools.value } : {}) } };
      const previous = agent;
      const id = request.agentId ?? previous?.agentId;
      const createStarted = performance.now();
      try { agent = id ? await platform.resumeAgent(id, nextOptions) : await platform.createAgent(nextOptions); }
      catch (error) { throw modelError(error, nextOptions.model); }
      finally { trace("agent_creation", createStarted, {resume: !!id}); }
      options = nextOptions;
      activePlatform = platform;
      tools = nextTools;
      modelSelector = request.model;
      selectedEffort = request.effort;
      previous?.close();
      [lease, next] = [next, lease];
      recoverAbandonedRun = !!id;
      if (closing) throw new Error("Cursor session is closing.");
      if (hostPlatform === "win32" && request.mode === "auto" && !local.sandboxOptions.enabled && !warnedWindowsSandbox) {
        warnedWindowsSandbox = true;
        await emit({
          type: "notice",
          level: "warning",
          text: "Cursor has no filesystem sandbox on Windows. Auto-review stays on, without filesystem isolation.",
        });
      }
      return { agentId: agent.agentId, model: request.model || "default" };
    } finally {
      next?.release();
      opening = false;
      openingDone.resolve();
    }
  }

  // Runs list oldest first, so the abandoned one is usually on the last page.
  async function runningRun(agentId, readOptions) {
    let cursor;
    for (let page = 0; page < 20; page++) {
      const runs = await sdk.Agent.listRuns(agentId, { ...readOptions, limit: 100, ...(cursor ? { cursor } : {}) });
      const running = runs.items.findLast((run) => run.status === "running");
      if (running) return running;
      cursor = runs.nextCursor;
      if (!cursor) return undefined;
    }
  }

  async function cancelRun(turn) {
    turn.cancelled = true;
    if (!turn.run) return;
    try { await turn.run.cancel(); } catch (error) { if (!isAbort(error)) throw error; }
  }

  async function send(request) {
    idle();
    if (!agent) throw new Error("Open a Cursor session before sending a message.");
    const sendStarted = performance.now();
    let firstEvent;
    let firstText = true;
    const starting = Promise.withResolvers();
    const turn = {
      run: null, prewarming: true, cancelled: false, ready: false, pending: [], pendingBytes: 0,
      updates: Promise.resolve(), done: null, started: starting.promise,
      activeSteers: new Set(), pendingSteers: new Set(),
    };
    active = turn;
    const dispatch = (update) => {
      // Serializing callbacks preserves provider order even when the SDK does
      // not await them, and completion waits for the final callback to flush.
      turn.updates = turn.updates.then(() => emit({ type: "update", runId: turn.run.id, update }));
      return turn.updates;
    };
    const onDelta = ({ update }) => {
      // Timing from send: first SDK event, then first streamed text.
      if (firstEvent === undefined) { firstEvent = performance.now(); trace("first_event", sendStarted); }
      if (firstText && update?.type === "text-delta") { firstText = false; trace("first_text", sendStarted, {sinceEventMs: Math.round(performance.now() - firstEvent)}); }
      if (!turn.ready) {
        turn.pendingBytes += JSON.stringify(update).length;
        if (turn.pendingBytes > 16 * 1024 * 1024) throw new Error("Cursor emitted too much output before starting its run.");
        turn.pending.push(update);
        return;
      }
      return dispatch(update);
    };
    // The run would build the same executor; waiting here keeps an interrupt
    // during the scan from admitting the prompt.
    const waitStarted = performance.now();
    await lease?.ready;
    trace("prewarm_wait", waitStarted);
    turn.prewarming = false;
    // MCP servers stay on the agent. A send-level override makes the SDK build
    // a fresh MCP lease for the run: it reconnects every project and user
    // server, and the run's tool listing waits for the slowest one.
    const start = () => request.message?.text?.trim() === "/compress" && !request.message?.images?.length
      ? agent.summarize()
      : agent.send(request.message, { model: options.model, onDelta });
    try {
      // An interrupt received while prewarming has not admitted a prompt.
      // Do not start a billable run merely to cancel it immediately afterwards.
      if (turn.cancelled || closing) {
        if (active === turn) active = null;
        return {cancelled:true};
      }
      const turnAgent = agent;
      const turnAgentId = agent.agentId;
      const turnPlatform = activePlatform;
      const beforeAgent = await readAgentCheckpoint(turnPlatform, turnAgentId);
      if (turn.cancelled || closing) {
        if (active === turn) active = null;
        return {cancelled:true};
      }
      try { turn.run = await start(); } catch (error) {
        // T3 recovers a stale persisted run only on the first send after resume.
        // Never force every prompt: it could cancel a legitimately active run.
        if (!recoverAbandonedRun || !/already has active run/i.test(safeError(error))) throw modelError(error, options.model);
        recoverAbandonedRun = false;
        const readOptions = localReadOptions(options.local.cwd);
        const abandoned = await runningRun(agent.agentId, readOptions);
        if (!abandoned) throw error;
        await sdk.Agent.cancelRun(abandoned.id, readOptions);
        turn.run = await start();
      }
      recoverAbandonedRun = false;
      trace("run_started", sendStarted);
      await emit({ type: "run_started", runId: turn.run.id });
      // Queue buffered updates before opening the gate for new callbacks.
      for (const update of turn.pending) dispatch(update);
      turn.pending.length = 0;
      turn.ready = true;
      if (turn.cancelled || closing) await cancelRun(turn);
      const settlePendingSteers = async () => {
        if (turn.activeSteers.size === 0 && turn.pendingSteers.size === 0) return;
        let deadlineTimer;
        let timedOut = false;
        const deadline = new Promise((resolve) => {
          deadlineTimer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, steerSettleTimeoutMs);
        });
        try {
          while (!timedOut && (turn.activeSteers.size > 0 || turn.pendingSteers.size > 0)) {
            const batch = [
              ...[...turn.activeSteers].map((entry) => entry.promise),
              ...[...turn.pendingSteers].map((entry) => entry.promise),
            ];
            await Promise.race([Promise.allSettled(batch), deadline]);
          }
        } finally {
          clearTimeout(deadlineTimer);
        }
        if (turn.activeSteers.size > 0 || turn.pendingSteers.size > 0) {
          for (const entry of [...turn.activeSteers]) entry.forceRevert();
          const forcedEmits = [...turn.pendingSteers].map((entry) => entry.forceRevert());
          await Promise.allSettled(forcedEmits);
        }
      };
      turn.done = (async () => {
        try {
          const result = await turn.run.wait();
          await turn.updates;
          if (active === turn) active = null;
          await settlePendingSteers();
          const finalStatus = turn.cancelled ? "cancelled" : result.status;
          const checkpointed = finalStatus === "finished"
            ? true
            : await readRunCheckpointed(turnPlatform, turnAgent, turnAgentId, turn.run.id, beforeAgent, checkpointSettleMs);
          const contextUsage = await readContextUsage(turnPlatform, turnAgentId);
          await emit({ type: "run_completed", result: {
            id: result.id, status: finalStatus,
            result: result.result, usage: result.usage, durationMs: result.durationMs,
            checkpointed,
            ...(contextUsage ? { contextUsage } : {}),
            ...(result.error ? { error: { message: safeError(result.error.message) } } : {}),
          } });
        } catch (error) {
          await turn.updates.catch(() => {});
          if (active === turn) active = null;
          await settlePendingSteers();
          const checkpointed = await readRunCheckpointed(turnPlatform, turnAgent, turnAgentId, turn.run.id, beforeAgent, checkpointSettleMs);
          const contextUsage = await readContextUsage(turnPlatform, turnAgentId);
          if (turn.cancelled && isAbort(error)) {
            await emit({ type: "run_completed", result: {
              id: turn.run.id, status: "cancelled", checkpointed,
              ...(turn.run.usage ? { usage: turn.run.usage } : {}),
              ...(contextUsage ? { contextUsage } : {}),
            } });
          } else {
            await emit({ type: "run_failed", error: safeError(error), checkpointed, ...(contextUsage ? { contextUsage } : {}) });
          }
        }
      })();
      return { runId: turn.run.id };
    } catch (error) {
      if (active === turn) active = null;
      if (turn.run) await cancelRun(turn).catch(() => {});
      throw error;
    } finally {
      starting.resolve();
    }
  }

  async function steer(request) {
    if (closing) throw new Error("Cursor session is closing.");
    const text = typeof request.text === "string" ? request.text : "";
    if (!text.trim()) {
      throw new Error("Write a message before steering Cursor.");
    }
    const turn = active;
    if (!turn || !turn.run || turn.cancelled) {
      return { outcome: "revert_to_followup", ...(turn?.cancelled ? { interrupted: true } : {}) };
    }
    if (typeof turn.run.steer !== "function") {
      return { outcome: "revert_to_followup" };
    }
    const steerId = typeof request.steerId === "string" && request.steerId ? request.steerId : crypto.randomUUID();
    const PENDING = Symbol("pending");
    const FORCED_REVERT = Symbol("forced_revert");
    const steerPromise = Promise.resolve()
      .then(() => turn.run.steer(text))
      .then(
        (value) => (value === "complete_delivered" ? "complete_delivered" : "revert_to_followup"),
        // @cursor/sdk 1.4.2 catches its own action-submit errors and never throws
        // an "already delivered" error. If a rejection still surfaces (e.g. a
        // transport or wrapper failure), map it to `revert_to_followup` for
        // at-least-once delivery—acknowledging that if the server injected the
        // text right before failing, it could be delivered twice.
        () => "revert_to_followup",
      );
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(PENDING), steerTimeoutMs);
    });
    let abandoned = false;
    const forced = Promise.withResolvers();
    const racing = Promise.race([steerPromise, timeout, forced.promise]);
    const activeEntry = {
      promise: racing,
      forceRevert: () => {
        abandoned = true;
        forced.resolve(FORCED_REVERT);
      },
    };
    turn.activeSteers.add(activeEntry);
    let outcome;
    try {
      outcome = await racing;
      if (outcome === FORCED_REVERT || abandoned) {
        return { outcome: "revert_to_followup", ...(turn.cancelled ? { interrupted: true } : {}) };
      }
      if (outcome === PENDING) {
        // The server may still inject this steer at the next step boundary, or the SDK's
        // run `finally` will resolve it as `revert_to_followup` before `run.wait()` settles.
        // Keep the promise and emit `steer_settled` once when it finishes (or when
        // `settlePendingSteers` times out) so the daemon records delivery or enqueues
        // a follow-up at most once per steer id.
        let emitPromise;
        const emitSettled = (finalOutcome) => {
          if (!emitPromise) {
            emitPromise = Promise.resolve()
              .then(() => emit({ type: "steer_settled", steerId, outcome: finalOutcome }))
              .catch(() => {});
          }
          return emitPromise;
        };
        let entry;
        const settled = steerPromise
          .then((finalOutcome) => emitSettled(finalOutcome))
          .finally(() => {
            turn.pendingSteers.delete(entry);
          });
        entry = {
          promise: settled,
          forceRevert: () => {
            turn.pendingSteers.delete(entry);
            return emitSettled("revert_to_followup");
          },
        };
        turn.pendingSteers.add(entry);
        return { outcome: "pending", steerId };
      }
      return { outcome, ...(turn.cancelled ? { interrupted: true } : {}) };
    } finally {
      clearTimeout(timer);
      turn.activeSteers.delete(activeEntry);
    }
  }

  async function close() {
    closing = true;
    await opened;
    if (active) {
      const turn = active;
      turn.cancelled = true;
      if (!turn.prewarming) {
        await turn.started;
        await cancelRun(turn);
        await turn.done;
      } else if (active === turn) {
        active = null;
      }
    }
    agent?.close();
    agent = undefined;
    // The workspace lease lingers for the next conversation; a pending scan
    // (the SDK cannot cancel one) never delays this close.
    lease?.release();
    lease = undefined;
    releasePlatform();
  }

  return {
    close,
    safeError,
    async request(request) {
      switch (request.type) {
        case "open": return open(request);
        case "send": return send(request);
        case "steer": return steer(request);
        case "cancel": if (active) await cancelRun(active); return {};
        case "set_model": idle(); if (!agent) throw new Error("Cursor session is not open."); options.model = modelSelection(request.model); modelSelector = request.model; selectedEffort = undefined; return {};
        case "set_effort": idle(); if (!agent) throw new Error("Cursor session is not open."); options.model = modelSelection(modelSelector, request.effort); selectedEffort = request.effort; return {};
        case "set_mode":
          if (!agent) throw new Error("Cursor session is not open.");
          return open({ cwd: options.local.cwd, model: request.model ?? modelSelector, effort: selectedEffort, mode: request.mode, nativeTools: tools?.spec });
        case "list": return sdk.Agent.list({ ...localReadOptions(request.cwd), limit: 50, ...(request.cursor ? { cursor: request.cursor } : {}) });
        case "read": {
          const readOptions = localReadOptions(request.cwd);
          const info = await sdk.Agent.get(request.agentId, readOptions);
          const messages = [];
          // Bounded native history; never silently import a truncated thread.
          let bytes = 0;
          for (let offset = 0; ; offset += 100) {
            const page = await sdk.Agent.messages.list(request.agentId, { ...readOptions, offset, limit: 100 });
            bytes += JSON.stringify(page).length;
            if (bytes > 64 * 1024 * 1024) throw new Error("This Cursor transcript exceeds the 64 MB import limit.");
            messages.push(...page);
            if (page.length < 100) break;
          }
          return { info, messages };
        }
        case "close": await close(); return {};
        default: throw new Error(`Unknown Cursor SDK operation: ${request.type}`);
      }
    },
  };
}

/** Rehydrate the SDK catalog without losing its max-mode resolution rules. */
export function nativeCatalog(models) {
  if (!Array.isArray(models)) return undefined;
  const out = [];
  for (const model of models) {
    if (model.id === "default") { out.push({id:"default",displayName:"Default"}); continue; }
    const selectors = model.variants?.length ? model.variants.map((variant) => variant.id) : [model.id];
    const variants = [];
    let id = model.resolved_id || model.id;
    let aliases;
    for (const selector of selectors) {
      if (!selector.startsWith("cursor-model:")) continue;
      const selection = JSON.parse(Buffer.from(selector.slice(13), "base64url").toString("utf8"));
      // Older caches did not preserve native max-mode metadata. Discover once
      // rather than inventing it (or silently sending a smaller context).
      if (!Array.isArray(selection.nativeParams) || typeof selection.maxMode !== "boolean") return undefined;
      id = selection.id;
      aliases = selection.aliases;
      for (const effort of selection.effortValues?.length ? selection.effortValues : [undefined]) {
        variants.push({params: [...selection.nativeParams, ...(effort ? [{id:selection.effortParam,value:effort}] : [])],isMaxMode:selection.maxMode});
      }
    }
    out.push({id,displayName:model.display_name, ...(aliases?.length ? {aliases} : {}), ...(variants.length ? {variants} : {})});
  }
  return out;
}

/** Each logical session owns its agent, MCP capability, run, and warm lease. */
export function createAccountHost(sdk, emit, options = {}) {
  options.secrets ??= [];
  options.secrets.push(options.apiKey);
  const sessions = new Map();
  const shared = { lingerMs: options.lingerMs };
  const environment = new AsyncLocalStorage();
  // Node resolves child-process env through this object. Async-local reads
  // keep askpass capabilities scoped even when account agents run concurrently.
  // No per-thread capability is ever written to the host's ambient environment.
  const ambient = process.env;
  const scopedKeys = new Set(["SUDO_ASKPASS", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "GIT_ASKPASS", "GIT_TERMINAL_PROMPT", "KOKO_ASKPASS_URL", "KOKO_ASKPASS_TOKEN", "BROWSER", "KOKO_BROWSER_URL", "KOKO_BROWSER_TOKEN", "KOKO_BROWSER_OPENERS", "KOKO_THREAD_ID"]);
  const env = new Proxy(ambient, {
    set(target,key,value) {
      if (scopedKeys.has(key)) {
        const scope = environment.getStore();
        if (scope) scope[key] = String(value);
        return true;
      }
      return Reflect.set(target,key,value,target);
    },
    get(target, key) { return scopedKeys.has(key) ? environment.getStore()?.[key] : Reflect.get(target, key); },
    ownKeys(target) { return [...new Set([...Reflect.ownKeys(target), ...Object.keys(environment.getStore() ?? {})])]; },
    getOwnPropertyDescriptor(target, key) {
      if (scopedKeys.has(key)) {
        const value = environment.getStore()?.[key];
        return value === undefined ? undefined : {value, writable:true, enumerable:true, configurable:true};
      }
      return Reflect.getOwnPropertyDescriptor(target,key);
    },
  });
  process.env = env;
  // Called by open after it starts the workspace scan, so a missing catalog
  // is fetched in parallel with it. One list serves every agent on the account.
  async function ensureCatalog(request) {
    const started = performance.now();
    const cached = request.catalog && nativeCatalog(request.catalog);
    if (cached) shared.catalog = Promise.resolve(cached);
    const reused = !cached && !!shared.catalog;
    shared.catalog ??= sdk.Cursor.models.list({apiKey:options.apiKey}).catch((error) => { shared.catalog = undefined; throw error; });
    process.env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON = JSON.stringify(await shared.catalog);
    timing("model_catalog", started, {session:request.session ?? "default",source:cached ? "daemon" : reused ? "host" : "fetched"});
  }
  return {
    safeError: (error) => [...sessions.values()].reduce((message,session)=>session.host.safeError(message), errorText(error, options.secrets)),
    async close() {
      await Promise.all([...sessions.values()].map(({host,env}) => environment.run(env,()=>host.close())));
      sessions.clear();
      for (const entry of shared.warm?.values() ?? []) { clearTimeout(entry.timer); await entry.release().catch(() => {}); }
      if (process.env === env) process.env = ambient;
    },
    async request(request) {
      if (request.type === "shutdown") { await this.close(); return {}; }
      if (request.type === "catalog") {
        const catalog=nativeCatalog(request.catalog);
        if (catalog) {
          shared.catalog=Promise.resolve(catalog);
          process.env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON=JSON.stringify(catalog);
        }
        return {};
      }
      const id = request.session ?? "default";
      let session = sessions.get(id);
      if (!session) {
        if (!["open","list","read"].includes(request.type)) throw new Error("Cursor session is not open.");
        const env = Object.fromEntries(Object.entries(request.env ?? {}).filter(([key])=>scopedKeys.has(key)));
        session = {env, host:createHost(sdk, (value)=>emit({...value,session:id}), {...options,shared,sessionId:id,ensureCatalog,secrets:[...options.secrets,env.KOKO_ASKPASS_TOKEN,env.KOKO_BROWSER_TOKEN]})};
        sessions.set(id,session);
      }
      let result;
      try { result = await environment.run(session.env,()=>session.host.request(request)); }
      catch (error) { throw new Error(session.host.safeError(error)); }
      if (request.type === "close") sessions.delete(id);
      return result;
    },
  };
}

async function loadSdk() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw new Error("Cursor SDK requires Node.js 22.13 or newer.");
  const root = process.env.KOKO_CURSOR_SDK_DIR;
  if (!root) throw new Error("Cursor’s SDK isn’t installed. Install it in Settings → Agent providers, or run `koko cursor install`.");
  const manifest = JSON.parse(await readFile(join(root, "node_modules/@cursor/sdk/package.json"), "utf8"));
  if (manifest.version !== SDK_VERSION) throw new Error(`Koko requires @cursor/sdk ${SDK_VERSION}. Install it in Settings → Agent providers, or run \`koko cursor install\`.`);
  return createRequire(join(resolve(root), "package.json"))("@cursor/sdk");
}

async function main(mode) {
  // Capture the protocol writer before redirecting SDK console logging. Logs
  // and discovery must never corrupt stdout or include our request payloads.
  const write = (value) => new Promise((done, reject) => process.stdout.write(`${JSON.stringify(value)}\n`, (error) => error ? reject(error) : done()));
  let writes = Promise.resolve();
  const emit = (value) => (writes = writes.then(() => write(value)));
  let sanitize = (error) => errorText(error, runtimeSecrets);
  const log = (...args) => process.stderr.write(`${sanitize(format(...args))}\n`);
  console.log = console.info = console.debug = log;
  process.on("unhandledRejection", (reason) => handleUnhandledRejection(reason, { log }));
  timing("node_start", processStarted, {uptimeMs: Math.round(process.uptime() * 1000)});
  const sdkStarted = performance.now();
  const sdk = await loadSdk();
  await configureAgentTransport(sdk, { warn: log });
  timing("sdk_load", sdkStarted);
  const credentialStore = new sdk.FileCredentialStore(process.env.KOKO_CURSOR_AUTH_FILE);
  if (mode === "version") { await emit({ version: SDK_VERSION }); return; }
  if (mode === "login") {
    if (process.env.CURSOR_API_KEY?.trim()) throw new Error("CURSOR_API_KEY overrides browser sign-in. Remove it before signing in.");
    const controller = new AbortController();
    const abort = () => controller.abort();
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
    // The daemon may run on another machine, so it relays the page to the
    // client that asked instead of opening a browser here.
    const relay = process.env.KOKO_CURSOR_LOGIN_EVENTS === "1";
    const result = await sdk.Cursor.auth.login({
      apiKeyName: "Koko", store: credentialStore, signal: controller.signal,
      ...(relay ? { openBrowser: false } : {}),
      onLoginUrl: (url) => relay ? void emit({ status: "login-url", url }) : log(`Open this page to sign in to Cursor:\n${url}`),
    });
    await emit({ status: "logged-in", email: result.email, apiKeyExpiresAtMs: result.apiKeyExpiresAtMs });
    return;
  }
  if (mode === "logout") { await sdk.Cursor.auth.logout({ store: credentialStore }); await emit({ status: "logged-out" }); return; }
  if (mode === "status") {
    await emit(process.env.CURSOR_API_KEY?.trim() ? { status: "api-key", source: "CURSOR_API_KEY" } : await sdk.Cursor.auth.status({ store: credentialStore }));
    return;
  }
  const saved = await credentialStore.load();
  const apiKey = process.env.CURSOR_API_KEY?.trim() || (saved && (!saved.apiKeyExpiresAtMs || saved.apiKeyExpiresAtMs > Date.now()) ? saved.apiKey : undefined);
  runtimeSecrets.push(apiKey);
  const store = process.env.KOKO_CURSOR_STATE_DIR ? new sdk.JsonlLocalAgentStore(process.env.KOKO_CURSOR_STATE_DIR) : undefined;
  if (mode === "probe") {
    if (!apiKey) throw new Error("Sign in to Cursor in Settings → Agent providers, or run `koko cursor login`. Signing in to the Cursor app or CLI doesn’t carry over.");
    const models = await sdk.Cursor.models.list({ apiKey });
    await emit({ version: SDK_VERSION, models: modelCatalog(models) });
    return;
  }
  if (mode !== "stdio") throw new Error(`Unknown Cursor SDK host mode: ${mode}`);
  const host = createAccountHost(sdk, emit, { apiKey, store, secrets: runtimeSecrets, lingerMs: Number(process.env.KOKO_CURSOR_LINGER_MS) || undefined });
  sanitize = host.safeError;
  let stopping;
  const stop = () => (stopping ??= host.close().finally(async () => { await writes; process.exit(0); }));
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    void (async () => {
      let request;
      try {
        if (line.length > 32 * 1024 * 1024) throw new Error("Cursor SDK request exceeds the 32 MB limit.");
        request = JSON.parse(line);
        if (request.type === "open" && !apiKey) throw new Error("Sign in to Cursor in Settings → Agent providers, or run `koko cursor login`.");
        const result = await host.request(request);
        await emit({ id: request.id, result });
        if (request.type === "shutdown") await stop();
      } catch (error) {
        await emit({ id: request?.id, error: host.safeError(error) });
      }
    })().catch((error) => { log(host.safeError(error)); process.exit(1); });
  });
  input.once("close", () => void stop());
}

// Tests import the host without loading the SDK or touching credentials.
if (process.argv[2] === "--koko-cursor-sdk") {
  try { await main(process.argv[3]); }
  catch (error) { process.stderr.write(`${errorText(error, runtimeSecrets)}\n`); process.exitCode = 1; }
}

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nativeModuleSource, seedSecure } from "./native-mocks.mjs";
// A sign-in card of another machine's thread (#372): read, followed and pressed on that machine, as approvals are answered.
import { PROTOCOL_VERSION } from "../../../packages/koko-client/src/types.ts";
const records = [
  { machineId: "host", name: "Test host", routes: [{ kind: "direct_advertised", url: "http://localhost" }], member: false },
  { machineId: "other", name: "Satyamas", routes: [{ kind: "direct_advertised", url: "https://other.example" }], member: false },
];
seedSecure({
  "koko.ink.machines": JSON.stringify({ version: 1, records }),
  "koko.ink.active": "host",
  "koko.ink.token.host": "fixture",
  "koko.ink.token.other": "other-token",
});
const unsubscribers = [];
globalThis.reconnectSubscribe = (subscribe, getSnapshot) => { unsubscribers.push(subscribe(() => {})); return getSnapshot(); };
registerHooks({ resolve(specifier, context, next) {
  const source = nativeModuleSource(specifier);
  if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const runtime = await import("../src/state/runtime.ts");
const progress = await import("../src/state/requestProgress.ts");
const sockets = [];
const project = (id) => ({ id, name: id, path: `/${id}`, is_git: true, brief_in_all_threads: false, repo: { root_commit: "r-1" }, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" });
const entry = (id, project_id, updated_at) => ({ id, project_id, last_seq: 1, status: "idle", pinned: false, title: id, provider: { kind: "codex" }, updated_at });
class Socket {
  readyState = 0; sent = []; url; headers;
  constructor(url, protocols, options) { this.url = url; this.headers = options?.headers; this.machine = url.includes("other") ? "other" : "host"; sockets.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  close() { this.readyState = 3; }
  frame(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
  reply(request, result) { this.frame({ jsonrpc: "2.0", id: request.id, result }); }
  send(text) {
    const request = JSON.parse(text); this.sent.push(request);
    const other = this.machine === "other";
    let result;
    switch (request.method) {
      case "daemon.info": result = { protocol_version: PROTOCOL_VERSION, environment_id: this.machine, features: [] }; break;
      case "events.subscribe": case "providers.list": return;
      case "threads.list": result = { threads: other ? [entry("t-other", "o1", "2026-10-03T00:00:00Z")] : [entry("thread", "project", "2026-10-01T00:00:00Z")] }; break;
      case "projects.list": result = { projects: [project(other ? "o1" : "project")] }; break;
      case "approvals.list": result = { approvals: [] }; break;
      case "requests.progress": result = { items: other ? [card("waiting")] : [] }; break;
      case "queue.list": result = { messages: [] }; break;
      case "settings.get": result = { default_provider: "codex", providers: {} }; break;
      default: result = {};
    }
    queueMicrotask(() => this.reply(request, result));
  }
  subscribe(id) { this.reply(this.sent.find(r => r.method === "events.subscribe"), { subscription_id: id, head_seq: 1, replay_ready: true }); }
  ready() { this.frame({ jsonrpc: "2.0", method: "events.ready", params: { subscription_id: "s", head_seq: 1 } }); }
}
const card = (phase) => ({ approval_id: "card-1", thread_id: "t-other", kind: "login", phase, method: "browser", updated_at: `2026-11-29T00:00:0${phase === "waiting" ? 1 : 2}Z` });
const tick = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };

test("a sign-in card of another machine's thread reads, follows and presses there", async (t) => {
  const previousSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => { unsubscribers.forEach(fn => fn()); runtime.connect(null); runtime.resetMachineHub(); globalThis.WebSocket = previousSocket; });
  await runtime.boot();
  const host = sockets.find(s => s.machine === "host");
  host.open(); await tick(); host.subscribe("s"); await tick(); host.ready(); await tick();
  const other = sockets.find(s => s.machine === "other");
  other.open(); await tick();
  const hub = runtime.machineHub();
  const unwatch = hub.subscribe(() => {});
  await new Promise(resolve => setTimeout(resolve, 350));
  unwatch();
  const sent = (socket, method) => socket.sent.filter(r => r.method === method);

  // Mounting the card reads that machine's cards, not the computer the phone is at.
  const stop = progress.followThreadRequestProgress("t-other");
  await tick();
  assert.equal(sent(host, "requests.progress").filter(r => r.params?.thread_id === "t-other").length, 0);
  assert.deepEqual(sent(other, "requests.progress").at(-1).params, { thread_id: "t-other" });
  assert.equal(progress.getRequestProgress("card-1")?.phase, "waiting");

  // Its pushes move the card on.
  other.frame({ jsonrpc: "2.0", method: "requests.progress", params: card("verifying") });
  await tick();
  assert.equal(progress.getRequestProgress("card-1")?.phase, "verifying");

  // A press goes to that machine.
  const hostActs = sent(host, "requests.act").length;
  await progress.actOnRequest("card-1", "callback", "http://localhost:8976/oauth/callback?code=c", "t-other");
  await tick();
  assert.equal(sent(host, "requests.act").length, hostActs);
  assert.deepEqual(sent(other, "requests.act").at(-1).params, { approval_id: "card-1", action: "callback", value: "http://localhost:8976/oauth/callback?code=c" });
  stop();
});

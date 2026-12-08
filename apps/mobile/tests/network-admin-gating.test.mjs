import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { nativeModuleSource, seedSecure } from "./native-mocks.mjs";
import { PROTOCOL_VERSION } from "../../../packages/koko-client/src/types.ts";

const URL_MAC = "https://mac.tail0745fc.ts.net:4175";
const records = [
  { machineId: "mac", name: "MacBook", routes: [{ kind: "direct_advertised", url: URL_MAC }], member: true },
];
seedSecure({
  "koko.ink.machines": JSON.stringify({ version: 1, records }),
  "koko.ink.active": "mac",
  "koko.ink.token.mac": "tok-mac",
});
const unsubscribers = [];
globalThis.reconnectSubscribe = (subscribe, getSnapshot) => {
  unsubscribers.push(subscribe(() => {}));
  return getSnapshot();
};
registerHooks({
  resolve(specifier, context, next) {
    const source = nativeModuleSource(specifier);
    if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
    const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
    if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) {
      return { shortCircuit: true, url: url.href + ".ts" };
    }
    return next(specifier, context);
  },
});

const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const secret = ed25519.utils.randomSecretKey();
const signingKey = b64(ed25519.getPublicKey(secret));
const { wellKnownProofMessage } = await import("../../../packages/koko-client/src/machineRoutes.ts");
const previousFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  if (!url.pathname.endsWith("/.well-known/koko/machine")) throw new TypeError("Network request failed");
  const at = new Date().toISOString();
  const proof = ed25519.sign(wellKnownProofMessage({ nonce: url.searchParams.get("nonce"), machineId: "mac", at, host: url.host }), secret);
  return {
    ok: true,
    status: 200,
    json: async () => ({
      machine_id: "mac",
      name: "MacBook",
      os: "macos",
      signing_key: signingKey,
      at,
      proof: b64(proof),
      network_protocol: 1,
      features: ["network.v1"],
    }),
  };
};

let currentScopes = ["orchestration_read", "orchestration_operate", "terminal_operate", "review_write", "network_read"];
const sockets = [];
class Socket {
  readyState = 0;
  sent = [];
  constructor(url) {
    this.url = url;
    sockets.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  close() {
    this.readyState = 3;
  }
  send(text) {
    const request = JSON.parse(text);
    this.sent.push(request);
    let result;
    switch (request.method) {
      case "daemon.info":
        result = {
          protocol_version: PROTOCOL_VERSION,
          environment_id: "mac",
          machine_id: "mac",
          version: "0.21.5",
          features: ["network.v1"],
          scopes: currentScopes,
        };
        break;
      case "events.subscribe":
        result = { subscription_id: "s-mac", head_seq: 1, replay_ready: true };
        break;
      case "providers.list":
        result = { providers: [] };
        break;
      case "threads.list":
        result = { threads: [] };
        break;
      case "projects.list":
        result = { projects: [] };
        break;
      case "approvals.list":
        result = { approvals: [] };
        break;
      case "queue.list":
        result = { messages: [] };
        break;
      case "settings.get":
        result = { default_provider: "codex", providers: {} };
        break;
      case "spaces.list":
        result = { spaces: [], placements: [] };
        break;
      case "network.status":
        result = {
          enabled: true,
          self_machine: { machine_id: "mac", name: "MacBook", os: "macos", status: "online", signing_key: signingKey, is_self: true },
          members: [{ machine_id: "mac", name: "MacBook", os: "macos", status: "online", signing_key: signingKey }],
          found: [],
          outbox: {},
          tailscale: {},
        };
        break;
      default:
        result = {};
    }
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) }));
  }
}

const until = async (what, check, ms = 4000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${typeof what === "function" ? what() : what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const runtime = await import("../src/state/runtime.ts");
const actions = await import("../src/state/machineActions.ts");

test("operator token degrades network admin controls gracefully without sending failing admin RPCs, while admin token allows them", async (t) => {
  const previousSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => {
    unsubscribers.forEach((fn) => fn());
    runtime.connect(null);
    runtime.resetMachineHub();
    globalThis.WebSocket = previousSocket;
    globalThis.fetch = previousFetch;
  });

  currentScopes = ["orchestration_read", "orchestration_operate", "terminal_operate", "review_write", "network_read"];
  await runtime.boot();
  await until(() => `mac connects (status=${runtime.machineHub().set.connection("mac")?.status}, activeStatus=${runtime.getState().status}, err=${runtime.getState().error}, sockets=${sockets.length})`, () => runtime.machineHub().set.connection("mac")?.status === "online", 1500);

  assert.equal(actions.canManageNetwork(), true);
  assert.equal(actions.canAdminNetwork(), false);
  assert.equal(actions.canAdminMachine("mac"), false);

  // Read path succeeds for Operator
  const status = await actions.networkStatus();
  assert.equal(status.enabled, true);

  // Admin paths reject locally with NetworkAdminError and never send admin RPCs over the socket
  const sock = sockets.at(-1);
  const sentBefore = sock.sent.length;
  await assert.rejects(() => actions.setNetworkEnabled(false), actions.NetworkAdminError);
  await assert.rejects(() => actions.setFollowUpdates(true), actions.NetworkAdminError);
  await assert.rejects(() => actions.renameMachine("mac", "Renamed"), actions.NetworkAdminError);
  await assert.rejects(() => actions.pauseOnNetwork("mac", true), actions.NetworkAdminError);
  await assert.rejects(() => actions.joinWithCode("123456", "100.64.0.2:4173"), actions.NetworkAdminError);
  await assert.rejects(
    () => actions.addFoundMachine({ found_id: "f1", name: "Box", action: "add" }),
    actions.NetworkAdminError,
  );
  await assert.rejects(
    () => actions.updateAllMachines([{ machine_id: "mac", name: "MacBook", os: "macos", status: "online" }]),
    actions.NetworkAdminError,
  );
  await assert.rejects(
    () => actions.retryMachineUpdate({ machine_id: "mac", name: "MacBook", os: "macos", status: "online" }),
    actions.NetworkAdminError,
  );
  assert.equal(sock.sent.length, sentBefore, "no failing network.* or daemon_update.run RPCs should be sent");

  // Reconnect with Admin scopes -> admin gating enables and RPCs flow
  currentScopes = [...currentScopes, "network_admin"];
  runtime.connect(null);
  runtime.resetMachineHub();
  runtime.connect("mac");
  await until("mac reconnects as admin", () => runtime.machineHub().set.connection("mac")?.status === "online" && actions.canAdminNetwork());
  assert.equal(actions.canAdminNetwork(), true);
  assert.equal(actions.canAdminMachine("mac"), true);
  await actions.setFollowUpdates(true);
  assert.ok(sockets.at(-1).sent.some((r) => r.method === "network.follow_updates.set"));
});

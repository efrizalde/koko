// Account listing probes provider CLIs and can run for tens of seconds. It belongs in the slow lane on both ends so
// slow account reads never hold the budget cheap standard reads and control calls need.
import test from "node:test";
import assert from "node:assert/strict";
import { KokoClient } from "../src/client.ts";
import { laneFor } from "../src/callLanes.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";
import { trackClients } from "./clients.mjs";

const track = trackClients();

const wait = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
const INFO = { version: "0.24.0", protocol_version: PROTOCOL_VERSION, environment_id: "env-a", hostname: "box", os: "linux", arch: "x64", data_dir: "/d", scopes: [], started_at: "" };

/** A connected client whose socket records every request and answers daemon.info only. */
async function connected(options = {}) {
  const sent = [];
  const socket = {
    readyState: 1,
    close() {},
    send(frame) {
      const message = JSON.parse(frame);
      sent.push(message);
      if (message.method === "daemon.info") {
        queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: message.id, result: INFO }) }));
      }
    },
  };
  queueMicrotask(() => socket.onopen?.());
  const client = track(new KokoClient({ url: "wss://100.64.0.5:4173/ws", token: "tok" }, { createSocket: () => socket, ...options }));
  client.connect();
  await wait();
  sent.length = 0;
  const answer = (method) => {
    const request = sent.find((message) => message.method === method && !message.answered);
    assert.ok(request, `no pending ${method}`);
    request.answered = true;
    socket.onmessage({ data: JSON.stringify({ jsonrpc: "2.0", id: request.id, result: messageResult(method) }) });
  };
  return { client, sent, answer };
}
const messageResult = (method) => (method === "providers.accounts.list" ? { accounts: [] } : { ok: true });
const methods = (sent) => sent.map((message) => message.method);

test("account listing is a slow call, with or without refresh", () => {
  assert.equal(laneFor("providers.accounts.list", {}), "slow");
  assert.equal(laneFor("providers.accounts.list", { refresh: true }), "slow");
  assert.equal(laneFor("providers.accounts.list", { kind: "claude-code" }), "slow");
  assert.equal(laneFor("providers.accounts.list", undefined), "slow");
});

test("saturated account queries do not hold standard or control calls, and the next account query queues", async () => {
  const { client, sent, answer } = await connected({ callBudget: { standard: 2, slow: 1 } });
  const slowAccount = client.call("providers.accounts.list", {});
  void client.call("providers.accounts.list", { refresh: true }).catch(() => {});
  void client.call("tasks.items.list", {}).catch(() => {});
  void client.call("settings.get", {}).catch(() => {});
  void client.call("threads.interrupt", { thread_id: "a" }).catch(() => {});
  await wait();
  assert.deepEqual(methods(sent), ["providers.accounts.list", "tasks.items.list", "settings.get", "threads.interrupt"]);
  assert.equal(sent.filter((m) => m.method === "providers.accounts.list").length, 1, "the second account query waits");
  answer("providers.accounts.list");
  await slowAccount;
  await wait();
  assert.equal(sent.filter((m) => m.method === "providers.accounts.list").length, 2, "the queued account query goes out when a slow slot frees");
  client.close();
});

// Mutating calls carry one command id per logical call, resent unchanged
// when the reply is lost, so the daemon can replay instead of rerunning.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { KokoClient } from "../src/client.ts";
import { NON_LEDGERED_METHODS, READ_METHODS, isMutatingMethod, mintCommandId } from "../src/commandId.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";
import { trackClients } from "./clients.mjs";

const track = trackClients();
const wait = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
const INFO = { version: "0.3.5", protocol_version: PROTOCOL_VERSION, environment_id: "env-a", hostname: "box", os: "linux", arch: "x64", data_dir: "/d", scopes: [], started_at: "" };

test("method lists match the protocol crate", () => {
  const rust = readFileSync(new URL("../../../crates/koko-protocol/src/rpc.rs", import.meta.url), "utf8");
  const list = (name) => {
    const body = new RegExp(`pub const ${name}: &\\[&str\\] = &\\[([\\s\\S]*?)\\];`).exec(rust)?.[1];
    assert.ok(body, `${name} not found in rpc.rs`);
    return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  };
  assert.deepEqual([...READ_METHODS], list("READ_METHODS"));
  assert.deepEqual([...NON_LEDGERED_METHODS], list("NON_LEDGERED_METHODS"));
});

test("mutating classification defaults to exactly-once", () => {
  assert.equal(isMutatingMethod("threads.create"), true);
  assert.equal(isMutatingMethod("approvals.respond"), true);
  assert.equal(isMutatingMethod("some.future.method"), true);
  assert.equal(isMutatingMethod("threads.get"), false);
  assert.equal(isMutatingMethod("terminals.input"), false);
  assert.equal(isMutatingMethod("peer.delegate"), false);
  assert.match(mintCommandId(), /^[0-9a-f-]{36}$/);
  assert.notEqual(mintCommandId(), mintCommandId());
});

/** A client whose sockets record requests; `answer(socketIndex, message)` decides replies. */
async function connected(answer, commandId) {
  const sent = [];
  const sockets = [];
  const client = track(
    new KokoClient(
      { url: "wss://100.64.0.5:4173/ws", token: "tok" },
      {
        commandId,
        createSocket: () => {
          const socket = {
            readyState: 1,
            close() {},
            send(frame) {
              const message = JSON.parse(frame);
              sent.push(message);
              const body = message.method === "daemon.info" ? { result: INFO } : answer(sockets.length - 1, message);
              if (body) queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }) }));
            },
          };
          sockets.push(socket);
          queueMicrotask(() => socket.onopen?.());
          return socket;
        },
      },
    ),
  );
  client.connect();
  await wait();
  sent.length = 0;
  return { client, sent, sockets };
}

test("a mutating call mints a command id and a read does not", async () => {
  const { client, sent } = await connected(() => ({ result: {} }));
  await client.callRaw("threads.create", { title: "x" });
  await client.callRaw("threads.get", { thread_id: "t1" });
  const [create, get] = sent;
  assert.match(create.command_id, /^[0-9a-f-]{36}$/);
  assert.equal(get.command_id, undefined);
  client.close();
});

test("native clients can create a Free chat with a platform UUID and no Web Crypto dependency", async () => {
  let calls = 0;
  const uuid = "10000000-0000-4000-8000-000000000003";
  const { client, sent } = await connected(() => ({ result: {} }), () => {
    calls++;
    return uuid;
  });
  await client.callRaw("threads.create", { message: { text: "Hello" } });
  await client.callRaw("threads.list", {});
  assert.equal(calls, 1);
  assert.equal(sent[0].command_id, uuid);
  assert.equal(sent[1].command_id, undefined);
  client.close();
});

test("a lost reply resends the same command id after reconnect", async () => {
  const { client, sent, sockets } = await connected((socketIndex, message) =>
    socketIndex === 0 ? undefined : { result: { id: "thread-1" } },
  );
  const call = client.callRaw("threads.create", { title: "x" }, 10_000);
  await wait();
  assert.equal(sent.length, 1);
  // The socket drops with the request unanswered: its outcome is unknown,
  // so the client reconnects and resends the same command id.
  sockets[0].onclose?.({ code: 1006 });
  const result = await call;
  assert.deepEqual(result, { id: "thread-1" });
  const creates = sent.filter((m) => m.method === "threads.create");
  assert.equal(creates.length, 2, "sent once, resent once");
  assert.equal(creates[0].command_id, creates[1].command_id, "the resend carries the same command id");
  client.close();
});

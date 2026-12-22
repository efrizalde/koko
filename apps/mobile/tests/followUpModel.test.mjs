import assert from "node:assert/strict";
import test from "node:test";
import { sendFollowUpWith } from "../src/state/followUpModel.ts";

const deps = (over) => ({
  status: undefined,
  queue: async () => {},
  send: async () => {},
  reread: async () => {},
  ...over,
});

test("send taken, re-read fails: resolves, no failure to report", async () => {
  let sent = false;
  await sendFollowUpWith(deps({
    send: async () => { sent = true; },
    reread: async () => { throw new Error("offline"); },
  }));
  assert.equal(sent, true);
});

test("queue taken, re-read fails: resolves", async () => {
  let queued = false;
  await sendFollowUpWith(deps({
    status: "running",
    queue: async () => { queued = true; },
    reread: async () => { throw new Error("offline"); },
  }));
  assert.equal(queued, true);
});

test("send not taken: rejects and never re-reads", async () => {
  let reread = false;
  await assert.rejects(
    sendFollowUpWith(deps({
      send: async () => { throw new Error("refused"); },
      reread: async () => { reread = true; },
    })),
    /refused/,
  );
  assert.equal(reread, false);
});

test("running or waiting status queues, anything else sends", async () => {
  for (const status of ["running", "awaiting-approval"]) {
    let queued = false;
    await sendFollowUpWith(deps({ status, queue: async () => { queued = true; } }));
    assert.equal(queued, true, status);
  }
  let sent = false;
  await sendFollowUpWith(deps({ status: "idle", send: async () => { sent = true; } }));
  assert.equal(sent, true);
});

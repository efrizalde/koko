import assert from "node:assert/strict";
import test from "node:test";
import { ListCache } from "../src/state/listCache.ts";

const saved = JSON.stringify({
  v: 1,
  machines: {
    mac: { notes: { savedAt: 10, items: [{ id: "n1" }] } },
    pc: { tasks: { savedAt: 11, items: [{ id: "t1" }] } },
  },
});

test("a failed list-cache read deletes nothing, holds writes, and merges on recovery (#475)", () => {
  let text = saved;
  let failRead = true;
  let writes = 0;
  const cache = new ListCache({
    read: () => {
      if (failRead) throw new Error("storage hiccup");
      return text;
    },
    write: (next) => {
      writes++;
      text = next;
    },
  }, 60_000);

  assert.equal(cache.get("mac", "notes"), undefined);
  cache.put("mac", "notes", [{ id: "fresh" }]);
  cache.flush();
  assert.equal(writes, 0, "no write while the saved file cannot be read");
  assert.equal(text, saved, "every machine's saved lists survive the hiccup");
  assert.equal(cache.health().blocked, true);
  assert.deepEqual(cache.get("mac", "notes"), [{ id: "fresh" }], "session lists still serve");

  failRead = false;
  cache.flush();
  assert.equal(writes, 1, "recovery merges and persists");
  assert.equal(cache.health().blocked, false);
  assert.deepEqual(cache.get("mac", "notes"), [{ id: "fresh" }], "fresher session list wins");
  assert.deepEqual(cache.get("pc", "tasks"), [{ id: "t1" }], "other machine recovered, not overwritten");
  const reloaded = new ListCache({ read: () => text, write: () => {} }, 60_000);
  assert.deepEqual(reloaded.get("pc", "tasks"), [{ id: "t1" }]);
});

test("unreadable contents block writes, wipe while blocked stays wiped, clear resets (#475)", () => {
  let text = "not json";
  let failRead = false;
  const cache = new ListCache({
    read: () => {
      if (failRead) throw new Error("storage hiccup");
      return text;
    },
    write: (next) => {
      text = next;
    },
  }, 60_000);
  cache.put("mac", "tasks", [{ id: "x" }]);
  cache.flush();
  assert.equal(text, "not json", "unreadable file is not overwritten");
  cache.get("mac", "tasks");
  assert.equal(cache.health().persistent, true, "repeated failure is diagnosable");

  // A wipe issued while blocked must not be resurrected by the recovered file.
  text = saved;
  failRead = true;
  cache.wipeMachine("pc");
  cache.flush();
  assert.equal(text, saved, "wipe held while the file cannot be read");
  failRead = false;
  cache.flush();
  assert.equal(cache.get("pc", "tasks"), undefined);
  assert.deepEqual(cache.get("mac", "notes"), [{ id: "n1" }]);

  text = "still not json";
  const damaged = new ListCache({
    read: () => text,
    write: (next) => {
      text = next;
    },
  }, 60_000);
  damaged.put("mac", "notes", [{ id: "y" }]);
  damaged.flush();
  assert.equal(text, "still not json");
  damaged.clear();
  damaged.flush();
  assert.deepEqual(JSON.parse(text), { v: 1, machines: {} }, "clear is the bounded manual reset");
  assert.equal(damaged.health().blocked, false);
});

test("a fresh list after a blocked wipe does not resurrect the wiped lists", () => {
  let text = saved;
  let failRead = true;
  const cache = new ListCache({
    read: () => {
      if (failRead) throw new Error("storage hiccup");
      return text;
    },
    write: (next) => {
      text = next;
    },
  }, 60_000);

  // The machine leaves while its saved lists cannot be read, then rejoins
  // and a fresh notes list lands before the file recovers. The wiped tasks
  // must stay gone; only the fresh list is this machine's now.
  cache.wipeMachine("pc");
  cache.put("pc", "notes", [{ id: "fresh" }]);
  failRead = false;
  cache.flush();
  assert.deepEqual(cache.get("pc", "notes"), [{ id: "fresh" }]);
  assert.equal(cache.get("pc", "tasks"), undefined);
  assert.deepEqual(cache.get("mac", "notes"), [{ id: "n1" }], "other machines still recover");
});

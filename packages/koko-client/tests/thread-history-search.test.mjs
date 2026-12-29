import assert from "node:assert/strict";
import test from "node:test";
import { watchThreadHistory } from "../src/threadHistorySearch.ts";

const search = { key: "term", term: "term", machines: [undefined, "remote"], statuses: [false, true], limit: 40, delay: 180 };
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a late archive or unavailable machine cannot hold up active results", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  const pages = [];
  const cache = new Map();
  const read = (machine, params) => {
    calls.push({ machine, params });
    if (machine === undefined) throw new Error("offline");
    if (params.archived_only) return archived.promise;
    return Promise.resolve({ threads: [{ thread: { id: "active" } }] });
  };
  const archived = Promise.withResolvers();
  const stop = watchThreadHistory(search, read, (page) => pages.push(page), cache);
  t.mock.timers.tick(179);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await tick();
  assert.deepEqual(calls.map(({ params: p }) => [p.archived_only, p.include_archived]), [[false, false], [true, true], [false, false], [true, true]]);
  assert.equal(pages.at(-1).done, false);
  assert.equal(pages.at(-1).entries[0].machineId, "remote");
  assert.equal(cache.size, 0);
  archived.resolve({ threads: [{ thread: { id: "old" } }] });
  await tick();
  assert.deepEqual(pages.at(-1).entries.map((hit) => hit.thread.id), ["active", "old"]);
  assert.equal(pages.at(-1).done, true);
  stop();
});

test("superseded queries detach without cancelling a shared request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers();
  const cache = new Map();
  const pages = [];
  let count = 0;
  const start = () => watchThreadHistory({ ...search, machines: ["one"], statuses: [false] },
    () => { count++; return pending.promise; }, (page) => pages.push(page), cache);
  start()();
  t.mock.timers.tick(180);
  assert.equal(count, 0);
  const first = start();
  t.mock.timers.tick(180);
  first();
  const second = start();
  t.mock.timers.tick(0);
  pending.resolve({ threads: [] });
  await tick();
  assert.equal(count, 1);
  assert.deepEqual(pages, [{ key: "term", entries: [], done: true }]);
  second();
});

test("an offline scope settles without sending an RPC", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pages = [];
  const stop = watchThreadHistory({ ...search, machines: [] }, assert.fail, (page) => pages.push(page));
  t.mock.timers.tick(180);
  assert.deepEqual(pages, [{ key: "term", entries: [], done: true }]);
  stop();
});

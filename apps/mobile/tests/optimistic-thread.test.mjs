import assert from "node:assert/strict";
import test from "node:test";
import {
  applyThreadPatches,
  beginThreadPatch,
  optimisticThreadPatches,
  optimisticThreadWrite,
} from "../src/state/optimisticThread.ts";
import { DEFAULT_FILTER, filterThreads } from "../src/state/threadList.ts";

const at = (minutesAgo) => new Date(Date.parse("2026-10-24T12:00:00Z") - minutesAgo * 60000).toISOString();
const row = (id, extra = {}) => ({
  id,
  project_id: "p1",
  title: id,
  provider: { kind: "claude-code", instance: "default" },
  permission_mode: "supervised",
  status: "idle",
  cwd: "/",
  pinned: false,
  created_at: at(100),
  updated_at: at(10),
  last_seq: 1,
  ...extra,
});
/** The row the lists show for `listed` right now, patches folded over it. */
const shown = (listed) => applyThreadPatches([listed], optimisticThreadPatches())[0];

test("a pin patches the listed row at once, and success reconciles to the machine's answer", async () => {
  let listed = row("a");
  const other = row("b");
  let release;
  const write = optimisticThreadWrite(listed, { pinned: true }, () => new Promise((resolve) => (release = resolve)));
  assert.equal(shown(listed).pinned, true, "shown before the machine answers");
  assert.equal(listed.pinned, false, "the listed row itself is not written");
  assert.equal(applyThreadPatches([listed, other], optimisticThreadPatches())[1], other, "other rows keep their objects");
  // The answer and the refresh after it replace the row underneath (restamped, renamed meanwhile).
  listed = row("a", { pinned: true, title: "renamed", updated_at: at(0), last_seq: 2 });
  release("done");
  assert.equal(await write, "done");
  assert.deepEqual(optimisticThreadPatches(), []);
  assert.equal(shown(listed), listed, "the machine's row is what shows, patch gone");
});

test("failure restores only the patched fields", async () => {
  const listed = row("a", { pinned: true });
  await assert.rejects(
    optimisticThreadWrite(listed, { status: "archived" }, async () => {
      assert.equal(shown(listed).status, "archived");
      assert.equal(shown(listed).pinned, true);
      throw Error("refused");
    }),
    /refused/,
  );
  assert.deepEqual(optimisticThreadPatches(), [], "a refusal leaves no patch behind");
  assert.deepEqual(shown(listed), listed, "the row reads as it did before the tap");
});

test("a row changed meanwhile keeps its newer fields when the write fails", async () => {
  let listed = row("a");
  await assert.rejects(
    optimisticThreadWrite(listed, { pinned: true }, async () => {
      // A live event lands under the patch: renamed and restamped, still unpinned there.
      listed = row("a", { title: "renamed", updated_at: at(0), last_seq: 2 });
      assert.equal(shown(listed).pinned, true, "the patch still shows over the newer row");
      throw Error("refused");
    }),
    /refused/,
  );
  assert.equal(shown(listed).pinned, false, "the refused pin rolls back");
  assert.equal(shown(listed).title, "renamed", "the newer title stays");
  assert.equal(shown(listed).updated_at, at(0));

  // The event itself moved the patched field (archived elsewhere): the rollback must not undo it.
  let archived = row("a");
  await assert.rejects(
    optimisticThreadWrite(archived, { status: "archived" }, async () => {
      archived = row("a", { status: "archived", title: "renamed", last_seq: 3 });
      throw Error("refused");
    }),
    /refused/,
  );
  assert.equal(shown(archived).status, "archived", "reconciliation from the machine wins");
  assert.equal(shown(archived).title, "renamed");
});

test("a thread not listed is a no-op, and so is a patch the row already shows", async () => {
  assert.equal(beginThreadPatch(undefined, { pinned: true }, []), null);
  assert.equal(beginThreadPatch(row("a", { pinned: true }), { pinned: true }, []), null);
  const entry = beginThreadPatch(row("a"), { status: "archived" }, []);
  const others = [row("b")];
  assert.equal(applyThreadPatches(others, [entry]), others, "a patch for an absent row changes nothing");
  // The write still goes out for an unlisted thread; nothing is patched meanwhile.
  let patchedDuringWrite = null;
  const result = await optimisticThreadWrite(undefined, { pinned: true }, async () => {
    patchedDuringWrite = optimisticThreadPatches().length;
    return "sent";
  });
  assert.equal(result, "sent");
  assert.equal(patchedDuringWrite, 0);
});

test("a second write on the same row stacks over the first and settles independently", async () => {
  const listed = row("a");
  let releasePin;
  let releaseArchive;
  const pin = optimisticThreadWrite(listed, { pinned: true }, () => new Promise((resolve) => (releasePin = resolve)));
  const archive = optimisticThreadWrite(listed, { status: "archived" }, () => new Promise((resolve) => (releaseArchive = resolve)));
  assert.deepEqual([shown(listed).pinned, shown(listed).status], [true, "archived"]);
  releasePin();
  await pin;
  assert.deepEqual([shown(listed).pinned, shown(listed).status], [false, "archived"], "only the settled patch comes off");
  releaseArchive();
  await archive;
  assert.deepEqual(optimisticThreadPatches(), []);
});

test("the lists move the row at once: pinned to the top, archived out, unarchived back", () => {
  const projects = [{ id: "p1", name: "koko", space_id: "s1" }];
  const rows = [row("newer", { updated_at: at(5) }), row("a", { updated_at: at(50) })];
  const ids = (list, filter = DEFAULT_FILTER) =>
    filterThreads({ threads: list, projects, spaceId: "s1", filter, isWorking: () => false }).map((t) => t.id);
  const pin = beginThreadPatch(rows[1], { pinned: true }, []);
  assert.deepEqual(ids(applyThreadPatches(rows, [pin])), ["a", "newer"]);
  const archive = beginThreadPatch(rows[1], { status: "archived" }, []);
  assert.deepEqual(ids(applyThreadPatches(rows, [archive])), ["newer"]);
  assert.deepEqual(ids(applyThreadPatches(rows, [archive]), { ...DEFAULT_FILTER, archived: true }), ["a"]);
  const archived = row("a", { status: "archived" });
  const unarchive = beginThreadPatch(archived, { status: "idle" }, []);
  assert.deepEqual(ids(applyThreadPatches([archived], [unarchive])), ["a"]);
});

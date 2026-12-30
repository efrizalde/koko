import { expect, test } from "bun:test";
import {
  GitStatusMisses,
  NegativeCache,
  gitStatusMissKey,
  directoryMissKey,
  mediaMissKey,
  normalizeRemotePath,
  permanentMissKind,
} from "./negativeCache.ts";

const cache = (now: { at: number }, max = 3) => new NegativeCache(60_000, max, () => now.at);
const problem = (kind: string) => ({ message: "x", data: { problem: { kind, detail: "x" } } });

test("only confirmed permanent misses classify; transient failures never do", () => {
  expect(permanentMissKind(404)).toBe("not_found");
  expect(permanentMissKind(410)).toBe("not_found");
  expect(permanentMissKind(403)).toBe("permission");
  expect(permanentMissKind(problem("not_found"))).toBe("not_found");
  expect(permanentMissKind(problem("permission"))).toBe("permission");
  expect(permanentMissKind({ status: 404 })).toBe("not_found");
  // A token still refreshing, a timeout, an offline machine and an internal
  // error all keep their normal retry behaviour.
  for (const transient of [401, 408, 429, 500, 503, problem("offline"), problem("internal"), new Error("timed out"), null, undefined]) {
    expect(permanentMissKind(transient)).toBeNull();
  }
});

test("a miss is served for one window and hits never extend it", () => {
  const now = { at: 1_000 };
  const misses = cache(now);
  const key = directoryMissKey("mac", "/work/gone");
  expect(misses.lookup("acct", key)).toBeNull();
  misses.record(misses.begin("acct"), key, "not_found");
  now.at += 59_000;
  expect(misses.lookup("acct", key)?.kind).toBe("not_found");
  // The hit above did not renew: the first access after the window probes.
  now.at += 1_001;
  expect(misses.lookup("acct", key)).toBeNull();
  // Re-recording inside the window keeps the original expiry too.
  misses.record(misses.begin("acct"), key, "not_found");
  now.at += 30_000;
  misses.record(misses.begin("acct"), key, "permission");
  now.at += 30_001;
  expect(misses.lookup("acct", key)).toBeNull();
});

test("an explicit user action bypasses the cache without disturbing it", () => {
  const now = { at: 0 };
  const misses = cache(now);
  const key = mediaMissKey("mac", "asset-1");
  misses.record(misses.begin("acct"), key, "not_found");
  expect(misses.lookup("acct", key, true)).toBeNull();
  expect(misses.lookup("acct", key)?.kind).toBe("not_found");
  misses.forget("acct", key);
  expect(misses.lookup("acct", key)).toBeNull();
});

test("switching accounts clears entries and late replies cannot refill them", () => {
  const now = { at: 0 };
  const misses = cache(now);
  const key = directoryMissKey("mac", "/work/gone");
  const late = misses.begin("acct-a");
  expect(misses.record(late, key, "not_found")).toBe(true);
  expect(misses.lookup("acct-a", key)).not.toBeNull();
  // Another account never sees the first account's misses.
  expect(misses.lookup("acct-b", key)).toBeNull();
  // The first account's in-flight reply lands after the switch: dropped.
  expect(misses.record(late, key, "not_found")).toBe(false);
  expect(misses.lookup("acct-b", key)).toBeNull();
  expect(misses.size).toBe(0);
});

test("entries are bounded, oldest first, and scoped by device", () => {
  const now = { at: 0 };
  const misses = cache(now, 2);
  const probe = misses.begin("acct");
  misses.record(probe, directoryMissKey("mac", "/a"), "not_found");
  misses.record(probe, directoryMissKey("mac", "/b"), "not_found");
  misses.record(probe, mediaMissKey("mac", "asset-1"), "permission");
  expect(misses.size).toBe(2);
  expect(misses.lookup("acct", directoryMissKey("mac", "/a"))).toBeNull();
  expect(misses.lookup("acct", directoryMissKey("mac", "/b"))).not.toBeNull();
  // The same path on another device is a different miss.
  expect(misses.lookup("acct", directoryMissKey("fedora", "/b"))).toBeNull();
});

test("directory keys use one normalized spelling of the path", () => {
  expect(normalizeRemotePath("/work//gone/")).toBe("/work/gone");
  expect(normalizeRemotePath("/work/./gone/../gone")).toBe("/work/gone");
  expect(normalizeRemotePath("work\\gone\\")).toBe("work/gone");
  expect(normalizeRemotePath("C:\\Work\\Gone\\")).toBe("c:/Work/Gone");
  expect(normalizeRemotePath("")).toBe("");
  expect(directoryMissKey("mac", "/work/gone/")).toBe(directoryMissKey("mac", "/work//gone"));
  // A network share and a drive-relative path are different folders from the
  // absolute paths they resemble, so their misses stay apart.
  expect(normalizeRemotePath("\\\\server\\share\\gone\\")).toBe("//server/share/gone");
  expect(normalizeRemotePath("//server/share/gone")).toBe("//server/share/gone");
  expect(normalizeRemotePath("\\\\server\\share\\dir\\..\\gone")).toBe("//server/share/gone");
  expect(normalizeRemotePath("\\\\server\\share\\..\\gone")).toBe("//server/share/gone");
  expect(directoryMissKey("win", "\\\\server\\share\\gone")).not.toBe(directoryMissKey("win", "\\server\\share\\gone"));
  expect(normalizeRemotePath("C:gone")).toBe("c:gone");
  expect(directoryMissKey("win", "C:gone")).not.toBe(directoryMissKey("win", "C:\\gone"));
});

test("a deleted working folder is served from the cache for the window, then asked again (#479)", async () => {
  const now = { at: 1_000 };
  const misses = new GitStatusMisses(cache(now));
  const key = gitStatusMissKey("local", "thread-1");
  let calls = 0;
  let answer: { missing?: boolean; is_git: boolean } = { is_git: false, missing: true };
  const fetch = async () => { calls += 1; return answer; };

  expect(await misses.read("acct", key, fetch)).toEqual({ is_git: false, missing: true });
  // Renders, focus and reconnects inside the window do not ask again.
  now.at += 30_000;
  expect((await misses.read("acct", key, fetch)).missing).toBe(true);
  expect(calls).toBe(1);
  // Refresh (explicit) always asks.
  await misses.read("acct", key, fetch, true);
  expect(calls).toBe(2);
  // The folder is restored: the first read after the window sees it, and nothing stale is served after that.
  answer = { is_git: true };
  now.at += 31_000;
  expect(await misses.read("acct", key, fetch)).toEqual({ is_git: true });
  expect(calls).toBe(3);
  await misses.read("acct", key, fetch);
  expect(calls).toBe(4);
});

test("a group with no live included member is served from the cache with its member rows (#479)", async () => {
  const now = { at: 1_000 };
  const misses = new GitStatusMisses(cache(now));
  const key = gitStatusMissKey("local", "group-1");
  let calls = 0;
  const answer = { is_git: false, missing: true, repos: [{ repo: "api", status: "missing", missing: true }] };
  const fetch = async () => { calls += 1; return answer; };
  expect(await misses.read("acct", key, fetch)).toEqual(answer);
  now.at += 30_000;
  expect(await misses.read("acct", key, fetch)).toEqual(answer);
  expect(calls).toBe(1);
});

test("a plain folder, a failure and another account are never served from the deleted-folder cache", async () => {
  const now = { at: 1_000 };
  const misses = new GitStatusMisses(cache(now));
  const key = gitStatusMissKey("machine-a", "thread-1", "root-2");
  let calls = 0;
  await misses.read("acct", key, async () => { calls += 1; return { is_git: false }; });
  await misses.read("acct", key, async () => { calls += 1; return { is_git: false }; });
  expect(calls).toBe(2);
  await expect(misses.read("acct", key, async () => { calls += 1; throw new Error("timed out"); })).rejects.toThrow("timed out");
  await misses.read("acct", key, async () => { calls += 1; return { is_git: false }; });
  expect(calls).toBe(4);
  await misses.read("acct", key, async () => ({ is_git: false, missing: true }));
  await misses.read("other", key, async () => { calls += 1; return { is_git: true }; });
  expect(calls).toBe(5);
});

test("a denied Git status read is remembered for the window, then asked again (#479)", async () => {
  const now = { at: 1_000 };
  const misses = new GitStatusMisses(cache(now));
  const key = gitStatusMissKey("machine-a", "thread-1");
  const denied = problem("permission");
  let calls = 0;
  let answer: { is_git: boolean } | null = null;
  const fetch = async () => { calls += 1; if (!answer) throw denied; return answer; };

  await expect(misses.read("acct", key, fetch)).rejects.toBe(denied);
  // Focus, visibility and timer reads inside the window hand back the same
  // denial without asking again.
  now.at += 30_000;
  await expect(misses.read("acct", key, fetch)).rejects.toBe(denied);
  expect(calls).toBe(1);
  // Refresh (explicit) always asks, and its success ends the remembered denial.
  answer = { is_git: true };
  expect(await misses.read("acct", key, fetch, true)).toEqual({ is_git: true });
  expect(calls).toBe(2);
  await misses.read("acct", key, fetch);
  expect(calls).toBe(3);
  // A denial remembered again expires on its own window: hits do not renew it.
  answer = null;
  await expect(misses.read("acct", key, fetch)).rejects.toBe(denied);
  now.at += 59_000;
  await expect(misses.read("acct", key, fetch)).rejects.toBe(denied);
  now.at += 1_001;
  answer = { is_git: true };
  expect(await misses.read("acct", key, fetch)).toEqual({ is_git: true });
  // Another account never sees the denial.
  answer = null;
  await expect(misses.read("acct", key, fetch)).rejects.toBe(denied);
  const before = calls;
  await expect(misses.read("other", key, fetch)).rejects.toBe(denied);
  expect(calls).toBe(before + 1);
});

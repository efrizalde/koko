import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatChangedAt,
  parseFileSorts,
  sortFileEntries,
} from "../src/state/fileSortModel.ts";

const entry = (name, kind = "file", size, modified_at) => ({
  name,
  path: name,
  kind,
  ...(size === undefined ? {} : { size }),
  ...(modified_at === undefined ? {} : { modified_at }),
});
const names = (entries) => entries.map((e) => e.name);

test("folders stay first in every order and ties fall back to name", () => {
  const entries = [
    entry("b.txt", "file", 10, "2026-09-03T10:00:00Z"),
    entry("zeta", "directory", undefined, "2026-09-01T10:00:00Z"),
    entry("a.txt", "file", 10, "2026-09-03T10:00:00Z"),
    entry("alpha", "directory", undefined, "2026-09-02T10:00:00Z"),
    entry("big.bin", "file", 999, "2026-09-01T10:00:00Z"),
  ];
  assert.deepEqual(names(sortFileEntries(entries, "name")), ["alpha", "zeta", "a.txt", "b.txt", "big.bin"]);
  assert.deepEqual(names(sortFileEntries(entries, "size")), ["alpha", "zeta", "big.bin", "a.txt", "b.txt"]);
  assert.deepEqual(names(sortFileEntries(entries, "recent")), ["alpha", "zeta", "a.txt", "b.txt", "big.bin"]);
});

test("missing size or date sorts last, never as zero or epoch", () => {
  const entries = [
    entry("unknown.txt"),
    entry("empty.txt", "file", 0, "1970-01-01T00:00:00Z"),
    entry("known.txt", "file", 5, "2026-09-03T10:00:00Z"),
  ];
  assert.deepEqual(names(sortFileEntries(entries, "size")), ["known.txt", "empty.txt", "unknown.txt"]);
  assert.deepEqual(names(sortFileEntries(entries, "recent")), ["known.txt", "empty.txt", "unknown.txt"]);
  assert.equal(formatChangedAt(undefined), null);
  assert.equal(formatChangedAt("not a date"), null);
});

test("a nonsensical size sorts with the unknown sizes, by name", () => {
  const entries = [
    entry("zeta.txt", "file", Number.NaN),
    entry("empty.txt", "file", 0),
    entry("alpha.txt", "file", -1),
    entry("known.txt", "file", 5),
    entry("beta.txt", "file", Number.POSITIVE_INFINITY),
    entry("unknown.txt"),
  ];
  assert.deepEqual(names(sortFileEntries(entries, "size")), [
    "known.txt",
    "empty.txt",
    "alpha.txt",
    "beta.txt",
    "unknown.txt",
    "zeta.txt",
  ]);
});

test("recency without any change times degrades to name order", () => {
  const entries = [entry("b.txt", "file", 1), entry("a.txt", "file", 999)];
  assert.deepEqual(names(sortFileEntries(entries, "recent")), ["a.txt", "b.txt"]);
});

test("saved choices are per project and corruption falls back to name", () => {
  assert.deepEqual(parseFileSorts('{"p1":"size","p2":"recent","p3":"bogus"}'), { p1: "size", p2: "recent" });
  assert.deepEqual(parseFileSorts("not json"), {});
  assert.deepEqual(parseFileSorts(null), {});
  assert.deepEqual(parseFileSorts('["size"]'), {});
});

test("relative dates: today and yesterday with time, then day and month, then full", () => {
  const now = new Date(2026, 8, 3, 15, 0);
  assert.match(formatChangedAt(new Date(2026, 8, 3, 9, 30).toISOString(), now), /^Today /);
  assert.match(formatChangedAt(new Date(2026, 8, 2, 9, 30).toISOString(), now), /^Yesterday /);
  assert.match(formatChangedAt(new Date(2026, 0, 12, 9, 30).toISOString(), now), /12/);
  assert.match(formatChangedAt(new Date(2024, 0, 12, 9, 30).toISOString(), now), /2024/);
});

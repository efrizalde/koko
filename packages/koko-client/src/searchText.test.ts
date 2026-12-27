import { expect, test } from "bun:test";
import { prepareSearchQuery, rankSearchMatches, searchTextMatch } from "./searchText.ts";

test("separate words match non-adjacently and highlight each word", () => {
  const match = searchTextMatch("beta notes on alpha", "alpha beta");
  expect(match).not.toBeNull();
  const text = "beta notes on alpha";
  expect(match!.ranges.map((range) => text.slice(range.start, range.end))).toEqual(["beta", "alpha"]);
  expect(searchTextMatch("beta only", "alpha beta")).toBeNull();
});

test("exact phrase highlights the phrase, quoted or not", () => {
  for (const query of ["alpha beta", '"alpha beta"']) {
    const match = searchTextMatch("the alpha beta pair", query);
    expect(match!.ranges).toEqual([{ start: 4, end: 14 }]);
  }
  // Quoting does not block the wider word match.
  expect(searchTextMatch("beta then alpha", '"alpha beta"')).not.toBeNull();
});

test("an underscore identifier matches its spaced parts, exact first in ranking", () => {
  expect(searchTextMatch("deploy script notes", "deploy_script")).not.toBeNull();
  const ranked = rankSearchMatches(
    ["deploy script notes", "the deploy_script flag"],
    (item) => item,
    prepareSearchQuery("deploy_script"),
  );
  // The identifier text is the exact match, so it leads despite input order.
  expect(ranked.map((entry) => entry.item)).toEqual(["the deploy_script flag", "deploy script notes"]);
});

test("accent folding and exact-accent preference survive word matching", () => {
  const ranked = rankSearchMatches(
    ["cafe notes plain", "café notes accented"],
    (item) => item,
    prepareSearchQuery("café notes"),
  );
  expect(ranked.map((entry) => entry.item)).toEqual(["café notes accented", "cafe notes plain"]);
  expect(searchTextMatch("notes on cafe", "café notes")).not.toBeNull();
});

import { expect, test } from "bun:test";
import { foldSearchText, matchFoldedSearchText, prepareSearchQuery, rankSearchMatches, searchTextMatch } from "./searchText.ts";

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

test("a typed Greek final sigma matches a capital sigma", () => {
  expect(searchTextMatch("ΟΔΟΣ notes", "οδος")).not.toBeNull();
  expect(searchTextMatch("οδος notes", "ΟΔΟΣ")).not.toBeNull();
  expect(foldSearchText("ΟΔΟΣ")).toBe(foldSearchText("οδος"));
});

test("a phrase matches across collapsed whitespace and highlights the whole gap", () => {
  for (const text of ["the quick  brown fox", "the quick\tbrown fox", "the quick\nbrown fox", "the quick\u00a0brown fox"]) {
    const match = searchTextMatch(text, "quick brown");
    expect(match!.exact).toBe(true);
    expect(match!.ranges).toHaveLength(1);
    expect(text.slice(match!.ranges[0]!.start, match!.ranges[0]!.end)).toBe(text.slice(4, -4));
  }
  // Extra spaces typed in the query collapse the same way.
  expect(searchTextMatch("the quick brown fox", "quick   brown")!.ranges).toEqual([{ start: 4, end: 15 }]);
  // A paragraph break is kept by the renderer, so no phrase crosses it:
  // the words still match separately, never as one highlighted phrase.
  const across = searchTextMatch("quick\n\nbrown", "quick brown");
  expect(across!.ranges).toEqual([{ start: 0, end: 5 }, { start: 7, end: 12 }]);
});

test("a pre-folded candidate matches separate words in any order", () => {
  const match = (name: string, query: string) =>
    matchFoldedSearchText(foldSearchText(name), name.normalize("NFC").toLowerCase(), prepareSearchQuery(query));
  // Branch names join words with punctuation, so a spaced query is not a phrase in the name.
  expect(match("fix-login", "fix login")).toBe(true);
  expect(match("fix-login", "login fix")).toBe(true);
  expect(match("fix-login", "fix logout")).toBeNull();
  expect(match("fix-login", "fix-login")).toBe(true);
  expect(match("cafe-fix", "café fix")).toBe(false);
  expect(match("café-fix", "café fix")).toBe(true);
  expect(match("fix-login", "  ")).toBeNull();
  expect(match("quick  brown", "quick brown")).toBe(true);
});

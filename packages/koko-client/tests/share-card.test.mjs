import assert from "node:assert/strict";
import test from "node:test";
import { buildShareCard, measureText, parseInline, shareCardNeeds } from "../src/shareCard.ts";

const palette = {
  dark: false,
  background: "#ffffff",
  surface: "#f4f4f5",
  text: "#151515",
  muted: "#6b6b70",
  faint: "#9a9aa0",
  accent: "#0969da",
  border: "#e4e4e7",
  codeText: "#151515",
  syntax: { keyword: "#6e3a9f", string: "#286a38", comment: "#8a8a90", number: "#945018" },
};

const textOf = (svg) => svg.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("needs discovery finds diagrams, formulas and images, including in quotes", () => {
  const md = "Intro ![chart](shots/a.png)\n\n```mermaid\ngraph TD\n A-->B\n```\n\n$$x^2$$\n\n> ![nested](b.jpg)\n";
  const needs = shareCardNeeds(md);
  assert.deepEqual(needs.diagrams, ["graph TD\n A-->B"]);
  assert.deepEqual(needs.formulas, ["x^2"]);
  assert.deepEqual(needs.images, ["shots/a.png", "b.jpg"]);
});

test("a diagram asset renders as a picture; without one the source shows as code", () => {
  const md = "```mermaid\ngraph TD\n A-->B\n```";
  const figure = { svg: '<svg viewBox="0 0 100 50"><rect width="100" height="50"/></svg>', width: 100, height: 50 };
  const withFigure = buildShareCard(md, palette, { diagrams: new Map([["graph TD\n A-->B", figure]]) });
  assert.match(withFigure.pages[0].svg, /<svg x=/);
  assert.doesNotMatch(textOf(withFigure.pages[0].svg), /graph TD/);
  const without = buildShareCard(md, palette, { diagrams: new Map([["graph TD\n A-->B", null]]) });
  assert.match(textOf(without.pages[0].svg), /graph TD/);
});

test("an svg fence renders as a sanitized picture; undrawable svg stays source", () => {
  const md = '```svg\n<svg viewBox="0 0 40 20"><script>alert(1)</script><rect width="40" height="20" fill="#c00" onclick="x()"/></svg>\n```';
  const { pages } = buildShareCard(md, palette);
  assert.match(pages[0].svg, /<svg x=/);
  assert.doesNotMatch(pages[0].svg, /<script/);
  assert.doesNotMatch(pages[0].svg, /onclick/);
  assert.doesNotMatch(textOf(pages[0].svg), /viewBox/);
  const broken = buildShareCard("```svg\nnot svg at all\n```", palette);
  assert.match(textOf(broken.pages[0].svg), /not svg at all/);
});

test("embedded figures are sanitized and their ids prefixed", () => {
  const md = "```mermaid\ngraph TD\n A-->B\n```";
  const figure = {
    svg: '<svg viewBox="0 0 10 10"><script>alert(1)</script><defs><marker id="m1"/></defs><path marker-end="url(#m1)" onclick="x()"/></svg>',
    width: 10,
    height: 10,
  };
  const { pages } = buildShareCard(md, palette, { diagrams: new Map([["graph TD\n A-->B", figure]]) });
  assert.doesNotMatch(pages[0].svg, /<script/);
  assert.doesNotMatch(pages[0].svg, /onclick/);
  assert.match(pages[0].svg, /id="f0-m1"/);
  assert.match(pages[0].svg, /url\(#f0-m1\)/);
});

test("message text is escaped, never markup", () => {
  const { pages } = buildShareCard('Use <b> & "quotes" carefully', palette);
  assert.doesNotMatch(pages[0].svg, /<b>/);
  assert.match(pages[0].svg, /&lt;b&gt; &amp; &quot;quotes&quot;/);
});

test("tables span the card width and keep alignment", () => {
  const md = "| A | B |\n|---|---:|\n| 1 | 22 |";
  const { pages } = buildShareCard(md, palette);
  assert.match(pages[0].svg, /<rect x="30"[^>]*width="660"/);
  assert.match(textOf(pages[0].svg), /22/);
});

test("long messages paginate with a stated page count, nothing dropped", () => {
  const md = Array.from({ length: 140 }, (_, i) => `Paragraph ${i} with enough words to fill a line of the card.`).join("\n\n");
  const card = buildShareCard(md, palette);
  assert.equal(card.paginated, true);
  assert.ok(card.pages.length >= 2);
  const all = card.pages.map((p) => textOf(p.svg)).join(" ");
  assert.match(all, /Paragraph 0\b/);
  assert.match(all, /Paragraph 139\b/);
  assert.match(card.pages[0].svg, /1 of \d+/);
  for (const page of card.pages) assert.ok(page.height <= 3600, `page height ${page.height}`);
});

test("a single long code block splits across pages instead of truncating", () => {
  const code = Array.from({ length: 400 }, (_, i) => `line${i}()`).join("\n");
  const card = buildShareCard("```ts\n" + code + "\n```", palette);
  assert.ok(card.pages.length >= 2);
  const all = card.pages.map((p) => p.svg.replace(/<[^>]+>/g, "")).join(" ");
  assert.match(all, /line0\(\)/);
  assert.match(all, /line399\(\)/);
});

test("long code lines wrap instead of overflowing", () => {
  const md = "```ts\nconst x = " + "a".repeat(300) + ";\n```";
  const { pages } = buildShareCard(md, palette);
  const tspans = [...pages[0].svg.matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].map((m) => m[1]);
  const joined = tspans.join("");
  assert.equal(joined.replace(/[^a]/g, "").length, 300);
  for (const t of tspans) assert.ok(t.length <= 90, `segment ${t.length} chars`);
});

test("wrapped lines never exceed the content width by measurement", () => {
  const md = "word ".repeat(80).trim() + "\n\n" + "supercalifragilisticexpialidocious ".repeat(10);
  const { pages } = buildShareCard(md, palette);
  // Every text run starts inside the card and its measured end stays within the padding.
  for (const match of pages[0].svg.matchAll(/<text x="([\d.]+)"[^>]*font-size="([\d.]+)"[^>]*>([^<]*)<\/text>/g)) {
    const x = Number(match[1]);
    const size = Number(match[2]);
    const end = x + measureText(match[3], size);
    assert.ok(end <= 720 - 30 + 1, `run ends at ${end}: ${match[3].slice(0, 30)}`);
  }
});

test("inline parsing keeps labels, drops link targets and html tags", () => {
  const runs = parseInline("a [label](https://example.com/x) <em>b</em> `c` **d**");
  const text = runs.map((r) => r.text).join("");
  assert.equal(text, "a label b c d");
  assert.equal(runs.find((r) => r.text === "label")?.link, true);
  assert.equal(runs.find((r) => r.text === "c")?.code, true);
  assert.equal(runs.find((r) => r.text === "d")?.bold, true);
});

test("plain mode keeps the user's words literal", () => {
  const { pages } = buildShareCard("**not bold** and `not code`", palette, {}, { plain: true });
  assert.match(textOf(pages[0].svg), /\*\*not bold\*\*/);
});

test("an unresolved image becomes a labeled placeholder, a resolved one a picture", () => {
  const md = "![the chart](chart.png)";
  const missing = buildShareCard(md, palette, { images: new Map([["chart.png", null]]) });
  assert.match(textOf(missing.pages[0].svg), /the chart/);
  const present = buildShareCard(md, palette, {
    images: new Map([["chart.png", { dataUri: "data:image/png;base64,AAAA", width: 400, height: 200 }]]),
  });
  assert.match(present.pages[0].svg, /<image[^>]*data:image\/png/);
});

test("formulas typeset when a figure is given, else show TeX", () => {
  const md = "$$E = mc^2$$";
  const figure = { svg: '<svg viewBox="0 0 80 20"><path d="M0 0h80v20H0z"/></svg>', width: 80, height: 20 };
  const typeset = buildShareCard(md, palette, { formulas: new Map([["E = mc^2", figure]]) });
  assert.match(typeset.pages[0].svg, /<svg x=/);
  const fallback = buildShareCard(md, palette, { formulas: new Map([["E = mc^2", null]]) });
  assert.match(textOf(fallback.pages[0].svg), /E = mc\^2/);
});

test("task lists draw checkboxes, quotes keep their label", () => {
  const md = "- [x] done\n- [ ] todo\n\n> [!WARNING]\n> careful";
  const { pages } = buildShareCard(md, palette);
  assert.match(pages[0].svg, /<path d="M [\d.]+ [\d.]+ l 2\.6 2\.6/);
  assert.match(textOf(pages[0].svg), /Warning/);
  assert.match(textOf(pages[0].svg), /careful/);
});

test("empty and whitespace messages still produce one page", () => {
  const card = buildShareCard("   \n\n", palette);
  assert.equal(card.pages.length, 1);
  assert.equal(card.paginated, false);
});

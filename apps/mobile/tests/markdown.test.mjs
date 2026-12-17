import assert from "node:assert/strict";
import test from "node:test";
import {
  IMAGE_TALLEST_ASPECT,
  imageFrameSize,
  imagePlaceholderText,
  isRemoteImage,
  localImagePath,
  matchImageParagraph,
  splitImages,
  streamingTail,
  tableCells,
  tableColumnWidths,
} from "../src/ui/markdownModel.ts";
import { linkifyBareUrls, repairTables, resolveWikiLinks, splitAlerts } from "../../../packages/koko-client/src/mdDialects.ts";

test("a paragraph that is one image matches with its caption and path", () => {
  assert.deepEqual(matchImageParagraph("![Caption](shots/a.png)"), { alt: "Caption", target: "shots/a.png" });
  assert.deepEqual(matchImageParagraph("![](https://x.test/a.webp)"), { alt: "", target: "https://x.test/a.webp" });
  assert.deepEqual(matchImageParagraph("![Home](~/Pictures/a.jpg)"), { alt: "Home", target: "~/Pictures/a.jpg" });
  assert.deepEqual(matchImageParagraph("![Abs](/Users/me/a.gif \"title\")"), { alt: "Abs", target: "/Users/me/a.gif" });
});

test("angle brackets carry paths with spaces and parentheses", () => {
  assert.deepEqual(matchImageParagraph("![x](<My shots/a (1).png>)"), { alt: "x", target: "My shots/a (1).png" });
});

test("text around an image is not an image paragraph and splits cleanly", () => {
  assert.equal(matchImageParagraph("See ![x](a.png) here"), null);
  assert.deepEqual(splitImages("See ![x](a.png) here"), [
    { text: "See" },
    { image: { alt: "x", target: "a.png" } },
    { text: "here" },
  ]);
  assert.deepEqual(splitImages("no images [link](a.png)"), []);
});

test("several images on their own lines stay separate and in order", () => {
  const parts = splitImages("![a](1.png)\n![b](2.png)");
  assert.deepEqual(parts.map((p) => ("image" in p ? p.image.target : p.text)), ["1.png", "2.png"]);
});

test("a video line becomes a file link and an image stays an image", () => {
  assert.deepEqual(splitImages("![Demo](out/demo.mp4)"), [{ text: "[Demo](out/demo.mp4)" }]);
  assert.deepEqual(splitImages("![](<My clips/a (1).MOV>)"), [{ text: "[a (1).MOV](My clips/a %281%29.MOV)" }]);
  assert.deepEqual(splitImages("![](https://x.test/v/clip.webm?t=1)"), [{ text: "[clip.webm](https://x.test/v/clip.webm?t=1)" }]);
  assert.deepEqual(splitImages("![x](shots/a.png)"), [{ image: { alt: "x", target: "shots/a.png" } }]);
});

test("remote and local targets are told apart; other schemes are refused", () => {
  assert.equal(isRemoteImage("HTTPS://x.test/a.png"), true);
  assert.equal(isRemoteImage("a.png"), false);
  assert.equal(localImagePath("shots/a.png"), "shots/a.png");
  assert.equal(localImagePath("/abs/a.png"), "/abs/a.png");
  assert.equal(localImagePath("~/a.png"), "~/a.png");
  assert.equal(localImagePath("file:///Users/me/a.png"), "file:///Users/me/a.png");
  assert.equal(localImagePath("C:\\shots\\a.png"), "C:\\shots\\a.png");
  assert.equal(localImagePath("data:image/png;base64,AAAA"), null);
  assert.equal(localImagePath("javascript:alert(1)"), null);
  assert.equal(localImagePath(" "), null);
});

test("a placeholder reads the caption, else the file name, never a bare mark", () => {
  assert.equal(imagePlaceholderText({ alt: "Chart", target: "a.png" }), "Chart");
  assert.equal(imagePlaceholderText({ alt: "", target: "dir/shot.png" }), "shot.png");
  assert.equal(imagePlaceholderText({ alt: "", target: "" }), "Image");
});

test("a tall image keeps its aspect at the height cap, narrower than the column", () => {
  // A phone screenshot, 1170x2532: taller than the cap at either column width.
  const tall = 1170 / 2532;
  for (const column of [320, 640]) {
    const frame = imageFrameSize(tall, column);
    assert.equal(frame.height, column / IMAGE_TALLEST_ASPECT);
    assert.ok(frame.width < column);
    assert.ok(Math.abs(frame.width / frame.height - tall) < 1e-9);
  }
});

test("wide and square images take the full column width at their aspect", () => {
  for (const column of [320, 640]) {
    assert.deepEqual(imageFrameSize(16 / 9, column), { width: column, height: column / (16 / 9) });
    assert.deepEqual(imageFrameSize(1, column), { width: column, height: column });
    // Exactly at the cap: full width, capped height, no narrowing.
    assert.deepEqual(imageFrameSize(IMAGE_TALLEST_ASPECT, column), { width: column, height: column / IMAGE_TALLEST_ASPECT });
  }
});

test("an image frame needs a known aspect and a measured column", () => {
  assert.equal(imageFrameSize(undefined, 320), null);
  assert.equal(imageFrameSize(0, 320), null);
  assert.equal(imageFrameSize(1, 0), null);
});

test("table cells split on pipes, keep escaped pipes and ragged rows", () => {
  assert.deepEqual(tableCells("| a | b | c |"), ["a", "b", "c"]);
  assert.deepEqual(tableCells("a | b\\|c"), ["a", "b|c"]);
});

test("columns keep a readable minimum and widen only for long words", () => {
  const rows = [["Scenario", "fps"], ["short words that wrap", "a-very-long-unbreakable-identifier-name-here"]];
  const widths = tableColumnWidths(rows);
  assert.equal(widths[0], 180);
  assert.ok(widths[1] > 180 && widths[1] <= 260);
  assert.equal(tableColumnWidths([["a", "b"], ["c"]]).length, 2);
});


test("mobile transcript dialects: alerts, repaired tables, wiki links, bare URLs (#55)", () => {
  const segments = splitAlerts("> [!WARNING]\n> Watch out");
  assert.deepEqual(segments, [{ kind: "alert", alert: "warning", body: "Watch out" }]);
  assert.equal(repairTables("| A | B | C |\n| --- |\n| 1 | 2 | 3 |\n"), "| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n");
  const resolve = (target) => (target === "Release Notes" ? "koko://note/abc" : null);
  assert.equal(
    resolveWikiLinks("[[Release Notes]] and [[Missing]]", resolve, { unknown: "plain" }),
    "[Release Notes](<koko://note/abc>) and Missing",
  );
  assert.equal(linkifyBareUrls("See https://example.com/path。", { all: true }), "See [https://example.com/path](https://example.com/path)。");
});

test("a partial table row waits as plain text and cannot resize completed rows (#206)", () => {
  const head = "Results:\n\n| Name | Value |\n| --- | --- |\n| alpha | 1 |\n";
  for (const partial of ["| be", "| beta | a-very-long-unbreakable-identifier-still-arriving"]) {
    const tail = streamingTail(head + partial, false);
    assert.equal(tail.rich, head);
    assert.equal(tail.held, partial);
  }
  const widths = (rich) =>
    tableColumnWidths(rich.trim().split("\n").slice(3).filter((line) => !/^\| ---/.test(line)).map(tableCells));
  assert.deepEqual(widths(streamingTail(head + "| beta | a-very-long-unbreakable-identifier-still-arriving", false).rich), widths(head));
});

test("a table swaps in once its delimiter and rows complete (#206)", () => {
  assert.deepEqual(streamingTail("| Name | Value", false), { rich: "", held: "| Name | Value" });
  assert.deepEqual(streamingTail("Intro\n\n| Name | Value |\n| --- | --", false), {
    rich: "Intro\n\n",
    held: "| Name | Value |\n| --- | --",
  });
  const complete = "| Name | Value |\n| --- | --- |\n| alpha | 1 |\n";
  assert.deepEqual(streamingTail(complete, false), { rich: complete, held: "" });
  assert.deepEqual(streamingTail(complete + "\nNext", false), { rich: complete + "\nNext", held: "" });
});

test("stopping mid-table renders the partial block in final form, never hidden (#206)", () => {
  const stopped = "| Name | Value |\n| --- | --- |\n| alpha | par";
  assert.deepEqual(streamingTail(stopped, true), { rich: stopped, held: "" });
});

test("a reply ending inside a fence shows its code live and settled (#206)", () => {
  const open = "Before\n\n```ts\nconst value = par";
  assert.deepEqual(streamingTail(open, false), { rich: open, held: "" });
  assert.deepEqual(streamingTail(open, true), { rich: open, held: "" });
  const mermaid = "```mermaid\ngraph TD\n  A --> par";
  assert.deepEqual(streamingTail(mermaid, false), { rich: mermaid, held: "" });
  // Only the opener line waits; once it lands the code block is live.
  assert.deepEqual(streamingTail("Before\n\n```ts", false), { rich: "Before\n\n", held: "```ts" });
  const finished = "```ts\nconst value = 1;\n```";
  assert.deepEqual(streamingTail(finished, false), { rich: finished, held: "" });
});

test("list, quote and heading lines wait plain; prose and completed lines do not (#206)", () => {
  assert.deepEqual(streamingTail("- done\n- still typ", false), { rich: "- done\n", held: "- still typ" });
  assert.deepEqual(streamingTail("- done\n  continuation typ", false), { rich: "- done\n", held: "  continuation typ" });
  assert.deepEqual(streamingTail("> quoted\n> still typ", false), { rich: "> quoted\n", held: "> still typ" });
  assert.deepEqual(streamingTail("Intro\n\n## Still typ", false), { rich: "Intro\n\n", held: "## Still typ" });
  assert.deepEqual(streamingTail("## Done\n", false), { rich: "## Done\n", held: "" });
  const prose = "A plain sentence still typ";
  assert.deepEqual(streamingTail(prose, false), { rich: prose, held: "" });
  assert.deepEqual(streamingTail("- done\n- settled mid-line", true), {
    rich: "- done\n- settled mid-line",
    held: "",
  });
});

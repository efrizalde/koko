import assert from "node:assert/strict";
import test from "node:test";
import {
  cellHtml,
  cellText,
  hasTable,
  splitTables,
  tableCopyPayload,
  tableCsv,
  tableHtml,
  tableMarkdown,
  tableTsv,
} from "../src/tableCopy.ts";

const SOURCE = [
  "Before.",
  "",
  "| Name | Score | Notes |",
  "| :--- | ---: | :---: |",
  "| `a\\|b` | 3 | [docs](https://example.com/a_(b)) |",
  "| x \\| y | 4 | plain, with comma |",
  "| **bold** | 5 | say \"hi\" |",
  "",
  "After.",
].join("\n");

function onlyTable(text) {
  const segment = splitTables(text).find((s) => s.kind === "table");
  assert.ok(segment && segment.kind === "table", "no table found");
  return segment.table;
}

test("splitTables finds a table between prose and keeps the text whole", () => {
  const segments = splitTables(SOURCE);
  assert.deepEqual(segments.map((s) => s.kind), ["text", "table", "text"]);
  assert.equal(segments.map((s) => s.text).join("\n"), SOURCE);
  const table = onlyTable(SOURCE);
  assert.deepEqual(table.header, ["Name", "Score", "Notes"]);
  assert.deepEqual(table.alignments, ["left", "right", "center"]);
  assert.equal(table.rows.length, 3);
});

test("a table inside a blockquote is found through its markers", () => {
  const quoted = ["> Plan:", ">", "> | Step | Owner |", "> | --- | --- |", "> | Ship | Ana |"].join("\n");
  const segments = splitTables(quoted);
  assert.deepEqual(segments.map((s) => s.kind), ["text", "table"]);
  const table = onlyTable(quoted);
  assert.deepEqual(table.header, ["Step", "Owner"]);
  assert.deepEqual(table.rows, [["Ship", "Ana"]]);
  // The rendering text keeps the quote markers; the parsed source does not.
  assert.ok(segments[1].text.includes("> | Step | Owner |"));
  assert.ok(!table.source.includes(">"));
});

test("tables inside code fences are not tables, and a half-arrived delimiter is not a table yet", () => {
  const fenced = ["```", "| A | B |", "| --- | --- |", "| 1 | 2 |", "```"].join("\n");
  assert.equal(hasTable(fenced), false);
  // A fence line with an info string inside a fence does not close it, so
  // the table in the example stays code; the bare fence after it closes,
  // and a table past the close splits out again.
  const nested = ["```md", "example:", "```md", "| A | B |", "| --- | --- |", "| 1 | 2 |", "```", "", "| C | D |", "| --- | --- |", "| 3 | 4 |"].join("\n");
  assert.deepEqual(splitTables(nested).map((s) => s.kind), ["text", "table"]);
  assert.deepEqual(onlyTable(nested).header, ["C", "D"]);
  // A backtick in the info string means the line never opened a fence.
  assert.equal(hasTable("```a`b\n| A | B |\n| --- | --- |\n| 1 | 2 |"), true);
  assert.equal(hasTable("| A | B |\n| --"), false);
  assert.equal(hasTable("| A | B |\n| --- | --- |"), true);
});

test("ragged rows pad to the header width and two tables both split out", () => {
  const table = onlyTable("| A | B | C |\n| --- | --- | --- |\n| 1 |\n| 1 | 2 | 3 | 4 |");
  assert.deepEqual(table.rows, [["1", "", ""], ["1", "2", "3"]]);
  const text = "| A | B |\n| --- | --- |\n| 1 | 2 |\n\nmiddle\n\n| C | D |\n| --- | --- |\n| 3 | 4 |";
  assert.deepEqual(splitTables(text).map((s) => s.kind), ["table", "text", "table"]);
});

test("cell text: code, links, images and emphasis read as their text", () => {
  assert.equal(cellText("`a|b`"), "a|b");
  assert.equal(cellText("[docs](https://example.com/a_(b))"), "docs (https://example.com/a_(b))");
  assert.equal(cellText("[https://example.com](https://example.com)"), "https://example.com");
  assert.equal(cellText("![chart](img.png)"), "chart");
  assert.equal(cellText("**bold** and *calm*"), "bold and calm");
  assert.equal(cellText("a<br>b"), "a b");
  assert.equal(cellText("<https://example.com/x>"), "https://example.com/x");
});

test("cell html keeps code, links and emphasis as elements and escapes the rest", () => {
  assert.equal(cellHtml("`a<b`"), "<code>a&lt;b</code>");
  assert.equal(cellHtml("[docs](https://example.com/?a=1&b=2)"), '<a href="https://example.com/?a=1&amp;b=2">docs</a>');
  assert.equal(cellHtml("**bold**"), "<strong>bold</strong>");
  assert.equal(cellHtml("1 < 2 & 3"), "1 &lt; 2 &amp; 3");
});

test("Markdown round-trips the source segment exactly", () => {
  assert.equal(
    tableMarkdown(onlyTable(SOURCE)),
    ["| Name | Score | Notes |", "| :--- | ---: | :---: |", "| `a\\|b` | 3 | [docs](https://example.com/a_(b)) |", "| x \\| y | 4 | plain, with comma |", "| **bold** | 5 | say \"hi\" |"].join("\n"),
  );
});

test("CSV follows RFC 4180 quoting with CRLF rows", () => {
  assert.equal(
    tableCsv(onlyTable(SOURCE)),
    ["Name,Score,Notes", "a|b,3,docs (https://example.com/a_(b))", 'x | y,4,"plain, with comma"', 'bold,5,"say ""hi"""'].join("\r\n"),
  );
  const multiline = onlyTable("| A | B |\n| --- | --- |\n| one<br>two | x |");
  // <br> reads as a space in plain text, so no quoting is needed here.
  assert.equal(tableCsv(multiline), "A,B\r\none two,x");
});

test("spreadsheet text is tab-separated with tabs and breaks flattened", () => {
  assert.equal(
    tableTsv(onlyTable(SOURCE)),
    ["Name\tScore\tNotes", "a|b\t3\tdocs (https://example.com/a_(b))", "x | y\t4\tplain, with comma", "bold\t5\tsay \"hi\""].join("\n"),
  );
});

test("formula-looking cells are guarded in CSV and TSV only", () => {
  const sneaky = onlyTable("| A | B |\n| --- | --- |\n| =2+2 | @SUM(A1) |");
  assert.ok(tableCsv(sneaky).includes("'=2+2,'@SUM(A1)"));
  assert.ok(tableTsv(sneaky).includes("'=2+2\t'@SUM(A1)"));
  assert.ok(tableMarkdown(sneaky).includes("| =2+2 |"));
});

test("HTML is a real table with alignments and rich cells", () => {
  assert.equal(
    tableHtml(onlyTable(SOURCE)),
    '<table><thead><tr><th style="text-align:left">Name</th><th style="text-align:right">Score</th><th style="text-align:center">Notes</th></tr></thead>' +
      '<tbody><tr><td style="text-align:left"><code>a|b</code></td><td style="text-align:right">3</td><td style="text-align:center"><a href="https://example.com/a_(b)">docs</a></td></tr>' +
      '<tr><td style="text-align:left">x | y</td><td style="text-align:right">4</td><td style="text-align:center">plain, with comma</td></tr>' +
      '<tr><td style="text-align:left"><strong>bold</strong></td><td style="text-align:right">5</td><td style="text-align:center">say &quot;hi&quot;</td></tr></tbody></table>',
  );
});

test("payloads: HTML carries the TSV fallback, others are text only", () => {
  const table = onlyTable(SOURCE);
  assert.deepEqual(tableCopyPayload(table, "html"), { text: tableTsv(table), html: tableHtml(table) });
  assert.deepEqual(tableCopyPayload(table, "csv"), { text: tableCsv(table) });
  assert.equal(tableCopyPayload(table, "markdown").html, undefined);
});

test("exporting a table preserves a formula's raw TeX in every format", () => {
  const table = onlyTable(
    ["| Formula | Note |", "| --- | --- |", "| $x^2$ | \\(\\alpha+\\beta\\) |", "| $$y$$ | \\[z\\] |", "| $5 and $10 | **$a*b$** |"].join("\n"),
  );
  for (const format of ["markdown", "csv", "spreadsheet"]) {
    const { text } = tableCopyPayload(table, format);
    assert.ok(text.includes("$x^2$"), format);
    assert.ok(text.includes("\\(\\alpha+\\beta\\)"), format);
    assert.ok(text.includes("$$y$$"), format);
    assert.ok(text.includes("\\[z\\]"), format);
    assert.ok(text.includes("$5 and $10"), format);
  }
  assert.ok(tableCopyPayload(table, "html").html.includes("\\(\\alpha+\\beta\\)"));
  assert.equal(cellText("**$a*b$**"), "$a*b$");
  assert.equal(cellHtml("$a<b$"), "$a&lt;b$");
});

test("checkbox cells copy their state to CSV, spreadsheet and HTML, Markdown unchanged", () => {
  const source = [
    "| Task | Done |",
    "| --- | --- |",
    '| Ship | <input type="checkbox" checked> |',
    '| Wait | <input type="checkbox"> |',
  ].join("\n");
  const table = onlyTable(source);
  assert.equal(tableCsv(table), "Task,Done\r\nShip,[x]\r\nWait,[ ]");
  assert.equal(tableTsv(table), "Task\tDone\nShip\t[x]\nWait\t[ ]");
  const html = tableCopyPayload(table, "html");
  assert.equal(html.text, tableTsv(table));
  assert.ok(html.html.includes("<td>[x]</td>"), html.html);
  assert.ok(html.html.includes("<td>[ ]</td>"), html.html);
  assert.equal(tableMarkdown(table), source);
});

test("checkbox state reads the checked attribute in any spelling, beside a label", () => {
  assert.equal(cellText('<INPUT CHECKED type="checkbox" disabled> Ship'), "[x] Ship");
  assert.equal(cellText("<input type='checkbox' checked='' /> Ship"), "[x] Ship");
  assert.equal(cellText("<input type=checkbox checked=checked>Ship"), "[x] Ship");
  assert.equal(cellText('<input type="checkbox" data-note="checked"> Ship'), "[ ] Ship");
  assert.equal(cellHtml('<input type="checkbox" checked> Ship'), "[x] Ship");
});

test("a task-list item in a cell is not double-marked and other inputs leak nothing", () => {
  const table = onlyTable(
    ["| Task | Done |", "| --- | --- |", "| Ship | - [x] shipped |", '| Wait | <input type="text" value="secret"> |'].join("\n"),
  );
  const csv = tableCsv(table);
  assert.equal(csv.match(/\[x\]/g).length, 1, csv);
  assert.ok(!csv.includes("secret"), csv);
  assert.ok(!tableHtml(table).includes("secret"));
  // A checkbox written as code stays literal text, not a state.
  assert.equal(cellText('`<input type="checkbox" checked>`'), '<input type="checkbox" checked>');
});

test("an escaped backslash before a pipe does not hide the cell split", () => {
  // In the Markdown source the row reads: | a \\| b |
  // The doubled backslash is one literal backslash, so the pipe after it
  // is the delimiter and b is its own cell.
  const table = onlyTable("| A | B |\n| --- | --- |\n| a \\\\| b |");
  assert.deepEqual(table.rows, [["a \\\\", "b"]]);
  assert.equal(tableCsv(table), "A,B\r\na \\,b");
  // A lone escaped pipe still stays inside its cell.
  const escaped = onlyTable("| A | B |\n| --- | --- |\n| a \\| b | c |");
  assert.deepEqual(escaped.rows, [["a | b", "c"]]);
});

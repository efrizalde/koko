import assert from "node:assert/strict";
import test from "node:test";
import { chatLink, kokoRef, kokoRefsIn, splitKokoRefs } from "../src/chatLinks.ts";
import { createHistoryPagingGate, EARLIER_HISTORY_ENTRIES, EARLIER_HISTORY_PAGE, historyPageShowedNothing, historyTop, openAnchor, openingGapFilled } from "../src/historyPaging.ts";

test("chat references separate connected files from external URLs and preserve location suffixes", () => {
  for (const [input, path, line] of [
    ["2026-09-10-hermes-prompt.md", "2026-09-10-hermes-prompt.md"],
    ["./docs/guide.md", "./docs/guide.md"],
    ["<docs/My File.md>", "docs/My File.md"],
    ["docs/My%20File.ts:12:3", "docs/My File.ts", 12],
    ["/workspace/src/main.rs#L7-L12", "/workspace/src/main.rs", 7],
    ["file:///workspace/My%20File.md#L9", "/workspace/My File.md", 9],
    ["C:\\workspace\\file.ts:3", "C:\\workspace\\file.ts", 3],
  ]) assert.deepEqual(chatLink(input), { kind: "file", path, ...(line ? { line } : {}) });
  for (const url of ["https://example.com/a.md#L10", "http://localhost:8080/a", "mailto:hello@example.com"])
    assert.deepEqual(chatLink(url), { kind: "external", url });
  for (const url of ["javascript:alert(1)", "data:text/html,hi", "file://another-host/a", "//another-host/a", "%00file", "file%zz"])
    assert.deepEqual(chatLink(url), { kind: "unsupported" });
  assert.deepEqual(chatLink("#overview"), { kind: "anchor", id: "overview" });
  assert.deepEqual(chatLink("../guide.md", "docs/sub/start.md"), { kind: "file", path: "docs/sub/../guide.md" });
  assert.deepEqual(chatLink("/workspace/other.md", "docs/start.md"), { kind: "file", path: "/workspace/other.md" });
});

const NOTE = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const TASK = "0199A1B2-C3D4-7E5F-8A9B-FFFFFFFFFFFF";

test("koko note and task links classify as references, other koko URIs stay unsupported", () => {
  assert.deepEqual(chatLink(`koko://note/${NOTE}`), { kind: "koko", target: "note", id: NOTE });
  assert.deepEqual(chatLink(`<koko://task/${TASK}/>`), { kind: "koko", target: "task", id: TASK.toLowerCase() });
  assert.deepEqual(kokoRef(` KOKO://Task/${NOTE} `), { target: "task", id: NOTE });
  for (const url of ["koko://note/7b0c", "koko://computer", "koko://pair?code=1", `koko://note/${NOTE}/extra`, `koko://note/${NOTE}?x=1`, `xkoko://note/${NOTE}`])
    assert.deepEqual(chatLink(url), { kind: "unsupported" }, url);
  assert.equal(kokoRef("https://example.com"), null);
});

test("koko folder links stay local paths instead of going to the OS URL handler", () => {
  assert.deepEqual(chatLink("koko://folder/docs%2FMy%20Folder%20%282%29"), { kind: "folder", path: "docs/My Folder (2)" });
  assert.deepEqual(chatLink("koko://folder/C%3A%5CUsers%5Cada%5CDownloads"), { kind: "folder", path: "C:\\Users\\ada\\Downloads" });
});

test("koko thread links resolve, with or without the machine", () => {
  assert.deepEqual(chatLink(`koko://thread/${NOTE}`), { kind: "thread", threadId: NOTE });
  assert.deepEqual(chatLink(`koko://thread/${NOTE}`), { kind: "thread", threadId: NOTE });
  assert.deepEqual(chatLink(`koko://thread/satyamas/${NOTE}`), { kind: "thread", threadId: NOTE, machineId: "satyamas" });
  assert.deepEqual(chatLink(`koko://thread/${NOTE}/extra`), { kind: "unsupported" });
  assert.deepEqual(chatLink(`koko://thread/${NOTE}?seq=7`), { kind: "thread", threadId: NOTE, seq: 7 });
});

test("bare koko references are found in running text and keep their punctuation outside", () => {
  assert.deepEqual(splitKokoRefs("no refs here"), [{ text: "no refs here" }]);
  const parts = splitKokoRefs(`Filed koko://task/${TASK}, see (koko://note/${NOTE}).`);
  assert.deepEqual(parts.map((p) => p.text), ["Filed ", `koko://task/${TASK}`, ", see (", `koko://note/${NOTE}`, ")."]);
  assert.deepEqual(parts[1].ref, { target: "task", id: TASK.toLowerCase() });
  assert.equal(splitKokoRefs(`https://example.com/koko://note/${NOTE}`).length, 1);
  assert.equal(splitKokoRefs(`koko://note/${NOTE}-more`).length, 1);
});

test("a message references an item as a link, a bare URI or inline code, but not inside a fenced block", () => {
  assert.deepEqual(kokoRefsIn(null), []);
  assert.deepEqual(kokoRefsIn("Nothing to see"), []);
  assert.deepEqual(kokoRefsIn(`Filed [ADE-12 Title](koko://task/${TASK}).`), [{ target: "task", id: TASK.toLowerCase() }]);
  assert.deepEqual(kokoRefsIn(`Saved \`koko://note/${NOTE}\` for later`), [{ target: "note", id: NOTE }]);
  assert.deepEqual(kokoRefsIn(`Open koko://note/${NOTE}\n\nand again [x](koko://note/${NOTE.toUpperCase()})`), [{ target: "note", id: NOTE }]);
  assert.deepEqual(kokoRefsIn(["Example:", "```md", `[x](koko://note/${NOTE})`, "```", "", `~~~~`, `koko://task/${TASK}`, "~~~~"].join("\n")), []);
  assert.deepEqual(kokoRefsIn(["```", "unclosed", `koko://note/${NOTE}`].join("\n")), []);
  assert.deepEqual(kokoRefsIn(["```", "x", "```", `koko://note/${NOTE}`].join("\n")), [{ target: "note", id: NOTE }]);
  assert.deepEqual(kokoRefsIn("koko://note/not-a-uuid"), []);
  // The scheme and target read case-insensitively, as a bare reference does,
  // so an answer naming one in capitals still counts as mentioning it.
  assert.deepEqual(kokoRefsIn(`Filed KOKO://Task/${TASK}.`), [{ target: "task", id: TASK.toLowerCase() }]);
});

test("history prefetch waits for reading intent and loads each nearby cursor once", () => {
  const gate = createHistoryPagingGate();
  assert.equal(EARLIER_HISTORY_ENTRIES, 120);
  assert.equal(gate.claim(100, 300, 600, false), false, "initial layout does not fetch history");
  assert.equal(gate.claim(100, 1500, 600, true), false, "distant history stays unloaded");
  assert.equal(gate.claim(100, 900, 600, true), true, "start before the visible boundary");
  assert.equal(gate.claim(100, 0, 600, true), false, "no duplicate calls or automatic retry loop");
  assert.equal(gate.claim(50, 1400, 600, true), false, "prepended history moves the boundary away");
  assert.equal(gate.claim(50, 900, 600, true), true, "browsing continues across pages");
  assert.equal(gate.claim(null, 0, 600, true), false, "oldest page stops loading");
  assert.equal(gate.claim(20, 0, 0, true), false, "hidden viewport does not fetch");
});

test("older pages ask for whole turns, and a page inside one turn shows the reader nothing", () => {
  assert.deepEqual(EARLIER_HISTORY_PAGE, { transcript_limit: EARLIER_HISTORY_ENTRIES, whole_turns: true, transcript_only: true });
  const work = (turnId, count) => Array.from({ length: count }, () => ({ turnId, kind: "tool" }));
  const middle = [...work("b", 120), { turnId: "c", kind: "user" }];
  assert.deepEqual(historyTop(middle), { key: "b", prompt: false });
  const deeper = [...work("b", 240), ...middle];
  assert.equal(historyPageShowedNothing(historyTop(middle), historyTop(deeper)), true, "more of the same turn");
  const prompt = [{ turnId: "b", kind: "user" }, ...deeper];
  assert.equal(historyPageShowedNothing(historyTop(deeper), historyTop(prompt)), false, "the turn's prompt appeared");
  const older = [...work("a", 3), ...prompt];
  assert.equal(historyPageShowedNothing(historyTop(prompt), historyTop(older)), false, "an older turn appeared");
  assert.deepEqual(historyTop([]), { key: "", prompt: false });
});

test("thread row disclosure hides branches without losing orphan or selected threads", async () => {
  const { nestedThreadRows } = await import("../src/threadRows.ts");
  const threads = [{ id: "root" }, { id: "child", parent_thread_id: "root" }, { id: "leaf", parent_thread_id: "child" }, { id: "orphan", parent_thread_id: "gone" }];
  assert.deepEqual(nestedThreadRows(threads, {}).map(row => row.thread.id), ["root", "orphan"]);
  assert.deepEqual(nestedThreadRows(threads, { root: true }).map(row => row.thread.id), ["root", "child", "orphan"]);
  assert.deepEqual(nestedThreadRows(threads, {}, "leaf").map(row => row.thread.id), ["root", "child", "leaf", "orphan"]);
  assert.deepEqual(nestedThreadRows(threads, { root: false }, "leaf").map(row => row.thread.id), ["root", "orphan"]);
  assert.equal(nestedThreadRows([{id:"a",parent_thread_id:"b"},{id:"b",parent_thread_id:"a"}], {a:true,b:true}).length, 2);
});

test("a destination packing several file URIs opens the first, with its line anchor (#414)", () => {
  for (const [input, path, line] of [
    ["file:///work/a.ts#L3,file:///work/b.ts", "/work/a.ts", 3],
    ["file:///work/a.ts#L3, file:///work/b.ts#L9", "/work/a.ts", 3],
    ["file:///work/a.ts;file:///work/b.ts", "/work/a.ts"],
    ["<file:///work/a.ts:12 file:///work/b.ts>", "/work/a.ts", 12],
    ["file:///work/a.ts%2Cfile:///work/b.ts", "/work/a.ts"],
    ["file:///work/a.ts%3Bfile:///work/b.ts", "/work/a.ts"],
    ["file:///work/a.ts%20file:///work/b.ts", "/work/a.ts"],
    ["file:///work/a.ts#L1,file:///work/b.ts,file:///work/c.ts", "/work/a.ts", 1],
    ["file:///C:/work/a.ts#L4,file:///D:/work/b.ts", "C:/work/a.ts", 4],
    ["src/a.ts#L5,file:///work/b.ts", "src/a.ts", 5],
  ]) assert.deepEqual(chatLink(input), { kind: "file", path, ...(line ? { line } : {}) }, input);
});

test("a scheme-like directory with no separator before it, or a web URL, is not cut", () => {
  assert.deepEqual(chatLink("file:///work/file://cache/a.ts#L2"), { kind: "file", path: "/work/file://cache/a.ts", line: 2 });
  assert.deepEqual(chatLink("/work/http:/mirror/a.ts"), { kind: "file", path: "/work/http:/mirror/a.ts" });
  assert.deepEqual(chatLink("file:///work/a,b.ts"), { kind: "file", path: "/work/a,b.ts" });
  const url = "https://example.com/?files=a.ts,file:///b.ts";
  assert.deepEqual(chatLink(url), { kind: "external", url });
});

test("opening at the last message is opt-in and yields to restore and notifications", () => {
  const long = { enabled: true, restored: false, replyHeight: 2000, viewportHeight: 800 };
  assert.equal(openAnchor(long), "last-message");
  assert.equal(openAnchor({ ...long, enabled: false }), "tail", "off by default behaves as today");
  assert.equal(openAnchor({ ...long, restored: true }), "restore", "a scrolled-up place wins");
  assert.equal(openAnchor({ ...long, notification: true }), "tail", "notification opens are unchanged");
  assert.equal(openAnchor({ ...long, replyHeight: 800 }), "tail", "a short reply stays at the end");
  assert.equal(openAnchor({ ...long, viewportHeight: 0 }), "tail", "unmeasured viewport does not guess");
});

test("the opening gap clears only when paging reaches its starting message", () => {
  const gap = { after_seq: 4 };
  assert.equal(openingGapFilled(gap, 16), false);
  assert.equal(openingGapFilled(gap, 5), false);
  assert.equal(openingGapFilled(gap, 4), true);
  assert.equal(openingGapFilled(gap, null), true);
  assert.equal(openingGapFilled(null, 16), false);
});

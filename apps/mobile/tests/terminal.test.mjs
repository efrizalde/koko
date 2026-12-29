import assert from "node:assert/strict";
import test from "node:test";
import { terminalEdit } from "../src/lib/terminalInput.ts";
import { isTerminalQueryReply } from "../src/lib/terminalReply.ts";

test("native keyboard edits send only new text, deletion or a replacement", () => {
  assert.equal(terminalEdit("ec", "echo"), "ho");
  assert.equal(terminalEdit("echo", "ech"), "\x7f");
  assert.equal(terminalEdit("abc", "ax"), "\x7f\x7fx");
  assert.equal(terminalEdit("echo ", "echo hello world"), "hello world");
  assert.equal(terminalEdit("same", "same"), "");
});
test("Unicode composition edits do not send isolated surrogate halves", () => {
  assert.equal(terminalEdit("😀", "😃"), "\x7f😃");
  assert.equal(terminalEdit("word😀", "word"), "\x7f");
  assert.equal(terminalEdit("か", "漢"), "\x7f漢");
});
test("query replies are told apart from typing", () => {
  // Device attributes, cursor position, status, kitty flags, mode and size
  // reports, version and color answers: all emulator generated.
  for (const reply of [
    "\x1b[?62;22c",
    "\x1b[>0;276;0c",
    "\x1b[24;80R",
    "\x1b[?24;80;1R",
    "\x1b[0n",
    "\x1b[?15n",
    "\x1b[?1u",
    "\x1b[?2026;2$y",
    "\x1b[8;24;80t",
    "\x1b[>4;2m",
    "\x1bP>|xterm(370)\x1b\\",
    "\x1bP1$r0 q\x1b\\",
    "\x1b]11;rgb:1515/1515/1515\x07",
    "\x1b]4;1;rgb:ffff/0000/0000\x1b\\",
    "\x1b]52;c;aGVsbG8=\x07",
    "\x1b[?62c\x1b[24;80R",
  ])
    assert.equal(isTerminalQueryReply(reply), true, JSON.stringify(reply));
  // Typing, arrows, focus reports, mouse reports and paste stay input, and
  // a reply mixed with typing is not swallowed whole.
  for (const input of [
    "",
    "echo hi\r",
    "\x1b[A",
    "\x1b[I",
    "\x1b[O",
    "\x1b[<0;10;20M",
    "\x1b[200~pasted\x1b[201~",
    "\x1b[?62cecho",
    "echo\x1b[?62c",
  ])
    assert.equal(isTerminalQueryReply(input), false, JSON.stringify(input));
});

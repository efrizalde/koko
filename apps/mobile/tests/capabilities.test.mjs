import assert from "node:assert/strict";
import test from "node:test";
import {
  capabilityPart,
  commandText,
  composerTrigger,
  replaceComposerTrigger,
} from "../src/state/capabilities.ts";
import { parsePairingInvitation } from "../../../packages/koko-client/src/address.ts";
test("plugins retain their native mention wire format and display name", () => {
  assert.deepEqual(
    capabilityPart({
      scope: "plugin",
      name: "figma",
      display_name: "Figma",
      path: "/plugins/figma",
      enabled: true,
    }),
    {
      type: "mention",
      name: "figma",
      display_name: "Figma",
      path: "/plugins/figma",
    },
  );
});
test("skills retain their file path and commands remain editable text", () => {
  assert.deepEqual(
    capabilityPart({
      scope: "project",
      name: "review",
      path: "/project/SKILL.md",
      enabled: true,
    }),
    { type: "skill", name: "review", path: "/project/SKILL.md" },
  );
  assert.equal(commandText("/review"), "/review ");
});
test("QR scanning accepts pairing links and rejects unrelated codes", () => {
  const link =
    "koko://pair?url=" +
    encodeURIComponent("http://127.0.0.1:4199") +
    "&code=123456&environment=test-env";
  assert.equal(parsePairingInvitation(link)?.environmentId, "test-env");
  assert.equal(parsePairingInvitation("https://example.com"), null);
  assert.equal(parsePairingInvitation("koko://pair?code=123456"), null);
});

test("typing triggers suggestions at the caret and preserves surrounding text", () => {
  const text = "Please use $review then continue";
  const end = text.indexOf(" then");
  const trigger = composerTrigger(text, { start: end, end });
  assert.deepEqual(trigger, {
    marker: "$",
    query: "review",
    start: 11,
    end: 18,
  });
  assert.deepEqual(replaceComposerTrigger(text, trigger), {
    text: "Please use  then continue",
    caret: 11,
  });
  assert.equal(
    composerTrigger("mail@company.com", { start: 16, end: 16 }),
    null,
  );
  assert.equal(composerTrigger("$review", { start: 0, end: 7 }), null);
  const file = "@src/features/Composer";
  assert.equal(
    composerTrigger(file, { start: file.length, end: file.length }).query,
    "src/features/Composer",
  );
  assert.equal(composerTrigger("/review", { start: 7, end: 7 }).marker, "/");
});

test("prices never open the skill panel, letter-led names still do", () => {
  const at = text => composerTrigger(text, { start: text.length, end: text.length });
  for (const text of [
    "$20/month",
    "$5-10",
    "$3/1M",
    '$5"',
    "$5*",
    "$5'",
    "$2bn",
    "$20",
    "$1,000",
    "$5.99",
    "$10-$20",
    "$9lives",
    "costs $20/month",
    "$review.",
  ])
    assert.equal(at(text), null, text);
  assert.deepEqual(at("$"), { marker: "$", query: "", start: 0, end: 1 });
  assert.equal(at("$review").query, "review");
  assert.equal(at("$my-skill_2").query, "my-skill_2");
  assert.equal(at("$ns:skill").query, "ns:skill");
  assert.equal(at("@src/file").marker, "@");
  assert.equal(at("/review").marker, "/");
});

test("the skill trigger opens after full-width punctuation and opening brackets", () => {
  const at = text => composerTrigger(text, { start: text.length, end: text.length });
  for (const text of ["你好，$review", "你好。$review", "（$review", "($review"])
    assert.deepEqual(at(text), { marker: "$", query: "review", start: text.indexOf("$"), end: text.length }, text);
  // Bracketed prices and punctuation inside the query stay prose.
  for (const text of ["($20", "（$20", "，$20", "$review，", "，$review。"])
    assert.equal(at(text), null, text);
  // The other markers still need whitespace or the start.
  for (const text of ["，@file", "，#123", "（/review"]) assert.equal(at(text), null, text);
});

test("connector login links wait for complete lines and reject credential-bearing URLs", async () => {
  const { connectorLoginOutput } = await import("../../../packages/koko-client/src/connectorLogin.ts");
  const read = connectorLoginOutput();
  const output = text => read(btoa(text));
  assert.equal(output("\x1b[32mOpen: https://auth.example.test/authorize?state="), null);
  assert.equal(output("abc&scope=read\x1b[0m\r\n"), "https://auth.example.test/authorize?state=abc&scope=read");
  assert.equal(connectorLoginOutput()(btoa("https://user:secret@example.test/\n")), null);
  assert.equal(connectorLoginOutput()(btoa("javascript:alert(1)\n")), null);
});

import { insertComposerPart } from "../src/state/capabilities.ts";

test("picking a chip inside a fenced block inserts it after the closing fence", () => {
  const skill = { type: "skill", name: "review", path: "/skills/review/SKILL.md" };
  const text = "```\ncode $re\n```";
  const caret = text.indexOf("$re") + 3;
  const next = insertComposerPart(text, { start: caret, end: caret }, skill, true);
  assert.equal(next.text, "```\ncode \n```\n$review ");
  assert.equal(next.caret, next.text.length);
  // Directly after the closing fence, the chip opens a new line.
  const closed = "```\ncode\n```";
  const after = insertComposerPart(closed, { start: closed.length, end: closed.length }, skill, false);
  assert.equal(after.text, "```\ncode\n```\n$review ");
  // An unclosed fence is closed first.
  const open = "~~~\ncode";
  const closedFirst = insertComposerPart(open, { start: open.length, end: open.length }, skill, false);
  assert.equal(closedFirst.text, "~~~\ncode\n~~~\n$review ");
});

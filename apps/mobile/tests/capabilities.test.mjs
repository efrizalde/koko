import assert from "node:assert/strict";
import test from "node:test";
import {
  advanceMentionContinuation,
  capabilityPart,
  commandText,
  composerTrigger,
  isCompletedMentionAt,
  rankSkillMatches,
  replaceComposerTrigger,
  searchCapabilities,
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
  // The slash marker still needs whitespace or the start.
  for (const text of ["，/review", "（/review"]) assert.equal(at(text), null, text);
});

test("mention and pull request triggers open after full-width punctuation", () => {
  const at = text => composerTrigger(text, { start: text.length, end: text.length });
  for (const [text, marker, query] of [
    ["你好，@file", "@", "file"],
    ["你好。@file", "@", "file"],
    ["（@file", "@", "file"],
    ["你好，#42", "#", "42"],
    ["你好。#42", "#", "42"],
    ["（#42", "#", "42"],
  ])
    assert.deepEqual(at(text), { marker, query, start: text.indexOf(marker), end: text.length }, text);
  // Completing right before closing punctuation keeps the query clean.
  const closing = "你好，@file。";
  assert.deepEqual(composerTrigger(closing, { start: 8, end: 8 }), { marker: "@", query: "file", start: 3, end: 8 });
  // Emails, colours and URL fragments typed mid-word stay prose.
  for (const text of [
    "mail@company.com",
    "你好，mail@company",
    "color:#fff",
    "color#fff",
    "example.com/page#section",
    "@file，",
    "，@file。",
    "#42，",
    "，#42。",
  ])
    assert.equal(at(text), null, text);
});

test("an open mention picker stays open across spaces, an old @ never reopens", () => {
  const at = text => composerTrigger(text, { start: text.length, end: text.length });
  const text = "see @Release notes draft";
  const start = text.indexOf("@");
  assert.deepEqual(composerTrigger(text, { start: text.length, end: text.length }, start), {
    marker: "@",
    query: "Release notes draft",
    start,
    end: text.length,
  });
  assert.equal(at(text), null);
  assert.equal(composerTrigger(text, { start: text.length, end: text.length }, 0), null);
  for (const closed of ["@Release\nnotes", "@Release  notes", "@ Release", "@Release\tnotes"])
    assert.equal(composerTrigger(closed, { start: closed.length, end: closed.length }, 0), null, closed);
  // An email never opens, continuation or not.
  assert.equal(composerTrigger("mail@company.com", { start: 16, end: 16 }, 4), null);
  // The other pickers still end at a space.
  for (const other of ["/review now", "$review now", "#42 done"]) assert.equal(at(other), null, other);
  // Picking replaces the whole spaced query, leaving no stray words.
  const file = { type: "file_mention", path: "docs/release notes.md" };
  const picked = insertComposerPart(text, { start: text.length, end: text.length }, file, true, undefined, start);
  assert.equal(picked.text, "see @docs/release notes.md ");
});

test("mention continuation clamps lagged carets and closes after picks or caret jumps", () => {
  const prev = { start: 0, end: 4, text: "@Rir" };
  // Typing with React Native's lagged caret still keeps continuation alive.
  assert.deepEqual(advanceMentionContinuation(prev, "@Riri", 4), {
    start: 0,
    end: 5,
    text: "@Riri",
  });
  // Deleting with a lagged caret past the new end clamps cleanly.
  assert.deepEqual(advanceMentionContinuation(prev, "@Ri", 4), {
    start: 0,
    end: 3,
    text: "@Ri",
  });
  // Jumping into later prose closes continuation immediately.
  const sentence = { start: 0, end: 5, text: "@Riri what can you learn" };
  assert.equal(advanceMentionContinuation(sentence, sentence.text, 6), null);
  assert.equal(advanceMentionContinuation(sentence, sentence.text, sentence.text.length), null);

  // Completed tokens suppress reopening at their right edge or after punctuation,
  // while leaving a partial or a second mention open.
  const tokens = ["@Riri", '@"Release notes"'];
  assert.equal(isCompletedMentionAt("@Riri what", 5, 0, tokens), true);
  assert.equal(isCompletedMentionAt('@"Release notes" ', 16, 0, tokens), true);
  assert.equal(isCompletedMentionAt("@Riri @Ri", 9, 6, tokens), false);
  assert.equal(isCompletedMentionAt("@Rir", 4, 0, tokens), false);

  // Clearing continuation after picking keeps later typing closed.
  assert.equal(composerTrigger("@Riri ", { start: 6, end: 6 }, null), null);
  assert.equal(composerTrigger("@Riri what can you learn", { start: 24, end: 24 }, null), null);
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

test("a chip picked after full-width punctuation hugs the punctuation around it", () => {
  const file = { type: "file_mention", path: "src/app.ts" };
  const pull = {
    type: "pull_request_reference",
    owner: "acme",
    repo: "app",
    number: 42,
    url: "https://github.com/acme/app/pull/42",
    title: "Fix login",
  };
  // No space after the comma, none before the closing period.
  const mention = "你好，@src。";
  const picked = insertComposerPart(mention, { start: 7, end: 7 }, file, true);
  assert.equal(picked.text, "你好，@src/app.ts。");
  assert.equal(picked.caret, "你好，@src/app.ts".length);
  const hash = "你好。#4）";
  const referenced = insertComposerPart(hash, { start: 5, end: 5 }, pull, true);
  assert.equal(referenced.text, "你好。#42）");
  assert.equal(referenced.caret, "你好。#42".length);
  // Ordinary word boundaries still get their separating spaces.
  const plain = insertComposerPart("see @src then", { start: 8, end: 8 }, file, true);
  assert.equal(plain.text, "see @src/app.ts then");
});

test("skill search finds a skill by an abbreviation of its name or display name", () => {
  const skills = [
    { name: "code-review", description: "Review a change" },
    { name: "figma", display_name: "Design Sync", description: "Sync designs" },
    { name: "notes", description: "Write notes" },
  ];
  assert.deepEqual(rankSkillMatches(skills, "crv").map((s) => s.name), ["code-review"]);
  assert.deepEqual(rankSkillMatches(skills, "dsy").map((s) => s.name), ["figma"]);
});

test("skill search ranks prefix and substring matches ahead of scattered letters", () => {
  const skills = [
    { name: "release-view" },
    { name: "code-review" },
    { name: "preview" },
    { name: "revise" },
    { name: "review" },
  ];
  // "rev" is a prefix of review and revise, a word start in code-review,
  // a substring of preview, and only scattered letters in release-view.
  assert.deepEqual(rankSkillMatches(skills, "rev").map((s) => s.name), [
    "review",
    "revise",
    "code-review",
    "preview",
    "release-view",
  ]);
});

test("skill search keeps descriptions as plain text and drops no-matches", () => {
  const skills = [
    { name: "alpha", description: "Review a change carefully" },
    { name: "beta", description: "Something else" },
  ];
  // Plain text in the description still finds the skill.
  assert.deepEqual(rankSkillMatches(skills, "change").map((s) => s.name), ["alpha"]);
  // Scattered letters through a description do not.
  assert.deepEqual(rankSkillMatches(skills, "rvc"), []);
  assert.deepEqual(rankSkillMatches(skills, "zzz"), []);
  // An empty query keeps the catalog order.
  assert.deepEqual(rankSkillMatches(skills, "").map((s) => s.name), ["alpha", "beta"]);
});

test("browse search folds accents, abbreviations, and trigger markers", () => {
  const skills = [
    { name: "café-tools", description: "Menu helpers" },
    { name: "code-review", description: "Review a change" },
    { name: "notes", description: "Write notes" },
  ];
  // Accents fold the way composer suggestions fold them.
  assert.deepEqual(searchCapabilities(skills, "cafe").map((s) => s.name), ["café-tools"]);
  assert.deepEqual(searchCapabilities(skills, "café").map((s) => s.name), ["café-tools"]);
  // An abbreviation finds its skill, as in the composer.
  assert.deepEqual(searchCapabilities(skills, "crv").map((s) => s.name), ["code-review"]);
  // A typed marker and stray spaces are syntax, not text to find.
  assert.deepEqual(searchCapabilities(skills, "  $code-review ").map((s) => s.name), ["code-review"]);
  assert.deepEqual(searchCapabilities(skills, "@cafe").map((s) => s.name), ["café-tools"]);
  // Commands carry no display name and search the same way.
  const commands = [{ name: "compact", description: "Shrink the context" }];
  assert.deepEqual(searchCapabilities(commands, "/compact").map((c) => c.name), ["compact"]);
  assert.deepEqual(searchCapabilities(commands, "zzz"), []);
  // An empty query keeps the catalog order.
  assert.deepEqual(searchCapabilities(skills, "  ").map((s) => s.name), [
    "café-tools",
    "code-review",
    "notes",
  ]);
});

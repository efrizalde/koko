import assert from "node:assert/strict";
import test from "node:test";
import { connectorLoginOutput } from "../src/connectorLogin.ts";

const read = (text) => connectorLoginOutput()(btoa(text));

test("a sign-in link inside quotes or brackets is still read whole", () => {
  assert.equal(read('Open "https://example.test/login?state=abc" now\n'), "https://example.test/login?state=abc");
  assert.equal(read("Open <https://example.test/login> now\n"), "https://example.test/login");
  assert.equal(read("Open (https://example.test/login) now\n"), "https://example.test/login");
});

test("sentence punctuation after a sign-in link is not part of it", () => {
  assert.equal(read("Visit https://example.test/login.\n"), "https://example.test/login");
  assert.equal(read("Visit https://example.test/login, then wait\n"), "https://example.test/login");
  assert.equal(read("Visit (https://example.test/login).\n"), "https://example.test/login");
  // Brackets that belong to the link itself stay.
  assert.equal(read("Visit https://example.test/(login) now\n"), "https://example.test/(login)");
});

test("a link that may still be arriving is not read early", () => {
  const output = connectorLoginOutput();
  assert.equal(output(btoa("Open https://example.test/login?state=")), null);
  assert.equal(output(btoa("abc\n")), "https://example.test/login?state=abc");
  assert.equal(read("https://user:secret@example.test/\n"), null);
});

import assert from "node:assert/strict";
import test from "node:test";
import { homeOf, removeProjectTitle, shortPath } from "../src/state/projectList.ts";

test("project paths abbreviate the host's home", () => {
  assert.equal(homeOf("/Users/me/.koko"), "/Users/me");
  assert.equal(homeOf("/Users/me/.koko"), "/Users/me");
  assert.equal(homeOf("/tmp/scratch"), null);
  assert.equal(shortPath("/Users/me/projects/ade", "/Users/me"), "~/projects/ade");
  assert.equal(shortPath("/Users/meow/x", "/Users/me"), "/Users/meow/x");
  assert.equal(shortPath("/srv/app", null), "/srv/app");
  // A Windows host reports backslash paths, home included.
  assert.equal(homeOf("C:\\Users\\me\\.koko"), "C:\\Users\\me");
  assert.equal(shortPath("C:\\Users\\me\\projects\\ade", "C:\\Users\\me"), "~\\projects\\ade");
  assert.equal(shortPath("C:\\Users\\meow\\x", "C:\\Users\\me"), "C:\\Users\\meow\\x");
  assert.equal(shortPath("\\\\server\\share\\ade", "\\\\server\\share"), "~\\ade");
  // A trailing slash is the same folder, on the path or on home itself.
  assert.equal(homeOf("/Users/me/.koko//"), "/Users/me");
  assert.equal(shortPath("/Users/me/", "/Users/me"), "~");
  assert.equal(shortPath("/Users/me/projects/ade", "/Users/me/"), "~/projects/ade");
  assert.equal(shortPath("C:\\Users\\me\\", "C:\\Users\\me"), "~");
  assert.equal(removeProjectTitle("koko"), "Remove “koko” from Koko?");
});

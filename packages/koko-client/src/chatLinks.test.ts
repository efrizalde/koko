// A file link's path is the file alone: a heading fragment or query after
// the name names a place in the file, and keeping it in the path made the
// open look for a file that does not exist.
import { describe, expect, test } from "bun:test";
import { chatLink } from "./chatLinks.ts";

describe("chatLink file paths", () => {
  test("a heading fragment or query after the file name is not part of the path", () => {
    expect(chatLink("docs/guide.md#setup")).toEqual({ kind: "file", path: "docs/guide.md" });
    expect(chatLink("docs/guide.md?plain=1")).toEqual({ kind: "file", path: "docs/guide.md" });
    expect(chatLink("docs/guide.md?plain=1#L10")).toEqual({ kind: "file", path: "docs/guide.md", line: 10 });
    expect(chatLink("file:///repo/docs/guide.md#setup")).toEqual({ kind: "file", path: "/repo/docs/guide.md" });
  });

  test("a hash in a folder name and an encoded hash in the file name stay", () => {
    expect(chatLink("<C:/work/a#b/guide.md>")).toEqual({ kind: "file", path: "C:/work/a#b/guide.md" });
    expect(chatLink("docs/guide%23setup.md")).toEqual({ kind: "file", path: "docs/guide#setup.md" });
    expect(chatLink("docs/guide.md#L10")).toEqual({ kind: "file", path: "docs/guide.md", line: 10 });
  });
});

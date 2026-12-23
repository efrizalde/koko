import { expect, test } from "bun:test";
import {
  fileIconGenericColors,
  fileIconMarks,
} from "../../../../packages/koko-client/src/fileIcons.ts";
import { diffFileIcons, menuFileIcons } from "./diff-file-icons.ts";

test("every registry name draws, brand and generic alike", () => {
  for (const name of Object.keys(fileIconMarks)) {
    expect(diffFileIcons[name]).toContain("<path");
    expect(menuFileIcons[name]).toBe(diffFileIcons[name]);
  }
  for (const name of Object.keys(fileIconGenericColors)) {
    expect(diffFileIcons[name]).toBeTruthy();
    expect(menuFileIcons[name]).toBeTruthy();
  }
});

test("generic kinds keep distinct contours, image aliases aside", () => {
  const seen = new Map<string, string>();
  for (const name of Object.keys(fileIconGenericColors)) {
    const svg = diffFileIcons[name]!;
    const other = seen.get(svg);
    if (other) {
      // file-png, file-jpg and image-alt-text are one image kind.
      expect([other, name].sort().join("+")).toMatch(
        /^(file-jpg|file-png|image-alt-text)\+(file-jpg|file-png|image-alt-text)$/,
      );
    } else {
      seen.set(svg, name);
    }
  }
  // Lock is its own glyph now, not the settings gear.
  expect(diffFileIcons.lock).not.toBe(diffFileIcons["settings-gear-1"]);
  expect(diffFileIcons.database).not.toBe(diffFileIcons.schema);
  expect(diffFileIcons.markup).not.toBe(diffFileIcons["code-brackets"]);
});

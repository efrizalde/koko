// Brand marks from the shared registry (Simple Icons CC0 paths), plus
// generic file kinds drawn from the identity glyph set.
import { fileIconMarks } from "../../../../packages/koko-client/src/fileIcons.ts";
import { identityGlyph, type MeaningId } from "../icons.tsx";

export const diffFileIcons: Record<string, string> = Object.fromEntries(
  Object.entries(fileIconMarks).map(([name, mark]) => [
    name,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="black"><path d="${mark.path}"/></svg>`,
  ]),
);

// File-type marks are identity, not icon-set artwork: Current monochrome
// in every set, at the stroke the diff and menu rows ask for. Each generic
// kind keeps its own contour; lock is a lock, not the settings gear.
const fileTypeMeanings: Record<string, MeaningId> = {
  "code-brackets": "source-code",
  "file-text": "file-01",
  "page-text": "file-02",
  "file-chart": "grid-table",
  "calendar-days": "calendar-03",
  cmd: "command-line",
  lock: "lock",
  "file-png": "image-01",
  "file-jpg": "image-01",
  "image-alt-text": "image-01",
  "file-pdf": "pdf-01",
  "file-zip": "file-zip",
  video: "video-01",
  audio: "music-note-01",
  "settings-gear-1": "settings-01",
  database: "database-01",
  markup: "code-square",
  schema: "table-01",
  key: "key-01",
  binary: "cube",
  build: "hammer",
};
Object.assign(
  diffFileIcons,
  Object.fromEntries(
    Object.entries(fileTypeMeanings).map(([name, meaning]) => [
      name,
      identityGlyph(meaning, 2.5),
    ]),
  ),
);
/** The composer menu's rows: its `[&_[stroke]]:[stroke-width:2]` rule beats the 2.5 the file glyphs set, brand marks are filled and unchanged. */
export const menuFileIcons: Record<string, string> = {
  ...diffFileIcons,
  ...Object.fromEntries(
    Object.entries(fileTypeMeanings).map(([name, meaning]) => [
      name,
      identityGlyph(meaning, 2),
    ]),
  ),
};

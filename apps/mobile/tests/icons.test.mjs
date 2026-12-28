import assert from "node:assert/strict";
import test from "node:test";
import { androidIcons, iosIcons } from "../src/ui/icons.ts";
import { iconPressTransform } from "../src/ui/iconMotion.ts";

test("the raised hand is gone from the mobile icon set", () => {
  assert.equal("hand.raised" in androidIcons, false);
  assert.equal(Object.values(androidIcons).includes("pan_tool"), false);
});

test("the attention language has its bell, padlock and open door", () => {
  assert.equal(androidIcons.bell, "notifications");
  assert.equal(androidIcons.lock, "lock");
  assert.equal(androidIcons["lock.open"], "door_open");
  assert.equal(androidIcons["lock.shield"], "shield_lock");
  assert.equal(androidIcons["person.3"], "handshake");
  assert.equal(androidIcons["pause.circle"], "pause");
  assert.equal(androidIcons["play.circle"], "smart_display");
  assert.equal(androidIcons["plus.circle.fill"], "playlist_add");
  assert.equal(androidIcons["minus.circle"], "indeterminate_check_box");
});

test("every icon name maps to a unique Android glyph", () => {
  const seen = new Map();
  for (const [name, glyph] of Object.entries(androidIcons)) {
    assert.equal(seen.has(glyph), false, `${name} and ${seen.get(glyph)} both draw ${glyph} on Android`);
    seen.set(glyph, name);
  }
});

test("state pairs read as two shapes, not one shape in two colours", () => {
  for (const [off, on] of [["pin", "pin.fill"], ["star", "star.fill"], ["checkmark.circle", "checkmark.circle.fill"], ["sparkle", "sparkles"], ["doc", "doc.text"], ["atom", "flask"]]) {
    assert.notEqual(androidIcons[off], androidIcons[on], `${off} / ${on}`);
  }
});

test("every icon name maps to a unique iOS glyph", () => {
  assert.deepEqual(Object.keys(iosIcons).sort(), Object.keys(androidIcons).sort());
  const seen = new Map();
  for (const [name, glyph] of Object.entries(iosIcons)) {
    assert.equal(seen.has(glyph), false, `${name} and ${seen.get(glyph)} both draw ${glyph} on iOS`);
    seen.set(glyph, name);
  }
});

test("filled silhouettes: lookalike families get radically distinct shapes", () => {
  // The family swaps that keep checks, circles, docs, folders, clocks,
  // pencils, and chevrons vs arrows from reading as one outline with a
  // badge swapped. Pinning the glyphs keeps a future tidy-up from quietly
  // collapsing a family back into near-identical shapes.
  const expected = {
    "checkmark.circle": "checkmark.circle",
    "checkmark.circle.fill": "checkmark.circle.fill",
    "checkmark.seal": "checkmark.seal.fill",
    "checkmark.square": "checkmark.rectangle.stack.fill",
    "exclamationmark.circle": "exclamationmark.octagon.fill",
    "exclamationmark.triangle": "exclamationmark.triangle.fill",
    "info.circle": "info.square.fill",
    "xmark.circle.fill": "xmark.circle.fill",
    "chevron.down.circle": "chevron.down.square.fill",
    "chevron.up.circle": "chevron.up.square.fill",
    "arrow.left": "arrowshape.left.fill",
    "doc": "doc.fill",
    "doc.text": "note.text",
    "doc.plaintext": "doc.plaintext.fill",
    "doc.badge.plus": "doc.fill.badge.plus",
    "folder.badge.plus": "folder.fill.badge.plus",
    "folder.badge.gearshape": "folder.fill.badge.gearshape",
    "folder.circle": "folder.circle.fill",
    "clock": "clock.fill",
    "clock.badge.xmark": "clock.badge.xmark.fill",
    "clock.badge.checkmark": "timer.circle.fill",
    "pencil.line": "textformat.abc.dottedunderline",
    "pencil.tip": "pencil.tip.crop.circle.fill",
    "bell.fill": "alarm.fill",
    "camera.fill": "camera.aperture",
    "cpu.fill": "memorychip.fill",
    "shield.fill": "shield.lefthalf.filled",
    "sidebar.left": "rectangle.lefthalf.inset.filled",
    "sidebar.leading": "rectangle.lefthalf.inset.filled.arrow.left",
    "sidebar.right": "rectangle.righthalf.inset.filled",
    "sidebar.trailing": "rectangle.righthalf.inset.filled.arrow.right",
    "lock.open": "door.left.hand.open",
    "lock.shield": "checkmark.shield.fill",
    "person.3": "figure.2.arms.open",
    "pause.circle": "pause.fill",
    "play.circle": "play.square.fill",
    "plus.circle.fill": "text.badge.plus",
    "minus.circle": "minus.square.fill",
    "arrow.down.circle": "arrow.down.doc.fill",
  };
  for (const [name, glyph] of Object.entries(expected)) {
    assert.equal(iosIcons[name], glyph, name);
  }
  // Hollow glyphs stay hollow only where emptiness is the meaning; each is
  // paired with a solid on-state above or in the state-pair test.
  for (const name of ["archivebox", "circle", "folder", "pin", "square", "star"]) {
    assert.equal(iosIcons[name], name, `${name} stays hollow`);
  }
});

test("glyph press motion follows the family and rests at identity", () => {
  assert.deepEqual(iconPressTransform("arrow.clockwise", true, false), [{ rotate: "120deg" }]);
  assert.deepEqual(iconPressTransform("chevron.left", true, false), [{ translateX: -2 }]);
  assert.deepEqual(iconPressTransform("paperplane", true, false), [{ translateX: 2 }, { translateY: -2 }]);
  // Plain glyphs rely on the Tap target scale alone.
  assert.deepEqual(iconPressTransform("folder", true, false), []);
  // Rest and Reduce Motion zero the same shape, so transitions interpolate.
  assert.deepEqual(iconPressTransform("arrow.clockwise", false, false), [{ rotate: "0deg" }]);
  assert.deepEqual(iconPressTransform("chevron.left", true, true), [{ translateX: 0 }]);
});
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { iconMeanings } from "../src/ui/iconMeanings.ts";

test("one glyph, one meaning: the registry covers every glyph exactly once", () => {
  assert.deepEqual(Object.keys(iconMeanings).sort(), Object.keys(androidIcons).sort());
  const seen = new Map();
  for (const [name, meaning] of Object.entries(iconMeanings)) {
    assert.equal(seen.has(meaning), false, `${name} and ${seen.get(meaning)} both mean "${meaning}"`);
    seen.set(meaning, name);
  }
});

// Duplicate audit, pinned. Every title/label paired with an icon in source
// is collected; an icon may carry several titles only when they are the same
// action or destination in different words (Copy path / Copy code, Delete
// note / Delete task, Refresh / Reload). The set below is that reviewed
// list: a new multi-title icon fails here until its titles are shown to be
// one meaning, or the distinct action gets its own glyph shape.
const SAME_MEANING_MULTI_TITLE = new Set([
  "magnifyingglass", // Search within a list of models or within a thread.
  "archivebox", // Archive / Archive thread
  "arrow.clockwise", // Refresh changes / Reload page / Restart a Pal
  "arrow.down.circle", // Download a file / Export thread as a ZIP
  "arrow.up.doc", // Create a draft pull request / Create pull request…
  "arrow.up.right", // Open in Claude / Open on GitHub / Open repository
  "arrow.uturn.backward", // Undo / Move to To do / To do
  "arrow.uturn.left.circle", // Restore / Restore access
  "chart.bar", // Usage / Costs, tokens, and plan limits (the Usage page)
  "checkmark.circle", // Mark done / Done
  "chevron.left", // Back / Back to …
  "cpu", // Model / Custom model ID
  "doc.badge.plus", // Changes / Review recent changes
  "doc.on.doc", // Copy … / Duplicate a Pal
  "ellipsis", // More / Thread actions
  "envelope.open", // Mark as read / Mark all as read / Dismiss mentions
  "folder", // Project / Projects
  "folder.badge.gearshape", // Files / Project files / Browse files
  "gearshape", // Settings
  "key.slash", // Revoke / Revoke access
  "laptopcomputer", // Machine / Computer / Manage machines…
  "laptopcomputer.and.iphone", // Add a machine… / Connect your computer
  "lock.shield", // Permissions
  "minus.circle", // Remove …
  "paperplane", // Send to agent… / Deliver all
  "pencil", // Edit / Edit from here
  "person.2", // Agent / Agents / Models and configuration
  "person.crop.circle", // Account / Accounts / a Pal's Profile
  "pin.slash", // Unpin / Unpin message
  "play.fill", // Run now / Run in terminal
  "point.topleft.down.to.point.bottomright.curvepath", // Commit changes
  "puzzlepiece.extension", // Connectors and plugins …
  "qrcode.viewfinder", // Add by code / Pair another computer
  "quote.bubble", // Quote / Quote part: same verb, whole message or a selected part
  "sparkle", // Pals / Agent CLI (bot glyph)
  "sparkles", // Skills and plugins / Skills, plugins and commands
  "square.and.arrow.up", // Share …
  "square.and.pencil", // New thread / New chat / Start a thread
  "tag", // Tag / Tags…
  "terminal", // Terminal / Shell
  "text.bubble", // Conversation / Thread / Open last run
  "trash", // Delete …
  "tray.and.arrow.up", // Unarchive thread / Reopen thread
  "xmark", // Close …
  "xmark.circle", // Dismiss …
]);

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourceFiles(join(dir, entry.name))
      : /\.(ts|tsx)$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  );
}

test("no glyph serves two distinct titled actions in source", () => {
  const titlesByIcon = new Map();
  const add = (icon, title) => {
    if (!titlesByIcon.has(icon)) titlesByIcon.set(icon, new Set());
    titlesByIcon.get(icon).add(title);
  };
  const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  for (const file of [...sourceFiles(join(mobileRoot, "src")), ...sourceFiles(join(mobileRoot, "app"))]) {
    const source = readFileSync(file, "utf8");
    for (const m of source.matchAll(/title:\s*["']([^"']+)["'][^{}]{0,160}?icon:\s*["']([\w.]+)["']/gs)) add(m[2], m[1]);
    for (const m of source.matchAll(/icon:\s*["']([\w.]+)["'][^{}]{0,160}?title:\s*["']([^"']+)["']/gs)) add(m[1], m[2]);
    for (const m of source.matchAll(/<(?:IconButton|MenuButton)\b([^>]{0,300})>/gs)) {
      const icon = m[1].match(/(?:name|icon)=(?:\{[^}]*?)?["']([\w.]+)["']/);
      const label = m[1].match(/label=(?:\{)?["']([^"']+)["']/);
      if (icon && label) add(icon[1], label[1]);
    }
    for (const m of source.matchAll(/<ListRow\b([^>]{0,400})>/gs)) {
      const title = m[1].match(/title=(?:\{)?["']([^"']+)["']/);
      const leading = m[1].match(/leading=(?:\{[^}]*?)?["']([\w.]+)["']/);
      if (title && leading) add(leading[1], title[1]);
    }
    for (const m of source.matchAll(/label:\s*["']([^"']+)["'],\s*icon:\s*["']([\w.]+)["']/g)) add(m[2], m[1]);
  }
  for (const [icon, titles] of titlesByIcon) {
    if (titles.size > 1) {
      assert.equal(
        SAME_MEANING_MULTI_TITLE.has(icon),
        true,
        `${icon} carries distinct titles: ${[...titles].join(" | ")} — give the distinct action its own glyph, or review it into SAME_MEANING_MULTI_TITLE`,
      );
    }
  }
  // The reviewed list stays honest: no stale entries.
  for (const icon of SAME_MEANING_MULTI_TITLE) {
    assert.equal((titlesByIcon.get(icon)?.size ?? 0) > 1, true, `${icon} no longer has multiple titles; drop it from the reviewed list`);
  }
});

// Icon sets (Line default; Anime, Kawaii, Kubai, Native, Line and
// Clay predownloaded, the rest downloadable packs). The registry pins
// one distinct glyph per meaning per bundled set; artwork modules carry
// exactly the meanings the registry promises, so the runtime fallback
// (set, then Anime, then Native) can never draw a blank.
import { createHash } from "node:crypto";
import { iconGlyphs } from "../src/ui/iconGlyphs.ts";
import { DEFAULT_ICON_SET, ICON_SETS, parseIconSet } from "../src/ui/iconSets.ts";
import { artwork as animeArtwork } from "../src/ui/iconArtwork/anime.ts";
import { artwork as kawaiiArtwork } from "../src/ui/iconArtwork/kawaii.ts";
import { artwork as kubaiArtwork } from "../src/ui/iconArtwork/kubai.ts";
import { artwork as lineArtwork } from "../src/ui/iconArtwork/line.ts";
import { artwork as clayArtwork } from "../src/ui/iconArtwork/clay.ts";

const BUNDLED = {
  anime: animeArtwork,
  kawaii: kawaiiArtwork,
  kubai: kubaiArtwork,
  line: lineArtwork,
  clay: clayArtwork,
};

test("Line is the default set and unknown stored values fall back to it", () => {
  assert.equal(DEFAULT_ICON_SET, "line");
  assert.equal(ICON_SETS.find((set) => set.id === "current").label, "Native");
  assert.deepEqual(ICON_SETS.map((set) => set.id), [
    "line", "anime", "kawaii", "kubai", "current", "clay",
  ]);
  for (const id of ["line", "anime", "kawaii", "kubai", "current", "clay"]) {
    assert.equal(parseIconSet(id), id);
  }
  assert.equal(parseIconSet(undefined), "line");
  assert.equal(parseIconSet("sparkly"), "line");
  // A downloadable pack only reads as itself while it is installed.
  assert.equal(parseIconSet("glass"), "line");
  assert.equal(
    parseIconSet("glass", { version: 1, packs: { glass: { version: "0.6.0" } } }),
    "glass",
  );
});

test("the glyph registry covers every meaning with a distinct glyph per set", () => {
  assert.deepEqual(Object.keys(iconGlyphs).sort(), Object.keys(androidIcons).sort());
  for (const set of Object.keys(BUNDLED)) {
    const seen = new Map();
    for (const [meaning, glyphs] of Object.entries(iconGlyphs)) {
      const glyph = glyphs[set];
      if (glyph === null) continue; // Falls back to Anime artwork.
      assert.equal(seen.has(glyph), false, `${set}: ${meaning} and ${seen.get(glyph)} both draw ${glyph}`);
      seen.set(glyph, meaning);
    }
  }
  // Only Kubai may fall back, and only for the reviewed gaps.
  const fallbacks = Object.entries(iconGlyphs)
    .filter(([, glyphs]) => glyphs.kubai === null)
    .map(([meaning]) => meaning)
    .sort();
  // The last four gaps are upstream Kubai colour-set gaps for the
  // distinct-contour glyphs (handshake, list-plus, square-minus, close):
  // those meanings draw the Anime shape in Kubai rather than collapsing
  // back to the lookalike glyph the other sets left.
  assert.deepEqual(fallbacks, [
    "arrow.up.doc",
    "checkmark",
    "chevron.down.circle",
    "chevron.up.circle",
    "keyboard.chevron.compact.down",
    "minus.circle",
    "person.3",
    "plus.circle.fill",
    "sidebar.leading",
    "sidebar.right",
    "sidebar.trailing",
    "xmark",
    "xmark.circle",
  ]);
  for (const glyphs of Object.values(iconGlyphs)) {
    assert.notEqual(glyphs.anime, null);
    assert.notEqual(glyphs.kawaii, null);
    assert.notEqual(glyphs.line, null);
    assert.notEqual(glyphs.clay, null);
  }
  // Hugeicons names its own catalogue: one distinct glyph per meaning.
  const huge = Object.values(iconGlyphs).map((glyphs) => glyphs.huge);
  assert.equal(new Set(huge).size, huge.length);
  assert.equal(iconGlyphs["exclamationmark.circle"].huge, "OctagonAlertIcon");
  assert.equal(iconGlyphs["exclamationmark.triangle"].huge, "Alert01Icon");
  assert.equal(iconGlyphs["circle.dotted"].huge, "CircleDashedIcon");
  assert.equal(iconGlyphs["xmark.circle.fill"].huge, "BanIcon");
});

test("bundled artwork matches the registry and no two meanings share artwork", () => {
  for (const [set, artwork] of Object.entries(BUNDLED)) {
    const promised = Object.entries(iconGlyphs)
      .filter(([, glyphs]) => glyphs[set] !== null)
      .map(([meaning]) => meaning)
      .sort();
    assert.deepEqual(Object.keys(artwork).sort(), promised, set);
    const hashes = new Map();
    for (const [meaning, svg] of Object.entries(artwork)) {
      assert.match(svg, /^<svg /, `${set} ${meaning}`);
      assert.match(svg, /viewBox=/, `${set} ${meaning}`);
      // No scripts, links, or external references in bundled artwork.
      assert.doesNotMatch(svg, /<script|<a |href=|https?:\/\/(?!www\.w3\.org)/, `${set} ${meaning}`);
      const hash = createHash("sha256").update(svg).digest("hex");
      assert.equal(hashes.has(hash), false, `${set}: ${meaning} and ${hashes.get(hash)} share artwork`);
      hashes.set(hash, meaning);
    }
  }
  // Every Kubai gap is covered by Anime, so the fallback chain is total.
  for (const [meaning, glyphs] of Object.entries(iconGlyphs)) {
    if (glyphs.kubai === null) assert.equal(typeof animeArtwork[meaning], "string", meaning);
  }
});

test("status meanings keep distinct contours in every bundled set", () => {
  // Error is an octagon, warning a triangle, success a double check,
  // pending a dashed circle or hourglass, denied a ban sign: shape
  // carries the state even where the set's colours do not.
  const status = ["exclamationmark.circle", "exclamationmark.triangle", "checkmark.circle.fill", "circle.dotted", "xmark.circle.fill", "octagon"];
  for (const set of Object.keys(BUNDLED)) {
    const glyphs = status.map((meaning) => iconGlyphs[meaning][set]);
    assert.equal(new Set(glyphs).size, status.length, `${set}: ${glyphs.join(", ")}`);
  }
  assert.equal(iconGlyphs["exclamationmark.circle"].anime, "octagon-alert");
  assert.equal(iconGlyphs["exclamationmark.triangle"].anime, "alert-triangle");
  assert.equal(iconGlyphs["circle.dotted"].anime, "circle-dashed");
  assert.equal(iconGlyphs["xmark.circle.fill"].anime, "ban");
});

test("no legacy direct symbol rendering outside the Icon primitive", () => {
  const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const offenders = [];
  for (const file of [...sourceFiles(join(mobileRoot, "src")), ...sourceFiles(join(mobileRoot, "app"))]) {
    if (file.endsWith(join("ui", "primitives.tsx"))) continue;
    const source = readFileSync(file, "utf8");
    if (/SymbolView|from "expo-symbols"|@expo\/vector-icons/.test(source)) offenders.push(file);
  }
  // icons.ts and iconWeight*.ts only name the Native glyphs; they draw nothing.
  assert.deepEqual(
    offenders.map((file) => file.slice(mobileRoot.length + 1).replaceAll("\\", "/")).sort(),
    ["src/ui/iconWeight.android.ts", "src/ui/iconWeight.ts", "src/ui/iconWeight.web.ts", "src/ui/icons.ts"],
  );
});


test("lock, team, stash and circle families keep distinct contours in every bundled set", () => {
  // One object per action at 14 to 16px: the padlock is only supervised,
  // full access is an open door, Permissions is a shield, the team logo
  // is a handshake rather than rounder Agents heads, stash is a folder
  // rather than a second bookmark, and the old ring family splits into
  // file, list, square, bars, screen and a plain cross. Anchors keep
  // their learned shapes. Kubai nulls are upstream colour-set gaps and
  // draw the Anime shape, never the lookalike.
  const pinned = {
    lock: ["lock", "lock", "SquareLock01Icon"],
    "lock.open": ["door-open", "door-open", "DoorOpenIcon"],
    "lock.shield": ["shield-check", "shield-check", "ShieldCheckIcon"],
    "person.2": ["users", "users", "UsersIcon"],
    "person.3": ["handshake", null, "HandshakeIcon"],
    "pin.fill": ["bookmark-check", "bookmark-check", "BookmarkCheck01Icon"],
    "tray.and.arrow.down": ["folder-down", "folder-down", "FolderDownloadIcon"],
    "arrow.down.circle": ["file-down", "file-down", "FileDownloadIcon"],
    "plus.circle.fill": ["list-plus", null, "ListPlusIcon"],
    "minus.circle": ["square-minus", null, "SquareMinusIcon"],
    "pause.circle": ["pause", "pause", "PauseIcon"],
    "play.circle": ["tv", "tv", "PlaySquareIcon"],
    xmark: ["close", null, "Cancel01Icon"],
    "circle.inset.filled": ["circle-dot", "circle-dot", "CircleDotIcon"],
    safari: ["compass", "compass", "CompassIcon"],
  };
  const neighbours = new Set([
    "shield", "shield-half", "log-in", "folder", "file", "list",
    "square", "play", "badge-x", "ban",
  ]);
  for (const [meaning, [withGlyph, kubai, huge]] of Object.entries(pinned)) {
    const glyphs = iconGlyphs[meaning];
    for (const set of ["anime", "kawaii", "line", "clay"]) {
      assert.equal(glyphs[set], withGlyph, meaning + " " + set);
    }
    assert.equal(glyphs.kubai, kubai, meaning + " kubai");
    assert.equal(glyphs.huge, huge, meaning + " huge");
    assert.equal(neighbours.has(withGlyph), false, meaning + " collides with a neighbour");
  }
  for (const set of ["anime", "kawaii", "line", "clay", "kubai", "huge"]) {
    const names = Object.keys(pinned)
      .map((meaning) => iconGlyphs[meaning][set])
      .filter((glyph) => glyph !== null);
    assert.equal(new Set(names).size, names.length, set + " family glyphs must differ");
  }
  // At most the two anchors stay rings in the bundled naming.
  const rings = Object.values(pinned).filter(([glyph]) => glyph.includes("circle") || glyph === "compass");
  assert.deepEqual(rings.map(([glyph]) => glyph).sort(), ["circle-dot", "compass"]);
});

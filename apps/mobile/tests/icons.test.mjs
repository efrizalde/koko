import assert from "node:assert/strict";
import test from "node:test";
import { androidIcons, iosIcons } from "../src/ui/icons.ts";
import { iconPressTransform } from "../src/ui/iconMotion.ts";

test("the raised hand is gone from the mobile icon set", () => {
  assert.equal("hand.raised" in androidIcons, false);
  assert.equal(Object.values(androidIcons).includes("pan_tool"), false);
});

test("the attention language has its bell and padlocks", () => {
  assert.equal(androidIcons.bell, "notifications");
  assert.equal(androidIcons.lock, "lock");
  assert.equal(androidIcons["lock.open"], "lock_open");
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
    "checkmark.circle": "checkmark.circle.fill",
    "checkmark.circle.fill": "checkmark.diamond.fill",
    "checkmark.seal": "checkmark.seal.fill",
    "checkmark.square": "checkmark.rectangle.stack.fill",
    "exclamationmark.circle": "exclamationmark.octagon.fill",
    "exclamationmark.triangle": "exclamationmark.triangle.fill",
    "info.circle": "info.square.fill",
    "xmark.circle.fill": "nosign",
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
  "archivebox", // Archive / Archive thread
  "arrow.clockwise", // Refresh changes / Reload page
  "arrow.up.doc", // Create a draft pull request / Create pull request…
  "arrow.up.right", // Open in Claude / Open on GitHub / Open repository
  "arrow.uturn.backward", // Undo / Move to To do / To do
  "arrow.uturn.left.circle", // Restore / Restore access
  "chart.bar", // Usage / Costs, tokens, and plan limits (the Usage page)
  "checkmark.circle", // Mark done / Done
  "chevron.left", // Back / Back to …
  "cpu", // Model / Custom model ID
  "doc.badge.plus", // Changes / Review recent changes
  "doc.on.doc", // Copy …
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
  "person.crop.circle", // Account / Accounts
  "play.fill", // Run now / Run in terminal
  "point.topleft.down.to.point.bottomright.curvepath", // Commit changes
  "puzzlepiece.extension", // Connectors and plugins …
  "qrcode.viewfinder", // Add by code / Pair another computer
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

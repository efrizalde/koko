import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("phone lists clear floating controls and the new-thread viewport ends above its keyboard toolbar", () => {
  const dock = source("src/features/BottomBar.tsx");
  for (const route of ["settings", "pulls"]) {
    assert.ok(dock.includes(`"/${route}"`));
    assert.match(dock, /const floating = pathname !== "\/" \|\| paired/);
    assert.match(source(`app/${route}.tsx`), /(?:bottomClearance=|paddingBottom:)[^}]*DOCK_CLEARANCE/);
  }
  const composer = source("app/new-thread.tsx");
  assert.match(composer, /marginBottom: chrome.bottom \+ Math.max\(0, keyboard - insets.bottom\)/);
  assert.doesNotMatch(composer, /paddingBottom: chrome.bottom/);
});

test("Menu is a selected stack destination with customized sections and permanent Settings", () => {
  const dock = source("src/features/BottomBar.tsx");
  const screen = source("app/menu.tsx");
  assert.match(dock, /open\("\/menu"\)/);
  assert.match(dock, /pathname === "\/menu"/);
  assert.match(source("app/_layout.tsx"), /Stack.Screen name="menu"/);
  assert.match(screen, /bottomBarLayout\(prefs\)/);
  assert.match(screen, /overflow\.map/);
  assert.match(screen, /title="Settings"/);
  assert.doesNotMatch(dock, /MenuButton/);
});

test("a new Free chat can choose a model and send before the first Free chat project exists", () => {
  const composer = source("app/new-thread.tsx");
  const home = source("app/index.tsx");
  assert.match(home, /beginFreeChat\(\);\s*router.push\(\{ pathname: "\/new-thread"/);
  assert.match(composer, /project\?\.id \?\? FREE_CHAT_PROJECT_ID/);
  assert.match(composer, /chosen \? \{ project_id: chosen.id \} : \{\}/);
  assert.match(composer, /<Composer\s+[^>]*disabled=\{!answering\}/);
  assert.doesNotMatch(composer, /SpaceSwitcher|spaceProjects\[0\]/);
  assert.match(source("src/state/outbox.ts"), /params.project_id \?\? FREE_CHAT_PROJECT_ID/);
  assert.match(source("src/features/ModelPickerSheet.tsx"), /isFreeChatProject\(draft.projectId\) \? undefined/);
});

test("every secondary dock list has room to scroll its last row above the dock", () => {
  for (const route of ["sessions", "settings-detail", "notes", "todo", "menu", "projects", "library", "schedules", "activity"]) {
    const page = source(`app/${route}.tsx`);
    assert.match(page, /useDockInset\(/);
    assert.match(page, /(?:paddingBottom:|bottomClearance=)[^}]*dockInset/);
  }
});

test("new thread headings have a stable opening and a full rotation", async () => {
  const { newThreadHeadings } = await import("../src/state/newThreadHeadings.ts");
  assert.equal(newThreadHeadings[0], "What are we building?");
  assert.equal(new Set(newThreadHeadings).size, 100);
  assert.equal(newThreadHeadings.length, 100);
});

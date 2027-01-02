import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("phone lists clear floating controls and the new-thread viewport ends above its keyboard toolbar", () => {
  const dock = source("src/features/BottomBar.tsx");
  // A normal-flow dock disappearing under a sheet shifted the welcome CTA into the system bar.
  assert.match(dock, /position: "absolute", left: 0, right: 0, bottom: 0/);
  assert.doesNotMatch(dock, /const floating = pathname/);
  for (const route of ["settings", "pulls"]) {
    assert.ok(dock.includes(`"/${route}"`));
    assert.match(source(`app/${route}.tsx`), /(?:bottomClearance=|paddingBottom:)[^}]*DOCK_CLEARANCE/);
  }
  const composer = source("app/new-thread.tsx");
  assert.match(composer, /useReanimatedKeyboardAnimation\(\)/);
  assert.match(composer, /marginBottom: chrome.bottom \+ Math.max\(0, -height.value - progress.value \* insets.bottom\)/);
  assert.match(composer, /<Animated.ScrollView\s+style=\{\[\{ flex: 1 \}, viewport\]\}/);
  assert.doesNotMatch(composer, /useKeyboardState/);
  const welcome = composer.slice(composer.indexOf("<RollingHeading"), composer.indexOf("</Animated.ScrollView>"));
  assert.match(welcome, /<ProjectContextRow/);
  assert.match(welcome, /router.push\("\/project-picker"\)/);
  assert.match(welcome, /router.push\("\/configure"\)/);
  assert.match(composer, /outgoing && <ProjectContextRow/);
  assert.match(source("app/thread/[id].tsx"), /thread && threadRunning && \(\s*<ProjectContextRow[\s\S]*?<Composer\s/);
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
  for (const route of ["pals", "sessions", "settings-detail", "notes", "todo", "menu", "projects", "library", "schedules", "activity"]) {
    const page = source(`app/${route}.tsx`);
    assert.match(page, /useDockInset\(/);
    assert.match(page, /(?:paddingBottom:|bottomClearance=)[^}]*dockInset/);
  }
});

test("new thread headings shuffle without repeats across saved cycles", async () => {
  const { newThreadHeadings, drawHeading } = await import("../src/state/newThreadHeadings.ts");
  let seen = drawHeading(null, () => 0.75);
  assert.deepEqual(seen, [75]);
  for (let i = 1; i < 100; i++) seen = drawHeading(JSON.parse(JSON.stringify(seen)), () => 0.99);
  assert.equal(new Set(seen).size, 100);
  assert.equal(seen.at(-1), 0);
  assert.deepEqual(drawHeading(seen, () => 0), [1]);
  assert.deepEqual(drawHeading([2, 2], () => 0), [0]);
  assert.equal(new Set(newThreadHeadings).size, 100);
  assert.equal(newThreadHeadings.length, 100);
});

test("disconnected shortcuts open Machines for paired phones", () => {
  for (const route of ["index", "notes", "todo", "new-thread"]) {
    const page = source(`app/${route}.tsx`);
    assert.match(page, /app.activeId\s*\? (?:router.push\()?"\/machines"/);
    assert.doesNotMatch(page, /app.activeId \? "\/settings"/);
  }
});

test("Android uses the shared back glyph and keeps sheet dismissal separate", () => {
  const header = source("src/ui/AndroidNavigation.tsx");
  assert.match(header, /canGoBack && !sheet[\s\S]*?name="chevron.left"\s+label="Back"/);
  assert.match(header, /label="Close sheet"/);
  assert.doesNotMatch(source("app/_layout.tsx"), /headerLeft:/);
  for (const page of ["app/new-thread.tsx", "src/features/ThreadHeader.tsx"]) {
    assert.match(source(page), /name="chevron.left"\s+label="Back"/);
  }
});

test("schedule errors use the app dialog host", () => {
  assert.match(source("app/schedules.tsx"), /import { Alert } from "..\/src\/ui\/Alert"/);
});

test("a QR result updates the existing Connect sheet without pushing or replacing it", () => {
  const sheet = source("app/connect.tsx");
  const scanner = source("src/features/PairingScanner.tsx");
  assert.match(sheet, /<PairingScanner onScan=\{receive\} onManual=\{manual\}/);
  assert.doesNotMatch(sheet, /router\.(?:push|replace|navigate)\(/);
  assert.doesNotMatch(scanner, /router\./);
  assert.match(scanner, /handled\.current = true;\s*haptics\.success\(\);\s*onScan\(value\)/);
  assert.match(sheet, /setExpected\(parsed\?\.environmentId\)/);
  assert.match(sheet, /setAllowLanCleartext\(false\)/);
  assert.match(sheet, /hardwareBackPress/);
  // Toggling pointerEvents on the flattened fields container reparented native text views mid-submit.
  assert.doesNotMatch(sheet, /pointerEvents=\{busy/);
  assert.equal(sheet.match(/editable=\{!busy\}/g)?.length, 4);
  assert.match(source("app/scan-pairing.tsx"), /<Redirect.*"\/connect".*scan: "1"/);
});

test("empty Home uses all section counts, so an empty filter keeps the other filters reachable", () => {
  const home = source("app/index.tsx");
  assert.match(home, /const empty = welcome \|\| total === 0/);
  assert.match(home, /<PalMessage mood=\{welcome \? "welcome" : live \? "empty" : "offline"\}/);
  assert.match(home, /welcome \? "\/connect" : "\/machines"/);
  assert.match(home, /live && <FeedComposer/);
  assert.match(home, /if \(regular && live\) return <NewThread/);
  assert.match(home, /if \(!allowEntry\("new-thread"\)\) return;/);
});

test("Menu and dock check machine access before navigating or changing the stack", () => {
  const menu = source("app/menu.tsx");
  const dock = source("src/features/BottomBar.tsx");
  assert.match(menu, /if \(allowDestination\(section.href\)\) router.navigate/);
  assert.match(dock, /if \(!allowDestination\(href\)\) return;\s+setActivityDockCollapsed/);
  assert.match(source("src/ui/Toast.tsx"), /bottom=\{aboveDock \? DOCK_HEIGHT \+ DOCK_MARGIN : 0\}/);
});

test("Home locks thread navigation across cards until focus returns", () => {
  const home = source("app/index.tsx");
  const feed = home.slice(home.indexOf("function Feed("));
  assert.match(feed, /useFocusEffect\(useCallback\(\(\) => \{\s*openingThread.current = false/);
  assert.match(feed, /if \(openingThread.current\) return;\s*if \(!allowEntry[^;]+return;\s*openingThread.current = true;\s*router.push/);
  assert.match(feed, /<FeedCard\s+onOpen=\{openThread\}/);
});

test("short Home suggestions only send on hold and reset on cancel or thread changes", () => {
  const card = source("src/features/activity/ActivityCard.tsx");
  const chip = card.slice(card.indexOf("function HoldReply("), card.indexOf("function SuggestionBlock("));
  assert.doesNotMatch(chip, /\bonPress=|setTimeout\(/);
  assert.match(chip, /duration: HOLD_MS/);
  assert.match(chip, /delayLongPress=\{HOLD_MS\}/);
  assert.match(chip, /onLongPress=[\s\S]*?if \(!origin.current[^;]*return;\s*origin.current = null;[\s\S]*?onSend\(\)/);
  assert.match(chip, /onTouchCancel=\{cancel\}\s+onTouchEnd=\{cancel\}\s+onPressOut=\{cancel\}/);
  assert.equal(card.match(/<SuggestionBlock\s+key=\{viewKey \+ ":" \+ thread.last_seq\}/g)?.length, 2);
});

test("running chat scrolls behind floating controls with space for the final message", () => {
  const screen = source("app/thread/[id].tsx");
  assert.match(screen, /<ChromeBar edge="bottom" floatingControls>/);
  assert.match(screen, /paddingBottom: chrome.bottom \+ space.lg/);
  assert.doesNotMatch(screen, /<ChromeBar edge="bottom"[^>]*backgroundColor/);
  assert.match(source("src/features/ProjectContextRow.tsx"), /props.onDetails && \{[^}]*backgroundColor: colors.surface/);
});

test("Home opens the lightweight thread screen before warming the conversation", () => {
  const home = source("app/index.tsx");
  assert.match(home, /pathname: "\/thread\/\[id\]", params: \{ id: thread.id, fromFeed: "1"/);
  assert.doesNotMatch(home, /warmPressedThread/);
  assert.match(home, /prefetchThreads\(Array.from\(visible/);
  assert.match(source("app/_layout.tsx"), /Platform.OS === "android" && params\?\.fromFeed === "1"/);
  const screen = source("app/thread/[id].tsx");
  const arrival = screen.slice(screen.indexOf("function FeedArrival"), screen.indexOf("function ThreadScreenBody"));
  assert.match(arrival, /requestAnimationFrame[\s\S]*warmPressedThread\(id\)[\s\S]*startTransition/);
  assert.match(arrival, /cancelAnimationFrame\(frame\)/);
  assert.match(arrival, /<ConversationSkeleton/);
  assert.match(arrival, /fromFeed === "1" && created !== "1"/);
});

test("Android navigation and transcript wrappers opt out of view flattening", () => {
  const nav = source("src/ui/AndroidNavigation.tsx");
  const sheet = nav.slice(nav.indexOf("export function AndroidSheet"), nav.indexOf("function AndroidScene"));
  const scene = nav.slice(nav.indexOf("function AndroidScene"));
  // Flattening a focused scene or sheet container can crash on the way back.
  assert.match(sheet, /<KeyboardAvoidingView[^>]*>\s*(?:\{\/\*[\s\S]*?\*\/\}\s*)?<View\s+collapsable=\{false\}/);
  assert.match(scene, /<BlurTargetView[^>]*>\s*(?:\{\/\*[\s\S]*?\*\/\}\s*)?<View\s+collapsable=\{false\}/);
  const thread = source("app/thread/[id].tsx");
  // Flattening a row or the footer can drop a pre-frame move for a fade-in card.
  assert.match(thread, /const renderItem = useCallback\(\s*\(\{ item \}: \{ item: TurnRow \}\) => \(\s*<View\s+collapsable=\{false\}/);
  assert.match(thread, /ListFooterComponent=\{[\s\S]*?<View collapsable=\{false\} style=\{\{ gap: 16 \}\}>/);
});

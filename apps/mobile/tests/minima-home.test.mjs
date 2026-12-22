import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("Minima keeps its layout offline and only shows the composer when connected", () => {
  assert.match(source("src/ui/theme.tsx"), /homeStyle: choice \?\? "full"/);
  assert.match(source("src/features/settings/Appearance.tsx"), /<HomeStylePicker \/>/);
  const home = source("app/index.tsx");
  assert.match(home, /if \(homeStyle === "minima"\) return <Feed key="minima" live=\{live\} minima \/>/);
  assert.match(home, /minima && !live \? \(\s*<MinimaConnection/);
  assert.match(home, /live && <FeedComposer/);
  assert.match(home, /return <Feed live=\{live\} \/>/);
});

test("Minima enters the guarded free-chat composer and respects the current space", () => {
  const minima = source("app/index.tsx");
  assert.match(minima, /<FeedComposer empty=\{empty\} \/>/);
  assert.doesNotMatch(source("app/new-thread.tsx"), /\bminima\b/);
  assert.match(minima, /currentSpaceId\(spaces\)/);
  assert.match(minima, /if \(!allowEntry\("new-thread"\)\) return;\s+beginFreeChat\(\);\s+router.push\(\{ pathname: "\/new-thread"/);
  assert.match(minima, /if \(!allowEntry\("thread\/\[id\]"\)\) return;/);
});

test("Minima puts the welcome screen above the shared activity cards", () => {
  const home = source("app/index.tsx");
  assert.match(home, /ListHeaderComponent=\{minima \? \([\s\S]*?<MinimaHome[\s\S]*?<FeedCard/);
  assert.match(home, /snapToOffsets=\{minima \? \[0, landing\] : undefined\}/);
  assert.match(home, /snapToEnd=\{!minima\}/);
  assert.match(home, /decelerationRate="normal"/);
  assert.match(home, /onShowThreads=\{.*offset: landing/);
  assert.match(home, /function selectFilter[\s\S]*?reset\(landing\)/);
  assert.doesNotMatch(source("src/features/MinimaHome.tsx"), /<(ListRow|FlatList)\b/);
});

test("Minima and its settings preview use the shared Koko mascot", () => {
  const minima = source("src/features/MinimaHome.tsx");
  assert.match(minima, /<KokoPal mood="welcome"/);
  assert.match(minima, /<KokoPal mood=\{!paired \? "welcome" : waiting \? "pair" : "offline"\}/);
  assert.match(source("src/features/settings/HomeStylePicker.tsx"), /<KokoPal mood="welcome"/);
});

test("New Thread shares the animated pixel TV with Minima", () => {
  const screen = source("app/new-thread.tsx");
  assert.match(screen, /<KokoPal mood="welcome"/);
  assert.doesNotMatch(screen, /<Brand\b/);
  const pal = source("src/ui/KokoPal.tsx");
  assert.match(pal, /viewBox="0 0 216 180"/);
  assert.match(pal, /transition\(1 - toValue\)/);
});

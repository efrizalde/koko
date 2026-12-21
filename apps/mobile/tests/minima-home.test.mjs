import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("Minima is opt-in and never replaces the disconnected Home", () => {
  assert.match(source("src/ui/theme.tsx"), /homeStyle: choice \?\? "full"/);
  assert.match(source("src/features/settings/Appearance.tsx"), /<HomeStylePicker \/>/);
  const home = source("app/index.tsx");
  assert.match(home, /if \(live && homeStyle === "minima"\) return <MinimaHome \/>/);
  assert.match(home, /return <Feed live=\{live\} \/>/);
});

test("Minima enters the guarded free-chat composer and respects the current space", () => {
  const minima = source("src/features/MinimaHome.tsx");
  assert.match(minima, /currentSpaceId\(useSpaces\(\)\)/);
  assert.match(minima, /if \(!allowEntry\("new-thread"\)\) return;\s+beginFreeChat\(\);\s+router.push\(\{ pathname: "\/new-thread"/);
  assert.match(minima, /if \(!allowEntry\("thread\/\[id\]"\)\) return;/);
});

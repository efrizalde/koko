import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Provenance record for the bundled font binaries, part of the SAST and
// provenance work in issue 16. Geist and Geist Mono 1.9.2 supply these
// static files, per THIRD_PARTY_NOTICES.md. Replacing a font means
// reviewing the new upstream file and updating its hash in the same diff.
const FONT_SHA256 = {
  "Geist-Bold.ttf": "1c24df313b8ddc9550e060cfe5321c6374997f2892880af303b5ded45fed2582",
  "Geist-Medium.ttf": "e9099e006d4934cae4a8c7d14a1ca2ea724ee2f69f9bdd5b2ffe715baf5524fc",
  "Geist-Regular.ttf": "2c460a7a71063e53491f343d44b382267bc0cf496e31db64865f962af3152e68",
  "Geist-SemiBold.ttf": "01923aa148e5202ae70a2e11b2ab4dc41b80bcc374aedccc913d47bb2f591c06",
  "GeistMono-Regular.ttf": "686914333e77a620c85b35481064788deb33fc25f69901bdbf296c1bbc26a7fe",
  "OFL.txt": "021caa749f89fecd7c2e40a50499de29e84d2bc19251659b47d499c2fbfffc17",
};

test("bundled mobile fonts match the reviewed provenance record", () => {
  const dir = path.join(mobileRoot, "assets", "fonts");
  assert.deepEqual(readdirSync(dir).sort(), Object.keys(FONT_SHA256).sort());
  for (const [file, sha256] of Object.entries(FONT_SHA256)) {
    const actual = createHash("sha256").update(readFileSync(path.join(dir, file))).digest("hex");
    assert.equal(actual, sha256, `${file} drifted from the provenance record. Review the new font, then update the record.`);
  }
});

test("the fonts app.json ships are exactly the recorded fonts", () => {
  const appJson = JSON.parse(readFileSync(path.join(mobileRoot, "app.json"), "utf8"));
  const plugin = appJson.expo.plugins.find((entry) => Array.isArray(entry) && entry[0] === "expo-font");
  assert.ok(plugin, "expo-font plugin entry missing from app.json");
  const shipped = plugin[1].fonts.map((file) => path.basename(file)).sort();
  assert.deepEqual(shipped, Object.keys(FONT_SHA256).filter((file) => file.endsWith(".ttf")).sort());
});

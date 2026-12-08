import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, "..");

test("withAndroidReleaseSigning injects release signingConfig idempotently and registers in app.json", () => {
  const appJson = JSON.parse(readFileSync(path.join(mobileRoot, "app.json"), "utf8"));
  assert.ok(appJson.expo.plugins.includes("./plugins/withAndroidReleaseSigning"));

  const plugin = require(path.join(mobileRoot, "plugins", "withAndroidReleaseSigning.js"));
  const sampleGradle = `android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            signingConfig signingConfigs.debug
            minifyEnabled false
        }
    }
}`;

  const once = plugin.applyReleaseSigning(sampleGradle);
  assert.match(once, /signingConfigs\s*\{[\s\S]*release\s*\{[\s\S]*KOKO_ANDROID_KEYSTORE_PATH/);
  assert.match(once, /buildTypes[\s\S]*debug\s*\{\s*signingConfig signingConfigs\.debug/);
  assert.match(once, /release\s*\{[\s\S]*signingConfig\(\(System\.getenv\("KOKO_ANDROID_KEYSTORE_PATH"\)[\s\S]*signingConfigs\.release : signingConfigs\.debug\)/);

  const twice = plugin.applyReleaseSigning(once);
  assert.equal(twice, once);
});

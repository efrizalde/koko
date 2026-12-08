import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, mkdtempSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { nativeModuleSource } from "./native-mocks.mjs";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, "..");

registerHooks({
  resolve(specifier, context, next) {
    const source = nativeModuleSource(specifier);
    if (source) {
      return {
        shortCircuit: true,
        url: `data:text/javascript,${encodeURIComponent(source)}`,
      };
    }
    const url =
      specifier.startsWith(".") && context.parentURL
        ? new URL(specifier, context.parentURL)
        : null;
    if (
      url?.protocol === "file:" &&
      !/\.[a-z]+$/i.test(url.pathname) &&
      existsSync(fileURLToPath(url) + ".ts")
    ) {
      return { shortCircuit: true, url: url.href + ".ts" };
    }
    return next(specifier, context);
  },
});

const runtime = await import("../src/state/runtime.ts");
const { createMachineClient } = await import("../src/machines/hub.ts");

test("mobile app.json scopes iOS ATS to local networking instead of arbitrary loads", () => {
  const appJson = JSON.parse(readFileSync(path.join(mobileRoot, "app.json"), "utf8"));
  const ats = appJson.expo.ios.infoPlist.NSAppTransportSecurity;
  assert.equal(ats.NSAllowsArbitraryLoads, undefined);
  assert.equal(ats.NSAllowsLocalNetworking, true);
});

test("withAndroidLocalNetworking enforces base cleartext false and scopes local/tailnet XML config", async () => {
  const pluginPath = path.join(mobileRoot, "plugins", "withAndroidLocalNetworking.js");
  const plugin = require(pluginPath);
  const src = readFileSync(pluginPath, "utf8");
  assert.ok(!src.includes('= "true"'), "plugin must not re-enable global android:usesCleartextTraffic");

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "koko-android-nsc-"));
  try {
    const manifestConfig = {
      modResults: { manifest: { application: [{ $: {} }] } },
      modRequest: { platformProjectRoot: tempRoot },
    };
    const withManifest = require("expo/config-plugins").withAndroidManifest;
    assert.equal(typeof withManifest, "function");

    // Directly exercise both the manifest modifier and XML generator expectations on disk.
    const cfgAfter = await (async () => {
      let c = { name: "Koko", slug: "koko-mobile" };
      c = plugin(c);
      for (const [hook, fn] of [
        ["manifest", c?.mods?.android?.manifest],
        ["dangerous", c?.mods?.android?.dangerous],
      ]) {
        assert.ok(typeof fn === "function", `missing android ${hook} mod`);
        if (hook === "manifest") {
          const out = await fn({ ...c, modResults: manifestConfig.modResults, modRequest: manifestConfig.modRequest });
          manifestConfig.modResults = out.modResults;
        } else {
          await fn({ ...c, modRequest: manifestConfig.modRequest });
        }
      }
      return manifestConfig;
    })();

    const attrs = cfgAfter.modResults.manifest.application[0].$;
    assert.equal(attrs["android:usesCleartextTraffic"], "false");
    assert.equal(attrs["android:networkSecurityConfig"], "@xml/network_security_config");

    const xml = readFileSync(path.join(tempRoot, "app", "src", "main", "res", "xml", "network_security_config.xml"), "utf8");
    assert.match(xml, /<base-config cleartextTrafficPermitted="false"\s*\/>/);
    assert.match(xml, /<domain includeSubdomains="true">ts\.net<\/domain>/);
    assert.match(xml, /<domain includeSubdomains="true">local<\/domain>/);
    assert.match(xml, /<domain includeSubdomains="true">lan<\/domain>/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("createMachineClient forwards allowLanCleartext only for saved opted-in routes", () => {
  const savedLan = { kind: "direct_advertised", url: "http://lan-box.local:4173" };
  const opted = createMachineClient({
    record: { machineId: "m1", name: "LAN", routes: [savedLan], member: false, allowLanCleartext: true },
    route: savedLan,
    token: "tok",
  });
  assert.equal(opted.endpoint.allowLanCleartext, true);

  const unopted = createMachineClient({
    record: { machineId: "m2", name: "LAN2", routes: [savedLan], member: false },
    route: savedLan,
    token: "tok",
  });
  assert.equal(unopted.endpoint.allowLanCleartext, undefined);

  const learnedLan = { kind: "direct_advertised", url: "http://evil-lan.local:4173" };
  const downgraded = createMachineClient({
    record: {
      machineId: "m3",
      name: "TLS",
      routes: [{ kind: "direct_advertised", url: "https://tls.example.com" }],
      learned: [learnedLan],
      member: true,
      allowLanCleartext: true,
    },
    route: learnedLan,
    token: "tok",
  });
  assert.equal(downgraded.endpoint.allowLanCleartext, undefined);
});

test("pairEnvironment and addEnvironment block public and non-opted-in LAN cleartext before network I/O", async (t) => {
  let fetches = 0;
  let sockets = 0;
  const originalWs = globalThis.WebSocket;
  globalThis.WebSocket = class {
    constructor() {
      sockets += 1;
    }
    close() {}
  };
  t.after(() => {
    globalThis.WebSocket = originalWs;
  });
  t.mock.method(globalThis, "fetch", async () => {
    fetches += 1;
    return new Response(JSON.stringify({ token: "t", environment_id: "m" }));
  });

  await assert.rejects(runtime.pairEnvironment("ws://192.168.1.50:4173/ws", "123456", "LAN"), /opt-in/i);
  await assert.rejects(runtime.pairEnvironment("http://machine.example.ts.net:4173", "123456", "Tailnet"), /opt-in/i);
  await assert.rejects(runtime.pairEnvironment("http://example.com:4173", "123456", "Pub"), /HTTPS/);
  await assert.rejects(runtime.addEnvironment({ url: "ws://10.0.0.8:4173/ws", token: "tok" }, "LAN"), /opt-in/i);
  await assert.rejects(
    runtime.pairEnvironment("ws://example.com:4173/ws", "123456", "PubOptIn", undefined, { allowLanCleartext: true }),
    /HTTPS/,
  );

  assert.equal(fetches, 0);
  assert.equal(sockets, 0);
});

test("withPrivacyBackupExclusion disables Android backups and sets iOS NSURLIsExcludedFromBackupKey", async () => {
  const appJson = JSON.parse(readFileSync(path.join(mobileRoot, "app.json"), "utf8"));
  assert.ok(appJson.expo.plugins.includes("./plugins/withPrivacyBackupExclusion"));

  const pluginPath = path.join(mobileRoot, "plugins", "withPrivacyBackupExclusion.js");
  const plugin = require(pluginPath);
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "koko-backup-excl-"));
  try {
    const manifestConfig = {
      modResults: { manifest: { application: [{ $: {} }] } },
      modRequest: { platformProjectRoot: tempRoot },
    };
    const appDelegateSample = `import Expo
class AppDelegate: ExpoAppDelegate {
  public override func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}

class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {}`;
    let c = { name: "Koko", slug: "koko-mobile" };
    c = plugin(c);
    await c.mods.android.manifest({ ...c, ...manifestConfig });
    await c.mods.android.dangerous({ ...c, modRequest: manifestConfig.modRequest });
    const appDelOut = await c.mods.ios.appDelegate({
      ...c,
      modResults: { language: "swift", contents: appDelegateSample },
    });

    const attrs = manifestConfig.modResults.manifest.application[0].$;
    assert.equal(attrs["android:allowBackup"], "false");
    assert.equal(attrs["android:fullBackupContent"], "false");
    assert.equal(attrs["android:dataExtractionRules"], "@xml/data_extraction_rules");
    const rules = readFileSync(path.join(tempRoot, "app", "src", "main", "res", "xml", "data_extraction_rules.xml"), "utf8");
    assert.match(rules, /<exclude domain="database" path="\." \/>/);
    const contents = appDelOut.modResults.contents;
    const [appDelegate] = contents.split("\nclass ReactNativeDelegate:");
    assert.match(appDelegate, /\n    excludeCachesFromBackup\(\)\n    return super\.application/);
    assert.match(appDelegate, /\n  private func excludeCachesFromBackup\(\) \{[\s\S]*isExcludedFromBackup = true[\s\S]*\n  \}\n+\}\s*$/);
    assert.equal(plugin.patchIosBackupExclusion(contents), contents);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

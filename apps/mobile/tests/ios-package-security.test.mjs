import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkIosPackageSecurity, parsePlist } from "../scripts/check-ios-package-security.mjs";

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
  <key>NSLocalNetworkUsageDescription</key>
  <string>Connect to Koko on your computer.</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
    <key>NSAllowsLocalNetworking</key>
    <true/>
    <key>NSExceptionDomains</key>
    <dict>
      <key>localhost</key>
      <dict>
        <key>NSExceptionAllowsInsecureHTTPLoads</key>
        <true/>
      </dict>
    </dict>
  </dict>
</dict>
</plist>
`;

const APP_DELEGATE = `import Expo
class AppDelegate: ExpoAppDelegate {
  public override func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    excludeCachesFromBackup()
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  private func excludeCachesFromBackup() {
    let fm = FileManager.default
    var targets: [URL] = []
    if let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first {
      targets.append(docs)
      targets.append(docs.appendingPathComponent("SQLite", isDirectory: true))
    }
    if let support = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
      targets.append(support)
    }
    for url in targets where fm.fileExists(atPath: url.path) {
      var target = url
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try? target.setResourceValues(values)
    }
  }
}
`;

function fixture(t, { plist = PLIST, appDelegate = APP_DELEGATE } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "koko-ios-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "Koko");
  mkdirSync(app, { recursive: true });
  if (plist !== null) writeFileSync(path.join(app, "Info.plist"), plist);
  if (appDelegate !== null) writeFileSync(path.join(app, "AppDelegate.swift"), appDelegate);
  return root;
}

test("generated iOS config with local-only ATS and backup exclusion passes", (t) => {
  assert.deepEqual(checkIosPackageSecurity(fixture(t)), []);
});

test("arbitrary loads, an unscoped exception, or lost local networking fails by name", (t) => {
  const plist = PLIST.replace("<key>NSAllowsArbitraryLoads</key>\n    <false/>", "<key>NSAllowsArbitraryLoads</key>\n    <true/>")
    .replace("<key>NSAllowsLocalNetworking</key>\n    <true/>", "<key>NSAllowsLocalNetworking</key>\n    <false/>")
    .replace("<key>localhost</key>", "<key>example.com</key>");
  const failures = checkIosPackageSecurity(fixture(t, { plist }));
  assert.ok(failures.some((f) => f.includes("NSAllowsArbitraryLoads")), failures.join("\n"));
  assert.ok(failures.some((f) => f.includes("NSAllowsLocalNetworking")), failures.join("\n"));
  assert.ok(failures.some((f) => f.includes('"example.com"')), failures.join("\n"));
});

test("a dropped or late backup exclusion fails by name", (t) => {
  const after = APP_DELEGATE.replace(
    "    excludeCachesFromBackup()\n    return super.application(application, didFinishLaunchingWithOptions: launchOptions)\n",
    "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)\n    excludeCachesFromBackup()\n",
  );
  const failures = checkIosPackageSecurity(fixture(t, { appDelegate: after }));
  assert.ok(failures.some((f) => f.includes("before launch returns")), failures.join("\n"));

  const dropped = checkIosPackageSecurity(
    fixture(t, { appDelegate: APP_DELEGATE.replace("isExcludedFromBackup = true", "isExcludedFromBackup = false") }),
  );
  assert.ok(dropped.some((f) => f.includes("isExcludedFromBackup")), dropped.join("\n"));
});

test("a missing generated file is a named failure, not a silent skip", (t) => {
  const failures = checkIosPackageSecurity(fixture(t, { appDelegate: null }));
  assert.ok(failures.some((f) => f.includes("AppDelegate.swift")), failures.join("\n"));
  const empty = checkIosPackageSecurity(fixture(t, { plist: null, appDelegate: null }));
  assert.ok(empty.some((f) => f.includes("Info.plist")), empty.join("\n"));
});

test("an explicit plist path checks the AppDelegate beside it, binary plists fail named", (t) => {
  const root = fixture(t);
  const plistPath = path.join(root, "Koko", "Info.plist");
  assert.deepEqual(checkIosPackageSecurity(root, { plistPath }), []);
  writeFileSync(plistPath, "bplist00 not xml");
  const failures = checkIosPackageSecurity(root, { plistPath });
  assert.ok(failures.some((f) => f.includes("not an XML plist")), failures.join("\n"));
});

test("verifier expectations stay in step with app.json and the backup plugin", () => {
  const appJson = JSON.parse(readFileSync(path.join(mobileRoot, "app.json"), "utf8"));
  const ats = appJson.expo.ios.infoPlist.NSAppTransportSecurity;
  assert.equal(ats.NSAllowsLocalNetworking, true);
  assert.equal(ats.NSAllowsArbitraryLoads, undefined);
  assert.ok(appJson.expo.ios.infoPlist.NSLocalNetworkUsageDescription);

  const plugin = readFileSync(path.join(mobileRoot, "plugins", "withPrivacyBackupExclusion.js"), "utf8");
  for (const marker of [".documentDirectory", '"SQLite"', ".applicationSupportDirectory", "isExcludedFromBackup = true"]) {
    assert.ok(plugin.includes(marker), `plugin lost ${marker}`);
  }
  assert.deepEqual(parsePlist(PLIST).NSAppTransportSecurity.NSAllowsLocalNetworking, true);
});

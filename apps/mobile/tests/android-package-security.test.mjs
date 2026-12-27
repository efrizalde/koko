import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BACKUP_DOMAINS,
  CLEARTEXT_DOMAINS,
  checkAndroidPackageSecurity,
} from "../scripts/check-android-package-security.mjs";

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application
      android:name=".MainApplication"
      android:allowBackup="false"
      android:fullBackupContent="false"
      android:dataExtractionRules="@xml/data_extraction_rules"
      android:usesCleartextTraffic="false"
      android:networkSecurityConfig="@xml/network_security_config">
  </application>
</manifest>
`;

function networkXml(domains = CLEARTEXT_DOMAINS, base = "false") {
  const scoped = domains
    .map((domain) => `    <domain includeSubdomains="true">${domain}</domain>`)
    .join("\n");
  return `<network-security-config>
  <base-config cleartextTrafficPermitted="${base}" />
  <domain-config cleartextTrafficPermitted="true">
${scoped}
  </domain-config>
</network-security-config>
`;
}

function extractionXml() {
  const excludes = BACKUP_DOMAINS.map((domain) => `    <exclude domain="${domain}" path="." />`).join("\n");
  return `<data-extraction-rules>
  <cloud-backup>
${excludes}
  </cloud-backup>
  <device-transfer>
${excludes}
  </device-transfer>
</data-extraction-rules>
`;
}

function fixture(t, { manifest = MANIFEST, network = networkXml(), extraction = extractionXml() } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "koko-android-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, "app", "src", "main");
  mkdirSync(path.join(main, "res", "xml"), { recursive: true });
  if (manifest !== null) writeFileSync(path.join(main, "AndroidManifest.xml"), manifest);
  if (network !== null) writeFileSync(path.join(main, "res", "xml", "network_security_config.xml"), network);
  if (extraction !== null) writeFileSync(path.join(main, "res", "xml", "data_extraction_rules.xml"), extraction);
  return root;
}

test("generated Android config with scoped cleartext and excluded backups passes", (t) => {
  assert.deepEqual(checkAndroidPackageSecurity(fixture(t)), []);
});

test("global cleartext, debuggable, or a dropped backup exclusion fails by name", (t) => {
  const manifest = MANIFEST.replace('android:usesCleartextTraffic="false"', 'android:usesCleartextTraffic="true"')
    .replace('android:allowBackup="false"', 'android:allowBackup="true" android:debuggable="true"');
  const failures = checkAndroidPackageSecurity(fixture(t, { manifest }));
  assert.ok(failures.some((f) => f.includes("usesCleartextTraffic")), failures.join("\n"));
  assert.ok(failures.some((f) => f.includes("allowBackup")), failures.join("\n"));
  assert.ok(failures.some((f) => f.includes("debuggable")), failures.join("\n"));
});

test("cleartext for an unscoped domain or in the base config fails", (t) => {
  const failures = checkAndroidPackageSecurity(
    fixture(t, { network: networkXml([...CLEARTEXT_DOMAINS, "example.com"], "true") }),
  );
  assert.ok(failures.some((f) => f.includes("base-config")), failures.join("\n"));
  assert.ok(failures.some((f) => f.includes('"example.com"')), failures.join("\n"));
});

test("a missing generated file is a named failure, not a silent skip", (t) => {
  const failures = checkAndroidPackageSecurity(fixture(t, { extraction: null }));
  assert.ok(failures.some((f) => f.includes("data_extraction_rules.xml")), failures.join("\n"));
});

test("verifier scopes stay in step with the config plugins that generate them", () => {
  const networking = readFileSync(path.join(mobileRoot, "plugins", "withAndroidLocalNetworking.js"), "utf8");
  const pluginDomains = [...networking.matchAll(/<domain\b[^>]*>([^<]+)<\/domain>/g)].map((m) => m[1]);
  assert.deepEqual(pluginDomains.sort(), [...CLEARTEXT_DOMAINS].sort());

  const backup = readFileSync(path.join(mobileRoot, "plugins", "withPrivacyBackupExclusion.js"), "utf8");
  const pluginBackup = [...new Set([...backup.matchAll(/<exclude domain="([^"]+)"/g)].map((m) => m[1]))];
  assert.deepEqual(pluginBackup.sort(), [...BACKUP_DOMAINS].sort());
});

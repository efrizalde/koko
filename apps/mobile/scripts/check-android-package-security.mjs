// Check the generated Android project that gets packaged, not the plugin
// source. Run after `expo prebuild --platform android`:
//   node apps/mobile/scripts/check-android-package-security.mjs apps/mobile/android
// Pass --manifest <path> to check a merged manifest instead of the app
// manifest; the res/xml files still come from the project folder.
// Exits 1 and names every failed check so a platform skip or regression is
// visible in build evidence instead of silently absent.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Cleartext stays scoped to loopback, the emulator host alias, and the
// local and tailnet name scopes the pairing flow opts into. Anything else
// must use TLS.
export const CLEARTEXT_DOMAINS = ["localhost", "127.0.0.1", "10.0.2.2", "ts.net", "local", "lan"];
export const BACKUP_DOMAINS = ["root", "file", "database", "sharedpref", "external"];

const EXPECTED_ATTRS = {
  "android:usesCleartextTraffic": "false",
  "android:networkSecurityConfig": "@xml/network_security_config",
  "android:allowBackup": "false",
  "android:fullBackupContent": "false",
  "android:dataExtractionRules": "@xml/data_extraction_rules",
};

function attrsOf(tag) {
  const attrs = {};
  for (const [, name, value] of tag.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) attrs[name] = value;
  return attrs;
}

function readOrFail(file, failures) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    failures.push(`missing generated file: ${file}`);
    return null;
  }
}

export function checkAndroidPackageSecurity(projectRoot, manifestPath) {
  const failures = [];
  const main = path.join(projectRoot, "app", "src", "main");
  const manifest = readOrFail(manifestPath ?? path.join(main, "AndroidManifest.xml"), failures);
  const network = readOrFail(path.join(main, "res", "xml", "network_security_config.xml"), failures);
  const extraction = readOrFail(path.join(main, "res", "xml", "data_extraction_rules.xml"), failures);

  if (manifest !== null) {
    const application = manifest.match(/<application\b[^>]*>/)?.[0];
    if (!application) {
      failures.push("AndroidManifest.xml has no <application> element");
    } else {
      const attrs = attrsOf(application);
      for (const [name, expected] of Object.entries(EXPECTED_ATTRS)) {
        if (attrs[name] !== expected) {
          failures.push(`application ${name} is ${JSON.stringify(attrs[name] ?? null)}, want "${expected}"`);
        }
      }
      if (attrs["android:debuggable"] === "true") {
        failures.push("application android:debuggable is \"true\" in a packaged build");
      }
    }
  }

  if (network !== null) {
    if (!/<base-config\b[^>]*cleartextTrafficPermitted="false"/.test(network)) {
      failures.push("network_security_config.xml base-config does not deny cleartext");
    }
    for (const [, tag, block] of network.matchAll(/<domain-config\b([^>]*)>([\s\S]*?)<\/domain-config>/g)) {
      const permitted = attrsOf(tag).cleartextTrafficPermitted;
      const domains = [...block.matchAll(/<domain\b[^>]*>([^<]+)<\/domain>/g)].map((m) => m[1].trim());
      if (permitted === "true") {
        for (const domain of domains) {
          if (!CLEARTEXT_DOMAINS.includes(domain)) {
            failures.push(`network_security_config.xml permits cleartext for unscoped domain "${domain}"`);
          }
        }
      }
    }
    // A cleartext opt-in anywhere else (trust anchors, nested configs) is
    // outside the reviewed scopes above.
    const scoped = network.replace(/<domain-config\b[\s\S]*?<\/domain-config>/g, "");
    if (scoped.includes('cleartextTrafficPermitted="true"')) {
      failures.push("network_security_config.xml permits cleartext outside a domain-config");
    }
    for (const domain of CLEARTEXT_DOMAINS) {
      if (!network.includes(`>${domain}</domain>`)) {
        failures.push(`network_security_config.xml lost the scoped cleartext domain "${domain}"`);
      }
    }
  }

  if (extraction !== null) {
    for (const section of ["cloud-backup", "device-transfer"]) {
      const body = extraction.match(new RegExp(`<${section}>([\\s\\S]*?)</${section}>`))?.[1];
      if (body === undefined) {
        failures.push(`data_extraction_rules.xml has no <${section}> section`);
        continue;
      }
      for (const domain of BACKUP_DOMAINS) {
        if (!new RegExp(`<exclude\\s+domain="${domain}"\\s+path="\\."\\s*/>`).test(body)) {
          failures.push(`data_extraction_rules.xml <${section}> does not exclude domain "${domain}"`);
        }
      }
    }
  }

  return failures;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const manifestFlag = args.indexOf("--manifest");
  const manifestPath = manifestFlag >= 0 ? args[manifestFlag + 1] : undefined;
  const projectRoot = args.find(
    (arg, i) => !arg.startsWith("--") && (manifestFlag < 0 || i !== manifestFlag + 1),
  );
  if (!projectRoot || (manifestFlag >= 0 && !manifestPath)) {
    console.error("usage: check-android-package-security.mjs <android-project-root> [--manifest <path>]");
    process.exit(2);
  }
  const failures = checkAndroidPackageSecurity(projectRoot, manifestPath);
  if (failures.length > 0) {
    for (const failure of failures) console.error(`android package security: ${failure}`);
    process.exit(1);
  }
  console.log("android package security: cleartext denied by default, local scopes only, backups excluded");
}

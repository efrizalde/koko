// Check the generated iOS project that gets packaged, not the plugin
// source. Run after `expo prebuild --platform ios`:
//   node apps/mobile/scripts/check-ios-package-security.mjs apps/mobile/ios
// Pass --plist <path> to check one Info.plist instead (the AppDelegate.swift
// beside it is checked too, or pass --app-delegate <path>). A packaged
// .app carries a binary plist, so convert it to XML first, for example
// with `plutil -convert xml1`. Exits 1 and names every failed check so a
// platform skip or regression is visible in build evidence instead of
// silently absent.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ATS stays scoped to local networking. The only cleartext exception a
// generated project may carry is loopback, which the pairing flow already
// treats as local. Anything else must use TLS.
export const CLEARTEXT_EXCEPTION_DOMAINS = ["localhost"];
const FORBIDDEN_ATS_KEYS = [
  "NSAllowsArbitraryLoads",
  "NSAllowsArbitraryLoadsInWebContent",
  "NSAllowsArbitraryLoadsForMedia",
];
// The backup exclusion helper must cover the document store, the SQLite
// folder inside it, and application support, where the transcript and
// offline caches live.
const BACKUP_MARKERS = [".documentDirectory", '"SQLite"', ".applicationSupportDirectory"];

function decodeEntities(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

// Minimal XML plist reader: dict, array, string, true, false, number.
// Returns null when the text is not an XML plist.
export function parsePlist(xml) {
  const tokens = [...xml.matchAll(/<(\/?)(dict|array|key|string|true|false|integer|real)(\s*\/)?>|([^<]+)/g)];
  let pos = 0;
  function parseValue() {
    while (pos < tokens.length) {
      const [, closing, tag, selfClosing, text] = tokens[pos++];
      if (!tag) continue;
      if (closing) return undefined;
      if (tag === "true" || tag === "false") return tag === "true";
      if (tag === "string" || tag === "integer" || tag === "real") {
        if (selfClosing) return "";
        const value = tokens[pos]?.[4] ?? "";
        pos += tokens[pos]?.[4] === undefined ? 1 : 2; // text if any, then the closing tag
        return tag === "string" ? decodeEntities(value) : Number(value);
      }
      if (tag === "array") {
        const items = [];
        if (!selfClosing) {
          for (;;) {
            const item = parseValue();
            if (item === undefined) break;
            items.push(item);
          }
        }
        return items;
      }
      if (tag === "dict") {
        const entries = {};
        if (!selfClosing) {
          for (;;) {
            const key = parseValue();
            if (key === undefined) break;
            entries[key] = parseValue();
          }
        }
        return entries;
      }
      if (tag === "key") {
        if (selfClosing) return "";
        const value = tokens[pos]?.[4] ?? "";
        pos += tokens[pos]?.[4] === undefined ? 1 : 2;
        return decodeEntities(value);
      }
    }
    return undefined;
  }
  if (!/<plist[\s>]/.test(xml)) return null;
  const root = parseValue();
  return root && typeof root === "object" && !Array.isArray(root) ? root : null;
}

function readOrFail(file, failures) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    failures.push(`missing generated file: ${file}`);
    return null;
  }
}

function checkPlist(plistPath, failures) {
  const xml = readOrFail(plistPath, failures);
  if (xml === null) return;
  const plist = parsePlist(xml);
  if (plist === null) {
    failures.push(`${plistPath} is not an XML plist, convert it before checking`);
    return;
  }
  if (!plist.CFBundleIdentifier) {
    failures.push("Info.plist has no CFBundleIdentifier");
  }
  if (!plist.NSLocalNetworkUsageDescription) {
    failures.push("Info.plist has no NSLocalNetworkUsageDescription for local pairing");
  }
  const ats = plist.NSAppTransportSecurity;
  if (!ats || typeof ats !== "object") {
    failures.push("Info.plist has no NSAppTransportSecurity dictionary");
    return;
  }
  if (ats.NSAllowsLocalNetworking !== true) {
    failures.push("NSAppTransportSecurity NSAllowsLocalNetworking is not true");
  }
  for (const key of FORBIDDEN_ATS_KEYS) {
    if (ats[key] === true) {
      failures.push(`NSAppTransportSecurity ${key} is true, cleartext must stay local`);
    }
  }
  for (const domain of Object.keys(ats.NSExceptionDomains ?? {})) {
    if (!CLEARTEXT_EXCEPTION_DOMAINS.includes(domain)) {
      failures.push(`NSAppTransportSecurity permits an exception for unscoped domain "${domain}"`);
    }
  }
}

function checkAppDelegate(delegatePath, failures) {
  const swift = readOrFail(delegatePath, failures);
  if (swift === null) return;
  const call = swift.indexOf("excludeCachesFromBackup()");
  const launchReturn = swift.indexOf("return super.application(");
  if (call < 0 || launchReturn < 0 || call > launchReturn) {
    failures.push("AppDelegate.swift does not exclude caches from backup before launch returns");
  }
  if (!swift.includes("isExcludedFromBackup = true")) {
    failures.push("AppDelegate.swift never sets isExcludedFromBackup");
  }
  for (const marker of BACKUP_MARKERS) {
    if (!swift.includes(marker)) {
      failures.push(`AppDelegate.swift backup exclusion does not cover ${marker}`);
    }
  }
}

export function checkIosPackageSecurity(projectRoot, { plistPath, appDelegatePath } = {}) {
  const failures = [];
  if (plistPath || appDelegatePath) {
    const plist = plistPath ?? path.join(path.dirname(appDelegatePath), "Info.plist");
    checkPlist(plist, failures);
    checkAppDelegate(appDelegatePath ?? path.join(path.dirname(plist), "AppDelegate.swift"), failures);
    return failures;
  }
  const candidates = [];
  if (existsSync(path.join(projectRoot, "Info.plist"))) candidates.push(projectRoot);
  let entries = [];
  try {
    entries = readdirSync(projectRoot, { withFileTypes: true });
  } catch {
    failures.push(`missing generated file: ${path.join(projectRoot, "*", "Info.plist")}`);
    return failures;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "Pods" || entry.name.startsWith(".")) continue;
    const dir = path.join(projectRoot, entry.name);
    if (existsSync(path.join(dir, "Info.plist"))) candidates.push(dir);
  }
  if (candidates.length === 0) {
    failures.push(`missing generated file: ${path.join(projectRoot, "*", "Info.plist")}`);
    return failures;
  }
  for (const dir of candidates) {
    checkPlist(path.join(dir, "Info.plist"), failures);
    checkAppDelegate(path.join(dir, "AppDelegate.swift"), failures);
  }
  return failures;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flagValue = (flag) => {
    const at = args.indexOf(flag);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const plistPath = flagValue("--plist");
  const appDelegatePath = flagValue("--app-delegate");
  const flagValues = new Set([plistPath, appDelegatePath].filter(Boolean));
  const projectRoot = args.find((arg) => !arg.startsWith("--") && !flagValues.has(arg));
  if ((!projectRoot && !plistPath && !appDelegatePath) || args.some((a) => a.startsWith("--") && !flagValue(a))) {
    console.error(
      "usage: check-ios-package-security.mjs <ios-project-root> [--plist <path>] [--app-delegate <path>]",
    );
    process.exit(2);
  }
  const failures = checkIosPackageSecurity(projectRoot ?? ".", { plistPath, appDelegatePath });
  if (failures.length > 0) {
    for (const failure of failures) console.error(`ios package security: ${failure}`);
    process.exit(1);
  }
  console.log("ios package security: ATS local only, backup exclusion wired at launch");
}

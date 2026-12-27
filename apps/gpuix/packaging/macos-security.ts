// Check the macOS bundle configuration that gets packaged and signed, not
// just the source plists in this folder. Against a built app:
//   bun apps/gpuix/packaging/macos-security.ts path/to/Koko.app
// That reads Contents/Info.plist from the bundle. A packaged Info.plist can
// be binary, so convert it to XML first when it is, for example with
// `plutil -convert xml1`. The entitlements a signed build actually carries
// come from codesign, not from this folder:
//   codesign -d --entitlements - --xml path/to/Koko.app > /tmp/entitlements.plist
//   bun apps/gpuix/packaging/macos-security.ts path/to/Koko.app --entitlements /tmp/entitlements.plist
// Without an app path it checks the source pair in this folder. Exits 1 and
// names every failed check, so a platform regression is visible in build
// evidence instead of silently absent. Wiring this into the macOS packaging
// workflow is separate workflow work.
import { readFileSync } from 'node:fs'
import path from 'node:path'

// The release bundle and the test bundle `package-app.ts --test` stamps.
export const BUNDLE_IDS = ['dev.koko.gpuix', 'dev.koko.gpuix.test']
// The hardened runtime entitlements the main executable needs, and no
// others: Bun's JIT writes executable code, and the app loads its native
// addon and webview dylib at runtime. Anything else, get-task-allow above
// all, must be a deliberate change here and in entitlements.plist together.
export const ENTITLEMENTS = [
  'com.apple.security.cs.allow-jit',
  'com.apple.security.cs.allow-unsigned-executable-memory',
  'com.apple.security.cs.disable-library-validation',
]
// Cleartext stays local. The desktop plist carries no ATS dictionary today,
// which keeps the system default. If one appears, arbitrary loads stay off
// and loopback is the only exception domain.
const FORBIDDEN_ATS_KEYS = [
  'NSAllowsArbitraryLoads',
  'NSAllowsArbitraryLoadsInWebContent',
  'NSAllowsArbitraryLoadsForMedia',
]
export const CLEARTEXT_EXCEPTION_DOMAINS = ['localhost']

type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue }

const decodeEntities = (text: string) => text
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'")
  .replace(/&amp;/g, '&')

/** Minimal XML plist reader: dict, array, string, true, false, number. Null when the text is not an XML plist. */
export function parsePlist(xml: string): Record<string, PlistValue> | null {
  const tokens = [...xml.matchAll(/<(\/?)(dict|array|key|string|true|false|integer|real)(\s*\/)?>|([^<]+)/g)]
  let pos = 0
  const parseValue = (): PlistValue | undefined => {
    while (pos < tokens.length) {
      const [, closing, tag, selfClosing, text] = tokens[pos++]
      if (!tag) continue
      if (closing) return undefined
      if (tag === 'true' || tag === 'false') return tag === 'true'
      if (tag === 'string' || tag === 'integer' || tag === 'real' || tag === 'key') {
        if (selfClosing) return ''
        const value = tokens[pos]?.[4] ?? ''
        pos += tokens[pos]?.[4] === undefined ? 1 : 2
        return tag === 'integer' || tag === 'real' ? Number(value) : decodeEntities(value)
      }
      if (tag === 'array') {
        const items: PlistValue[] = []
        if (!selfClosing) {
          for (;;) {
            const item = parseValue()
            if (item === undefined) break
            items.push(item)
          }
        }
        return items
      }
      if (tag === 'dict') {
        const entries: Record<string, PlistValue> = {}
        if (!selfClosing) {
          for (;;) {
            const key = parseValue()
            if (key === undefined) break
            const value = parseValue()
            if (value !== undefined) entries[String(key)] = value
          }
        }
        return entries
      }
    }
    return undefined
  }
  if (!/<plist[\s>]/.test(xml)) return null
  const root = parseValue()
  return root && typeof root === 'object' && !Array.isArray(root) ? root : null
}

function readPlist(file: string, failures: string[]): Record<string, PlistValue> | null {
  let xml: string
  try {
    xml = readFileSync(file, 'utf8')
  } catch {
    failures.push(`missing packaged file: ${file}`)
    return null
  }
  const plist = parsePlist(xml)
  if (plist === null) failures.push(`${file} is not an XML plist, convert it before checking`)
  return plist
}

function checkInfoPlist(file: string, failures: string[]) {
  const plist = readPlist(file, failures)
  if (plist === null) return
  if (!BUNDLE_IDS.includes(String(plist.CFBundleIdentifier ?? ''))) {
    failures.push(`Info.plist CFBundleIdentifier is ${JSON.stringify(plist.CFBundleIdentifier ?? null)}, expected one of ${BUNDLE_IDS.join(', ')}`)
  }
  if (plist.CFBundleExecutable !== 'Koko') {
    failures.push(`Info.plist CFBundleExecutable is ${JSON.stringify(plist.CFBundleExecutable ?? null)}, expected "Koko"`)
  }
  if (plist.CFBundlePackageType !== 'APPL') {
    failures.push(`Info.plist CFBundlePackageType is ${JSON.stringify(plist.CFBundlePackageType ?? null)}, expected "APPL"`)
  }
  if (!plist.LSMinimumSystemVersion) {
    failures.push('Info.plist has no LSMinimumSystemVersion')
  }
  const ats = plist.NSAppTransportSecurity
  if (ats === undefined) return
  if (typeof ats !== 'object' || Array.isArray(ats)) {
    failures.push('Info.plist NSAppTransportSecurity is not a dictionary')
    return
  }
  for (const key of FORBIDDEN_ATS_KEYS) {
    if (ats[key] === true) failures.push(`NSAppTransportSecurity ${key} is true, cleartext must stay local`)
  }
  const exceptions = ats.NSExceptionDomains
  if (exceptions && typeof exceptions === 'object' && !Array.isArray(exceptions)) {
    for (const domain of Object.keys(exceptions)) {
      if (!CLEARTEXT_EXCEPTION_DOMAINS.includes(domain)) {
        failures.push(`NSAppTransportSecurity permits an exception for unscoped domain "${domain}"`)
      }
    }
  }
}

function checkEntitlements(file: string, failures: string[]) {
  const plist = readPlist(file, failures)
  if (plist === null) return
  for (const key of ENTITLEMENTS) {
    if (plist[key] !== true) failures.push(`entitlements ${key} is not true, the signed app needs it`)
  }
  for (const key of Object.keys(plist)) {
    if (!ENTITLEMENTS.includes(key)) failures.push(`entitlements carry unlisted key ${key}`)
  }
}

export interface MacosPackagePaths {
  infoPlistPath: string
  entitlementsPath: string
}

/** Every failed check by name. An empty list means the bundle config is the one Koko ships. */
export function checkMacosPackageSecurity({ infoPlistPath, entitlementsPath }: MacosPackagePaths): string[] {
  const failures: string[] = []
  checkInfoPlist(infoPlistPath, failures)
  checkEntitlements(entitlementsPath, failures)
  return failures
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const flagAt = args.indexOf('--entitlements')
  const entitlementsPath = flagAt >= 0 ? args[flagAt + 1] : undefined
  const appPath = args.find((arg, at) => !arg.startsWith('--') && !(flagAt >= 0 && at === flagAt + 1))
  const unknown = args.filter(arg => arg.startsWith('--') && arg !== '--entitlements')
  if (unknown.length > 0 || (flagAt >= 0 && !entitlementsPath)) {
    console.error('usage: macos-security.ts [path/to/Koko.app] [--entitlements <path>]')
    process.exit(2)
  }
  const here = import.meta.dir
  const failures = checkMacosPackageSecurity({
    infoPlistPath: appPath ? path.join(appPath, 'Contents', 'Info.plist') : path.join(here, 'Info.plist'),
    entitlementsPath: entitlementsPath ?? path.join(here, 'entitlements.plist'),
  })
  if (failures.length > 0) {
    for (const failure of failures) console.error(`macos package security: ${failure}`)
    process.exit(1)
  }
  console.log('macos package security: bundle identity pinned, cleartext local, entitlements match the allowlist')
}

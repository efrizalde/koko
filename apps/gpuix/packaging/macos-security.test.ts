import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BUNDLE_IDS, CLEARTEXT_EXCEPTION_DOMAINS, ENTITLEMENTS, checkMacosPackageSecurity, parsePlist } from './macos-security.ts'

const plist = (entries: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${entries}</dict></plist>
`

const INFO = plist(`
<key>CFBundleIdentifier</key><string>dev.koko.gpuix</string>
<key>CFBundleExecutable</key><string>Koko</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.4.7</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
`)

const ENTITLED = plist(ENTITLEMENTS.map(key => `<key>${key}</key><true/>`).join('\n'))

function fixture(info: string | null, entitlements: string | null) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'koko-macos-security-'))
  const contents = path.join(dir, 'Koko.app', 'Contents')
  mkdirSync(contents, { recursive: true })
  const infoPlistPath = path.join(contents, 'Info.plist')
  const entitlementsPath = path.join(dir, 'entitlements.plist')
  if (info !== null) writeFileSync(infoPlistPath, info)
  if (entitlements !== null) writeFileSync(entitlementsPath, entitlements)
  return { dir, infoPlistPath, entitlementsPath }
}

const check = (info: string | null, entitlements: string | null) => {
  const { dir, infoPlistPath, entitlementsPath } = fixture(info, entitlements)
  try {
    return checkMacosPackageSecurity({ infoPlistPath, entitlementsPath })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the source plist pair in this folder passes', () => {
  expect(checkMacosPackageSecurity({
    infoPlistPath: path.join(import.meta.dir, 'Info.plist'),
    entitlementsPath: path.join(import.meta.dir, 'entitlements.plist'),
  })).toEqual([])
})

test('a packaged bundle and its signed entitlements pass, test bundle included', () => {
  expect(check(INFO, ENTITLED)).toEqual([])
  expect(check(INFO.replace('dev.koko.gpuix', 'dev.koko.gpuix.test'), ENTITLED)).toEqual([])
  expect(BUNDLE_IDS).toContain('dev.koko.gpuix')
})

test('arbitrary loads, an unscoped exception, and a wrong bundle identity are named', () => {
  const ats = `<key>NSAppTransportSecurity</key><dict>
    <key>NSAllowsArbitraryLoads</key><true/>
    <key>NSExceptionDomains</key><dict><key>example.com</key><dict/></dict>
  </dict>`
  const failures = check(INFO.replace('dev.koko.gpuix', 'dev.example.other').replace('</dict>', `${ats}</dict>`), ENTITLED)
  expect(failures.join('\n')).toContain('CFBundleIdentifier')
  expect(failures.join('\n')).toContain('NSAllowsArbitraryLoads is true')
  expect(failures.join('\n')).toContain('unscoped domain "example.com"')
  const local = `<key>NSAppTransportSecurity</key><dict>
    <key>NSAllowsLocalNetworking</key><true/>
    <key>NSExceptionDomains</key><dict>${CLEARTEXT_EXCEPTION_DOMAINS.map(domain => `<key>${domain}</key><dict/>`).join('')}</dict>
  </dict>`
  expect(check(INFO.replace('</dict>', `${local}</dict>`), ENTITLED)).toEqual([])
})

test('an unlisted entitlement and a missing required one are named', () => {
  const extra = plist(`${ENTITLEMENTS.map(key => `<key>${key}</key><true/>`).join('\n')}
    <key>com.apple.security.get-task-allow</key><true/>`)
  expect(check(INFO, extra).join('\n')).toContain('unlisted key com.apple.security.get-task-allow')
  const missing = plist(ENTITLEMENTS.slice(1).map(key => `<key>${key}</key><true/>`).join('\n'))
  expect(check(INFO, missing).join('\n')).toContain(`${ENTITLEMENTS[0]} is not true`)
})

test('missing and binary plists are named, never passed silently', () => {
  expect(check(null, ENTITLED).join('\n')).toContain('missing packaged file')
  expect(check(INFO, null).join('\n')).toContain('missing packaged file')
  expect(check('bplist00 not xml', ENTITLED).join('\n')).toContain('not an XML plist')
  expect(parsePlist(readFileSync(path.join(import.meta.dir, 'entitlements.plist'), 'utf8'))).not.toBeNull()
})

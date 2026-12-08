import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
const require = createRequire(import.meta.url)
const { configure } = require('../app.config.js')
const base = require('../app.json').expo

test('OTA stays disabled without provisioned trust', () => {
  assert.equal(configure(base, {}).updates.enabled, false)
  assert.throws(() => configure({ ...base, updates: { enabled: true } }, {}))
  assert.throws(() => configure(base, { KOKO_OTA_ENABLED: '1' }))
  assert.throws(() => configure(base, { KOKO_OTA_ENABLED: '1', KOKO_EAS_PROJECT_ID: '7b6a5171-73ca-4a17-87d5-fbd44d886123', KOKO_OTA_CERTIFICATE: 'missing.pem' }))
})

test('signed OTA requires fingerprint compatibility and recovery settings', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'koko-ota-test-'))
  try {
    const cert = path.join(dir, 'cert.pem')
    const config = path.join(dir, 'openssl.cnf')
    writeFileSync(config, '[req]\ndistinguished_name = dn\n[dn]\n')
    execFileSync('openssl', ['req', '-config', config, '-x509', '-newkey', 'rsa:2048', '-keyout', path.join(dir, 'key.pem'), '-out', cert, '-days', '1', '-nodes', '-subj', '/CN=Test only'], { stdio: 'ignore' })
    const env = { KOKO_OTA_ENABLED: '1', KOKO_EAS_PROJECT_ID: '7b6a5171-73ca-4a17-87d5-fbd44d886123', KOKO_OTA_CERTIFICATE: cert }
    const configured = configure(base, env)
    assert.equal(configured.updates.codeSigningCertificate, cert)
    assert.deepEqual(configured.updates.codeSigningMetadata, { keyid: 'main', alg: 'rsa-v1_5-sha256' })
    assert.throws(() => configure({ ...base, runtimeVersion: '1.0.0' }, env), /fingerprint/)
    assert.throws(() => configure({ ...base, ios: { ...base.ios, runtimeVersion: '1.0.0' } }, env), /fingerprint/)
    assert.throws(() => configure({ ...base, updates: { disableAntiBrickingMeasures: true } }, env), /Unsafe/)
    assert.throws(() => configure({ ...base, updates: { useEmbeddedUpdate: false } }, env), /Unsafe/)
    const mixed = path.join(dir, 'mixed.pem')
    writeFileSync(mixed, readFileSync(cert, 'utf8') + readFileSync(path.join(dir, 'key.pem'), 'utf8'))
    assert.throws(() => configure(base, { ...env, KOKO_OTA_CERTIFICATE: mixed }), /public certificate/)

  } finally { rmSync(dir, { recursive: true, force: true }) }
})

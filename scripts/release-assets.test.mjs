import assert from 'node:assert/strict'
import test from 'node:test'
import { checkAssets, expectedAssets, missingAssets } from './release-assets.mjs'

test('a complete asset set passes, with and without the APK', () => {
  assert.equal(checkAssets('0.1.13', expectedAssets('0.1.13')), expectedAssets('0.1.13').length)
  assert.ok(checkAssets('0.1.13', expectedAssets('0.1.13', { apk: true }), { apk: true }) > 0)
})

test('a missing Windows installer fails and names it with its signatures', () => {
  const actual = expectedAssets('0.1.12').filter(name => !name.includes('_x64-setup.exe'))
  assert.deepEqual(missingAssets('0.1.12', actual), [
    'koko-gpuix_0.1.12_x64-setup.exe',
    'koko-gpuix_0.1.12_x64-setup.exe.koko.sig',
    'koko-gpuix_0.1.12_x64-setup.exe.sig',
    'koko-gpuix_0.1.12_x64-setup.exe.sig.koko.sig',
  ])
  assert.throws(() => checkAssets('0.1.12', actual), /refusing to publish a partial release/)
})

test('the host gate does not require the APK, the final gate does', () => {
  assert.deepEqual(missingAssets('0.1.13', expectedAssets('0.1.13')), [])
  assert.deepEqual(missingAssets('0.1.13', expectedAssets('0.1.13'), { apk: true }), [
    'koko-mobile_0.1.13.apk',
    'koko-mobile_0.1.13.apk.koko.sig',
  ])
})

test('every platform bundle and CLI target is required', () => {
  const expected = expectedAssets('1.2.3', { signed: false })
  for (const name of [
    'koko-gpuix_1.2.3_aarch64.dmg', 'koko-gpuix_1.2.3_x86_64.dmg',
    'koko-gpuix_1.2.3_x64-setup.exe', 'koko-gpuix_1.2.3_x86_64.deb',
    'koko-gpuix_1.2.3_x86_64.rpm', 'koko-gpuix_1.2.3_x86_64.AppImage',
    'koko-aarch64-apple-darwin.tar.xz', 'koko-x86_64-pc-windows-msvc.zip',
    'koko-aarch64-unknown-linux-musl.tar.xz', 'sha256.sum', 'latest.json',
    'daemon-compatibility.json',
    'koko-aarch64-apple-darwin.cdx.json', 'koko-x86_64-pc-windows-msvc.cdx.json',
    'koko-android.cdx.json', 'integrity.json',
  ]) assert.ok(expected.includes(name), name)
})

test('a missing SBOM or integrity manifest blocks publication', () => {
  const actual = expectedAssets('1.2.3').filter(name => !name.includes('koko-android.cdx.json') && name !== 'integrity.json.koko.sig')
  assert.deepEqual(missingAssets('1.2.3', actual), [
    'koko-android.cdx.json',
    'koko-android.cdx.json.koko.sig',
    'integrity.json.koko.sig',
  ])
})

test('a dated nightly gates on its prerelease asset names and nightly feed only', () => {
  const version = '0.3.9-nightly.20261221.1'
  const expected = expectedAssets(version, { apk: true, channel: 'nightly' })
  assert.ok(expected.includes(`koko-gpuix_${version}_x64-setup.exe`))
  assert.ok(expected.includes(`koko-mobile_${version}.apk`))
  assert.ok(expected.includes('latest-nightly.json'))
  assert.ok(!expected.includes('latest.json'))
  assert.equal(checkAssets(version, expected, { apk: true, channel: 'nightly' }), expected.length)
})

// Linux install detection and the AppImage's stable command copies, on scratch folders.
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { imageDirWritable, linuxInstall, packageCommand, stageAppImageCommands } from './linuxPackage.ts'
import { readPackagedReleaseTag, writePackagedReleaseTag } from '../../packaging/release-tag.ts'

const linuxOnly = test.skipIf(process.platform === 'win32') // AppImage mounts and XDG folders are POSIX paths; the code under test only runs on Linux
let root = ''
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })

function tree(format: string | null) {
  root = mkdtempSync(path.join(tmpdir(), 'koko-linux-'))
  const app = path.join(root, 'mount/usr/lib/koko-gpuix')
  mkdirSync(path.join(app, 'resources'), { recursive: true })
  if (format) writeFileSync(path.join(app, 'resources/package'), `${format}\n`)
  writeFileSync(path.join(root, 'Koko.AppImage'), 'image')
  return { app, exe: path.join(app, 'koko-gpuix'), resources: path.join(app, 'resources') }
}

test('reads the format each package records, and nothing for source runs or macOS', () => {
  const { exe, resources } = tree('deb')
  expect(linuxInstall({ KOKO_GPUIX_RESOURCES: resources }, exe, 'linux')).toEqual({ kind: 'deb' })
  writeFileSync(path.join(resources, 'package'), 'rpm\n')
  expect(linuxInstall({ KOKO_GPUIX_RESOURCES: resources }, exe, 'linux')).toEqual({ kind: 'rpm' })
  expect(linuxInstall({}, exe, 'linux')).toBeNull()
  expect(linuxInstall({ KOKO_GPUIX_RESOURCES: resources }, exe, 'darwin')).toBeNull()
  writeFileSync(path.join(resources, 'package'), 'snap\n')
  expect(linuxInstall({ KOKO_GPUIX_RESOURCES: resources }, exe, 'linux')).toBeNull()
})

linuxOnly('an AppImage replaces its image only while running from that image’s mount', () => {
  const { exe, resources } = tree('appimage')
  const image = path.join(root, 'Koko.AppImage')
  const mount = path.join(root, 'mount')
  expect(linuxInstall({ KOKO_GPUIX_RESOURCES: resources, APPIMAGE: image, APPDIR: mount }, exe, 'linux')).toEqual({ kind: 'appimage', image })
  // Unpacked with --appimage-extract, or with APPIMAGE/APPDIR inherited from another AppImage.
  expect(linuxInstall({ KOKO_GPUIX_RESOURCES: resources }, exe, 'linux')).toEqual({ kind: 'unpacked' })
  expect(linuxInstall({ KOKO_GPUIX_RESOURCES: resources, APPIMAGE: image, APPDIR: path.join(root, 'other') }, exe, 'linux')).toEqual({ kind: 'unpacked' })
  expect(linuxInstall({ KOKO_GPUIX_RESOURCES: resources, APPIMAGE: path.join(root, 'gone.AppImage'), APPDIR: mount }, exe, 'linux')).toEqual({ kind: 'unpacked' })
})

test('copies kokod and koko out of the image once per version', () => {
  const { app } = tree('appimage')
  writeFileSync(path.join(app, 'kokod'), 'daemon 1')
  writeFileSync(path.join(app, 'koko'), 'cli 1')
  const data = path.join(root, 'data')
  const staged = stageAppImageCommands(app, '0.16.0', data)!
  expect(staged).toEqual({ kokod: path.join(data, 'koko-gpuix/bin/kokod'), koko: path.join(data, 'koko-gpuix/bin/koko') })
  expect(readFileSync(staged.kokod, 'utf8')).toBe('daemon 1')
  if (process.platform !== 'win32') expect(statSync(staged.koko).mode & 0o777).toBe(0o755) // Windows has no mode bits
  // Same version and sizes: the copies (and the running daemon's file) are left alone.
  const before = statSync(staged.kokod).ino
  expect(stageAppImageCommands(app, '0.16.0', data)).toEqual(staged)
  expect(statSync(staged.kokod).ino).toBe(before)
  // A new release replaces them by rename.
  writeFileSync(path.join(app, 'kokod'), 'daemon 2')
  stageAppImageCommands(app, '0.16.1', data)
  expect(readFileSync(staged.kokod, 'utf8')).toBe('daemon 2')
  expect(statSync(staged.kokod).ino).not.toBe(before)
  // The copies name the image they came from, for the daemon to update while the app is closed.
  const image = path.join(root, 'Koko.AppImage')
  stageAppImageCommands(app, '0.16.1', data, undefined, image)
  expect(readFileSync(path.join(data, 'koko-gpuix/bin/appimage'), 'utf8').trim()).toBe(image)
  // Neither folder writable: null, so the caller shows an error instead of running the mounted copies.
  writeFileSync(path.join(root, 'file'), '')
  expect(stageAppImageCommands(app, '0.16.1', path.join(root, 'file'), '')).toBeNull()
  expect(stageAppImageCommands(app, '0.16.1', path.join(root, 'file'), path.join(root, 'file'))).toBeNull()
})

test('switching release channels replaces both same-size AppImage binaries at the same version', () => {
  const { app, resources } = tree('appimage')
  const version = '0.16.0'
  const data = path.join(root, 'data')
  function stage(tag: string, daemon: string, cli: string) {
    writePackagedReleaseTag(resources, version, tag)
    writeFileSync(path.join(app, 'kokod'), daemon)
    writeFileSync(path.join(app, 'koko'), cli)
    const staged = stageAppImageCommands(app, readPackagedReleaseTag(resources) ?? version, data)!
    expect(readFileSync(staged.kokod, 'utf8')).toBe(daemon)
    expect(readFileSync(staged.koko, 'utf8')).toBe(cli)
  }
  stage('nightly-v0.16.0', 'daemon N', 'cli N')
  stage('release-v0.16.0', 'daemon S', 'cli S')
  stage('nightly-v0.16.0', 'daemon N', 'cli N')
})

test('an unwritable data folder stages into the runtime folder instead', () => {
  const { app } = tree('appimage')
  writeFileSync(path.join(app, 'kokod'), 'daemon')
  writeFileSync(path.join(app, 'koko'), 'cli')
  writeFileSync(path.join(root, 'file'), '')
  const run = path.join(root, 'run')
  const staged = stageAppImageCommands(app, '0.16.0', path.join(root, 'file'), run)!
  expect(staged).toEqual({ kokod: path.join(run, 'koko-gpuix/bin/kokod'), koko: path.join(run, 'koko-gpuix/bin/koko') })
  expect(readFileSync(staged.koko, 'utf8')).toBe('cli')
  // Neither copy is ever the mounted file.
  expect(staged.kokod.startsWith(app)).toBe(false)
})

test('a folder the user cannot write blocks in-place updates', () => {
  tree('appimage')
  expect(imageDirWritable(path.join(root, 'Koko.AppImage'))).toBe(true)
  expect(imageDirWritable(path.join(root, 'missing/Koko.AppImage'))).toBe(false)
})

test('names the install command of each package manager', () => {
  expect(packageCommand('deb', 'koko-gpuix_0.16.0_x86_64.deb')).toBe('sudo apt install ./koko-gpuix_0.16.0_x86_64.deb')
  expect(packageCommand('rpm', 'koko-gpuix_0.16.0_x86_64.rpm', false)).toBe('sudo dnf install ./koko-gpuix_0.16.0_x86_64.rpm')
  expect(packageCommand('rpm', 'koko-gpuix_0.16.0_x86_64.rpm', true)).toBe('sudo zypper install --allow-unsigned-rpm ./koko-gpuix_0.16.0_x86_64.rpm')
})

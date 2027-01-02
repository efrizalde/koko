import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { assessCI, dispatchRef, qualifies, requiredJobs, verifyJobs } from './check-release-ci.mjs'
import { retryCandidate } from './retry-mac-release.mjs'
import { releaseTag } from './release-tag.mjs'

function readText(file) {
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
}

const readWorkflow = name => readText(new URL(`../.github/workflows/${name}`, import.meta.url))
const sha = 'a'.repeat(40)
const run = { id: 1, head_sha: sha, head_branch: 'main', event: 'push', run_number: 1, run_attempt: 1, status: 'completed', conclusion: 'success' }
test('only an exact main push or manual run qualifies', () => {
  for (const change of [{ head_sha: 'b'.repeat(40) }, { event: 'pull_request' }, { event: 'schedule' }, { head_branch: 'feature' }, { event: 'workflow_dispatch', head_branch: 'feature' }]) assert.equal(assessCI([{ ...run, ...change }], sha, 'main').state, 'waiting')
  assert.equal(assessCI([run], sha, 'main').state, 'success')
  assert.equal(assessCI([{ ...run, event: 'workflow_dispatch' }], sha, 'main').state, 'success')
})
test('a manual run dispatched on the release tag qualifies; other branches do not', () => {
  const tagged = { ...run, event: 'workflow_dispatch', head_branch: 'release-v1.2.3' }
  assert.equal(assessCI([tagged], sha, 'main', 'release-v1.2.3').state, 'success')
  assert.equal(assessCI([tagged], sha, 'main', 'release-v9.9.9').state, 'waiting')
  assert.equal(assessCI([tagged], sha, 'main').state, 'waiting')
  assert.equal(assessCI([{ ...tagged, head_branch: 'feature' }], sha, 'main', 'release-v1.2.3').state, 'waiting')
  assert.equal(assessCI([{ ...tagged, event: 'push' }], sha, 'main', 'release-v1.2.3').state, 'waiting')
})
test('the gate dispatches CI on the branch while its head is the release commit, else on the tag', () => {
  assert.equal(dispatchRef(sha, sha, 'main', 'release-v1.2.3'), 'main')
  assert.equal(dispatchRef('b'.repeat(40), sha, 'main', 'release-v1.2.3'), 'release-v1.2.3')
})
test('the gate can dispatch CI: write permission and the dispatches endpoint', () => {
  assert.match(readWorkflow('release-ci.yml'), /actions: write/)
  assert.match(releaseJobs()['custom-release-ci'], /"actions": "write"/)
  assert.match(readText(new URL('./check-release-ci.mjs', import.meta.url)), /actions\/workflows\/ci\.yml\/dispatches/)
})
test('pending or unsuccessful CI cannot publish', () => {
  assert.equal(assessCI([{ ...run, status: 'in_progress' }], sha, 'main').state, 'waiting')
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral', 'timed_out', null]) assert.equal(assessCI([{ ...run, conclusion }], sha, 'main').state, 'failed')
})
test('cancelled manual duplicates do not mask the underlying release CI result', () => {
  const duplicate = { ...run, id: 2, run_number: 2, event: 'workflow_dispatch', conclusion: 'cancelled' }
  assert.equal(assessCI([duplicate, run], sha, 'main').run.id, run.id)
  assert.equal(assessCI([duplicate], sha, 'main').state, 'failed')
  assert.equal(assessCI([duplicate, { ...run, status: 'in_progress' }], sha, 'main').state, 'waiting')
  for (const change of [{ conclusion: 'failure' }, { run_attempt: 2 }, { event: 'push' }]) {
    assert.equal(assessCI([run, { ...duplicate, ...change }], sha, 'main').state, 'failed')
  }
  const failed = { ...run, run_number: 2, conclusion: 'failure' }
  assert.equal(assessCI([run, failed, { ...duplicate, run_number: 3 }], sha, 'main').state, 'failed')
})
test('latest run and attempt take precedence over prior success', () => {
  assert.equal(assessCI([run, { ...run, run_attempt: 2, conclusion: 'failure' }], sha, 'main').state, 'failed')
  assert.equal(assessCI([run, { ...run, run_number: 2, status: 'queued' }], sha, 'main').state, 'waiting')
  assert.equal(assessCI([run, { ...run, event: 'workflow_dispatch', run_number: 2, status: 'queued' }], sha, 'main').state, 'waiting')
})
test('every required job must complete successfully', () => {
  const jobs = requiredJobs.map(name => ({ name, status: 'completed', conclusion: 'success' }))
  assert.equal(verifyJobs(jobs), true)
  for (const name of requiredJobs) {
    assert.equal(verifyJobs(jobs.filter(job => job.name !== name)), false, `missing ${name}`)
    for (const conclusion of ['skipped', 'failure', 'cancelled']) {
      assert.equal(verifyJobs(jobs.map(job => job.name === name ? { ...job, conclusion } : job)), false, `${name}: ${conclusion}`)
    }
  }
})

test('nightly and staging require scoped CI on their own branches', () => {
  const jobs = ['CI', 'security / security'].map(name => ({ name, status: 'completed', conclusion: 'success' }))
  for (const channel of ['nightly', 'staging']) {
    assert.equal(qualifies(channel, jobs), true)
    assert.equal(qualifies(channel, jobs.slice(0, 1)), false)
  }
  assert.equal(qualifies('release', jobs), false)
  const development = { ...run, head_branch: 'development' }
  const legacy = { ...run, head_branch: 'staging' }
  for (const tag of ['release-v1.2.3', 'nightly-v1.2.3']) {
    const { branch } = releaseTag(tag)
    assert.equal(assessCI([development], sha, branch).state, 'waiting')
    assert.equal(assessCI([run], sha, branch).state, 'success')
  }
  const { branch } = releaseTag('staging-v1.2.3')
  assert.equal(assessCI([run, legacy, { ...development, head_sha: 'b'.repeat(40) }], sha, branch).state, 'waiting')
  assert.equal(assessCI([development], sha, branch).state, 'success')
  assert.equal(assessCI([{ ...development, event: 'workflow_dispatch' }], sha, branch).state, 'success')
  assert.equal(assessCI([{ ...development, conclusion: 'failure' }, run, legacy], sha, branch).state, 'failed')
})

function releaseJobs() {
  return Object.fromEntries(readWorkflow('release.yml').split('\njobs:\n')[1].split(/\n(?=  [\w-]+:\n)/)
    .map(job => [job.match(/^  ([\w-]+):/)[1], job]))
}

test('failed or skipped CI blocks every archive build and the publisher', () => {
  const jobs = releaseJobs()
  for (const name of ['build-local-artifacts', 'build-global-artifacts', 'host']) {
    assert.match(jobs[name], /needs:\n(?:\s+- [\w-]+\n)*\s+- custom-release-ci\n/)
    assert.doesNotMatch(jobs[name], /continue-on-error/)
  }
  // Global may run after a skipped desktop job on staging, but only when
  // every archive and CI job it needs succeeded.
  assert.doesNotMatch(jobs['build-local-artifacts'], /always\(\)/)
  assert.doesNotMatch(jobs.host, /always\(\)/)
  assert.match(jobs['build-global-artifacts'], /always\(\) && needs\.plan\.result == 'success' && needs\.build-local-artifacts\.result == 'success' && needs\.custom-release-ci\.result == 'success'/)
})

test('staging builds artifacts but cannot package a desktop bundle or publish', () => {
  const jobs = releaseJobs()
  for (const name of ['host', 'custom-desktop']) assert.match(jobs[name], /if: needs\.plan\.outputs\.channel != 'staging'/)
  assert.match(jobs.host, /needs:[\s\S]*- build-global-artifacts[\s\S]*- custom-desktop/)
  assert.match(jobs['custom-release-assets'], /needs: host/)
  for (const name of ['plan', 'custom-release-ci', 'build-local-artifacts', 'build-global-artifacts']) {
    assert.doesNotMatch(jobs[name], /contents: write|secrets: inherit|gh release create|KOKO_RELEASE_SIGNING_KEY/)
  }
})

test('only a single unassigned Mac job with a hosted capacity error can be retried once', () => {
  const release = { ...run, path: '.github/workflows/release.yml', head_branch: 'release-v1.2.3', conclusion: 'failure' }
  const job = { id: 42, name: 'custom-desktop / bundle (gpuix x86_64-apple-darwin)', labels: ['macos-15'], runner_id: 0, steps: [], conclusion: 'cancelled' }
  const capacity = 'The job was not acquired by Runner of type hosted even after multiple attempts'
  const candidate = (changes = {}, jobs = [job], message = capacity, tip = sha) => retryCandidate({ ...release, ...changes }, path => {
    if (path === 'actions/runs/1/attempts/1/jobs?per_page=100') return { jobs, total_count: jobs.length }
    if (path === 'check-runs/42/annotations') return [{ message }]
    if (path === 'commits/refs/tags/release-v1.2.3') return { sha: tip }
    assert.fail(path)
  })
  assert.equal(candidate(), 42)
  assert.equal(candidate({}, [{ ...job, name: 'build-local-artifacts (aarch64-apple-darwin)' }, { conclusion: 'skipped' }]), 42)
  for (const change of [{ run_attempt: 2 }, { conclusion: 'cancelled' }, { event: 'pull_request' }, { head_branch: 'main' }, { head_branch: 'staging-v1.2.3' }]) {
    assert.equal(candidate(change), undefined)
  }
  for (const change of [{ name: 'host' }, { runner_id: 1 }, { steps: [{}] }, { conclusion: 'failure' }]) {
    assert.equal(candidate({}, [{ ...job, ...change }]), undefined)
  }
  assert.equal(candidate({}, [job, { conclusion: 'failure' }]), undefined)
  assert.equal(candidate({}, [job], 'Cancelled by user'), undefined)
  assert.equal(candidate({}, [job], capacity, 'other'), undefined)
})

test('main refreshes all desktop addon caches when a hashed input changes', () => {
  const warmer = readWorkflow('gpuix-addon.yml')
  assert.match(warmer, /push:\n    branches: \[main\]\n    paths:/)
  const action = readText(new URL('../.github/actions/gpuix-addon/action.yml', import.meta.url))
  const inputs = action.match(/hashFiles\(([^)]+)\)/)[1].split(', ')
  for (const file of inputs) assert.ok(warmer.includes('      - ' + file.slice(1, -1) + '\n'), file)
  for (const target of ['aarch64-apple-darwin', 'x86_64-apple-darwin', 'x86_64-pc-windows-msvc', 'x86_64-unknown-linux-gnu']) {
    assert.ok(warmer.includes('- target: ' + target))
  }
})

test('Android builds alongside dist and attaches the signed APK only after publication', () => {
  const jobs = releaseJobs()
  const build = jobs['android-build']
  assert.match(build, /if: needs\.plan\.outputs\.channel != 'staging'/)
  assert.match(build, /needs: \[plan, custom-release-ci\]/)
  assert.match(build, /uses: \.\/\.github\/workflows\/android\.yml/)
  assert.doesNotMatch(jobs.host, /android-build/)
  const publish = jobs['android-publish']
  assert.match(publish, /needs: \[host, custom-release-assets, android-build\]/)
  assert.match(publish, /environment: koko-release-publication/)
  assert.match(publish, /name: koko-android-apk[\s\S]*openssl dgst[\s\S]*attest-build-provenance@[\s\S]*gh release upload/)
  assert.doesNotMatch(publish, /sleep |always\(/)
  const android = readWorkflow('android.yml')
  assert.match(android, /workflow_call:[\s\S]*jobs\.build\.outputs\.apk_name/)
  assert.match(android, /push:\n    tags:\n      - 'staging-v[^\n]+\n  workflow_dispatch:/)
  assert.doesNotMatch(android, /KOKO_RELEASE_SIGNING_KEY|gh release upload/)
})

test('every required job is a job of ci.yml, with manual full runs and tested path selection', async () => {
  const workflow = readWorkflow('ci.yml')
  const jobs = workflow.split('\njobs:\n')[1].split(/\n  (?=[\w-]+:\n)/)
  const names = jobs.flatMap(job => {
    const template = job.match(/^    name: (.*)$/m)?.[1]
    if (!template) return []
    // Expand `${{ matrix.key }}` over the `key: [a, b]` lists of the job's matrix.
    const lists = Object.fromEntries([...job.matchAll(/^        (\w+): \[(.*)\]$/gm)].map(([, key, values]) => [key, values.split(',').map(value => value.trim())]))
    const keys = Object.keys(lists)
    if (!keys.length) return [job.includes('uses: ./.github/workflows/security.yml') ? `${template} / security` : template]
    return keys.flatMap(key => lists[key].map(value => template.replace(`\${{ matrix.${key} }}`, value)))
  })
  for (const name of requiredJobs) assert.ok(names.includes(name), `ci.yml has no job named "${name}"`)
  assert.match(workflow, /\n  workflow_dispatch:/)
  assert.match(workflow, /\n  push:\n    branches:\n      - main\n    paths:\n      - Cargo\.toml\n/)
  const changes = jobs.find(job => job.trimStart().startsWith('changes:'))
  assert.match(changes, /run: node scripts\/ci-paths\.mjs/)
  assert.match(workflow, /node --test scripts\/ci-paths\.test\.mjs/)
  // Affected main checks still populate caches PRs and releases can restore.
  assert.match(workflow, /shared-key: check\n\s+save-if: \$\{\{ github.ref == 'refs\/heads\/main' \}\}/)
  // The test jobs quarantine flaky tests: nextest's ci profile retries once and the reporter
  // lists them in the job summary (no issues), while a test that fails both attempts still fails the job.
  const testJob = jobs.find(job => job.trimStart().startsWith('test:'))
  assert.match(testJob, /run: cargo nextest run --workspace --profile ci\n/)
  assert.match(testJob, /tool: cargo-nextest@\d+\.\d+\.\d+\n/)
  assert.match(testJob, /uses: taiki-e\/install-action@[0-9a-f]{40} /)
  assert.match(testJob, /if: \$\{\{ !cancelled\(\) \}\}[\s\S]*run: node scripts\/report-flaky-tests\.mjs target\/nextest\/ci\/junit\.xml/)
  assert.doesNotMatch(testJob, /issues: write/)
  assert.doesNotMatch(testJob, /continue-on-error/)
  const nextest = readText(new URL('../.config/nextest.toml', import.meta.url))
  const profile = name => nextest.split(`\n[profile.${name}]\n`)[1].split('\n[')[0]
  assert.match(profile('ci'), /^retries = 1$/m)
  assert.match(profile('default'), /^retries = 0$/m)
  assert.match(profile('security'), /^retries = 0$/m)
  assert.match(workflow, /needs: \[[^\]]*\bsecurity\b[^\]]*\]/)
  assert.match(readWorkflow('security.yml'), /cargo nextest run --locked -p koko-daemon --lib --profile security/)
  assert.match(profile('ci.junit'), /^path = "junit\.xml"$/m)
})

test('GPUIX bundles both macOS targets, building each dist archive in the bundle job', async () => {
  const workflow = readWorkflow('desktop.yml')
  const gpuix = workflow.split('\n  gpuix:\n')[1].split('\n  gpuix-linux:')[0]
  assert.match(gpuix, /- target: aarch64-apple-darwin\n\s+os: macos-15/)
  assert.match(gpuix, /- target: x86_64-apple-darwin\n\s+os: macos-15/)
  // Linux and Windows are jobs of their own; nothing about them lives in the macOS matrix.
  assert.doesNotMatch(gpuix, /windows-2022|msvc|ubuntu|unknown-linux|bundle-gpuix-linux|continue-on-error|matrix\.beta/)
  assert.match(gpuix, /dist-binaries\.mjs --target "\$KOKO_GPUIX_TARGET" --from target\/distrib/)
  assert.match(gpuix, /dist build --tag="\$GITHUB_REF_NAME"[^\n]*--artifacts=local --target="\$KOKO_GPUIX_TARGET"/)
  assert.ok(gpuix.includes('name: artifacts-build-local-${{ matrix.target }}'))
  assert.match(gpuix, /shared-key: dist-\$\{\{ matrix\.target \}\}/)
  assert.doesNotMatch(gpuix, /^\s*run: cargo build/m)
  assert.match(gpuix, /name: desktop-gpuix-\$\{\{ matrix\.target \}\}/)
})

test('public channels build Mac archives in the bundle job, staging keeps every target', () => {
  const jobs = releaseJobs()
  assert.match(jobs.plan, /local-matrix: \$\{\{ steps\.plan\.outputs\.local-matrix \}\}/)
  assert.match(jobs.plan, /if \$channel == "staging" then \. else \.include \|= map\(select\(\.targets \| any\(endswith\("apple-darwin"\)\) \| not\)\)/)
  assert.match(jobs['build-local-artifacts'], /matrix: \$\{\{ fromJson\(needs\.plan\.outputs\.local-matrix\) \}\}/)
  assert.match(jobs['build-global-artifacts'], /needs:[\s\S]*- custom-desktop/)
  assert.match(jobs['build-global-artifacts'], /needs\.custom-desktop\.result == 'success' \|\| needs\.custom-desktop\.result == 'skipped'/)
})

test('the release archives and desktop bundles use the same supported macOS runners', async () => {
  const config = readText(new URL('../dist-workspace.toml', import.meta.url))
  const runners = config.split('\n[dist.github-custom-runners]\n')[1].split('\n[')[0]
  const desktop = readWorkflow('desktop.yml').split('\n  gpuix:\n')[1].split('\n  gpuix-linux:')[0]
  // Without an entry dist falls back to its own default runner, macos-14 in dist 0.32.
  for (const target of ['aarch64-apple-darwin', 'x86_64-apple-darwin']) {
    const runner = runners.match(new RegExp(`^${target} = (?:"([\\w.-]+)"|\\{ runner = "([\\w.-]+)")`, 'm'))
    assert.ok(runner, `dist-workspace.toml has no custom runner for ${target}`)
    assert.match(desktop, new RegExp('- target: ' + target + '\\n\\s+os: ' + (runner[1] ?? runner[2]) + '\\n'))
  }
  // GitHub retired macos-13 and macos-14 (actions/runner-images#13518).
  const workflows = new URL('../.github/workflows/', import.meta.url)
  for (const [name, text] of [['dist-workspace.toml', config], ...readdirSync(workflows).map(file => [file, readFileSync(new URL(file, workflows), 'utf8')])]) {
    assert.doesNotMatch(text.replace(/#.*$/gm, ''), /macos-1[34]\b/, `${name} uses a retired macOS runner`)
  }
})

test('the Linux GPUIX beta is its own job: dist\'s musl binaries on the ubuntu-22.04 glibc floor', async () => {
  const workflow = readWorkflow('desktop.yml')
  const linux = workflow.split('\n  gpuix-linux:\n')[1].split('\n  gpuix-windows:')[0]
  assert.match(linux, /runs-on: ubuntu-22\.04/)
  assert.doesNotMatch(linux, /matrix\./)
  assert.match(linux, /KOKO_DIST_TARGET: x86_64-unknown-linux-musl/)
  assert.match(linux, /dist-binaries\.mjs --target "\$KOKO_DIST_TARGET"/)
  assert.ok(linux.includes('name: artifacts-build-local-${{ env.KOKO_DIST_TARGET }}'))
  assert.match(linux, /scripts\/bundle-gpuix-linux\.sh/)
  assert.doesNotMatch(linux, /cargo build/)
  // No step is let off: a broken package fails the job before its upload.
  assert.doesNotMatch(linux, /^ {8}continue-on-error/m)
  assert.match(linux, /name: desktop-gpuix-x86_64-unknown-linux-gnu/)
})

test('the Windows GPUIX beta is its own job, and its installer is checked before upload', async () => {
  const workflow = readWorkflow('desktop.yml')
  const windows = workflow.split('\n  gpuix-windows:\n')[1].split('\n  collect:')[0]
  assert.match(windows, /runs-on: windows-2022/)
  assert.doesNotMatch(windows, /matrix\./)
  assert.match(windows, /scripts\/bundle-gpuix-windows\.sh/)
  assert.match(windows, /dist-binaries\.mjs --target "\$KOKO_GPUIX_TARGET"/)
  assert.ok(windows.includes('name: artifacts-build-local-${{ env.KOKO_GPUIX_TARGET }}'))
  assert.doesNotMatch(windows, /cargo build/)
  assert.match(windows, /name: desktop-gpuix-x86_64-pc-windows-msvc/)
  // The blocking installer check (smoke run included) precedes the upload; only the real-launch step is informational.
  const check = windows.indexOf('verify-install.ps1 \\\n'), upload = windows.indexOf('actions/upload-artifact')
  assert.ok(check > 0 && check < upload, 'verify-install.ps1 must run before the upload')
  const checkStep = windows.slice(windows.lastIndexOf('      - name:', check), upload)
  assert.doesNotMatch(checkStep, /continue-on-error/)
  assert.match(windows.slice(upload), /name: Launch the installed app\n\s+continue-on-error: true/)
  assert.doesNotMatch(windows.slice(0, upload), /^ {8}continue-on-error/m)
})

test('a Linux or Windows bundle failure only drops its latest.json entry: it cannot fail the desktop workflow that host waits for', async () => {
  const workflow = readWorkflow('desktop.yml')
  const jobs = Object.fromEntries(workflow.split('\njobs:\n')[1].split(/\n(?=  [\w-]+:\n)/).map(job => [job.match(/^  ([\w-]+):/)[1], job]))
  assert.deepEqual(Object.keys(jobs), ['compatibility', 'gpuix', 'gpuix-linux', 'gpuix-windows', 'collect'])
  assert.match(jobs.compatibility, /bun scripts\/daemon-compatibility\.ts/)
  for (const job of ['gpuix', 'gpuix-linux', 'gpuix-windows']) {
    assert.match(jobs[job], /needs: compatibility/)
    assert.match(jobs[job], /name: artifacts-daemon-compatibility\s+path: apps\/gpuix\/src\/shell/)
  }
  const jobLevel = job => jobs[job].match(/^ {4}continue-on-error: (.*)$/m)?.[1]
  assert.match(releaseJobs().host, /needs:[\s\S]*- custom-desktop/)
  // A beta failure must not make the desktop workflow fail.
  for (const job of ['gpuix-linux', 'gpuix-windows']) assert.equal(jobLevel(job), 'true', job)
  const release = releaseJobs()
  assert.match(release['gpuix-wpe'], /if: needs\.plan\.outputs\.channel != 'staging'/)
  assert.match(release['gpuix-wpe'], /needs: \[plan, custom-release-ci\]/)
  assert.match(release['custom-desktop'], /- build-local-artifacts\n\s+- custom-release-ci\n\s+- gpuix-wpe\n/)
  assert.match(release['gpuix-wpe'], /uses: \.\/\.github\/workflows\/gpuix-wpe\.yml\n\s+with:\n\s+optional: true\n/)
  const wpe = readWorkflow('gpuix-wpe.yml')
  assert.match(wpe, /\n {6}optional:\n(?: {8}.*\n)*? {8}default: false\n/)
  assert.match(wpe, /\n {4}continue-on-error: \$\{\{ inputs\.optional == true \}\}\n/)
  // The on-screen checks keep a failed WPE build fatal.
  assert.doesNotMatch(readWorkflow('gpuix-platforms.yml'), /optional:/)
  for (const job of ['gpuix', 'collect']) assert.equal(jobLevel(job), undefined, job)
  assert.match(jobs.collect, /needs: \[gpuix, gpuix-linux, gpuix-windows\]\n/)
  assert.match(jobs.collect, /\n {4}if: \$\{\{ !cancelled\(\) && needs\.gpuix\.result == 'success' \}\}\n/)
  assert.match(jobs.collect, /name: artifacts-desktop[\s\S]*if-no-files-found: error/)
})

test('every apt-get in CI and the release goes through the retrying helper', async () => {
  const root = new URL('../.github/', import.meta.url)
  const files = [
    ...readdirSync(new URL('workflows/', root)).map(file => new URL(`workflows/${file}`, root)),
    ...readdirSync(new URL('actions/', root)).map(dir => new URL(`actions/${dir}/action.yml`, root)),
  ]
  let calls = 0
  for (const file of files) {
    const text = readFileSync(file, 'utf8').replace(/#.*$/gm, '')
    assert.doesNotMatch(text, /apt-get|\bapt install/, file.pathname)
    for (const [command] of text.matchAll(/(?:bash )?scripts\/ci-apt-install\.sh /g)) {
      assert.equal(command, 'bash scripts/ci-apt-install.sh ', file.pathname)
      calls++
    }
  }
  assert.ok(calls >= 10, `only ${calls} calls to scripts/ci-apt-install.sh`)
  const helper = readFileSync(new URL('./ci-apt-install.sh', import.meta.url), 'utf8')
  assert.match(helper, /Acquire::Retries=5/)
  assert.match(helper, /Acquire::https?::Timeout=/)
  // The fallback leaves the runner's mirror list for the Ubuntu archive and security hosts.
  assert.match(helper, /mirror\\\+file:\/etc\/apt\/apt-mirrors\\\.txt/)
  assert.match(helper, /http:\/\/archive\.ubuntu\.com\/ubuntu\//)
  assert.match(helper, /http:\/\/security\.ubuntu\.com\/ubuntu\//)
})

test('actions in the GPUIX workflows are pinned to a commit, setup-python included', async () => {
  for (const file of ['desktop.yml', 'gpuix-addon.yml', 'gpuix-platforms.yml']) {
    const workflow = readWorkflow(file)
    for (const [, action] of workflow.matchAll(/uses: (actions\/setup-python@\S+)/g)) assert.match(action, /@[0-9a-f]{40}$/, `${file}: ${action}`)
  }
})

test('nightly is never Latest and stable and nightly use the same signed publisher', () => {
  const host = releaseJobs().host
  assert.match(host, /release\) flags=\(--latest=true\)/)
  assert.match(host, /nightly\) flags=\(--prerelease --latest=false\)/)
  assert.match(host, /Sign release assets[\s\S]*Attest release assets[\s\S]*gh release create .*--notes-file/)
  assert.doesNotMatch(readWorkflow('release.yml'), /dev-feed|latest-dev\.json/)
})


test('publication lock covers baseline selection, signing and creation; only release environments get signing keys', () => {
  const jobs = releaseJobs()
  assert.match(jobs.host, /environment: koko-release-publication/)
  assert.match(jobs.host, /concurrency:\n\s+group: koko-publish-\$\{\{ needs\.plan\.outputs\.channel \}\}\n\s+cancel-in-progress: false/)
  assert.match(jobs.host, /release-tag\.mjs notes[\s\S]*updater-manifest\.mjs[\s\S]*Sign release assets[\s\S]*gh release create/)
  assert.doesNotMatch(jobs.plan, /release-tag\.mjs notes/)
  const desktop = readWorkflow('desktop.yml')
  assert.doesNotMatch(desktop, /workflow_dispatch|secrets: inherit/)
  const required = new Map([
    ['TAURI_SIGNING_PRIVATE_KEY', 'true'],
    ['TAURI_SIGNING_PRIVATE_KEY_PASSWORD', 'false'],
    ['MACOS_SIGNING_P12_BASE64', 'true'],
    ['MACOS_SIGNING_P12_PASSWORD', 'true'],
  ])
  const declarations = desktop.split('\n  workflow_call:\n    secrets:\n')[1]?.split('\n\n')[0] ?? ''
  assert.deepEqual(new Map([...declarations.matchAll(/^      (\w+):\n        required: (true|false)$/gm)].map(([, name, value]) => [name, value])), required)
  const caller = jobs['custom-desktop'].split('\n    secrets:\n')[1]?.split(/\n    \S/)[0] ?? ''
  assert.deepEqual(caller.trimEnd().split('\n'), [...required.keys()].map(name => `      ${name}: \${{ secrets.${name} }}`))
  const signing = desktop.split(/\n(?=  [\w-]+:\n)/).filter(job => /secrets\.TAURI_SIGNING_PRIVATE_KEY/.test(job))
  assert.equal(signing.length, 3)
  for (const job of signing) {
    assert.match(job, /environment: koko-desktop-release-signing/)
    assert.match(job, /github\.event_name == 'push' && github\.ref_type == 'tag'/)
  }
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { buildPlan, formatReceipt, KNOWN_SCRIPT_TESTS, scoreChanges } from './dev-verify.mjs'

test('the full script test list covers every script test on disk', () => {
  const onDisk = readdirSync(new URL('.', import.meta.url))
    .filter(name => name.endsWith('.test.mjs'))
    .map(name => `scripts/${name}`)
    .sort()
  assert.deepEqual([...KNOWN_SCRIPT_TESTS].sort(), onDisk)
})

test('docs-only changes resolve to T0 with zero commands', () => {
  const plan = buildPlan(['AGENTS.md', 'README.md', '.gitignore', '.agents/skills/koko-task/SKILL.md'])
  assert.equal(plan.tier, 'T0')
  assert.equal(plan.areas.docsOnly, true)
  assert.equal(plan.commands.length, 0)
  assert.equal(plan.targetConfidence, 95)
})

test('single-module koko-daemon edit runs T1 Surgical with module filter and never --workspace', () => {
  const plan = buildPlan(['crates/koko-daemon/src/schedules/cron.rs'], { hasNextest: true })
  assert.equal(plan.tier, 'T1')
  assert.ok(plan.risk <= 30, `expected risk <= 30, got ${plan.risk}`)
  assert.equal(plan.targetConfidence, 85)

  const labels = plan.commands.map(c => c.label)
  assert.ok(labels.some(l => l.includes('cargo clippy -p koko-daemon --lib --tests')))
  assert.ok(labels.some(l => l.includes('cargo nextest run -p koko-daemon -E "test(schedules)"')))
  assert.ok(!labels.some(l => l.includes('--workspace')))
})

test('security surface edit escalates to T2 and runs nextest security profile', () => {
  const plan = buildPlan(
    ['crates/koko-daemon/src/access.rs', 'crates/koko-daemon/src/network/relay.rs'],
    { hasNextest: true },
  )
  assert.equal(plan.tier, 'T2')
  assert.ok(plan.escalations.includes('security-profile'))
  assert.ok(plan.commands.some(c => c.label === 'cargo nextest run --profile security'))
})

test('koko-protocol edit escalates to T2 and pulls in TS client and gpuix typecheck', () => {
  const plan = buildPlan(['crates/koko-protocol/src/model.rs'], { hasNextest: true })
  assert.equal(plan.tier, 'T2')
  assert.ok(plan.escalations.includes('protocol-contract'))
  const labels = plan.commands.map(c => c.label)
  assert.ok(labels.some(l => l.includes('cargo nextest run -p koko-protocol')))
  assert.ok(labels.some(l => l.includes('packages/koko-client/tests/*.test.mjs')))
  assert.ok(labels.some(l => l.includes('(apps/gpuix) pnpm typecheck')))
})

test('pure GPUIX edit runs only pnpm typecheck and bun test with zero Cargo commands', () => {
  const plan = buildPlan(['apps/gpuix/src/App.tsx'], { hasNextest: true })
  assert.equal(plan.tier, 'T1')
  assert.equal(plan.areas.rust, false)
  assert.ok(!plan.commands.some(c => c.bin === 'cargo'))
  assert.deepEqual(
    plan.commands.map(c => `${c.cwd}:${c.bin} ${c.args.join(' ')}`),
    ['apps/gpuix:pnpm typecheck', 'apps/gpuix:bun test'],
  )
})

test('pure script edit runs matching node --test with zero Cargo commands', () => {
  const plan = buildPlan(['scripts/dev-verify.mjs'], {
    hasNextest: true,
    filesExist: path => path === 'scripts/dev-verify.test.mjs',
  })
  assert.equal(plan.areas.rust, false)
  assert.ok(!plan.commands.some(c => c.bin === 'cargo'))
  assert.ok(plan.commands.some(c => c.bin === 'node' && c.args.includes('--test')))
})

test('Cargo.lock plus multiple crates escalates to T3 Full Gate (--workspace)', () => {
  const plan = buildPlan(
    ['Cargo.lock', 'crates/koko-protocol/src/model.rs', 'crates/koko-daemon/src/lib.rs'],
    { hasNextest: true },
  )
  assert.equal(plan.tier, 'T3')
  assert.equal(plan.targetConfidence, 98)
  const labels = plan.commands.map(c => c.label)
  assert.ok(labels.some(l => l.includes('cargo clippy --workspace --all-targets')))
  assert.ok(labels.some(l => l.includes('cargo nextest run --workspace')))
})

test('falls back cleanly to cargo test when cargo-nextest is unavailable', () => {
  const plan = buildPlan(['crates/koko-daemon/src/schedules/cron.rs'], { hasNextest: false })
  assert.ok(plan.commands.every(c => !c.args.includes('nextest')))
  assert.ok(plan.commands.some(c => c.bin === 'cargo' && c.args.join(' ') === 'test -p koko-daemon schedules'))
})

test('tierOverride T0 emits cargo check without clippy or tests', () => {
  const plan = buildPlan(['crates/koko-git/src/lib.rs'], { tierOverride: 'T0', hasNextest: true })
  assert.equal(plan.tier, 'T0')
  assert.deepEqual(
    plan.commands.map(c => c.label),
    ['cargo check -p koko-git'],
  )
})

test('formatReceipt outputs a compact 3-line Confidence Receipt', () => {
  const plan = buildPlan(['crates/koko-daemon/src/schedules/cron.rs'], { hasNextest: true })
  const receipt = formatReceipt(plan, [
    { command: plan.commands[0], ok: true, status: 0, durationMs: 420 },
    { command: plan.commands[1], ok: true, status: 0, durationMs: 2100 },
    { command: plan.commands[2], ok: true, status: 0, durationMs: 3400 },
  ])
  const lines = receipt.split('\n')
  assert.equal(lines.length, 3)
  assert.match(lines[0], /^- \*\*Risk:\*\* `15\/100 \(T1 Surgical\)`/)
  assert.match(lines[1], /^- \*\*Checks:\*\* .*\[PASS, 3\.4s\]/)
  assert.match(lines[2], /^- \*\*Confidence:\*\* `85% local`/)
})

test('scoreChanges does not treat embedded .txt fixtures inside crates/ as docsOnly', () => {
  const score = scoreChanges(['crates/koko-daemon/src/agent_guide_full.golden.txt'])
  assert.equal(score.areas.docsOnly, false)
  assert.equal(score.areas.rust, true)
  assert.deepEqual(score.crates, ['koko-daemon'])
})

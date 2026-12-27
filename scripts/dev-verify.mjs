import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const TIERS = {
  T0: { name: 'Loop', targetConfidence: 65 },
  T1: { name: 'Surgical', targetConfidence: 85 },
  T2: { name: 'Crate + Contract', targetConfidence: 92 },
  T3: { name: 'Full Gate', targetConfidence: 98 },
}

const TIER_ORDER = ['T0', 'T1', 'T2', 'T3']

export const KNOWN_SCRIPT_TESTS = [
  'scripts/bump-version.test.mjs',
  'scripts/check-js-advisories.test.mjs',
  'scripts/scan-history.test.mjs',
  'scripts/ci-paths.test.mjs',
  'scripts/check-release-ci.test.mjs',
  'scripts/report-flaky-tests.test.mjs',
  'scripts/updater-manifest.test.mjs',
  'scripts/release-tag.test.mjs',
  'scripts/check-release-protection.test.mjs',
  'scripts/release-assets.test.mjs',
  'scripts/release-sbom.test.mjs',
  'scripts/dev-verify.test.mjs',
  'scripts/check-repo-layout.test.mjs',
  'scripts/perf-baseline.test.mjs',
]

const AREA_PATTERNS = {
  rust: /^(crates\/|fixtures\/|Cargo\.(toml|lock)$|rust(-toolchain|fmt)\.toml$|\.cargo\/|\.config\/nextest\.toml$)/,
  gpuix: /^(apps\/gpuix\/|packages\/koko-client\/|crates\/koko-daemon\/src\/visuals\/)/,
  client: /^packages\/koko-client\//,
  mobile: /^apps\/mobile\//,
  scripts: /^(scripts\/|\.github\/|dist-workspace\.toml$)/,
}

const DOCS_ONLY_FILE = /^(\.agents\/|\.gitignore$|.*\.(md|txt)$)/

function normalizeFile(file) {
  return file.trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

function uniqueSorted(iterable) {
  return [...new Set(iterable)].sort()
}

function maxTier(a, b) {
  return TIER_ORDER.indexOf(a) >= TIER_ORDER.indexOf(b) ? a : b
}

function quoteArg(arg) {
  return /[\s"'|&<>()]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg
}

function formatCommandLabel(bin, args, cwd) {
  const rendered = [bin, ...args.map(quoteArg)].join(' ')
  return cwd && cwd !== '.' ? `(${cwd}) ${rendered}` : rendered
}

export function scoreChanges(rawFiles) {
  const files = uniqueSorted(rawFiles.map(normalizeFile).filter(Boolean))

  const areas = {
    rust: files.some(f => AREA_PATTERNS.rust.test(f)),
    gpuix: files.some(f => AREA_PATTERNS.gpuix.test(f)),
    client: files.some(f => AREA_PATTERNS.client.test(f)),
    mobile: files.some(f => AREA_PATTERNS.mobile.test(f)),
    scripts: files.some(f => AREA_PATTERNS.scripts.test(f)),
    docsOnly: false,
  }

  areas.docsOnly = files.length > 0 && files.every(
    f => DOCS_ONLY_FILE.test(f) && !/^(crates|fixtures)\//.test(f),
  )

  const crates = new Set()
  const rustModules = new Map()
  const unfilteredCrates = new Set()

  for (const file of files) {
    const match = file.match(/^crates\/([^/]+)\/(.+)$/)
    if (!match) continue
    const [, crate, rest] = match
    crates.add(crate)

    if (/^(Cargo\.toml|build\.rs|src\/(lib|main)\.rs|tests\/)/.test(rest)) {
      unfilteredCrates.add(crate)
      continue
    }

    const dirMatch = rest.match(/^src\/([^/]+)\//)
    if (dirMatch) {
      if (!rustModules.has(crate)) rustModules.set(crate, new Set())
      rustModules.get(crate).add(dirMatch[1])
      continue
    }

    const modMatch = rest.match(/^src\/([^/]+)\.rs$/)
    if (modMatch && !['lib', 'main', 'mod'].includes(modMatch[1])) {
      if (!rustModules.has(crate)) rustModules.set(crate, new Set())
      rustModules.get(crate).add(modMatch[1])
    }
  }

  const rustModulesObj = Object.fromEntries(
    [...rustModules.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([crate, mods]) => [crate, uniqueSorted(mods)]),
  )

  if (files.length === 0) {
    return {
      files,
      risk: 0,
      tier: 'T0',
      tierName: TIERS.T0.name,
      targetConfidence: 100,
      reasons: ['No changed files'],
      escalations: [],
      crates: [],
      rustModules: {},
      unfilteredCrates: [],
      areas,
    }
  }

  if (areas.docsOnly) {
    return {
      files,
      risk: 5,
      tier: 'T0',
      tierName: TIERS.T0.name,
      targetConfidence: 95,
      reasons: ['Docs/config metadata only'],
      escalations: [],
      crates: [],
      rustModules: {},
      unfilteredCrates: [],
      areas,
    }
  }

  let risk = 0
  const reasons = []
  const escalations = new Set()

  const activeLayerCount = [
    areas.rust,
    areas.gpuix || areas.client,
    areas.mobile,
    areas.scripts,
  ].filter(Boolean).length

  const totalRustModules = Object.values(rustModulesObj).reduce((sum, list) => sum + list.length, 0)
  const localizedRust =
    areas.rust && crates.size === 1 && unfilteredCrates.size === 0 && totalRustModules <= 1
  const localizedNonRust = !areas.rust && activeLayerCount === 1 && files.length === 1

  if (files.length === 1 || localizedRust || localizedNonRust) {
    risk += 15
    reasons.push('Localized change (+15)')
  } else {
    risk += 25
    reasons.push('Multi-file change in one area (+25)')
  }

  if (crates.size > 1) {
    risk += 20
    reasons.push(`Multiple Rust crates touched (${crates.size}) (+20)`)
  }

  if (areas.rust && (areas.gpuix || areas.client || areas.mobile)) {
    risk += 15
    reasons.push('Cross-layer Rust + TS change (+15)')
  }

  if (files.some(f => /^crates\/koko-protocol\//.test(f))) {
    risk += 40
    escalations.add('protocol-contract')
    reasons.push('Wire protocol / JSON schema surface (+40)')
  }

  if (files.some(f => /^crates\/koko-store\/src\/(lib\.rs|migrations?(?:\/|\.rs)|schema(?:\/|\.rs))/.test(f))) {
    risk += 35
    escalations.add('store-schema')
    reasons.push('SQLite store core/schema (+35)')
  }

  if (files.some(f => /^crates\/koko-daemon\/src\/(access|network|previews|self_update|app_tools)(?:\/|\.rs)/.test(f))) {
    risk += 35
    escalations.add('security-profile')
    reasons.push('Security-sensitive daemon surface (+35)')
  }

  if (files.some(f => /^crates\/koko-daemon\/src\/(lib|main|server|rpc|orchestrator)(?:\/|\.rs)/.test(f))) {
    risk += 20
    reasons.push('Core daemon/orchestrator path (+20)')
  }

  if (files.some(f => /^(Cargo\.(toml|lock)|rust-toolchain\.toml|\.cargo\/|\.config\/nextest\.toml)$/.test(f))) {
    risk += 40
    escalations.add('workspace-config')
    reasons.push('Workspace manifest/toolchain config (+40)')
  }

  if (files.some(f => /^(scripts\/|\.github\/|dist-workspace\.toml)$/.test(f))) {
    risk += 25
    escalations.add('release-scripts')
    reasons.push('CI/release/dev scripts (+25)')
  }

  risk = Math.min(100, risk)

  let tier = 'T3'
  if (risk <= 10) tier = 'T0'
  else if (risk <= 30) tier = 'T1'
  else if (risk <= 65) tier = 'T2'

  if (
    escalations.has('protocol-contract') ||
    escalations.has('security-profile') ||
    escalations.has('store-schema')
  ) {
    tier = maxTier(tier, 'T2')
  }

  return {
    files,
    risk,
    tier,
    tierName: TIERS[tier].name,
    targetConfidence: TIERS[tier].targetConfidence,
    reasons,
    escalations: uniqueSorted(escalations),
    crates: uniqueSorted(crates),
    rustModules: rustModulesObj,
    unfilteredCrates: uniqueSorted(unfilteredCrates),
    areas,
  }
}

export function detectNextest(cwd = process.cwd()) {
  const probe = spawnSync('cargo', ['nextest', '--version'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return probe.status === 0
}

function buildRustTestCommand({ hasNextest, crate, modules, profile, workspace }) {
  if (profile === 'security') {
    if (hasNextest) {
      const args = ['nextest', 'run', '--profile', 'security']
      return {
        id: 'rust:test:security',
        bin: 'cargo',
        args,
        cwd: '.',
        label: formatCommandLabel('cargo', args, '.'),
      }
    }
    const args = ['test', '-p', 'koko-daemon']
    return {
      id: 'rust:test:security-fallback',
      bin: 'cargo',
      args,
      cwd: '.',
      label: `${formatCommandLabel('cargo', args, '.')} (fallback: install cargo-nextest for 16-test security profile)`,
    }
  }

  if (workspace) {
    const args = hasNextest ? ['nextest', 'run', '--workspace'] : ['test', '--workspace']
    return {
      id: 'rust:test:workspace',
      bin: 'cargo',
      args,
      cwd: '.',
      label: formatCommandLabel('cargo', args, '.'),
    }
  }

  if (modules && modules.length > 0 && modules.length <= 3) {
    if (hasNextest) {
      const expr = modules.map(m => `test(${m})`).join(' | ')
      const args = ['nextest', 'run', '-p', crate, '-E', expr]
      return {
        id: `rust:test:${crate}:${modules.join(',')}`,
        bin: 'cargo',
        args,
        cwd: '.',
        label: formatCommandLabel('cargo', args, '.'),
      }
    }
    const args = modules.length === 1 ? ['test', '-p', crate, modules[0]] : ['test', '-p', crate]
    return {
      id: `rust:test:${crate}:${modules.join(',')}`,
      bin: 'cargo',
      args,
      cwd: '.',
      label: formatCommandLabel('cargo', args, '.'),
    }
  }

  const args = hasNextest ? ['nextest', 'run', '-p', crate] : ['test', '-p', crate]
  return {
    id: `rust:test:${crate}`,
    bin: 'cargo',
    args,
    cwd: '.',
    label: formatCommandLabel('cargo', args, '.'),
  }
}

export function buildPlan(rawFiles, options = {}) {
  const score = scoreChanges(rawFiles)
  const cwd = options.cwd ?? process.cwd()
  const hasNextest = options.hasNextest ?? detectNextest(cwd)
  const filesExist = options.filesExist ?? (relPath => existsSync(resolve(cwd, relPath)))
  const tier = options.tierOverride ?? score.tier

  if (!TIERS[tier]) {
    throw new Error(`Invalid tier: ${tier}. Expected one of ${TIER_ORDER.join(', ')}`)
  }

  const targetConfidence =
    score.files.length === 0
      ? 100
      : score.areas.docsOnly && !options.tierOverride
        ? 95
        : TIERS[tier].targetConfidence

  const commands = []
  const seen = new Set()
  const addCommand = cmd => {
    if (seen.has(cmd.id)) return
    seen.add(cmd.id)
    commands.push(cmd)
  }

  const makeCmd = (id, bin, args, cmdCwd = '.') => ({
    id,
    bin,
    args,
    cwd: cmdCwd,
    label: formatCommandLabel(bin, args, cmdCwd),
  })

  const { areas, crates, rustModules, unfilteredCrates, escalations } = score
  const hasEscalation = name => escalations.includes(name)
  const hasWorkspaceConfig = hasEscalation('workspace-config')

  const addClientTests = () => {
    addCommand(
      makeCmd(
        'client:test',
        'node',
        ['--experimental-strip-types', '--test', '--test-timeout=60000', 'packages/koko-client/tests/*.test.mjs'],
        '.',
      ),
    )
  }

  const addGpuixTypecheck = () => {
    addCommand(makeCmd('gpuix:typecheck', 'pnpm', ['typecheck'], 'apps/gpuix'))
  }

  const addGpuixTests = ({ targetedOnly = false } = {}) => {
    const gpuixFiles = score.files.filter(f => f.startsWith('apps/gpuix/'))
    const gpuixTestFiles = gpuixFiles.filter(f => /\.test\.[cm]?[jt]sx?$/.test(f))
    if (
      targetedOnly &&
      gpuixFiles.length > 0 &&
      gpuixFiles.length === gpuixTestFiles.length
    ) {
      const relTests = gpuixTestFiles.map(f => f.slice('apps/gpuix/'.length))
      addCommand(makeCmd(`gpuix:test:${relTests.join(',')}`, 'bun', ['test', ...relTests], 'apps/gpuix'))
      return
    }
    addCommand(makeCmd('gpuix:test', 'bun', ['test'], 'apps/gpuix'))
  }

  const addMobileChecks = () => {
    addCommand(makeCmd('mobile:typecheck', 'pnpm', ['typecheck'], 'apps/mobile'))
    addCommand(makeCmd('mobile:test', 'pnpm', ['test'], 'apps/mobile'))
  }

  const addScriptTests = ({ matchingOnly = false } = {}) => {
    const matched = new Set()
    if (matchingOnly) {
      for (const file of score.files) {
        if (/^scripts\/.+\.test\.mjs$/.test(file) && filesExist(file)) {
          matched.add(file)
        } else {
          const m = file.match(/^scripts\/([^/]+)\.mjs$/)
          if (m) {
            const candidate = `scripts/${m[1]}.test.mjs`
            if (filesExist(candidate)) matched.add(candidate)
          }
        }
      }
    }
    const testFiles =
      matched.size > 0 ? uniqueSorted(matched) : KNOWN_SCRIPT_TESTS.filter(f => filesExist(f))
    if (testFiles.length > 0) {
      addCommand(makeCmd('scripts:test', 'node', ['--test', ...testFiles], '.'))
    }
  }

  if (score.files.length > 0 && !score.areas.docsOnly) {
    if (tier === 'T0') {
      if (areas.rust) {
        if (crates.length > 0) {
          for (const crate of crates) {
            addCommand(makeCmd(`rust:check:${crate}`, 'cargo', ['check', '-p', crate]))
          }
        } else {
          addCommand(makeCmd('rust:check:workspace', 'cargo', ['check', '--workspace']))
        }
      }
      if (areas.gpuix) addGpuixTypecheck()
      if (areas.client) addClientTests()
      if (areas.mobile) addCommand(makeCmd('mobile:typecheck', 'pnpm', ['typecheck'], 'apps/mobile'))
      if (areas.scripts) addScriptTests({ matchingOnly: true })
    } else if (tier === 'T1') {
      if (areas.rust) {
        addCommand(makeCmd('rust:fmt', 'cargo', ['fmt', '--all', '--check']))
        if (crates.length > 0) {
          for (const crate of crates) {
            addCommand(
              makeCmd(`rust:clippy:${crate}`, 'cargo', [
                'clippy',
                '-p',
                crate,
                '--lib',
                '--tests',
                '--',
                '-D',
                'warnings',
              ]),
            )
          }
          for (const crate of crates) {
            const modules = unfilteredCrates.includes(crate) ? [] : rustModules[crate] ?? []
            addCommand(buildRustTestCommand({ hasNextest, crate, modules }))
          }
        } else {
          addCommand(
            makeCmd('rust:clippy:workspace', 'cargo', [
              'clippy',
              '--workspace',
              '--lib',
              '--tests',
              '--',
              '-D',
              'warnings',
            ]),
          )
          addCommand(buildRustTestCommand({ hasNextest, workspace: true }))
        }
      }
      if (areas.gpuix) {
        addGpuixTypecheck()
        addGpuixTests({ targetedOnly: true })
      }
      if (areas.client) addClientTests()
      if (areas.mobile) addMobileChecks()
      if (areas.scripts) addScriptTests({ matchingOnly: true })
    } else if (tier === 'T2') {
      if (areas.rust) {
        addCommand(makeCmd('rust:fmt', 'cargo', ['fmt', '--all', '--check']))
        if (crates.length > 0) {
          const packageArgs = crates.flatMap(crate => ['-p', crate])
          addCommand(
            makeCmd(`rust:clippy:${crates.join(',')}`, 'cargo', [
              'clippy',
              ...packageArgs,
              '--all-targets',
              '--',
              '-D',
              'warnings',
            ]),
          )
          for (const crate of crates) {
            addCommand(buildRustTestCommand({ hasNextest, crate }))
          }
        } else {
          addCommand(
            makeCmd('rust:clippy:workspace', 'cargo', [
              'clippy',
              '--workspace',
              '--all-targets',
              '--',
              '-D',
              'warnings',
            ]),
          )
          addCommand(buildRustTestCommand({ hasNextest, workspace: true }))
        }
      }

      if (hasEscalation('security-profile')) {
        addCommand(buildRustTestCommand({ hasNextest, profile: 'security' }))
      }
      if (hasEscalation('protocol-contract')) {
        if (!crates.includes('koko-protocol')) {
          addCommand(buildRustTestCommand({ hasNextest, crate: 'koko-protocol' }))
        }
        addClientTests()
        addGpuixTypecheck()
      }
      if (hasEscalation('store-schema') && !crates.includes('koko-store')) {
        addCommand(buildRustTestCommand({ hasNextest, crate: 'koko-store' }))
      }
      if (areas.gpuix) {
        addGpuixTypecheck()
        addGpuixTests()
      }
      if (areas.client) addClientTests()
      if (areas.mobile) addMobileChecks()
      if (areas.scripts || hasEscalation('release-scripts')) addScriptTests()
    } else {
      // T3 Full Gate
      if (areas.rust || hasWorkspaceConfig) {
        addCommand(makeCmd('rust:fmt', 'cargo', ['fmt', '--all', '--check']))
        addCommand(
          makeCmd('rust:clippy:workspace', 'cargo', [
            'clippy',
            '--workspace',
            '--all-targets',
            '--',
            '-D',
            'warnings',
          ]),
        )
        addCommand(buildRustTestCommand({ hasNextest, workspace: true }))
      }
      if (areas.gpuix || hasWorkspaceConfig || hasEscalation('protocol-contract')) {
        addGpuixTypecheck()
        addGpuixTests()
      }
      if (areas.client || hasWorkspaceConfig || hasEscalation('protocol-contract')) {
        addClientTests()
      }
      if (areas.mobile) addMobileChecks()
      if (areas.scripts || hasWorkspaceConfig || hasEscalation('release-scripts')) {
        addScriptTests()
      }
    }
  }

  let ciDelegated = 'Full workspace suite + cross-OS matrix (.github/workflows/ci.yml)'
  if (score.files.length === 0) {
    ciDelegated = 'None (no local changes)'
  } else if (score.areas.docsOnly) {
    ciDelegated = 'None needed beyond docs diff review'
  } else if (tier === 'T3') {
    ciDelegated = 'Ubuntu/macOS CI parity & release/security workflows'
  } else if (!areas.rust && !hasEscalation('protocol-contract')) {
    ciDelegated = 'GitHub CI gpuix/release checks on PR'
  } else if (tier === 'T2') {
    ciDelegated = 'Downstream workspace crates + cross-OS CI matrix'
  }

  return {
    ...score,
    tier,
    tierName: TIERS[tier].name,
    targetConfidence,
    hasNextest,
    commands,
    ciDelegated,
  }
}

export function formatPlan(plan) {
  const lines = [
    `Risk: ${plan.risk}/100 (${plan.tier} ${plan.tierName}) | Target local confidence: ${plan.targetConfidence}%`,
    `Files (${plan.files.length}): ${plan.files.slice(0, 6).join(', ')}${plan.files.length > 6 ? `, +${plan.files.length - 6} more` : ''}`,
  ]
  if (plan.reasons.length > 0) {
    lines.push(`Signals: ${plan.reasons.join('; ')}`)
  }
  if (plan.escalations.length > 0) {
    lines.push(`Escalations: ${plan.escalations.join(', ')}`)
  }
  if (plan.commands.length === 0) {
    lines.push('Commands: (none)')
  } else {
    lines.push('Commands:')
    for (const cmd of plan.commands) {
      lines.push(`  - ${cmd.label}`)
    }
  }
  lines.push(`Delegated to CI: ${plan.ciDelegated}`)
  return lines.join('\n')
}

function summarizeScope(plan) {
  if (plan.files.length === 0) return 'no changed files'
  if (plan.files.length === 1) return plan.files[0]
  if (plan.crates.length > 0) {
    const extra = plan.files.length - plan.crates.length
    return `${plan.files.length} files (${plan.crates.join(', ')}${extra > 0 ? '' : ''})`
  }
  return `${plan.files.length} files`
}

export function formatReceipt(plan, results = []) {
  const scope = summarizeScope(plan)
  let checksSummary = 'none required'
  let allPassed = true

  if (results.length > 0) {
    allPassed = results.every(r => r.ok)
    checksSummary = results
      .map(r => `${r.command.label} [${r.ok ? 'PASS' : 'FAIL'}, ${(r.durationMs / 1000).toFixed(1)}s]`)
      .join('; ')
  } else if (plan.commands.length > 0) {
    allPassed = false
    checksSummary = `planned ${plan.commands.length} command(s), not yet executed`
  }

  const achieved = results.length === 0 && plan.commands.length > 0 ? 0 : allPassed ? plan.targetConfidence : 0
  return [
    `- **Risk:** \`${plan.risk}/100 (${plan.tier} ${plan.tierName})\` — ${scope}`,
    `- **Checks:** ${checksSummary}`,
    `- **Confidence:** \`${achieved}% local\` — ${plan.ciDelegated}`,
  ].join('\n')
}

export function changedFilesFromGit({ base, cwd = process.cwd() } = {}) {
  const runGit = args =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

  const collected = new Set()

  if (base) {
    const committed = runGit(['diff', '--name-only', '--no-renames', '-z', `${base}...HEAD`])
    for (const entry of committed.split('\0').filter(Boolean)) {
      collected.add(normalizeFile(entry))
    }
  }

  const tracked = runGit(['diff', '--name-only', '--no-renames', '-z', 'HEAD'])
  for (const entry of tracked.split('\0').filter(Boolean)) {
    collected.add(normalizeFile(entry))
  }

  const untracked = runGit(['ls-files', '--others', '--exclude-standard', '-z'])
  for (const entry of untracked.split('\0').filter(Boolean)) {
    collected.add(normalizeFile(entry))
  }

  return uniqueSorted(collected)
}

function executePlan(plan, cwd) {
  const results = []
  for (const cmd of plan.commands) {
    const start = Date.now()
    const runCwd = resolve(cwd, cmd.cwd)
    const useShell = process.platform === 'win32' && cmd.bin === 'pnpm'
    const outcome = spawnSync(cmd.bin, cmd.args, {
      cwd: runCwd,
      stdio: 'inherit',
      shell: useShell,
    })
    const durationMs = Date.now() - start
    const ok = outcome.status === 0
    results.push({ command: cmd, ok, status: outcome.status ?? 1, durationMs })
    if (!ok) break
  }
  return results
}

function parseArgs(argv) {
  const opts = { run: false, json: false, help: false, tier: undefined, base: undefined, files: undefined }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--run') opts.run = true
    else if (arg === '--json') opts.json = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--tier') opts.tier = argv[++i]
    else if (arg.startsWith('--tier=')) opts.tier = arg.slice('--tier='.length)
    else if (arg === '--base') opts.base = argv[++i]
    else if (arg.startsWith('--base=')) opts.base = arg.slice('--base='.length)
    else if (arg === '--files') opts.files = argv[++i]
    else if (arg.startsWith('--files=')) opts.files = arg.slice('--files='.length)
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

function usage() {
  return [
    'Usage: node scripts/dev-verify.mjs [options]',
    '',
    'Scores git changes and sizes local verification checks (T0..T3).',
    '',
    'Options:',
    '  --run              Execute planned checks and print a Confidence Receipt',
    '  --tier <T0..T3>    Override computed verification tier',
    '  --base <ref>       Include committed diff since <base>...HEAD plus working tree',
    '  --files <csv>      Analyze comma-separated paths instead of inspecting git',
    '  --json             Output plan (or plan + results) as JSON',
    '  --help, -h         Show this help',
  ].join('\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    if (opts.help) {
      console.log(usage())
      process.exit(0)
    }
    const cwd = process.cwd()
    const files = opts.files
      ? opts.files.split(',').map(s => s.trim()).filter(Boolean)
      : changedFilesFromGit({ base: opts.base, cwd })
    const plan = buildPlan(files, { cwd, tierOverride: opts.tier })

    if (!opts.run) {
      if (opts.json) console.log(JSON.stringify(plan, null, 2))
      else console.log(formatPlan(plan))
      process.exit(0)
    }

    if (!opts.json) {
      console.log(formatPlan(plan))
      console.log('')
    }

    const results = executePlan(plan, cwd)
    const allOk = results.every(r => r.ok)
    if (opts.json) {
      console.log(JSON.stringify({ plan, results, ok: allOk }, null, 2))
    } else {
      console.log('--- Confidence Receipt ---')
      console.log(formatReceipt(plan, results))
    }
    process.exit(allOk ? 0 : 1)
  } catch (err) {
    console.error(err.message)
    process.exit(2)
  }
}

/**
 * Evidence captures for #288 (writing style for generated commit messages and
 * pull request text): a scratch daemon, a git project with conventional
 * history and one uncommitted file, and a stand-in Claude CLI that records
 * every one-shot prompt and answers in the style the prompt asks for.
 *
 * Drives the real app through Settings › General › Source control: the
 * repository-conventions default, choosing Custom and typing instructions
 * (asserted autosaved in settings.json), then committing from the dock and
 * asserting the generated message and the prompt that produced it. Reset is
 * asserted to restore repository conventions while keeping the custom text.
 *
 *   bun scripts/writing-style-shots.ts --kokod <path> --out <dir> [--port 4497]
 *
 * Writes `writing-style-{repository,custom,committed}-{dark,light}.png`.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { capture, launch, type Fixture } from '../native/check-harness.ts'
import { waitForPainted } from '../src/requests/harness.ts'
import { KokoClient } from '../../../packages/koko-client/src/client.ts'

const argv = process.argv.slice(2)
const arg = (name: string, fallback?: string) => {
  const at = argv.indexOf(`--${name}`)
  const value = at >= 0 ? argv[at + 1] : fallback
  if (value === undefined) throw new Error(`--${name} is required`)
  return value
}
const out = path.resolve(arg('out'))
const kokod = path.resolve(arg('kokod'))
const port = Number(arg('port', '4497'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

const CUSTOM = 'Sentence case, no prefixes. Explain the why in two short sentences.'
const GENERATED = 'Add a greeting for new readers'

/** A stand-in `claude` CLI: records one-shot prompts, answers in the asked-for style. */
function fakeClaude(data: string): string {
  const fake = path.join(data, 'fake-claude.ts')
  const log = path.join(data, 'prompts.log')
  writeFileSync(fake, `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.99 (Claude Code)'); process.exit(0) }
if (args.includes('-p')) {
  const prompt = args[args.length - 1] ?? ''
  appendFileSync(${JSON.stringify(log)}, prompt + '\\n---PROMPT---\\n')
  if (prompt.startsWith('Write a title')) console.log('Greeting file')
  else if (prompt.includes(${JSON.stringify(CUSTOM)})) console.log(${JSON.stringify(`${GENERATED}\n\nNew readers land on a blank page. The greeting tells them where to start.`)})
  else if (prompt.includes('Conventional Commits')) console.log('feat(demo): add a greeting for new readers\\n\\nNew readers land on a blank page.')
  else if (prompt.includes('Recent commit subjects')) console.log('feat(demo): add a greeting for new readers\\n\\nNew readers land on a blank page.')
  else console.log('Add a greeting\\n\\nFor new readers.')
  process.exit(0)
}
const sessionArg = args.find(a => a.startsWith('--session-id=') || a.startsWith('--resume='))
const session = sessionArg?.split('=')[1] ?? crypto.randomUUID()
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
let bound = false
const reply = (prompt) => {
  if (!bound) { bound = true; write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-fake' }) }
  setTimeout(() => {
    const id = 'msg_' + crypto.randomUUID()
    write({ type: 'assistant', uuid: crypto.randomUUID(), session_id: session, parent_tool_use_id: null, message: { id, role: 'assistant', model: 'claude-fake', content: [{ type: 'text', text: 'Done: ' + prompt.slice(0, 60) }], usage: { input_tokens: 10, output_tokens: 5 } } })
    write({ type: 'result', subtype: 'success', session_id: session, duration_ms: 300, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 5 }, is_error: false })
  }, 300)
}
let buffer = ''
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk)
  for (let at = buffer.indexOf('\\n'); at >= 0; at = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1)
    if (!line.trim()) continue
    const frame = JSON.parse(line)
    if (frame.type === 'control_request') {
      write({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { commands: [], models: [] } } })
    } else if (frame.type === 'user') {
      const content = frame.message?.content
      reply(typeof content === 'string' ? content : (content ?? []).map((b) => b.text ?? '').join(' '))
    }
  }
}
`)
  chmodSync(fake, 0o755)
  return fake
}

async function connect(data: string, runPort: number) {
  const token = readFileSync(path.join(data, 'daemon.token'), 'utf8').trim()
  const client = new KokoClient(
    { url: `ws://127.0.0.1:${runPort}/ws`, token },
    { createSocket: (url, auth) => new WebSocket(url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${auth}` } } as unknown as string[]) },
  )
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Connection timeout')), 15_000)
    client.onStatus((status) => status === 'open' && (clearTimeout(timer), resolve()))
    client.connect()
  })
  return { client, call: client.call.bind(client) as (method: string, params: unknown) => Promise<any> }
}

function git(cwd: string, args: string[]) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Demo', GIT_AUTHOR_EMAIL: 'demo@example.com', GIT_COMMITTER_NAME: 'Demo', GIT_COMMITTER_EMAIL: 'demo@example.com' },
  })
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

async function seed(data: string, runPort: number): Promise<string> {
  rmSync(data, { recursive: true, force: true })
  const project = path.join(data, 'project')
  mkdirSync(project, { recursive: true })
  git(project, ['init', '-q'])
  git(project, ['config', 'user.name', 'Demo'])
  git(project, ['config', 'user.email', 'demo@example.com'])
  writeFileSync(path.join(project, 'README.md'), '# Demo\n')
  git(project, ['add', '.'])
  git(project, ['commit', '-q', '-m', 'feat(demo): start the demo project'])
  writeFileSync(path.join(project, 'notes.md'), 'Notes.\n')
  git(project, ['add', '.'])
  git(project, ['commit', '-q', '-m', 'docs(demo): add project notes'])
  // The change the generated commit message will describe.
  writeFileSync(path.join(project, 'greeting.md'), 'Hello, new reader.\n')
  const fake = fakeClaude(data)
  writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ providers: { 'claude-code': { binary: fake } } }))
  const daemon = spawn(kokod, ['--data-dir', data, '--port', String(runPort)], { stdio: 'inherit', env: { ...process.env, KOKO_HEADLESS: '1' } })
  const stop = () => daemon.exitCode === null && daemon.kill()
  process.on('exit', stop)
  const deadline = Date.now() + 60_000
  while (!existsSync(path.join(data, 'daemon.port'))) {
    if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('The scratch daemon did not start')
    await Bun.sleep(50)
  }
  const { client, call } = await connect(data, runPort)
  const added = await call('projects.add', { path: project, name: 'Writing demo' })
  const thread = (await call('threads.create', { project_id: added.id, title: 'Greeting file', provider: { kind: 'claude-code', instance: 'default' } })).id as string
  client.close()
  return thread
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')
const savedStyle = (data: string) => JSON.parse(readFileSync(path.join(data, 'settings.json'), 'utf8')).source_control

async function untilSaved(data: string, wanted: (style: any) => boolean, label: string) {
  const deadline = Date.now() + 15_000
  let last: any
  while (Date.now() < deadline) {
    last = savedStyle(data)
    if (wanted(last)) return last
    await Bun.sleep(200)
  }
  throw new Error(`${label}; last saved source_control: ${JSON.stringify(last)}`)
}

/** Wheel the settings list until `testId` sits near `targetY` (a positive delta scrolls up). */
async function scrollTo(f: Fixture, testId: string, targetY = 420) {
  await f.app.getByTestId(testId).waitFor({ timeoutMs: 15_000 })
  for (let i = 0; i < 40; i++) {
    const b = await f.app.getByTestId(testId).bounds().catch(() => null)
    if (b && Math.abs(b.y - targetY) < 40) break
    await f.app.mouse.wheel({ x: 900, y: 500 }, 0, !b ? -300 : -Math.max(-300, Math.min(300, b.y - targetY)))
    await Bun.sleep(80)
  }
  await Bun.sleep(600)
}

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${variant}`)
  const runPort = port + (variant === 'light' ? 1 : 0)
  const thread = await seed(data, runPort)
  const f = await launch(path.join(appRoot, 'src/main.tsx'), {
    KOKO_APPEARANCE: variant,
    KOKO_DATA_DIR: data,
    KOKOD: kokod,
    KOKO_CLIENT_CONFIG_DIR: path.join(data, 'client'),
    KOKO_GPUIX_CREDENTIALS_DIR: path.join(data, 'credentials'),
    KOKO_GPUIX_ENVIRONMENT: 'local',
    KOKO_URL: '',
    KOKO_TOKEN: '',
    KOKO_HEADLESS: '1',
    KOKO_REDUCED_MOTION: '1',
  })
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
    await f.app.getByTestId('rail-settings').click()
    await f.app.getByTestId('settings-tab-general').waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId('settings-tab-general').click()
    await Bun.sleep(1000)
    await scrollTo(f, 'settings-writing-style')
    await waitForPainted(f.app, 'Writing style', 30_000)
    const repositoryText = await painted(f)
    assert.ok(repositoryText.includes('Repository conventions'), 'the default style is repository conventions')
    assert.ok(repositoryText.includes("match each project's recent commit subjects"), 'the hint explains inference')
    await capture(f, path.join(out, `writing-style-repository-${variant}.png`))
    console.log(`shot writing-style-repository-${variant}`)

    await f.app.getByTestId('settings-writing-style').click()
    await f.app.getByTestId('settings-writing-style-custom').waitFor({ timeoutMs: 15_000 })
    await f.app.getByTestId('settings-writing-style-custom').click()
    await waitForPainted(f.app, 'Custom instructions', 15_000)
    await scrollTo(f, 'settings-writing-style-custom', 460)
    await f.app.getByTestId('settings-writing-style-custom').fill(CUSTOM)
    const saved = await untilSaved(data, (style) => style?.writing_style === 'custom' && style?.custom_writing_style === CUSTOM, 'custom instructions autosaved')
    assert.equal(saved.custom_writing_style, CUSTOM)
    await Bun.sleep(800)
    const customText = await painted(f)
    assert.ok(customText.includes('Saved automatically'), 'the row says the text saves itself')
    await capture(f, path.join(out, `writing-style-custom-${variant}.png`))
    console.log(`shot writing-style-custom-${variant}`)

    // Back to the thread: commit from the dock, generation follows the custom style.
    await f.app.getByTestId('settings-back').click()
    await Bun.sleep(1000)
    await f.app.getByTestId(`thread-${thread}`).waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId(`thread-${thread}`).click()
    await Bun.sleep(1000)
    if (!(await f.app.getByTestId('dock-empty-changes').count().catch(() => 0)) && !(await f.app.getByTestId('dock-tab-changes').count().catch(() => 0))) {
      await f.app.getByTestId('dock-toggle').click()
      await Bun.sleep(800)
    }
    if (await f.app.getByTestId('dock-empty-changes').count().catch(() => 0)) {
      await f.app.getByTestId('dock-empty-changes').click()
    } else {
      await f.app.getByTestId('dock-tab-changes').click()
    }
    await Bun.sleep(1000)
    await f.app.getByTestId('dock-commit').waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId('dock-commit').click()
    await waitForPainted(f.app, `Committed · ${GENERATED}`, 60_000)
    await Bun.sleep(800)
    await capture(f, path.join(out, `writing-style-committed-${variant}.png`))
    console.log(`shot writing-style-committed-${variant}`)

    const prompts = readFileSync(path.join(data, 'prompts.log'), 'utf8')
    assert.ok(prompts.includes('Writing style (wording only; the format above still applies)'), 'the style block rides under the format rules')
    assert.ok(prompts.includes(CUSTOM), 'the custom instructions reached the generation prompt')
    assert.equal(git(path.join(data, 'project'), ['log', '-1', '--format=%s']), GENERATED, 'the generated subject is the commit subject')

    // Reset restores repository conventions and keeps the custom text.
    await f.app.getByTestId('rail-settings').click()
    await f.app.getByTestId('settings-tab-general').waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId('settings-tab-general').click()
    await Bun.sleep(1000)
    await scrollTo(f, 'settings-writing-style-reset')
    await f.app.getByTestId('settings-writing-style-reset').click()
    const reset = await untilSaved(data, (style) => style?.writing_style === 'repository', 'reset restored repository conventions')
    assert.equal(reset.custom_writing_style, CUSTOM, 'reset keeps the custom instructions for the next switch')
    console.log(`reset ok (${variant})`)
    console.log('DIAGNOSTICS TAIL:\n' + f.diagnostics().slice(-1000))
  } catch (error) {
    await capture(f, path.join(out, `writing-style-debug-${variant}.png`)).catch(() => {})
    console.error('PAINTED:\n' + (await painted(f).catch(() => '(unavailable)')))
    console.error(f.diagnostics())
    throw error
  } finally {
    await f.close().catch(() => {})
  }
}

const variants = (process.env.SHOT_VARIANTS?.split(',') ?? ['dark', 'light']) as ('dark' | 'light')[]
for (const variant of variants) await run(variant)
console.log('done')
process.exit(0)

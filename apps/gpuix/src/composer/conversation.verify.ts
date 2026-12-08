import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { launchFixture } from '../requests/harness.ts'
async function until(check: () => Promise<boolean>) { for(let i=0;i<100;i++) { try { if(await check()) return } catch {}; await Bun.sleep(50) } throw Error('Condition timed out') }
const out = process.env.KOKO_VERIFY_OUTPUT ?? '/Users/mymac/projects/ade/previews/gpuix/p3'
mkdirSync(out, { recursive: true })
for (const variant of ['dark', 'light']) {
  const scratch = mkdtempSync(tmpdir() + '/gpuix-p3-conversation-')
  const f = await launchFixture(import.meta.dir + '/conversation.fixture.tsx', { GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: variant, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_URL: '', KOKO_TOKEN: '' })
  try {
    const app = f.app
    await app.getByTestId('conversation-ready').waitFor()
    console.log('CHECK connected', variant)
    await until(async () => await app.getByTestId('connected').textContent() === 'open')
    await until(async () => Number(await app.getByTestId('overlay-height').textContent()) > 80)
    const initialHeight = Number(await app.getByTestId('overlay-height').textContent())
    // Picked tokens are inline atomic labels in the editor itself; read them from the painted composer text.
    const painted = async () => String((await app.call('getPaintedText', {})).text)
    const shown = async (label: string) => (await painted()).includes(label)
    const openPicker = async () => {
      const picker = app.getByTestId('model-picker')
      let last = ''
      // Off macOS a click uses the last painted bounds, which can lag during a screen transition.
      await until(async () => {
        const bounds = JSON.stringify(await picker.bounds())
        const stable = bounds === last
        last = bounds
        return stable
      })
      await picker.click()
      await app.getByTestId('model-search').waitFor()
    }
    for (const [query, path, label] of [['Release','koko://note/note','Release notes'], ['KYB-1','koko://task/task','KYB-1 Release checklist'], ['Computer','koko://computer','Computer']] as const) {
      console.log('CHECK mention', query)
      await app.getByTestId('composer').fill('@' + query)
      await until(async () => (await app.getByTestId('completion-selected').textContent()).includes(query!))
      await app.getByTestId('composer').press('enter')
      await until(async () => (await app.getByTestId('completion').count()) === 0)
      await until(() => shown(label))
      await app.screenshot({ path: `${out}/tokens-${variant}.png` })
      if (query !== 'Computer') {
      // Undo returns the raw `@query`, which reopens the picker; redo restores the atom.
      await app.getByTestId('composer').press('cmd-z')
      await until(async () => (await app.getByTestId('completion').count()) > 0)
      await app.getByTestId('composer').press('cmd-shift-z')
      await until(async () => (await app.getByTestId('completion').count()) === 0)
      }
      await until(() => shown(label))
      await app.getByTestId('composer').press('enter')
      await until(async () => (await app.getByTestId('message-record').textContent()).includes(path!))
      assert.ok(JSON.parse(await app.getByTestId('message-record').textContent()).parts.some((part: { path?: string }) => part.path === path))
    }
    console.log('CHECK middle completion')
    await app.getByTestId('composer').fill('Before @Release after')
    for (let i = 0; i < 6; i++) await app.getByTestId('composer').press('left')
    await until(async () => (await app.getByTestId('completion-selected').textContent()).includes('Release'))
    await app.getByTestId('composer').press('enter')
    await until(async () => (await app.getByTestId('completion').count()) === 0)
    await app.getByTestId('send').click()
    await until(async () => (await app.getByTestId('message-record').textContent()).includes('Before'))
    const middle = JSON.parse(await app.getByTestId('message-record').textContent()).parts
    assert.ok(middle.some((p: {path?: string}) => p.path === 'koko://note/note'))
    assert.ok(middle.some((p: {text?: string}) => p.text === ' after'))
    console.log('CHECK coordinator draft')
    await app.getByTestId('coordinator-draft').click()
    await app.getByTestId('composer').fill('Set up this project with focused checks.')
    await app.screenshot({ path: `${out}/coordinator-draft-${variant}.png` })
    await app.getByTestId('composer').press('enter')
    await until(async () => (await app.getByTestId('rpc-record').textContent()).includes('coordinator.open'))
    assert.equal(JSON.parse(await app.getByTestId('rpc-record').textContent()).params.opening_message, 'Set up this project with focused checks.')
    console.log('CHECK coordinator switch')
    await openPicker()
    await app.getByTestId('model-tab-codex:default').waitFor()
    await app.getByTestId('model-tab-codex:default').click()
    const codexModel = app.getByTestId('model-row-codex-model')
    await codexModel.waitFor()
    assert.equal(JSON.parse(await app.getByTestId('rpc-record').textContent()).method, 'coordinator.open', 'Browsing must not switch the Coordinator')
    await codexModel.click()
    await until(async () => (await app.getByTestId('rpc-record').textContent()).includes('coordinator.switch_harness'))
    const switched = JSON.parse(await app.getByTestId('rpc-record').textContent()).params
    assert.equal(switched.provider.kind, 'codex')
    assert.equal(switched.model, 'codex-model')
    console.log(`PASS ${variant}: structured notes/tasks/Computer, Coordinator opening message and harness switch`)

    console.log('CHECK OMP thread, outside dismissal and new chat defaults')
    const ompModel = 'openai-codex/gpt-6.2-sol'
    const projectDraft = app.getByTestId('project-draft')
    const composer = app.getByTestId('composer')
    const rpc = app.getByTestId('rpc-record')
    const claudeTab = app.getByTestId('model-tab-claude-code:default')
    const claudeModel = app.getByTestId('model-row-claude-code-model')
    const search = app.getByTestId('model-search')
    await projectDraft.click()
    await openPicker()
    await app.getByTestId('model-tab-omp:default').click()
    await app.getByTestId(`model-row-${ompModel}`).click()
    await until(async () => (await search.count()) === 0)
    await composer.fill('Create an OMP thread')
    await composer.press('enter')
    await until(async () => (await rpc.textContent()).includes('threads.create'))
    await until(async () => (await app.getByTestId('draft-hero').count()) === 0)
    await openPicker()
    await app.getByTestId('model-tab-claude-code:work').click()
    await app.getByTestId('model-row-work-claude-model').waitFor()
    assert.equal(await claudeModel.count(), 0, 'Browsing Work must show its own Claude catalog')
    await app.getByTestId('model-reload').click()
    await app.getByTestId('model-row-work-claude-refreshed').waitFor()
    assert.equal(await app.getByTestId('model-row-custom').count(), 0)
    await app.mouse.click(await app.getByTestId('connected').center())
    await until(async () => (await search.count()) === 0)
    assert.equal(JSON.parse(await rpc.textContent()).method, 'threads.create', 'Dismissing must not change the OMP thread target')
    await openPicker()
    await app.getByTestId(`model-row-${ompModel}`).waitFor()
    await claudeTab.click()
    await app.getByTestId('model-row-default').click()
    await until(async () => (await rpc.textContent()).includes('threads.target.set') && (await search.count()) === 0)
    assert.deepEqual(JSON.parse(await rpc.textContent()).params.target, { provider: { kind: 'claude-code', instance: 'default' } })
    await openPicker()
    await claudeModel.waitFor()
    assert.equal(await app.getByTestId('model-row-custom').count(), 0, 'Agent default must not show the old OMP model')
    await search.press('escape')
    await projectDraft.click()
    await openPicker()
    await claudeTab.click()
    await claudeModel.waitFor()
    await search.press('escape')
    await until(async () => (await search.count()) === 0)
    await composer.fill('Create another OMP thread')
    await composer.press('enter')
    await until(async () => (await rpc.textContent()).includes('threads.create'))
    const nextChat = JSON.parse(await rpc.textContent()).params
    assert.deepEqual(nextChat.provider, { kind: 'omp', instance: 'default' })
    assert.equal(nextChat.model, ompModel)
    assert.equal(nextChat.effort, 'high')
    console.log(`PASS ${variant}: OMP dismiss, explicit Claude default, and new chat keeps the OMP choice`)
  } catch (e) { await f.app.screenshot({ path: `${out}/conversation-failed.png` }); console.log((await f.app.call('getPaintedText', {})).text); throw e } finally { console.log(f.diagnostics()); await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}
process.exit(0)

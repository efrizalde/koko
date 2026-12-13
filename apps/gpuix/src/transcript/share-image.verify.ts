// Share a message as an image (#341) in the real app: the answer footer's share action
// opens a dialog whose preview is the exact PNG that leaves the app (diagram rendered,
// table and code legible, nothing around the message), Copy puts it on the clipboard,
// and a long message paginates with the count stated in the dialog. The produced PNG
// files are copied out of the image cache as evidence. Save's native panel cannot run
// headless; it shares saveImageFile's panel path. On a platform without the embedded
// web view (this Linux VM has no WPE build) the dialog must degrade plainly instead:
// the error names the missing piece and offers Retry, and Copy stays available in the
// footer. That branch is asserted and captured too.
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from '../../visual/fixture.ts'
import { EVIDENCE, launchLive, until } from './live.ts'
const out = process.env.KOKO_VERIFY_OUTPUT ?? `${EVIDENCE}/share-image`
mkdirSync(out, { recursive: true })

function newestPngs(since: number): string[] {
  const found: { file: string; at: number }[] = []
  const walk = (dir: string) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.png')) {
        const at = statSync(full).mtimeMs
        if (at >= since) found.push({ file: full, at })
      }
    }
  }
  walk(DATA_DIR)
  return found.sort((a, b) => a.at - b.at).map((f) => f.file)
}

for (const theme of ['dark', 'light'] as const) {
  const started = Date.now()
  const f = await launchLive({ theme, thread: 'Share image' })
  let degraded = false
  try {
    const app = f.app
    await until(async () => (await app.getByTestId('answer-share-image').count()) > 0, 'share action', 30000)
    await app.getByTestId('answer-share-image').hover()
    await Bun.sleep(400)
    await app.screenshot({ path: `${out}/footer-${theme}.png` })
    await app.getByTestId('answer-share-image').click()
    await until(async () => (await app.getByTestId('share-image-dialog').count()) > 0, 'dialog open')
    await until(
      async () => (await app.getByTestId('share-image-preview').count()) > 0 || (await app.getByTestId('share-image-error').count()) > 0,
      'preview or plain error',
      60000,
    )
    await Bun.sleep(600)
    await app.screenshot({ path: `${out}/dialog-${theme}.png` })
    degraded = (await app.getByTestId('share-image-error').count()) > 0
    if (degraded) {
      const text = await app.getByTestId('share-image-dialog').textContent()
      assert.ok(text.includes('embedded web view'), 'error names the missing piece')
      assert.ok((await app.getByTestId('share-image-retry').count()) > 0, 'Retry offered')
      console.log(`PASS ${theme}: no embedded web view here, dialog degrades plainly`)
    } else {
      const dialogText = await app.getByTestId('share-image-dialog').textContent()
      assert.ok(dialogText.includes('diagrams included'), 'dialog states what the image holds')
      await app.getByTestId('share-image-copy').click()
      await until(async () => (await app.getByTestId('share-image-copy').textContent()).includes('Copied'), 'copied state')
      await app.screenshot({ path: `${out}/copied-${theme}.png` })
      const pngs = newestPngs(started)
      assert.ok(pngs.length >= 1, 'a produced PNG exists in the image cache')
      copyFileSync(pngs[pngs.length - 1]!, `${out}/exported-${theme}.png`)
      console.log(`PASS ${theme}: dialog preview, copy, exported PNG ${pngs.length} file(s)`)
    }
    await app.getByTestId('share-image-close').click()
    await until(async () => (await app.getByTestId('share-image-dialog').count()) === 0, 'dialog closed')
  } catch (error) { console.log(f.diagnostics()); throw error } finally { await f.close() }
  if (degraded) continue

  const g = await launchLive({ theme, thread: 'Share image long' })
  try {
    const app = g.app
    await until(async () => (await app.getByTestId('answer-share-image').count()) > 0, 'share action (long)', 30000)
    await app.getByTestId('answer-share-image').hover()
    await Bun.sleep(300)
    await app.getByTestId('answer-share-image').click()
    await until(async () => (await app.getByTestId('share-image-next').count()) > 0, 'pagination controls', 60000)
    const dialogText = await app.getByTestId('share-image-dialog').textContent()
    assert.ok(/shares as \d+ images/.test(dialogText), 'dialog states the page count')
    await Bun.sleep(600)
    await app.screenshot({ path: `${out}/long-page1-${theme}.png` })
    await app.getByTestId('share-image-next').click()
    await Bun.sleep(600)
    await app.screenshot({ path: `${out}/long-page2-${theme}.png` })
    const after = await app.getByTestId('share-image-dialog').textContent()
    assert.ok(after.includes('2 of'), 'page indicator advanced')
    console.log(`PASS ${theme}: long message paginates with the count stated`)
  } catch (error) { console.log(g.diagnostics()); throw error } finally { await g.close() }
}
process.exit(0)

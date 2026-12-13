/** Captures for the pooled usage page: limits with a pooled card and a stale machine, the pooled dialog, prices, and the model breakdown. */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { launchFixture, waitForPainted } from '../src/requests/harness.ts'
import { pagesFixture } from './pages-fixture.ts'

const arg = (name: string, fallback: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1]! : fallback)
const out = arg('--out', '/tmp/usage-pooled-shots')
const tag = arg('--tag', 'after')
const themes = arg('--theme', 'both') === 'both' ? ['dark', 'light'] : [arg('--theme', 'dark')]
mkdirSync(out, { recursive: true })
const watchdog = setTimeout(() => process.exit(1), 300_000)

for (const theme of themes) {
  const fixture = pagesFixture()
  const { app, close } = await launchFixture(path.resolve(import.meta.dir, '../src/main.tsx'), {
    ...fixture.env, KOKO_APPEARANCE: theme, KOKO_OPAQUE: '1', KOKO_WINDOW_SIZE: '1280x820', KOKO_REDUCED_MOTION: '1',
  })
  try {
    await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    await app.getByTestId('rail-usage').click()
    await app.getByTestId('usage-stats').waitFor({ timeoutMs: 20_000 })
    await app.getByTestId('usage-curve-claude-code').waitFor({ timeoutMs: 10_000 })
    await waitForPainted(app, 'Cached')
    await app.screenshot({ path: path.join(out, `${tag}-${theme}-usage.png`) })
    await app.getByTestId('usage-period').click()
    await app.getByTestId('usage-period-24h').click()
    await waitForPainted(app, 'Hourly')
    await app.getByTestId('usage-metric-tokens').click()
    await waitForPainted(app, 'Hourly tokens')
    await app.screenshot({ path: path.join(out, `${tag}-${theme}-hourly.png`) })
    await app.getByTestId('usage-filter-codex').click()
    await app.getByTestId('usage-metric-turns').click()
    await waitForPainted(app, 'Hourly turns')
    await app.screenshot({ path: path.join(out, `${tag}-${theme}-filtered.png`) })
    await app.getByTestId('usage-provider').click()
    await app.getByTestId('usage-provider-all').click()
    await app.getByTestId('usage-tab-limits').click()
    await app.getByTestId('usage-pooled-default').waitFor({ timeoutMs: 10_000 })
    await app.screenshot({ path: path.join(out, `${tag}-${theme}-limits.png`) })
    if (tag === 'after') {
      await app.getByTestId('usage-pooled-default').click()
      await app.getByTestId('usage-pooled').waitFor({ timeoutMs: 10_000 })
      await Bun.sleep(600)
      await app.screenshot({ path: path.join(out, `${tag}-${theme}-pooled.png`) })
      await app.getByTestId('usage-pooled-close').click()
      await app.getByTestId('usage-tab-usage').click()
      await app.getByTestId('usage-group-model').waitFor({ timeoutMs: 10_000 })
      await app.getByTestId('usage-group-model').click()
      await Bun.sleep(900)
      await app.mouse.wheel({ x: 700, y: 500 }, 0, -1600)
      await Bun.sleep(700)
      await app.screenshot({ path: path.join(out, `${tag}-${theme}-models.png`) })
      await app.mouse.wheel({ x: 700, y: 500 }, 0, 3000)
      await Bun.sleep(500)
      await app.getByTestId('usage-prices').click()
      await app.getByTestId('usage-pricing').waitFor({ timeoutMs: 10_000 })
      await Bun.sleep(600)
      await app.screenshot({ path: path.join(out, `${tag}-${theme}-prices.png`) })
      await app.getByTestId('usage-pricing-cancel').click()
      await app.getByTestId('usage-tab-limits').click()
      for (let i = 0; i < 8; i++) {
        await app.mouse.wheel({ x: 700, y: 500 }, 0, -600)
        await Bun.sleep(350)
        if (await app.getByTestId('usage-quota-manage').count()) break
      }
      await app.getByTestId('usage-quota-manage').waitFor({ timeoutMs: 10_000 })
      await app.getByTestId('usage-quota-manage').click()
      await app.getByTestId('usage-quota-sources').waitFor({ timeoutMs: 10_000 })
      await Bun.sleep(600)
      await app.screenshot({ path: path.join(out, `${tag}-${theme}-quota.png`) })
    }
    console.log(`[usage] ${tag} ${theme}`)
  } finally {
    await close()
    fixture.close()
  }
}
clearTimeout(watchdog)
process.exit(0)

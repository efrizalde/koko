import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
test('ordinary process exit saves dock layout without an environment switch', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gpuix-scratch-dock-'))
  const module = JSON.stringify(path.resolve(import.meta.dir, 'store.ts'))
  const env = { ...process.env, KOKO_DATA_DIR: dir, KOKO_CLIENT_CONFIG_DIR: path.join(dir, 'config'), KOKO_URL: '', KOKO_TOKEN: '' }
  try {
    const writer = Bun.spawn(['bun', '-e', `
      import { setDock, openSideThread } from ${module}
      setDock('restart-test', { open: true, width: 612, tabs: ['activity', 'explorer'], tab: 'explorer', instant: true })
      openSideThread('restart-test', 'child', 'remote')
      setDock('restart-test', { tabs: ['side:child', 'terminal:other/pty', 'browser:first', 'browser:second', 'review', 'file:project:../unsafe', 'diff:src/test.ts'], tab: 'browser:second', labels: { 'browser:second': 'Docs', 'missing': 'orphan' }, preview: 'diff:src/test.ts' }, 'remote')
      for (let i = 0; i < 100; i++) setDock('other-' + i, { open: true })
    `], { env, stdout: 'pipe', stderr: 'pipe' })
    expect(await writer.exited).toBe(0)
    const reader = Bun.spawn(['bun', '-e', `import { getDock } from ${module}; console.log(JSON.stringify([getDock('restart-test'), getDock('restart-test', 'remote')]))`], { env, stdout: 'pipe', stderr: 'pipe' })
    const [saved, remote] = JSON.parse(await new Response(reader.stdout).text())
    expect(await reader.exited).toBe(0)
    expect(saved).toEqual({ open: true, width: 612, tabs: ['activity', 'explorer'], tab: 'explorer', instant: false })
    expect(remote).toMatchObject({ open: true, tabs: ['side:child', 'terminal:other/pty', 'browser:first', 'browser:second', 'review', 'diff:src/test.ts'], tab: 'browser:second', preview: 'diff:src/test.ts' })
    expect(remote.labels).toEqual({ 'browser:second': 'Docs' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

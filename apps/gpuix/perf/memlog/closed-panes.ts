// Exercise the pane snapshot cache with no subscriber to read a pane after close.
// From apps/gpuix, run bun perf/memlog/closed-panes.ts [path/to/other/apps/gpuix].
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(process.argv[2] ?? path.join(import.meta.dir, '../..'))
const scratch = mkdtempSync(path.join(tmpdir(), 'koko-closed-panes-'))
process.env.KOKO_CLIENT_CONFIG_DIR = scratch
process.env.KOKO_TRANSCRIPT_CACHE = '0'
try {
  const app = await import(pathToFileURL(path.join(root, 'src/state.ts')).href)
  const refs: WeakRef<object>[] = []
  function cycle(id: string) {
    app.createPane(id)
    const blocks = Array.from({ length: 2048 }, (_, seq) => ({
      kind: 'assistant', id: String(seq), turnId: 't', seq, complete: true,
      text: Buffer.from(`${id} ${seq}`.padEnd(512, 'x')).toString(),
    }))
    const open = { ...app.getPane(id).open, blocks }
    app.setPane(id, { open })
    refs.push(new WeakRef(app.getPaneState(id).open.blocks))
    app.closePaneState(id)
  }
  async function heap() {
    // A WeakRef target stays live at least to the end of the job that created it.
    await new Promise<void>(resolve => setImmediate(resolve))
    Bun.gc(true)
    return process.memoryUsage().heapUsed
  }
  cycle('warmup')
  refs.length = 0
  const before = await heap()
  for (let i = 0; i < 32; i++) cycle(`pane-${i}`)
  const after = await heap()
  console.log({ panesClosed: refs.length, listsStillLive: refs.filter(ref => ref.deref()).length,
    heapChangeMiB: ((after - before) / 1048576).toFixed(2) })
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

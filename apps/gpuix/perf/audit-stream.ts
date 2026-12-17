import { actionFixture } from '../src/pulls/verify.fixture.ts'
import { launchFixture } from '../src/requests/harness.ts'
import { Telemetry } from './bench/telemetry.ts'
import { join } from 'node:path'

const fixture = actionFixture({})
const telemetry = new Telemetry()
let f: Awaited<ReturnType<typeof launchFixture>> | undefined
try {
  const start = performance.now()
  f = await launchFixture(join(import.meta.dir, '../src/main.tsx'), {
    ...fixture.env, NODE_ENV: 'production', KOKO_FRAME_TIMES: '1', KOKO_FRAME_COSTS: '1',
    KOKO_GPUIX_THREAD: 'linked', KOKO_WINDOW_SIZE: '1280x800',
  }, { stderr: telemetry.stderr })
  await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 20000 })
  console.log('shell ms', performance.now() - start, 'pid', f.pid)
  const painted = async (text: string) => {
    const deadline = performance.now() + 8000
    while (performance.now() < deadline) {
      if ((await f!.app.call('getPaintedText', {})).text.join(' ').includes(text)) return
      await Bun.sleep(16)
    }
    throw Error('Missing painted marker ' + text)
  }
  await painted('Linked conversation')
  console.log('linked ms', performance.now() - start)
  const deadline = performance.now() + 8000
  while (!fixture.params.some(p => p.method === "events.subscribe" && p.params.thread_id === "linked")) {
    if (performance.now() > deadline) throw Error("No thread subscription")
    await Bun.sleep(16)
  }
  fixture.startStream()
  fixture.stream('First marker ')
  await painted('First marker')
  const usage = () => Bun.spawnSync(['powershell.exe', '-NoProfile', '-Command', 'Get-Process -Id ' + f!.pid + ' | Select-Object CPU,WS | ConvertTo-Json -Compress']).stdout.toString().trim()
  if (process.platform === 'win32') console.log('before', usage())
  const mark = telemetry.mark()
  const begin = performance.now()
  for (let i = 0; i < 150; i++) {
    await Bun.sleep(Math.max(0, begin + i * 40 - performance.now()))
    fixture.stream(' **Step ' + i + '** with inline code. ')
  }
  fixture.stream(' LastMarker')
  await painted('LastMarker')
  const elapsed = performance.now() - begin
  const { frames, work } = telemetry.result(mark)
  console.log({ elapsed, fps: frames.count * 1000 / elapsed, frames, render: work.renderMs, layout: work.layoutMs })
  if (process.platform === 'win32') console.log('after', usage())
} finally {
  await f?.close()
  fixture.close()
}

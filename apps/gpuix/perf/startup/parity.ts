import path from 'node:path'
const out = '/Users/mymac/projects/ade/previews/gpuix/perf/startup'
for (const phase of ['before', 'after']) for (const appearance of ['dark', 'light']) {
  const child = Bun.spawn(['bun', 'perf/startup/measure.ts', path.join(out, `${phase}-settled-${appearance}.json`), '--packaged', '--visuals'], { env: { ...process.env, KOKO_STARTUP_EXECUTABLE: path.resolve(phase === 'before' ? 'dist/Koko GPUIX baseline.app/Contents/MacOS/Koko GPUIX' : 'dist/Koko GPUIX.app/Contents/MacOS/Koko GPUIX'), KOKO_APPEARANCE: appearance, KOKO_STARTUP_VISUAL_SETTLE_MS: '20000' }, stdout: 'ignore', stderr: 'inherit' })
  if (await child.exited) throw Error(`${phase} ${appearance} failed`)
  console.log(`${phase}-settled-${appearance}`)
}

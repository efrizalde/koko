/** Fresh daemon projection-cache startup, followed by two warm launches. */
import path from 'node:path'
const out = '/Users/mymac/projects/ade/previews/gpuix/perf/startup'
for (const phase of ['before', 'after']) {
  const bundle = phase === 'before' ? 'dist/Koko GPUIX baseline.app' : 'dist/Koko GPUIX.app'
  const child = Bun.spawn(['bun', 'perf/startup/fixture.ts', '--', 'bun', 'perf/startup/measure.ts', path.join(out, `${phase}-package-fresh.json`), '--packaged'], {
    env: { ...process.env, KOKO_TEST_DAEMON: path.resolve(bundle, 'Contents/MacOS/kokod'), KOKO_STARTUP_EXECUTABLE: path.resolve(bundle, 'Contents/MacOS/Koko GPUIX') }, stdout: 'ignore', stderr: 'inherit',
  })
  if (await child.exited) throw Error(`Fresh daemon package run failed: ${phase}`)
  console.log(`${phase}-package-fresh`)
}

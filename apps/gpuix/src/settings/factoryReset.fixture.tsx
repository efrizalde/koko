// Native fixture for Settings › Storage › Reset Koko: the section with a stand-in reset that never stops a daemon or erases
// anything. `RESET_FIXTURE=fail` makes it fail after a moment. Drive it with `factoryReset.shots.ts`.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { FactoryReset } from './FactoryReset.tsx'
import type { ResetPhase } from '../shell/factoryResetRun.ts'

const fail = process.env.RESET_FIXTURE === 'fail'
const run = (onPhase: (phase: ResetPhase) => void) => new Promise<never>((_, reject) => {
  onPhase('daemon')
  if (fail) setTimeout(() => reject(Error('Koko’s background service didn’t stop. Quit Koko, then try again.')), 600)
})

function Fixture() {
  const t = useTheme()
  return <div testId="fixture-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', paddingTop: 32, paddingLeft: 32, paddingRight: 32, backgroundColor: t.surface }}>
    <FactoryReset run={run} />
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Reset Koko', width: 860, height: 560, focus: false })
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))

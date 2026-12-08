// Native fixture for the composer's "On <machine>" skills (#368). The new-chat composer reads its catalog from a real scratch
// daemon (KOKO_DATA_DIR, run with a scratch HOME); the network view says another machine has two hairline skills, and its
// "Copy here" writes the skill into the scratch HOME's ~/.claude/skills after a few seconds, so the daemon lists it once it lands.
// Type `/hairl` in the composer to see the group. SKILLS_HOME names the scratch HOME.
import '../native/local-build.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { render } from '@gpuix/react'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import type { ProviderStatus, SkillsCopyParams, SkillsNetworkView } from '../../../../packages/koko-client/src/types.ts'
import { ComposerView } from '../Composer.tsx'
import { onWindowKeyDown } from '../nav/keys.ts'
import { connect, useApp } from '../state.ts'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { setSkillsFixture } from '../skills/store.ts'

const home = process.env.SKILLS_HOME
if (!home || !process.env.KOKO_DATA_DIR) throw Error('Set KOKO_DATA_DIR (a scratch daemon) and SKILLS_HOME (its scratch HOME)')
const H = (n: number) => n.toString(16).padStart(64, '0')
const copy = (hash: string) => ({ home: 'claude' as const, path: '~/.claude/skills/x', hash, size: 4200, files: 3 })
const view: SkillsNetworkView = {
  machines: [
    { id: 'here', name: 'fedora', is_self: true, state: 'reported', os: 'linux', homes: [] },
    { id: 'macbook', name: 'MacBook', is_self: false, state: 'reported', os: 'macos', homes: [] },
    { id: 'vps', name: 'vps', is_self: false, state: 'offline', os: 'linux' },
  ],
  skills: [
    { name: 'hairline-create', description: 'Draws one isometric line figure that answers the pointer.', versions: [H(1)], differs: false, machines: [{ machine_id: 'macbook', copies: [copy(H(1))] }] },
    { name: 'hairline-adopt', description: 'Adopts an existing figure into the Hairline style.', versions: [H(2)], differs: false, machines: [{ machine_id: 'macbook', copies: [copy(H(2))] }] },
  ],
}
const description = (name: string) => view.skills.find((skill) => skill.name === name)?.description ?? ''
const fake = {
  status: 'open',
  onNotification: () => () => {},
  call: async (method: string, params: unknown) => {
    if (method === 'skills.network_view') return view
    if (method === 'skills.copy') {
      const { name } = params as SkillsCopyParams
      await new Promise((resolve) => setTimeout(resolve, Number(process.env.SKILLS_COPY_MS ?? 6000)))
      const dir = path.join(home, '.claude', 'skills', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description(name)}\n---\n\nFixture skill.\n`)
      const entry = view.skills.find((skill) => skill.name === name)!
      entry.machines.push({ machine_id: 'here', copies: [copy(entry.versions[0]!)] })
      return { source: 'macbook', name, hash: entry.versions[0], files: 1, bytes: 1, targets: [{ machine_id: 'here', name, state: 'done' }] }
    }
    return {}
  },
} as unknown as KokoClient
setSkillsFixture(() => fake)
connect()

const provider = { kind: 'claude-code', available: true, models: [], supported_permission_modes: ['supervised'] } as unknown as ProviderStatus

function Fixture() {
  const t = useTheme()
  const projectId = useApp((s) => s.projects.find((p) => p.name === 'proj2')?.id)
  return <div testId="fixture-ready" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', width: '100%', height: '100%', backgroundColor: t.surface }}>
    <div style={{ display: 'flex', justifyContent: 'center', padding: 24 }}>
      {projectId && <ComposerView draftKey="skills-elsewhere" projectId={projectId} provider={{ kind: 'claude-code', instance: 'default' }} providers={[provider]} accounts={[]} model="Opus" effort="high" mode="supervised" onModeChange={() => {}} catalogLoading={false} onReloadModels={async () => {}} onSend={async () => {}} />}
    </div>
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Skills elsewhere', width: 900, height: 640, focus: true, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))

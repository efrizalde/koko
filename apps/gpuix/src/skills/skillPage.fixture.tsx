// Deterministic native fixture for a skill's page: wide (rail and files), narrow (chips), another file chosen, and the
// failure states. No daemon or skill folder is touched: an in-memory client answers `skills.read`. Drive it with
// `skillPage.shots.ts`.
import '../native/local-build.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { render } from '@gpuix/react'
import { useState } from 'react'
import { codes, PROTOCOL_VERSION, type SkillsReadParams, type SkillsReadResult } from '../../../../packages/koko-client/src/types.ts'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { connect, set, useApp } from '../state.ts'
import { ThemeProvider, useTheme, Label } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { onWindowKeyDown } from '../nav/keys.ts'
import { SkillPage } from './SkillPage.tsx'

const FOLDER = '/Users/efrizalde/.claude/skills/better-ui'
const SKILL_MD = `---
name: better-ui
description: Polishes surfaces, icons and motion with exact values for radius, shadows and animation.
allowed-tools: Read, Edit, Grep
license: MIT
---

# Better UI

Use this skill when a screen works but doesn't feel finished: spacing drifts, corners disagree, motion is either missing
or too much.

## Before you start

1. Read \`reference/tokens.md\` for the radius, shadow and duration scales.
2. Find the component's existing tokens before adding new ones.
3. Change one surface at a time and compare before and after.

## Rules

- Corners nest: an inner radius is the outer radius minus the padding.
- Shadows come in three steps only: \`sm\`, \`md\` and \`lg\`.
- Motion stays under **200 ms** for anything the pointer starts.

\`\`\`css
.card { border-radius: 12px; padding: 4px; }
.card > .inner { border-radius: 8px; }
\`\`\`

> Run \`scripts/audit.sh\` to list the values that are off the scale.
`
const TOKENS = `# Tokens

| Token | Value |
| :--- | :--- |
| radius.sm | 6px |
| radius.md | 9px |
| radius.lg | 12px |
`
const AUDIT = `#!/usr/bin/env bash
# Lists radius and shadow values that are off the scale.
set -euo pipefail
rg --no-heading -n 'border-radius:\\s*(\\d+)px' "\${1:-src}" | awk -F: '$4 !~ /(6|9|12)px/'
`
const FILES = [
  { path: 'SKILL.md', size: SKILL_MD.length },
  { path: 'reference/tokens.md', size: TOKENS.length },
  { path: 'reference/motion.md', size: 2310 },
  { path: 'scripts/audit.sh', size: AUDIT.length },
  { path: 'assets/preview.png', size: 48213 },
]
const CONTENT: Record<string, string> = { 'SKILL.md': SKILL_MD, 'reference/tokens.md': TOKENS, 'reference/motion.md': '# Motion\n\nUnder 200 ms.\n', 'scripts/audit.sh': AUDIT }

const read = (params: SkillsReadParams): SkillsReadResult => {
  const file = params.file ?? 'SKILL.md'
  const content = CONTENT[file] ?? ''
  return {
    skill: { name: 'better-ui', description: 'Polishes surfaces, icons and motion with exact values for radius, shadows and animation.', path: `${FOLDER}/SKILL.md`, scope: 'user', enabled: true, home: 'claude' },
    folder: FOLDER, file, files: FILES,
    read: { content, truncated: false, binary: !(file in CONTENT), size: FILES.find((entry) => entry.path === file)?.size ?? 0 },
  }
}
const problem = (code: number, message: string) => Object.assign(new Error(message), { code })
let failure: 'missing' | 'update' | null = null
const fake = { status: 'open', onNotification: () => () => {}, call: (_method: string, params: SkillsReadParams) => new Promise((resolve, reject) => setTimeout(() => {
  if (failure === 'missing') reject(problem(codes.NOT_FOUND, 'skill not found'))
  else if (failure === 'update') reject(problem(codes.METHOD_NOT_FOUND, 'method not found: skills.read'))
  else resolve(read(params))
}, 40)) } as unknown as KokoClient

const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req, s) { if (s.upgrade(req)) return; return new Response('fixture') }, websocket: { message(ws, raw) {
  const request = JSON.parse(String(raw)); let result: unknown = {}
  switch (request.method) {
    case 'daemon.info': result = { protocol_version: PROTOCOL_VERSION, environment_id: 'macbook', version: 'fixture' }; break
    case 'projects.list': result = { projects: [] }; break
    case 'threads.list': result = { threads: [] }; break
    case 'tasks.list': result = { tasks: [] }; break
    case 'events.subscribe': result = { subscription_id: 'fixture', head_seq: 0, replay_ready: true }; break
  }
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
  set({ statusDetail: `${request.method}:${Date.now()}` })
} } })
process.env.KOKO_URL = `ws://127.0.0.1:${server.port}/ws`
process.env.KOKO_TOKEN = 'fixture'
if (!process.env.KOKO_DATA_DIR) throw Error('Fixture requires an isolated data directory')
mkdirSync(process.env.KOKO_DATA_DIR, { recursive: true })
writeFileSync(path.join(process.env.KOKO_DATA_DIR, 'daemon.port'), String(server.port))
writeFileSync(path.join(process.env.KOKO_DATA_DIR, 'daemon.token'), 'fixture', { mode: 0o600 })
connect()

const MODES = ['wide', 'narrow', 'sheet', 'missing', 'update']

function Fixture() {
  useApp((s) => s.statusDetail)
  const t = useTheme(), [mode, choose] = useState('wide')
  const width = mode === 'narrow' ? 560 : 1000
  return <div testId="fixture-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface }}>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, padding: 10, borderBottomWidth: 1, borderColor: t.surfaceDivider }}>{MODES.map((name) => <Button key={name} size="sm" testId={`fixture-${name}`} variant={mode === name ? 'secondary' : 'ghost'} onClick={() => { failure = name === 'missing' || name === 'update' ? name : null; choose(name) }}>{name}</Button>)}</div>
    <div style={{ display: 'flex', flexGrow: 1, minHeight: 0, justifyContent: 'flex-start' }}>
      <div style={{ display: 'flex', flexDirection: 'column', width, minHeight: 0, borderRightWidth: 1, borderColor: t.surfaceDivider }}>
        <SkillPage key={mode} path={`${FOLDER}/SKILL.md`} name="better-ui" client={fake} width={width}
          onOpenFile={mode === 'sheet' ? undefined : () => {}} onClose={mode === 'sheet' ? () => {} : undefined} />
      </div>
    </div>
    <Label color={t.textTertiary} size={10} style={{ padding: 6 }}>Native fixture · all reads stay in memory</Label>
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Skill page', width: 1000, height: 820, focus: false, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => { server.stop(true); process.exit(0) })
process.stdin.on('close', () => { server.stop(true); process.exit(0) })

import '../native/local-build.ts'
import { useEffect, useState } from 'react'
import { installUiFont } from '../platform/fonts.ts'
import { render, useGpuixRequired } from '@gpuix/react'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { WorkRows } from './rows.tsx'
import { setRowStateDefault, type ToolBlock } from './store.ts'

// Render complete rows, including the activity line and result toolbar.
const samples: [string, ToolBlock['call']['input'], ToolBlock['output'], boolean?][][] = [
  [
    ['Edit', { file_path: 'src/Transcript.tsx', old_string: 'const visible = hovering', new_string: 'const idleMs = 800\nconst visible = useIdle(idleMs)' },
      { structured: { filePath: 'src/Transcript.tsx', structuredPatch: [{ oldStart: 93, oldLines: 4, newStart: 93, newLines: 5, lines: [' function TranscriptScrollbar() {', '-  const visible = hovering', '+  const idleMs = 800', '+  const visible = useIdle(idleMs)', '   return <Scrollbar visible={visible} />', ' }'] }] } }],
    ['Read', { file_path: 'src/scroll.ts', offset: 18 }, { content: 'export function scrollIdle(lastScroll: number) {\n  const elapsed = Date.now() - lastScroll\n  return elapsed >= 800\n}' }],
    ['Bash', { command: 'bun test src/scroll.test.ts' }, { content: '(fail) hides the thumb after idle\n  Expected: false\n  Received: true\n\n 18 pass\n 1 fail\n 2 skip', exit_code: 1 }, true],
  ],
  [
    ['Bash', { command: 'rg scrollIdle src' }, 'src/scroll.ts:18:export function scrollIdle(lastScroll: number) {\nsrc/scroll.test.ts:3:import { scrollIdle } from "./scroll"\nsrc/scroll.test.ts:12:expect(scrollIdle(0)).toBe(true)'],
    ['Bash', { command: 'git status --short --branch' }, '## feature/scroll\n M src/Transcript.tsx\nA  src/scroll.ts\n?? src/scroll.test.ts'],
    ['Bash', { command: 'bun run build' }, { stdout: 'Bundled 42 modules in 184ms\n\n  index.js    28.4 KB\n  index.css    3.1 KB', exit_code: 0, duration_ms: 184 }],
  ],
  [
    ['mcp__build__summary', {}, { structuredContent: { status: 'passed', durationMs: 184, artifacts: ['index.js', 'index.css'] } }],
    ['WebFetch', { url: 'https://example.org/docs' }, 'Scroll indicators fade after the last interaction.'],
    ['LS', { path: 'src' }, 'src/\nsrc/scroll.ts\nsrc/scroll.test.ts\nsrc/Transcript.tsx'],
  ],
]
setRowStateDefault(key => (key.includes(':tool:') || key.includes(':group:')) ? true : undefined)
const blocks = samples[Number(process.env.PAGE ?? 0)]!.map(([name, input, output, isError = false], index): ToolBlock => {
  const id = String(index + 1)
  return { kind: 'tool', id, call: { id, name, input }, output, isError, complete: true, stream: '', at: '2026-01-01T00:00:00Z', seq: index, turnId: 'turn', origin: { kind: 'root' } }
})

function Fixture() {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const [ready, setReady] = useState(false)
  useEffect(() => {
    installUiFont(renderer)
    setReady(true)
  }, [renderer])
  if (!ready) return null
  return <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', padding: 20, backgroundColor: t.content }}>
    <WorkRows compact blocks={blocks} ctx={{ threadId: 'fixture', children: [], tasksByToolCall: new Map(), childrenByParent: new Map() }} />
  </div>
}

render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Working previews', width: 740, height: 720, focus: false })
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))

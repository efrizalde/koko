// The diagram tab in its own window, for captures of the pan/zoom toolbar (#391): a large
// flowchart with a decision, branch labels and database cards, at the tab's size.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { useRef } from 'react'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { MermaidTab } from './MermaidBlock.tsx'

const CODE = `flowchart TD
  A[Composer sends prompt] --> B{Daemon reachable?}
  B -->|yes| C[Route to provider]
  B -->|no, queue locally| D[(Outbox store)]
  D --> B
  C --> E{Tool call?}
  E -->|yes| F[Run tool in sandbox]
  E -->|no| G[Stream reply]
  F --> H[(Transcript store)]
  G --> H
  H --> I[Render in thread]`

function Fixture() {
  const t = useTheme()
  const keys = useRef<((event: { key?: string; modifiers?: { cmd?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean } }) => boolean) | null>(null)
  return <div testId="mermaid-tab-ready" tabIndex={0}
    onKeyDown={(e: { key?: string; modifiers?: { cmd?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean }; preventDefault?: () => void }) => { if (keys.current?.(e)) e.preventDefault?.() }}
    style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface }}>
    <MermaidTab code={CODE} keys={keys} />
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Diagram tab', width: 1100, height: 760, focus: false })
process.stdin.on('end', () => process.exit(0))

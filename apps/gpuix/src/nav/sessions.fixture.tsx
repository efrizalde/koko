import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { Sidebar } from '../Sidebar.tsx'
import { connect, selectDraft, useApp } from '../state.ts'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { onWindowKeyDown } from './keys.ts'
import { SessionsDialog } from './Sessions.tsx'

if (!process.env.KOKO_DATA_DIR || !process.env.KOKO_URL?.startsWith('ws://127.0.0.1:')) throw Error('Expected an isolated session fixture')
selectDraft('project')
void connect()
function Fixture() {
  const t = useTheme()
  const ready = useApp(s => s.listsLoaded)
  const selected = useApp(s => s.selectedId)
  return <div style={{ display: 'flex', width: '100%', height: '100%', backgroundColor: t.surface }}>
    {ready && <div style={{ width: 260, height: '100%' }}><Sidebar /></div>}
    <text testId="selected-thread" style={{ color: t.text }}>{selected ?? 'Draft'}</text>
    <SessionsDialog />
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Resume session verification', width: 1040, height: 800, focus: false, onKeyDown: onWindowKeyDown })

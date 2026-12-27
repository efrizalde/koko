// The loading language on real surfaces: a first load, named waits, agents at work, busy controls, and the two connection
// screens. `loading` is the board, `loading-shield` the window while it reconnects.
import { useEffect, type ComponentType } from 'react'
import { LoadingLines } from '../../dock/loading.tsx'
import { DetailRow } from '../../environment/detailParts.tsx'
import { PrLoading } from '../../pulls/PrStates.tsx'
import { ConnectionShield, Welcome } from '../../shell/Connection.tsx'
import { StatusGlyph } from '../../sidebar/rows.tsx'
import { set } from '../../state.ts'
import { ConversationLoading } from '../../transcript/ConversationLoading.tsx'
import { Label, useTheme } from '../../ui.tsx'
import { Button } from '../Button.tsx'
import { useControls } from '../controls.ts'
import { PixelMark } from '../PixelMark.tsx'
import { PIXEL_MARKS, type PixelMarkKind } from '../pixelMarks.ts'
import { PixelRefresh } from '../PixelRefresh.tsx'
import { Spinner } from '../Spinner.tsx'
import { Working, WorkingGlyph } from '../Working.tsx'

const column = { display: 'flex', flexDirection: 'column' } as const

function Board() {
  const t = useTheme()
  const c = useControls()
  return (
    <div style={{ display: 'flex', width: 1280, height: 820 }}>
      <div style={{ ...column, width: 290, gap: 14, padding: 16, borderRightWidth: 1, borderColor: t.border }}>
        {['Fix login redirect', 'Polish usage page'].map(title => (
          <div key={title} style={{ display: 'flex', alignItems: 'center', gap: 8 }}><StatusGlyph status="running" /><Label color={t.text} size={13}>{title}</Label></div>
        ))}
        <DetailRow spinning label="Loading side chats…" />
        <Working label="Loading branches" />
        <Working size={12} label="Reading the transcript" />
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Button busy>Saving</Button><Button busy variant="primary">Install</Button><PixelRefresh /></div>
        <div style={{ height: 260, display: 'flex', borderWidth: 1, borderColor: t.border, borderRadius: 12 }}><Welcome kind="connecting" /></div>
      </div>
      <div style={{ ...column, flexGrow: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'center' }}><ConversationLoading /></div>
        <div style={{ ...column, gap: 10, padding: 40 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><WorkingGlyph size={16} color={c.accent} /><Label color={t.textSecondary}>Working for 12s</Label></div>
          <Working size={14} label="Thinking" />
          <div style={{ display: 'flex', gap: 18, alignItems: 'center', paddingTop: 12 }}>{(Object.keys(PIXEL_MARKS) as PixelMarkKind[]).map(kind => <PixelMark key={kind} kind={kind} size={42} />)}</div>
          <div style={{ display: 'flex', gap: 46, alignItems: 'center' }}>{(Object.keys(PIXEL_MARKS) as PixelMarkKind[]).map(kind => <PixelMark key={kind} kind={kind} />)}</div>
          <Working mark="setup" size={14} label="Preparing worktree" />
          <Working mark="upload" size={12} label="Uploading" />
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}><Spinner size={22} /><Label color={t.text}>Finish signing in in your browser</Label></div>
        </div>
      </div>
      <div style={{ ...column, width: 300, gap: 20, padding: 16, borderLeftWidth: 1, borderColor: t.border }}>
        <LoadingLines delay={0} />
        <PrLoading label="Loading pull requests" kind="list" rows={3} />
        <PrLoading label="Loading pull request" rows={4} />
      </div>
    </div>
  )
}

function Shield() {
  useEffect(() => {
    set({ status: 'reconnecting', listsLoaded: true })
    return () => set({ status: 'open' })
  }, [])
  return <><Board /><ConnectionShield /></>
}

export const sections: Record<string, ComponentType> = { loading: Board, 'loading-shield': Shield }

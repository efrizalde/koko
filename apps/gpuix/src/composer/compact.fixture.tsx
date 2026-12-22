import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { useState } from 'react'
import { ComposerView } from '../Composer.tsx'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { ComposerTray, type TrayData } from '../requests/ComposerTray.tsx'
import { AsyncQuestionPanel } from '../requests/Question.tsx'
import { StackedPanel } from '../transcript/Requests.tsx'
import { FencedMarkdown } from '../transcript/markdown.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { ActivityScope } from './ActivitySlot.tsx'
import { composerFade, setComposerShape } from './surface.ts'
import { getState, set } from '../state.ts'
import { onWindowKeyDown } from '../nav/keys.ts'

const started = new Date(Date.now() - 48000).toISOString()
const queue: TrayData = {
  threadId: 'demo', helpers: [], subagents: [],
  tasks: [{
    id: 'checks', thread_id: 'demo', origin_turn_id: 'turn', started_seq: 1, updated_seq: 1,
    kind: 'process', title: 'pnpm typecheck', status: 'running', backgrounded: true,
    stats: {}, capabilities: { stop: true, background: true }, started_at: started, updated_at: started,
  }],
  queued: [{ id: 'follow', thread_id: 'demo', message: { parts: [{ type: 'text', text: 'Run the Windows checks after that.' }] } }],
}
const source = ['```diff', '--- a/apps/gpuix/src/Composer.tsx', '+++ b/apps/gpuix/src/Composer.tsx', '@@ -901,2 +901,2 @@', '-const MIN_ROWS = 2', '+const MIN_ROWS = 1', ' const LINE_HEIGHT = 19.6', '@@ -908 +908 @@', '-const radius = 20', '+const radius = 14', '```'].join('\n')
set({ open: { ...getState().open, providerUsage: { context: { used_tokens: 64000, window_tokens: 200000 }, limits: [{ name: '5 hours', used_percent: 38, window_minutes: 300, resets_at: null }] },
  blocks: [{ kind: 'turn_end', at: new Date().toISOString(), id: 'end', seq: 1, turnId: 'turn', stopReason: 'completed', usage: { input_tokens: 6000, output_tokens: 3240, cache_read_tokens: 32000, cache_write_tokens: 2000 }, costUsd: null, durationMs: 1000, terminalMessageId: null, error: null }] } })

function Fixture() {
  const t = useTheme()
  const [mode, change] = useState<'plan' | 'debug' | 'default'>('plan')
  const [question, ask] = useState(false)
  const [tray, show] = useState(false)
  return <ActivityScope enabled>
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', backgroundColor: t.surface, padding: 16 }}>
      <div style={{ display: 'flex', gap: 6 }}>
        <Button testId="flat" onClick={() => setComposerShape('flat')}>Flat</Button>
        <Button testId="attached" onClick={() => setComposerShape('attached')}>Attached</Button>
        <Button size="sm" testId="legacy" onClick={() => setComposerShape('legacy')}>Legacy</Button>
        <Button testId="tray" onClick={() => show(!tray)}>Activity</Button>
        <Button testId="ask" onClick={() => ask(!question)}>Ask</Button>
      </div>
      <FencedMarkdown source={source} theme={cachedMarkdownTheme(t)} style={{ color: t.text }} />
      <div testId="scroll-sample" edgeFade={composerFade} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, marginBottom: -16 }}>
        <virtual-list alignment="top" style={{ flexGrow: 1, minHeight: 0 }}>
          {Array.from({ length: 24 }, (_, i) => (
            <div key={i} style={{ padding: 5, height: 28, backgroundColor: i % 9 === 0 ? t.hover : undefined }}>
              <text style={{ color: t.text, fontSize: 14 }}>{(i + 1) + '. The conversation scrolls behind the editor.'}</text>
            </div>
          ))}
        </virtual-list>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', position: 'absolute', left: 16, right: 16, bottom: 16 }}>
        {question && <StackedPanel closed={false}>
          <AsyncQuestionPanel threadId="demo" count={1} request={{ id: 'q', questions: [{ title: 'Which builds should I compare?', options: ['Latest and previous release', 'Current branch and main'] }] }} />
        </StackedPanel>}
        {tray && <StackedPanel closed={false}><ComposerTray data={queue} /></StackedPanel>}
        <ComposerView running canSteer onStop={() => {}} draftKey="demo" currentThreadId="demo" provider={{ kind: 'claude-code', instance: 'default' }} providers={[]} accounts={[]}
          mode="supervised" interactionMode={mode} onInteractionModeChange={change} onModeChange={() => {}} catalogLoading={false} onReloadModels={async () => {}} onSend={async () => {}} />
      </div>
    </div>
  </ActivityScope>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Compact composer', width: Number(process.env.COMPOSER_WIDTH ?? 768), height: 640, focus: false, onKeyDown: onWindowKeyDown })

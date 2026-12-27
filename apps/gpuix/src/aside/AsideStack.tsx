// The side-question cards above a thread's composer (`/btw`, `aside/store.ts`): the question, then the helper model's
// answer from the transcript, a spinner while it reads, or the failure with Ask again. A card says plainly that the
// agent never saw the question, so nobody waits on the agent to act on it.
import { Working } from '../kit/Working.tsx'
import { Icon } from '../icons.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Button } from '../kit/Button.tsx'
import { describe } from '../problems/describe.ts'
import { StackedPanel } from '../transcript/Requests.tsx'
import { FencedMarkdown } from '../transcript/markdown.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'
import { G } from '../composer/glyphs.ts'
import { askAside, dismissAside, useAsides, type Aside } from './store.ts'
import { asideFootnote } from './asideSpoken.ts'
import { useAsideSpoken } from './useAsideSpoken.ts'
import type { ThreadAsideAnswer } from '../../../../packages/koko-client/src/types.ts'

/** How tall an answer grows before it scrolls, so a long one never covers the conversation. */
const ANSWER_MAX_HEIGHT = 220

export function AsideStack({ threadId, ask }: { threadId: string; ask: (question: string) => Promise<ThreadAsideAnswer> }) {
  const asides = useAsides(threadId)
  const spoken = useAsideSpoken(asides)
  if (!asides.length) return null
  return <>
    <div testId="aside-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    {asides.map((aside, index) => <AsideCard key={aside.id} index={index} aside={aside} ask={ask} />)}
  </>
}

function AsideCard({ aside, index, ask }: { aside: Aside; index: number; ask: (question: string) => Promise<ThreadAsideAnswer> }) {
  const t = useTheme()
  const footnote = aside.state === 'answered' ? asideFootnote(aside.running) : ''
  return (
    <StackedPanel closed={false}>
      <div testId="aside-card" role="region" aria-label={`Side question: ${aside.question}`} style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 12, paddingRight: 6, paddingTop: 6, paddingBottom: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 28 }}>
          <Icon source={G.spark} size={14} color={t.textSecondary} />
          <Label color={t.textSecondary} size={12} weight={600} style={{ flexShrink: 0 }}>btw</Label>
          <div testId="aside-question" style={{ display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
            <Label color={t.text} size={13} truncate style={{ flexShrink: 1, minWidth: 0 }}>{aside.question}</Label>
          </div>
          <IconButton icon={G.x} size="sm" label="Dismiss side question" testId={`aside-dismiss-${index}`} onClick={() => dismissAside(aside.id)} />
        </div>
        {aside.state === 'asking' && (
          <div testId="aside-asking" style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 22, minHeight: 20 }}>
            <Working size={12} label="Reading the transcript" />
          </div>
        )}
        {aside.state === 'answered' && (
          <div testId="aside-answer" style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 22, paddingRight: 6 }}>
            <div style={{ display: 'flex', flexDirection: 'column', maxHeight: ANSWER_MAX_HEIGHT, overflow: 'scroll' }}>
              <FencedMarkdown source={aside.answer} theme={cachedMarkdownTheme(t)} skipAlerts style={{ color: t.text, userSelect: 'text' }} />
            </div>
            <Label color={t.textTertiary} size={11}>{footnote}</Label>
          </div>
        )}
        {aside.state === 'failed' && <AsideFailure aside={aside} ask={ask} />}
      </div>
    </StackedPanel>
  )
}

function AsideFailure({ aside, ask }: { aside: Extract<Aside, { state: 'failed' }>; ask: (question: string) => Promise<ThreadAsideAnswer> }) {
  const t = useTheme()
  const problem = describe(aside.error, { action: 'answer the side question' })
  return (
    <div testId="aside-error" role="alert" style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 22 }}>
      <Label color={t.textSecondary} size={12} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{problem.body}</Label>
      <Button variant="ghost" size="sm" testId="aside-retry" onClick={() => { dismissAside(aside.id); void askAside(aside.threadId, aside.question, ask) }}>Ask again</Button>
    </div>
  )
}

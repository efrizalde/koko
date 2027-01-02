// The Guide tab (#426): the stored reading order for this pull request, story first and
// mechanical changes last. Read once per head; a guide written for another head says so.
// Writing a guide is a later slice, so the empty state offers no action it cannot do.
import { useEffect, useState } from 'react'
import type { PrGuideResult, PrGuideStep } from '../../../../../packages/koko-client/src/types.ts'
import { errorMessage } from '../../../../../packages/koko-client/src/problem.ts'
import { Button } from '../../kit/Button.tsx'
import { highlightRing } from '../../kit/highlightRing.ts'
import { FONT_MONO } from '../../theme.ts'
import { Label, useTheme } from '../../ui.tsx'
import { column, row } from '../../usage/controls.tsx'
import { prCall, usePullMachine } from '../client.ts'
import { PrLoading } from '../PrStates.tsx'
import { PR_SCROLL_LAYOUT } from '../scroll-layout.ts'
import { useReadingPosition } from '../useReadingPosition.ts'
import { guideGroups, staleLine, stepAnchor, stepLabel } from './guideModel.ts'

export function Guide({ projectId, number, repo, headSha, viewKey, onOpenFile }: {
  projectId: string; number: number; repo?: string; headSha: string; viewKey?: string
  onOpenFile: (path: string) => void
}) {
  const t = useTheme()
  const machine = usePullMachine(projectId)
  const scroll = useReadingPosition(viewKey, 'guide')
  const [result, setResult] = useState<PrGuideResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reads, setReads] = useState(0)

  useEffect(() => {
    let live = true
    setResult(null)
    setError(null)
    prCall(projectId, 'github.pr.guide.get', { project_id: projectId, number, ...(repo ? { repo } : {}), current_head_sha: headSha }, machine)
      .then(next => { if (live) setResult(next) })
      .catch(cause => { if (live) setError(errorMessage(cause)) })
    return () => { live = false }
  }, [projectId, number, repo, headSha, machine, reads])

  const guide = result?.guide
  const groups = guide ? guideGroups(guide) : null
  const stepRow = (step: PrGuideStep, index: number) => {
    const anchor = stepAnchor(step)
    const open = step.path ? () => onOpenFile(step.path!) : undefined
    return <div key={`${index}:${step.title}`} testId="pr-guide-step" aria-label={stepLabel(index, step)}
      {...(open ? { role: 'button' as const, tabIndex: 0, onClick: open, onKeyDown: (e: { key?: string; preventDefault?: () => void }) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault?.(); open() } } } : {})}
      style={{ ...row, gap: 12, alignItems: 'flex-start', paddingTop: 10, paddingBottom: 10, paddingLeft: 8, paddingRight: 8, marginLeft: -8, marginRight: -8, borderRadius: 8, ...(open ? { cursor: 'pointer', hover: { backgroundColor: t.hover }, focusVisible: { boxShadow: highlightRing(t) } } : {}) }}>
      <Label color={t.textTertiary} size={13} lineHeight={20} style={{ flexShrink: 0, width: 22, textAlign: 'right' }}>{index + 1}</Label>
      <div style={{ ...column, gap: 2, flexGrow: 1, minWidth: 0 }}>
        <div style={{ ...row, gap: 8, flexWrap: 'wrap' }}>
          <Label color={t.text} size={14} lineHeight={20} weight={500}>{step.title}</Label>
          {step.look_closely && <Label color={t.warning} size={12} lineHeight={20}>Look closely</Label>}
        </div>
        <Label color={t.textSecondary} size={13.5} lineHeight={20} style={{ userSelect: 'text' }}>{step.body}</Label>
        {anchor && <Label color={t.textTertiary} size={12} lineHeight={17} font={FONT_MONO} truncate>{anchor}</Label>}
      </div>
    </div>
  }

  return <virtual-list ref={scroll} {...PR_SCROLL_LAYOUT} testId="pr-guide" style={{ flexGrow: 1, minHeight: 0 }} estimatedItemHeight={400}>
    <div key="guide" style={{ ...column, maxWidth: 680, paddingLeft: 40, paddingRight: 40, paddingTop: 28, paddingBottom: 64 }}>
      {!result && !error && <PrLoading label="Loading guide…" />}
      {error && <div style={{ ...column, gap: 10, alignItems: 'flex-start' }}>
        <Label color={t.red} size={14} lineHeight={20}>{`The guide could not be read. ${error}`}</Label>
        <Button variant="ghost" size="sm" testId="pr-guide-retry" onClick={() => setReads(reads + 1)}>Retry</Button>
      </div>}
      {result && !guide && <Label color={t.textSecondary} size={14} lineHeight={20}>No guide for this pull request yet.</Label>}
      {guide && groups && <>
        <Label color={t.text} size={14} lineHeight={21} style={{ userSelect: 'text' }}>{guide.summary}</Label>
        {result.stale && <Label color={t.warning} size={13} lineHeight={19} style={{ marginTop: 8 }}>{staleLine(guide.head_sha, headSha)}</Label>}
        <div style={{ ...column, marginTop: 14 }}>{groups.story.map((step, index) => stepRow(step, index))}</div>
        {groups.mechanical.length > 0 && <>
          <Label color={t.text} size={14} lineHeight={20} weight={600} style={{ marginTop: 22 }}>Mechanical changes</Label>
          <div style={{ ...column, marginTop: 4 }}>{groups.mechanical.map((step, index) => stepRow(step, groups.story.length + index))}</div>
        </>}
      </>}
    </div>
  </virtual-list>
}

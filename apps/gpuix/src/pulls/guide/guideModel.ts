// Words and grouping for the Guide tab (#426). The daemon stores mechanical
// steps after the story, so the tab only splits the two groups for its heading.
import type { PrGuideStep, PrReviewGuide } from '../../../../../packages/koko-client/src/types.ts'

/** The story steps, then the mechanical ones, each in stored order. */
export function guideGroups(guide: PrReviewGuide): { story: PrGuideStep[]; mechanical: PrGuideStep[] } {
  return {
    story: guide.steps.filter(step => !step.mechanical),
    mechanical: guide.steps.filter(step => step.mechanical),
  }
}

/** Where a step points: `src/app.ts`, `src/app.ts:40`, or `src/app.ts:40-58`. Empty when it points nowhere. */
export function stepAnchor(step: PrGuideStep): string {
  if (!step.path) return ''
  if (!step.start_line) return step.path
  const end = step.end_line && step.end_line !== step.start_line ? `-${step.end_line}` : ''
  return `${step.path}:${step.start_line}${end}`
}

/** Screen reader name for a step row: its place, title, marks, and anchor. */
export function stepLabel(index: number, step: PrGuideStep): string {
  const marks = [step.look_closely ? 'Look closely' : '', step.mechanical ? 'Mechanical' : ''].filter(Boolean)
  const anchor = stepAnchor(step)
  return [`Step ${index + 1}`, step.title, ...marks, ...(anchor ? [anchor] : [])].join(', ')
}

/** The stale line names both heads, so a moved head is never read as current. */
export function staleLine(guideHead: string, currentHead: string): string {
  return `Written for commit ${guideHead.slice(0, 8)}. The current commit is ${currentHead.slice(0, 8)}, so steps may point at moved code.`
}

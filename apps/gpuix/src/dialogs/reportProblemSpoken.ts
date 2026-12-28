// What a screen reader hears in the Report a problem dialog
// (`ReportProblem.tsx`). Staging or removing a screenshot and the
// diagnostics offer landing only changed plain labels, so those results
// speak here by name and count. Copy, open, duplicate, and failure
// results keep their toasts as the single spoken source. Idle stays
// silent, the title, details, and screenshot rows stay browsable.
export type ReportProblemAction =
  | { kind: 'staged' | 'removed'; name: string; count: number }
  | { kind: 'diagnostics'; count: number }
  | { kind: 'diagnostics-added' }

export function reportProblemSpoken(action: ReportProblemAction | null): string {
  if (!action) return ''
  if (action.kind === 'diagnostics-added') return 'Unrecognized provider events added to the report.'
  if (action.kind === 'diagnostics') {
    return action.count === 1
      ? '1 unrecognized provider event can be added to the report.'
      : `${action.count} unrecognized provider events can be added to the report.`
  }
  const staged = action.count === 0 ? 'No screenshots staged.' : action.count === 1 ? '1 screenshot staged.' : `${action.count} screenshots staged.`
  return `${action.name} ${action.kind}. ${staged}`
}

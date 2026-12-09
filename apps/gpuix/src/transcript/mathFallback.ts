// What a formula shows when it cannot be typeset. The typesetter is a hidden web document, so without an embedded
// web view (`webHost.available` false) every formula stays its TeX source; a formula that failed to typeset says so differently.
export type FormulaStatus = 'loading' | 'ready' | 'failed' | 'unsupported'

/** The label in the formula header while there is no picture to switch to. */
export function formulaLabel(status: FormulaStatus): string {
  return status === 'loading' ? 'Typesetting…' : status === 'unsupported' ? 'Math formula' : 'TeX source'
}
/** The note under the source, or null when there is nothing to explain. */
export function formulaNote(status: FormulaStatus): string | null {
  if (status === 'unsupported') return "Formulas can't be typeset on this platform yet. Copy the source to view it elsewhere."
  if (status === 'failed') return 'Preview unavailable. You can still copy the source.'
  return null
}

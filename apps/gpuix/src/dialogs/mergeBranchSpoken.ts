// What a screen reader hears in the Merge branch dialog
// (`MergeBranch.tsx`). Checking keeps its Working status row and a
// failure keeps its problem alert, so this stays silent beside both.
// The settled preview verdict, the merging state, and the result
// landed as plain labels, so those speak here from the same values
// the dialog renders.
export function mergeBranchSpoken(input: {
  failed: boolean
  merging: { source: string; target: string } | null
  preview: { source_branch: string; message: string } | null
  result: { target_branch: string; head: string; already_merged: boolean } | null
}): string {
  if (input.merging) return `Merging ${input.merging.source} into ${input.merging.target}.`
  if (input.failed) return ''
  if (input.result) {
    return input.result.already_merged
      ? `Already merged into ${input.result.target_branch}.`
      : `Merged into ${input.result.target_branch} at ${input.result.head.slice(0, 7)}.`
  }
  if (!input.preview) return ''
  return `${input.preview.source_branch}. ${input.preview.message}`
}

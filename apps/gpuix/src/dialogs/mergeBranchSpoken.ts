// What a screen reader hears in the Merge branch dialog
// (`MergeBranch.tsx`). Checking keeps its Working status row and a
// failure keeps its problem alert. The dialog clears the preview
// before either recheck, so this stays silent until a fresh preview
// settles beside any refusal. The settled preview verdict, the
// merging state, and the result landed as plain labels, so those
// speak here from the same values the dialog renders.
export function mergeBranchSpoken(input: {
  merging: { source: string; target: string } | null
  preview: { source_branch: string; target_branch: string | null; message: string } | null
  result: { target_branch: string; head: string; already_merged: boolean } | null
}): string {
  if (input.merging) return `Merging ${input.merging.source} into ${input.merging.target}.`
  if (input.result) {
    return input.result.already_merged
      ? `Already merged into ${input.result.target_branch}.`
      : `Merged into ${input.result.target_branch} at ${input.result.head.slice(0, 7)}.`
  }
  if (!input.preview) return ''
  const identity = input.preview.target_branch
    ? `${input.preview.source_branch} into ${input.preview.target_branch}.`
    : `${input.preview.source_branch}.`
  return `${identity} ${input.preview.message}`
}

// The Changes repository filter. Options come from the repositories with
// changes, plus the chosen one: when that repository goes clean (or leaves
// the group) the control must stay, or the list reads empty with no way back
// to All. With no filter chosen and one changed repository it stays hidden.
export function diffRepoOptions(changed: readonly string[], selected: string | null): string[] | null {
  const options = [...new Set(changed.filter(Boolean))]
  if (selected && !options.includes(selected)) options.push(selected)
  return options.length > 1 || selected ? options : null
}

/** Empty-list words when the chosen repository has no changes but others do. */
export function diffRepoEmptyLabel(selected: string | null, total: number): string | null {
  if (!selected || !total) return null
  const name = selected.replace(/\/+$/, '').split('/').pop()
  return `No changes in ${name || selected}. Other repositories have changes.`
}

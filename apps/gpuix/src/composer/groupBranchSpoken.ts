// What a group repository branch submenu says out loud (#37): how many
// branches the settled list holds. While loading it stays silent, since the
// Working row already speaks, and after a failure it stays silent beside the
// alert line, so each fact speaks once.

/** The visible empty line, spoken word for word. */
export const NO_GROUP_BRANCHES = 'No branches found.'

export function groupBranchSpoken({ count, failed }: { count: number | null; failed: boolean }): string {
  if (count === null || failed) return ''
  if (count === 0) return NO_GROUP_BRANCHES
  return count === 1 ? '1 branch.' : `${count} branches.`
}

/**
 * The one quiet line for turns this build cannot read, shared by desktop
 * and mobile Usage and matching the CLI wording. Null when the count is
 * zero or absent (an older daemon), so callers show nothing.
 */
export function unreadableTurnsLine(count: number | undefined): string | null {
  if (!count || count < 1) return null;
  return count === 1
    ? "1 turn could not be read. Totals may be low. Update Koko to include it."
    : `${count} turns could not be read. Totals may be low. Update Koko to include them.`;
}

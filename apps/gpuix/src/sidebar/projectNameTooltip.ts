/** Whether a project name is cut off in its heading: its full width beats the room it has. */
export function nameIsTruncated(boxWidth: number | undefined, fullWidth: number | undefined): boolean {
  return boxWidth != null && fullWidth != null && fullWidth > boxWidth + 0.5
}

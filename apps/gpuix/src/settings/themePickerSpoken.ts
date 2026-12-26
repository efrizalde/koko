// Spoken line for the theme category filter. Browsing All stays silent, a
// narrowed category speaks its theme count for the variant on screen, and no
// themes speaks the visible empty line word for word.
export function themePickerSpoken(input: {
  category: string
  variant: 'dark' | 'light'
  count: number
  emptyText: string
}): string {
  if (input.category === 'all') return ''
  if (input.count === 0) return input.emptyText
  return input.count === 1
    ? `1 ${input.variant} theme.`
    : `${input.count} ${input.variant} themes.`
}

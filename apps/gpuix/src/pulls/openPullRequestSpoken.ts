export interface OpenPullRequestSpokenInput {
  query: string
  loaded: boolean
  count: number
  incomplete: boolean
  emptyText: string
  url: { number: number; remote: string; known: boolean; unknownText: string } | null
}

/** Browsing and loading stay silent. A search or pasted review link speaks the result that replaced the list. */
export function openPullRequestSpoken({ query, loaded, count, incomplete, emptyText, url }: OpenPullRequestSpokenInput): string {
  if (!loaded) return ''
  if (url) return url.known ? `Pull request #${url.number} in ${url.remote} can be opened.` : url.unknownText
  const term = query.trim()
  if (!term) return ''
  if (!count) return incomplete ? `${emptyText} More may be available.` : emptyText
  const result = count === 1 ? `1 pull request matches “${term}”.` : `${count} pull requests match “${term}”.`
  return incomplete ? `${result} More may be available.` : result
}

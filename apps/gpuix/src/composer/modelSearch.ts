// The model picker searches a catalog on every keystroke. Folding each
// model's name, id and backend is the expensive part (Unicode grapheme
// segmentation for non-ASCII names); keep those projections keyed by model
// identity and invalidate when a model's searchable fields change.
import { backendLabel } from '../../../../packages/koko-client/src/models.ts'
import { foldSearchText, prepareSearchQuery } from '../../../../packages/koko-client/src/searchText.ts'
import type { ProviderModel } from '../../../../packages/koko-client/src/types.ts'

type FoldedModel = {
  id: string
  displayName: string
  provider: string | null | undefined
  name: string
  exact: string
  parts: string[]
  haystack: string
}

const foldedModels = new WeakMap<object, FoldedModel>()
const backendFolded = new Map<string, string>()

function foldBackend(provider: string): string {
  let folded = backendFolded.get(provider)
  if (folded === undefined) {
    folded = foldSearchText(backendLabel(provider))
    if (backendFolded.size >= 64) backendFolded.delete(backendFolded.keys().next().value!)
    backendFolded.set(provider, folded)
  }
  return folded
}

function foldedOf(model: Pick<ProviderModel, 'id' | 'display_name' | 'provider'>): FoldedModel {
  const cached = foldedModels.get(model)
  if (cached && cached.id === model.id && cached.displayName === model.display_name && cached.provider === model.provider) return cached
  const name = foldSearchText(model.display_name)
  const folded: FoldedModel = {
    id: model.id,
    displayName: model.display_name,
    provider: model.provider,
    name,
    exact: model.display_name.normalize('NFC').toLowerCase(),
    parts: name.split(/[\s\-/]+/),
    haystack: `${name} ${foldSearchText(model.id)} ${model.provider ? foldBackend(model.provider) : ''}`,
  }
  foldedModels.set(model, folded)
  return folded
}

/** Same matching and ranking as `searchModels` in `packages/koko-client/src/models.ts`, reusing the folded model text. */
export function searchModelsCached<T extends Pick<ProviderModel, 'id' | 'display_name' | 'provider'>>(
  catalog: readonly T[],
  query: string,
): T[] {
  const prepared = prepareSearchQuery(query)
  if (!prepared.folded) return [...catalog]
  const words = prepared.folded.split(/\s+/)
  const scored: { model: T; rank: number; index: number }[] = []
  catalog.forEach((model, index) => {
    const folded = foldedOf(model)
    if (!words.every((word) => folded.haystack.includes(word))) return
    const rank = folded.exact.startsWith(prepared.exact)
      ? 0
      : folded.name.startsWith(prepared.folded)
        ? 1
        : folded.parts.some((part) => part.startsWith(words[0]!))
          ? 2
          : 3
    scored.push({ model, rank, index })
  })
  return scored.sort((a, b) => a.rank - b.rank || a.index - b.index).map((entry) => entry.model)
}

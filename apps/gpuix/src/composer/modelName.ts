// How the composer names a model, shared with the transcript's settings line so both say the same thing about one id.
import { findModel } from '../../../../packages/koko-client/src/models.ts'
import type { ProviderInstance, ProviderModel } from '../../../../packages/koko-client/src/types.ts'
import type { ComposerData } from './store.ts'

const NO_MODELS: ProviderModel[] = []

/** The key `loadCatalog` stores an open thread's catalog under. */
export const threadCatalogKey = (threadId: string, provider: ProviderInstance) => `${threadId}:${provider.kind}:${provider.instance}`

/**
 * The models a thread's model picker lists: the thread's own catalog once it loaded, else its machine's agent list. The
 * two are read at different times, so after an agent update they can disagree on what an alias (`opus`) runs.
 */
export function threadModels(d: Pick<ComposerData, 'catalog' | 'providers' | 'remote'>, threadId: string | null | undefined, provider: ProviderInstance, machineId?: string): ProviderModel[] {
  if (threadId && d.catalog?.key === threadCatalogKey(threadId, provider)) return d.catalog.status.models ?? NO_MODELS
  const providers = machineId ? d.remote[machineId]?.providers : d.providers
  return providers?.find((status) => status.kind === provider.kind)?.models ?? NO_MODELS
}

/**
 * A model id the catalog has not listed yet (it loads a few seconds after
 * launch): `claude-fable-5-1` reads "Claude Fable 5.1", as the desktop's
 * fallback comment in `views/Composer.tsx` intends, and `grok-4.7[fast=true]` "Grok 4.7", `muse-spark-1.3` "Muse Spark 1.3"; other ids show as they are.
 */
export function uncataloguedName(model: string): string {
  const claude = model.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{6,})?$/)
  const grok = model.match(/^(grok|composer)-(\d+(?:\.\d+)?)(?:\[[^\]]*=[^\]]*\])?$/)
  if (grok) return `${grok[1]![0]!.toUpperCase()}${grok[1]!.slice(1)} ${grok[2]}`
  if (/^muse(-[a-z]+)+-\d+(\.\d+)?$/.test(model)) return model.split('-').map((word) => word[0]!.toUpperCase() + word.slice(1)).join(' ')
  if (!claude) return model
  return `Claude ${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`
}

/** A model's name in `models`, else its id made readable. A blank catalog name counts as no name. */
export const modelNameIn = (models: readonly ProviderModel[], model: string): string => findModel(models, model)?.display_name.trim() || uncataloguedName(model)

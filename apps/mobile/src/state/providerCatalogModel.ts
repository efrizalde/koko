// The shape of a machine's provider list as kept on the phone between launches (#650), pure so it
// can be tested without the runtime. The cached copy is for showing names, models and efforts
// while a machine is away; it is never proof the machine can run anything, so the binary path a
// terminal launch would use is left out of it.
import type { ProviderModel, ProviderStatus } from "../../../../packages/koko-client/src/types";

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

function cachedModel(value: unknown): ProviderModel | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const model = value as ProviderModel;
  if (typeof model.id !== "string" || !model.id) return undefined;
  return {
    ...model,
    display_name: typeof model.display_name === "string" && model.display_name ? model.display_name : model.id,
    ...(model.efforts !== undefined ? { efforts: strings(model.efforts) } : {}),
  };
}

function cachedProvider(value: unknown): ProviderStatus | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const provider = value as ProviderStatus;
  if (typeof provider.kind !== "string" || !provider.kind) return undefined;
  const { binary_path: _binaryPath, ...rest } = provider;
  return {
    ...rest,
    display_name:
      typeof provider.display_name === "string" && provider.display_name ? provider.display_name : provider.kind,
    available: provider.available === true,
    supported_permission_modes: strings(provider.supported_permission_modes) as ProviderStatus["supported_permission_modes"],
    supports_fork: provider.supports_fork === true,
    supports_model_switch: provider.supports_model_switch === true,
    ...(provider.supported_efforts !== undefined ? { supported_efforts: strings(provider.supported_efforts) } : {}),
    models: Array.isArray(provider.models)
      ? provider.models.flatMap((model) => cachedModel(model) ?? [])
      : [],
    instances: strings(provider.instances),
  };
}

/** A provider list read back from disk, normalized; `undefined` when nothing usable was saved. */
export function cachedProviders(items: unknown): ProviderStatus[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const providers = items.flatMap((item) => cachedProvider(item) ?? []);
  // A saved empty list is a real answer ("no agents"); a list whose every entry is unreadable is not.
  return providers.length || !items.length ? providers : undefined;
}

/** The copy of a fresh list that goes to disk: same catalog, no binary paths. */
export function providersForCache(providers: readonly ProviderStatus[]): ProviderStatus[] {
  return cachedProviders(providers) ?? [];
}

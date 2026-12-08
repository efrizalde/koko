// The daemon leaves an empty map out of a provider's settings (`skip_serializing_if`), so an Antigravity entry with
// an account and no key arrives without `env`. `ProviderSettings.env` is required in the types; this makes that true
// at the boundary where settings enter a client, so no reader needs `?.env?.`.
import type { Settings } from "./types.ts";

/** Give every provider entry its `env`. Mutates and returns `settings`: the object is the fresh result of a call. */
export function normalizeSettings<T extends Settings | null | undefined>(settings: T): T {
  const providers = settings?.providers;
  if (providers && typeof providers === "object") {
    for (const entry of Object.values(providers)) {
      if (entry && typeof entry === "object" && !entry.env) entry.env = {};
    }
  }
  return settings;
}

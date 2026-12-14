// Which models are known not to see images, and the user's override of that
// report (`ProviderSettings.model_image_input`). Unknown capability never
// blocks a send, so only a model the harness calls text-only — or one the
// user has already declared either way — needs a settings row.
import type { ProviderKind, ProviderSettings, ProviderStatus } from "./types.ts";

export interface ImageSupportRow {
  kind: ProviderKind;
  providerName: string;
  modelId: string;
  modelName: string;
  /** What the harness reports; `null` when it says nothing. */
  reported: boolean | null;
  /** The user's declaration, when they made one. */
  override: boolean | null;
  /** What sends obey: the override, else the report, else capable. */
  effective: boolean;
}

/** Rows for the settings list, in provider then model order. */
export function imageSupportRows(
  providers: readonly ProviderStatus[],
  settings: Partial<Record<ProviderKind, ProviderSettings>>,
): ImageSupportRow[] {
  const rows: ImageSupportRow[] = [];
  for (const provider of providers) {
    const overrides = settings[provider.kind]?.model_image_input ?? {};
    for (const model of provider.models ?? []) {
      const reported = model.image_input ?? null;
      const override = overrides[model.id] ?? (model.resolved_id ? overrides[model.resolved_id] : undefined) ?? null;
      if (reported !== false && override === null) continue;
      rows.push({
        kind: provider.kind,
        providerName: provider.display_name,
        modelId: model.id,
        modelName: model.display_name || model.id,
        reported,
        override,
        effective: override ?? reported ?? true,
      });
    }
  }
  return rows;
}

/**
 * The `model_image_input` map after declaring `value` for a model. Declaring
 * what the harness already reports clears the override instead of storing a
 * copy that would go stale when the harness changes its mind.
 */
export function withImageSupport(
  current: Record<string, boolean> | undefined,
  modelId: string,
  reported: boolean | null,
  value: boolean,
): Record<string, boolean> {
  const next = { ...(current ?? {}) };
  if (value === reported) delete next[modelId];
  else next[modelId] = value;
  return next;
}

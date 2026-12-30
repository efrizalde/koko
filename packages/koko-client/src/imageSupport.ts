// Which models are known not to accept an input modality (images, audio),
// and the user's override of that report (`ProviderSettings.model_image_input`
// / `model_audio_input`). Unknown capability never blocks a send, so only a
// model the harness calls incapable — or one the user has already declared
// either way — needs a settings row.
import type { ProviderKind, ProviderSettings, ProviderStatus } from "./types.ts";

export interface ModalitySupportRow {
  kind: ProviderKind;
  providerName: string;
  modelId: string;
  /** The id this model resolves to, when the catalog names one. A declaration may be stored under either spelling. */
  resolvedId: string | null;
  modelName: string;
  /** What the harness reports; `null` when it says nothing. */
  reported: boolean | null;
  /** The user's declaration, when they made one. */
  override: boolean | null;
  /** What sends obey: the override, else the report, else capable. */
  effective: boolean;
}

export type ImageSupportRow = ModalitySupportRow;
export type AudioSupportRow = ModalitySupportRow;

type Modality = "image" | "audio";

function supportRows(
  modality: Modality,
  providers: readonly ProviderStatus[],
  settings: Partial<Record<ProviderKind, ProviderSettings>>,
): ModalitySupportRow[] {
  const rows: ModalitySupportRow[] = [];
  for (const provider of providers) {
    const overrides =
      (modality === "image" ? settings[provider.kind]?.model_image_input : settings[provider.kind]?.model_audio_input) ?? {};
    for (const model of provider.models ?? []) {
      const reported = (modality === "image" ? model.image_input : model.audio_input) ?? null;
      const override = overrides[model.id] ?? (model.resolved_id ? overrides[model.resolved_id] : undefined) ?? null;
      if (reported !== false && override === null) continue;
      rows.push({
        kind: provider.kind,
        providerName: provider.display_name,
        modelId: model.id,
        resolvedId: model.resolved_id ?? null,
        modelName: model.display_name || model.id,
        reported,
        override,
        effective: override ?? reported ?? true,
      });
    }
  }
  return rows;
}

/** Rows for the image settings list, in provider then model order. */
export function imageSupportRows(
  providers: readonly ProviderStatus[],
  settings: Partial<Record<ProviderKind, ProviderSettings>>,
): ImageSupportRow[] {
  return supportRows("image", providers, settings);
}

/** Rows for the audio settings list, in provider then model order. */
export function audioSupportRows(
  providers: readonly ProviderStatus[],
  settings: Partial<Record<ProviderKind, ProviderSettings>>,
): AudioSupportRow[] {
  return supportRows("audio", providers, settings);
}

/**
 * The override map after declaring `value` for a model. Declaring what the
 * harness already reports clears the override instead of storing a copy
 * that would go stale when the harness changes its mind. Both spellings of
 * the model move together: rows and the daemon read a declaration stored
 * under the resolved id too, so clearing only the catalog id left that
 * declaration in force, and storing only the catalog id hid the new one
 * from a thread that selected the resolved id.
 */
export function withModalitySupport(
  current: Record<string, boolean> | undefined,
  modelId: string,
  reported: boolean | null,
  value: boolean,
  resolvedId?: string | null,
): Record<string, boolean> {
  const next = { ...(current ?? {}) };
  const ids = resolvedId && resolvedId !== modelId ? [modelId, resolvedId] : [modelId];
  for (const id of ids) {
    if (value === reported) delete next[id];
    else next[id] = value;
  }
  return next;
}

export const withImageSupport = withModalitySupport;
export const withAudioSupport = withModalitySupport;

// One material decision for every translucent surface (chrome bars, the
// sidebar, menus), so the system accessibility settings are honored the same
// way everywhere instead of per surface.

export type MaterialSettings = {
  /** iOS Reduce Transparency. */
  reduceTransparency: boolean;
  /** iOS Increase Contrast (darker system colors) or Android high-contrast text. */
  increaseContrast: boolean;
};

export type Material = {
  /** Draw an opaque fill: no blur, no translucent tint, no dissolving ramp. */
  solid: boolean;
  /** Draw a high-contrast edge where the surface meets the content under it. */
  edge: boolean;
};

/**
 * Either setting is an explicit request for a solid surface, so either one
 * forces `solid` with a defined `edge`. With neither set, surfaces keep their
 * blur and tint materials exactly as before.
 */
export function resolveMaterial(settings: MaterialSettings): Material {
  const solid = settings.reduceTransparency || settings.increaseContrast;
  return { solid, edge: solid };
}

export const MATERIAL_MODES = ["adaptive", "native", "frosted", "solid"] as const;
export type MaterialMode = typeof MATERIAL_MODES[number];

export function parseMaterialMode(raw: string | null): MaterialMode {
  return raw === "native" || raw === "solid" || raw === "frosted" ? raw : "adaptive";
}

export function surfaceMaterial(settings: MaterialSettings, mode: MaterialMode) {
  const system = resolveMaterial(settings);
  const solid = system.solid || mode === "solid";
  return { solid, edge: system.edge, blur: !solid && (mode === "adaptive" || mode === "native"), mode };
}

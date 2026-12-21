const localRoutes = new Set([
  "index", "menu", "settings", "app-updates", "machines", "machine/[id]",
  "machine-rename", "network-check", "connect", "pair", "scan-pairing",
  "dev-kit", "dev-sheet", "+not-found",
]);

const phoneSettings = new Set(["appearance", "bottombar", "computers", "updates", "replies"]);

// Keep new machine-backed screens gated by default, including direct links.
export function requiresConnection(name: string, params?: object) {
  if (name === "settings-detail") {
    const category = params && "category" in params ? params.category : undefined;
    return typeof category !== "string" || !phoneSettings.has(category);
  }
  return !localRoutes.has(name);
}

export function blocksNavigation(
  action: string,
  destination: { index: number; routes: readonly { name: string; params?: object }[] },
  answering: () => boolean,
): boolean {
  if (!["PUSH", "NAVIGATE", "REPLACE", "RESET", "POP_TO"].includes(action)) return false;
  const next = destination.routes[destination.index];
  return !!next && requiresConnection(next.name, next.params) && !answering();
}

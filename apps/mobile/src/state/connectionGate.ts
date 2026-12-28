const localRoutes = new Set([
  "index", "menu", "settings", "app-updates", "machines", "machine/[id]", "remote-control",
  "connect", "pair", "scan-pairing",
  "dev-kit", "dev-sheet", "+not-found",
]);

const phoneSettings = new Set(["appearance", "bottombar", "computers", "updates", "replies"]);

// A cached machine, a stale socket during unpairing, and reconnect grace
// are all insufficient to enter a new machine-backed screen.
export function hasMachineAccess(ready: boolean, activeId: string | null, live: boolean) {
  return ready && !!activeId && live;
}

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
  const next = destination.routes[destination.index];
  if (action === "SET_PARAMS" || action === "REPLACE_PARAMS") {
    return next?.name === "settings-detail" && requiresConnection(next.name, next.params) && !answering();
  }
  if (!["PUSH", "NAVIGATE", "REPLACE", "RESET", "POP_TO"].includes(action)) return false;
  return !!next && requiresConnection(next.name, next.params) && !answering();
}

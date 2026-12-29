// Pure helpers for the Projects screens: short paths and the reader's order.

/** The daemon host's home folder, read off its data dir (`/Users/me/.koko` → `/Users/me`). */
export function homeOf(dataDir: string | null | undefined): string | null {
  if (!dataDir) return null;
  const match = /^(.*)[/\\]\.(?:koko|koko)[/\\]?$/.exec(dataDir);
  return match?.[1] || null;
}

/** `/Users/me/projects/ade` → `~/projects/ade` on the host whose home is `/Users/me`. */
export function shortPath(path: string, home: string | null): string {
  if (!home) return path;
  if (path === home) return "~";
  // A Windows host reports backslash paths (`C:\Users\me\projects\ade`),
  // and homeOf already reads its data dir that way, so the separator after
  // home may be either slash. The rest of the path keeps its own spelling.
  const separator = path[home.length];
  return path.startsWith(home) && (separator === "/" || separator === "\\")
    ? `~${path.slice(home.length)}`
    : path;
}

/** “Remove “koko” from Koko?” — the confirmation names the project. */
export const removeProjectTitle = (name: string) => `Remove “${name}” from Koko?`;
export const REMOVE_PROJECT_BODY = "The project disappears from Koko. Files on your computer are kept.";

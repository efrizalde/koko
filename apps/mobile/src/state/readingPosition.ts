// Reading positions (#397) on this device: one small JSON file per
// account/machine scope, so switching accounts never leaks a place saved
// under another. Only row keys and seqs are stored, never message text.
// Losing the file is harmless: threads simply land at the tail as before.
import { Directory, File, Paths } from "expo-file-system";
import { AppState, Platform } from "react-native";
import {
  boundPositions,
  parsePositions,
  type ReadingPosition,
} from "./readingPositionModel";

const fileFor = (scope: string) =>
  new File(
    Paths.document,
    `koko-reading-${scope.replace(/[^A-Za-z0-9-]/g, "")}.json`,
  );

/** Positions loaded per scope this session; the file is read once. */
const cache = new Map<string, Record<string, ReadingPosition>>();
const dirty = new Set<string>();
let pending: ReturnType<typeof setTimeout> | undefined;

function load(scope: string): Record<string, ReadingPosition> {
  const hit = cache.get(scope);
  if (hit) return hit;
  let positions: Record<string, ReadingPosition> = {};
  if (Platform.OS !== "web") {
    try {
      const file = fileFor(scope);
      if (file.exists) positions = parsePositions(JSON.parse(file.textSync()));
    } catch {
      positions = {};
    }
  }
  cache.set(scope, positions);
  return positions;
}

export function readReadingPosition(
  scope: string,
  threadId: string,
): ReadingPosition | null {
  if (!scope || !threadId) return null;
  return load(scope)[threadId] ?? null;
}

/** Remember (or, with null, forget) a thread's place; writes are debounced. */
export function rememberReadingPosition(
  scope: string,
  threadId: string,
  position: ReadingPosition | null,
) {
  if (!scope || !threadId) return;
  const positions = load(scope);
  if (position) positions[threadId] = position;
  else if (!(threadId in positions)) return;
  else delete positions[threadId];
  cache.set(scope, boundPositions(positions));
  dirty.add(scope);
  clearTimeout(pending);
  pending = setTimeout(flushReadingPositions, 400);
}

/** Write every pending scope now: leaving a thread, backgrounding, unmount. */
export function flushReadingPositions() {
  clearTimeout(pending);
  pending = undefined;
  if (Platform.OS === "web") {
    dirty.clear();
    return;
  }
  for (const scope of dirty) {
    try {
      const file = fileFor(scope);
      if (!file.exists) file.create();
      file.writeSync(JSON.stringify(cache.get(scope) ?? {}));
    } catch {
      // A convenience; the next change tries again.
    }
  }
  dirty.clear();
}

// Positions are flushed when the app backgrounds, not only on navigation.
AppState.addEventListener("change", (next) => {
  if (next === "background" || next === "inactive") flushReadingPositions();
});

/** Forget one scope's positions (its machine/account left this phone). */
export function clearReadingPositions(scope: string) {
  cache.delete(scope);
  dirty.delete(scope);
  if (Platform.OS === "web" || !scope) return;
  try {
    const file = fileFor(scope);
    if (file.exists) file.delete();
  } catch {
    // Best-effort cleanup on machine removal.
  }
}

/** Forget every scope's positions on this device (cache wipe). */
export function clearAllReadingPositions() {
  cache.clear();
  dirty.clear();
  clearTimeout(pending);
  pending = undefined;
  if (Platform.OS === "web") return;
  try {
    for (const entry of new Directory(Paths.document).list()) {
      if (
        entry instanceof File &&
        entry.name.startsWith("koko-reading-") &&
        entry.name.endsWith(".json")
      ) {
        entry.delete();
      }
    }
  } catch {
    // Best-effort cleanup on cache wipe.
  }
}

/** Move a scope's positions when its machine answers with its real id. */
export function renameReadingScope(oldScope: string, newScope: string) {
  if (!oldScope || !newScope || oldScope === newScope) return;
  const positions = load(oldScope);
  if (Object.keys(positions).length) {
    cache.set(newScope, boundPositions({ ...load(newScope), ...positions }));
    dirty.add(newScope);
    flushReadingPositions();
  }
  clearReadingPositions(oldScope);
}

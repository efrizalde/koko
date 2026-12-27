// One in-flight Keep here per thread and move operation, held outside the banner so a
// double press, or switching away and back while the abandon is asking the target,
// cannot start a second call that would toast a second, contradictory result.
const inFlight = new Set<string>();
const listeners = new Set<() => void>();

export function moveKeepKey(threadId: string, operationId: string | null | undefined): string {
  return JSON.stringify([threadId, operationId ?? null]);
}

export function beginMoveKeep(key: string): boolean {
  if (inFlight.has(key)) return false;
  inFlight.add(key);
  emit();
  return true;
}

export function endMoveKeep(key: string): void {
  if (inFlight.delete(key)) emit();
}

export function moveKeepBusy(key: string | null): boolean {
  return key !== null && inFlight.has(key);
}

export function subscribeMoveKeep(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit(): void {
  for (const listener of listeners) listener();
}

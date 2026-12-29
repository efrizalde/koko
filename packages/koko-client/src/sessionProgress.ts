import { providerDisplayName, type ThreadsSessionProgress } from "./types.ts";

/** Display name for a provider startup notice: the ACP agent's own name when set, otherwise the shared harness name. */
export function sessionProgressProviderName(
  progress: Pick<ThreadsSessionProgress, "provider" | "provider_name">,
): string {
  return progress.provider_name?.trim() || providerDisplayName(progress.provider);
}

/** Shared startup label shown beside the provider mark while a provider process starts or wakes. */
export function sessionProgressLabel(
  progress: Pick<ThreadsSessionProgress, "provider" | "provider_name" | "phase">,
): string {
  const name = sessionProgressProviderName(progress);
  return progress.phase === "waking" ? `Waking up ${name}` : `Starting ${name}`;
}

export function isThreadsSessionProgress(value: unknown): value is ThreadsSessionProgress {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.thread_id === "string" &&
    typeof item.turn_id === "string" &&
    typeof item.provider === "string" &&
    (item.phase === "starting" || item.phase === "waking") &&
    (item.provider_name === undefined || item.provider_name === null || typeof item.provider_name === "string") &&
    (item.finished === undefined || typeof item.finished === "boolean")
  );
}

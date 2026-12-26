import type { HeartbeatAction, Pal } from "./types.ts"

export const heartbeatConsent = "Uses Claude Code Haiku on this computer. Sends up to three recent chat prompts, a saved idea and short excerpts from the Pal’s personality and HEARTBEAT.md."
export const heartbeatBudget = "All Pals share a 100,000-token monthly target. Checks pause after about 3,225 tokens per day. A call can exceed the estimate."
export function heartbeatConfig(pal: Pal): Extract<HeartbeatAction, { action: "configure" }> {
  const h = pal.heartbeat
  return { action: "configure", enabled: h?.enabled ?? false, interval_minutes: h?.interval_minutes ?? 60, quiet_start: h?.quiet_start ?? 0, quiet_end: h?.quiet_end ?? 8 }
}
export function heartbeatCard(pal: Pal | undefined, threadId: string) {
  const h = pal?.heartbeat
  return pal?.status === "active" && pal.canonical_thread_id === threadId && h?.enabled && h.message?.thread_id === threadId ? h.message : undefined
}
export const heartbeatHour = (n: number) => String(n).padStart(2, "0") + ":00"
export const heartbeatPresets = [{ minutes: 240, name: "Quiet" }, { minutes: 60, name: "Balanced" }, { minutes: 30, name: "Curious" }]

/** An explicit follow-up uses the normal chat and its existing permissions. */
export function exploreHeartbeat(text: string) {
  return 'Explore this idea and suggest a next step. Ask before taking any action.\n\n' + text
}

export function lessOften(pal: Pal) {
  const config = heartbeatConfig(pal)
  return { ...config, interval_minutes: Math.min(1440, config.interval_minutes * 2) }
}

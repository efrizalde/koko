// The ACP idle-progress watchdog setting, shared by the desktop and mobile
// settings screens. The daemon resolves the choice against each ACP agent's own
// default bound when a turn is sent; a change applies to new turns only.
import type { AcpIdleLimit } from "./types.ts";

/** The choices of "Stop silent ACP agents", in menu order. */
export const ACP_IDLE_LIMIT_CHOICES: readonly { value: AcpIdleLimit; label: string }[] = [
  { value: "provider_default", label: "Agent default" },
  { value: "five_minutes", label: "5 minutes" },
  { value: "ten_minutes", label: "10 minutes" },
  { value: "fifteen_minutes", label: "15 minutes" },
  { value: "twenty_minutes", label: "20 minutes" },
  { value: "thirty_minutes", label: "30 minutes" },
  { value: "sixty_minutes", label: "60 minutes" },
  { value: "two_hours", label: "2 hours" },
  { value: "off", label: "Off" },
];

/** The setting's value, with the daemon's default when a settings document leaves it out. */
export const acpIdleLimit = (settings: { acp_idle_limit?: AcpIdleLimit | null } | null | undefined): AcpIdleLimit =>
  settings?.acp_idle_limit ?? "provider_default";

/** The row's description; choosing Off states the hang risk it accepts. */
export const acpIdleLimitHint = (value: AcpIdleLimit): string =>
  value === "off"
    ? "Off: an ACP agent that stops responding can hold its turn, and the messages queued behind it, until you stop it yourself."
    : "An ACP agent that makes no progress for this long has its turn failed as stopped responding, so queued messages can run. Waiting on you or on a running tool never counts. Applies to new turns.";

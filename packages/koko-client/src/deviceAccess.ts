// Paired-device access, derived once for every surface: the status line, the
// exposure switch and the device rows must never disagree about whether this
// connection may make changes. The daemon's policy is the source: listing
// devices needs `access_read`, changing anything (exposure, revoke, restore,
// delete) needs `access_write`. A host setting such as the Tailscale switch
// being on never widens that: `writes` is the policy answer alone, and every
// surface gates its controls on this one value.
import type { Scope } from "./types.ts";

export interface DeviceAccess {
  /** May list paired devices (including revoked ones). */
  read: boolean;
  /** May change paired-device access: exposure switch, revoke, restore, delete. */
  writes: boolean;
}

export function deviceAccess(scopes: readonly Scope[] | null | undefined): DeviceAccess {
  const writes = !!scopes?.includes("access_write");
  return { read: writes || !!scopes?.includes("access_read"), writes };
}

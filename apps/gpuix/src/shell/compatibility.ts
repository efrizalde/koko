import { PROTOCOL_VERSION, type DaemonActivity, type DaemonInfo } from '../../../../packages/koko-client/src/types.ts'
import bundled from './daemon-compatibility.json'

// The feed describes the target before installation. On relaunch the desktop
// independently checks its bundled policy against the live daemon. Older
// desktops still use verified_versions, but it isn't a protocol boundary.
export function canReuseDaemon(version: string, daemon: Pick<DaemonInfo, 'protocol_version'>, evidence: unknown = bundled) {
  if (daemon.protocol_version !== PROTOCOL_VERSION || !evidence || typeof evidence !== 'object') return false
  const policy = evidence as Record<string, unknown>
  return policy.version === version && policy.protocol_version === PROTOCOL_VERSION && policy.requires_coordinated_restart === false
}

export function safeToRestart(activity: DaemonActivity | null) {
  return !!activity && activity.running_threads === 0 && activity.queued_messages === 0 &&
    activity.live_sessions === activity.idle_sessions && activity.terminals === 0 && !activity.sign_ins
}

// Sample again after every quiet interval. Shutdown still needs an atomic drain.
export async function waitForIdle(read: () => Promise<DaemonActivity | null>, sleep: (ms: number) => Promise<void>, now = Date.now) {
  let since: number | undefined
  for (;;) {
    if (safeToRestart(await read())) {
      since ??= now()
      if (now() - since >= 30_000) return
    } else since = undefined
    await sleep(5000)
  }
}

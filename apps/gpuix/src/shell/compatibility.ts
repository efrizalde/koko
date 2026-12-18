import { PROTOCOL_VERSION, type DaemonActivity, type DaemonInfo } from '../../../../packages/koko-client/src/types.ts'
import bundled from './daemon-compatibility.json'
import { compareVersions } from './platform.ts'

// A minimum alone would implicitly trust skipped versions and prereleases.
export function verifiedDaemon(version: string, daemon: Pick<DaemonInfo, 'version' | 'protocol_version'>, evidence: unknown = bundled) {
  if (daemon.protocol_version !== PROTOCOL_VERSION || !evidence || typeof evidence !== 'object') return false
  const proof = evidence as Record<string, unknown>
  const versions = proof.verified_versions
  if (proof.version !== version || proof.protocol_version !== PROTOCOL_VERSION || proof.requires_coordinated_restart !== false ||
      !Array.isArray(versions) || !versions.length || proof.min_daemon_version !== versions.at(-1)) return false
  try {
    return versions.includes(daemon.version) && versions.every((v, i) => typeof v === 'string' && compareVersions(i ? versions[i - 1] : version, v) > 0)
  } catch { return false }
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

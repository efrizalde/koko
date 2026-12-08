// The machines that stay on (#297): "Keep this machine reachable" is on and its login item starts the daemon, so a schedule kept
// there runs while the other computers sleep. Read from each reachable machine's `network.status` only while the editor asks,
// and remembered for a few minutes.
import { useEffect, useState } from 'react'
import { getClient } from '../state.ts'
import { machineHub, useMachines } from '../machines/index.ts'
import { NETWORK_FEATURES } from '../../../../packages/koko-client/src/types.ts'

const FRESH_MS = 5 * 60_000
const known = new Map<string, { on: boolean; at: number }>()

async function staysOn(machineId: string, local: boolean): Promise<boolean> {
  const seen = known.get(machineId)
  if (seen && Date.now() - seen.at < FRESH_MS) return seen.on
  try {
    const client = local ? getClient() : machineHub().clientFor(machineId)
    const status = await client?.call('network.status', {})
    const reachable = status?.keep_reachable
    const on = !!reachable?.enabled && (reachable.registered || reachable.running || !!reachable.external)
    known.set(machineId, { on, at: Date.now() })
    return on
  } catch {
    return false
  }
}

/** The ids of the machines that stay on and keep their own schedules, this computer included; empty until asked. */
export function useAlwaysOn(ask: boolean): string[] {
  const machines = useMachines()
  const [ids, setIds] = useState<string[]>([])
  const candidates = machines.filter((m) => m.member && !m.offline).map((m) => m.machineId).sort().join()
  useEffect(() => {
    if (!ask) return
    let live = true
    const hub = machineHub()
    const rows = machines.filter((m) => m.member && !m.offline && (m.isLocal || hub.set.connection(m.machineId)?.info?.features?.includes(NETWORK_FEATURES.schedulesHome)))
    void Promise.all(rows.map(async (m) => ((await staysOn(m.machineId, m.isLocal)) ? m.machineId : null))).then((found) => {
      if (live) setIds(found.filter((id): id is string => !!id))
    })
    return () => { live = false }
  }, [ask, candidates])
  return ask ? ids : []
}

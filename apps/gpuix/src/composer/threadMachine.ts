// Which machine's agents and accounts an open thread's composer reads.
//
// The open transcript's copy of a thread comes from the daemon that owns it
// and carries no machine id; only the merged thread list stamps `machineId`
// on another machine's threads. A composer fed the open copy would therefore
// read the local machine's agent and account lists for a remote thread, and
// send its target and catalog calls there too. Scoping fills the owner in
// before the composer renders, so every machine-keyed read in the thread
// composer names the machine that actually runs the thread.
import type { MachineId } from '../../../../packages/koko-client/src/types.ts'
import type { StateThread } from '../machines/merged.ts'

/** The thread with its owning machine filled in when it does not name one; the same object otherwise. */
export function withOwnerMachine(thread: StateThread, owner: MachineId | undefined): StateThread {
  if (!owner || thread.machineId) return thread
  return { ...thread, machineId: owner }
}

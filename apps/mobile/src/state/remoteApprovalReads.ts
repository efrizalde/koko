// Which read of another machine's waiting approvals may land (#434).
//
// A machine's approvals are re-read when its waiting threads change, and
// forced again on every request event from it. Those reads overlap: one
// started before a new question can answer after the read started for it,
// and the waiting-thread key alone cannot tell them apart, because a forced
// re-read carries the same key as the read it races. Landing the older list
// last would drop the new question from Home and the badges, or bring back
// one that was withdrawn. A read can also land after its machine went away
// or became the computer the phone is at, putting approvals nobody can
// answer back on the list.
//
// So each read gets a sequence number for its machine, and only the newest
// read begun for a machine that is still followed may commit. Forgetting a
// machine, clearing every machine, or learning that nothing waits there
// retires any read still in flight for it.
//
// This module is pure: the caller owns the socket, the generation check and
// the approvals themselves, and asks here whether a read should start and
// whether its answer may land.

export interface RemoteApprovalReads {
  /**
   * Begin a read for `machineId` and the waiting threads in `key`. Returns
   * the read's sequence number, or undefined when no read is needed: the
   * committed list already covers this key, or a read for it is in flight.
   * A forced read always begins and supersedes any read in flight.
   */
  begin(machineId: string, key: string, force?: boolean): number | undefined;
  /**
   * The read answered. True only when it is still the newest read for a
   * machine that is still followed; then its list becomes the committed one
   * for `key`. A stale answer changes nothing.
   */
  commit(machineId: string, read: number, key: string): boolean;
  /** The read failed. A newer read in flight stays the one that may land. */
  fail(machineId: string, read: number): void;
  /**
   * Nothing waits on this machine: commit the empty list and retire any read
   * in flight. Returns false when the empty key is already committed, so a
   * forced read that landed approvals under it is not cleared by the next sync.
   */
  noteEmpty(machineId: string): boolean;
  /** The machine left or became the primary: no read in flight may land for it. */
  forget(machineId: string): void;
  /** Forget every machine that is not in `live`. */
  retain(live: ReadonlySet<string>): void;
  /** Forget every machine (a new connection replaces the old one). */
  clear(): void;
}

interface MachineReads {
  /** The waiting-thread key of the committed list, once one landed. */
  committedKey: string | undefined;
  /** The newest read begun, and the key it is for. */
  latest: { read: number; key: string } | undefined;
}

export function createRemoteApprovalReads(): RemoteApprovalReads {
  const machines = new Map<string, MachineReads>();
  let sequence = 0;
  const entry = (machineId: string): MachineReads => {
    let found = machines.get(machineId);
    if (!found) {
      found = { committedKey: undefined, latest: undefined };
      machines.set(machineId, found);
    }
    return found;
  };
  return {
    begin(machineId, key, force = false) {
      const state = entry(machineId);
      if (!force && (state.committedKey === key || state.latest?.key === key)) return undefined;
      const read = ++sequence;
      state.latest = { read, key };
      return read;
    },
    commit(machineId, read, key) {
      const state = machines.get(machineId);
      if (!state || state.latest?.read !== read) return false;
      state.latest = undefined;
      state.committedKey = key;
      return true;
    },
    fail(machineId, read) {
      const state = machines.get(machineId);
      if (state?.latest?.read === read) state.latest = undefined;
    },
    noteEmpty(machineId) {
      const state = entry(machineId);
      if (state.committedKey === "") return false;
      state.latest = undefined;
      state.committedKey = "";
      return true;
    },
    forget(machineId) {
      machines.delete(machineId);
    },
    retain(live) {
      for (const machineId of [...machines.keys()]) if (!live.has(machineId)) machines.delete(machineId);
    },
    clear() {
      machines.clear();
    },
  };
}

// What a client knows about the outbox of the machine it queues through (#534). A failed read of the waiting items is
// remembered, never taken as an empty outbox, and a read still on its way is waited for: the next queued send reads
// again first, and if that read fails too, nothing is queued and the send's draft goes back to its composer. Queueing
// blind could repeat a chat that is already waiting but not shown.

export const OUTBOX_UNREAD_MESSAGE = "Koko couldn’t read the sends already waiting on this computer, so this one wasn’t queued. Try again in a moment.";

export interface OutboxReads<C extends object> {
  /** Run `run` (the outbox listing and what the client does with it) for `client`, remembering how it went. */
  read(client: C, run: () => Promise<void>): Promise<void>;
  /** Whether the latest read for `client` failed. */
  unread(client: C): boolean;
  /**
   * Before queueing through `client`: wait for a read on its way, and read again if the last one failed. Throws
   * `OUTBOX_UNREAD_MESSAGE` if the outbox still cannot be read.
   */
  beforeQueue(client: C): Promise<void>;
}

export function createOutboxReads<C extends object>(): OutboxReads<C> {
  const failed = new WeakMap<C, () => Promise<void>>();
  const reading = new WeakMap<C, Promise<void>>();
  // Reads can overlap (a machine returning starts another while the first is
  // still out), and only the latest started one says how the outbox reads
  // now: a slow older read landing after it must not clear a newer failure
  // and let a send queue blind, nor revive one a newer read already healed.
  const latest = new WeakMap<C, number>();
  const read = (client: C, run: () => Promise<void>): Promise<void> => {
    const generation = (latest.get(client) ?? 0) + 1;
    latest.set(client, generation);
    const attempt = run().then(
      () => {
        if (latest.get(client) === generation) failed.delete(client);
      },
      (error: unknown) => {
        if (latest.get(client) === generation) failed.set(client, () => read(client, run));
        throw error;
      },
    );
    reading.set(client, attempt);
    const settle = () => {
      if (reading.get(client) === attempt) reading.delete(client);
    };
    attempt.then(settle, settle);
    return attempt;
  };
  return {
    read,
    unread: (client) => failed.has(client),
    async beforeQueue(client) {
      const inFlight = reading.get(client);
      if (inFlight) await inFlight.catch(() => {});
      const again = failed.get(client);
      if (!again) return;
      try {
        await again();
      } catch {
        throw new Error(OUTBOX_UNREAD_MESSAGE);
      }
    },
  };
}

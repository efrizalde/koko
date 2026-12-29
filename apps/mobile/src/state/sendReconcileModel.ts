// Sends whose connection dropped mid-flight (the app was backgrounded or
// suspended, the socket died, the receipt never came back). The message may
// or may not have landed, so it is resent with the same message id when the
// link returns: the daemon answers a replay of an id it already took
// instead of starting a second turn, so reconciliation never duplicates.
// Until then the bubble stays visibly sending; a refusal from the daemon
// settles it as failed. Kept free of native modules so the rules are
// testable in Node.

export interface ReconcilingSend<Message> {
  threadId: string;
  /** The pending bubble's id, resent as `message_id` so a replay dedupes. */
  id: string;
  message: Message;
}

/** What one resend attempt settled as. `waiting` keeps the send for the next trigger. */
export type ReconcileOutcome = "delivered" | "waiting" | "failed";

export class SendReconciler<Message> {
  private sends = new Map<string, ReconcilingSend<Message>>();
  private flushing: Promise<void> | null = null;

  /** Remember a send whose connection dropped. One entry per message id. */
  add(send: ReconcilingSend<Message>): void {
    this.sends.set(send.id, send);
  }

  /** Forget a send that settled another way (its real block arrived). */
  remove(id: string): void {
    this.sends.delete(id);
  }

  get size(): number {
    return this.sends.size;
  }

  /**
   * Resend each waiting send once through `attempt`. Delivered and failed
   * sends settle and leave; a send still waiting for its link stays for the
   * next reconnect or foreground return. Overlapping flushes share one
   * pass, so a reconnect and a foreground return together never resend the
   * same message twice at once. A send dropped while the pass runs joins
   * it, so it does not wait for a later trigger that may not come.
   */
  flush(attempt: (send: ReconcilingSend<Message>) => Promise<ReconcileOutcome>): Promise<void> {
    this.flushing ??= (async () => {
      const attempted = new Set<ReconcilingSend<Message>>();
      for (;;) {
        const batch = [...this.sends.values()].filter((send) => !attempted.has(send));
        if (!batch.length) break;
        for (const send of batch) {
          attempted.add(send);
          if (this.sends.get(send.id) !== send) continue;
          const outcome = await attempt(send).catch((): ReconcileOutcome => "waiting");
          if (outcome !== "waiting" && this.sends.get(send.id) === send) this.sends.delete(send.id);
        }
      }
    })().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }
}

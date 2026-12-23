// Sending a follow-up is confirmed when the computer takes it. Reading the
// conversation again only reconciles the view, so its failure is not a
// failed send and must never re-arm the control for a duplicate.
export interface FollowUpDeps {
  status: string | undefined;
  queue: () => Promise<unknown>;
  send: () => Promise<unknown>;
  reread: () => Promise<unknown>;
}

export async function sendFollowUpWith(deps: FollowUpDeps): Promise<void> {
  if (deps.status === "running" || deps.status === "awaiting-approval") {
    await deps.queue();
  } else {
    await deps.send();
  }
  // Taken. A failed re-read leaves the sent state standing; the next
  // events or refresh reconcile the view.
  await deps.reread().catch(() => {});
}

// An Undo tap is a write like any other: when it fails, the person who
// tapped it hears so, with a way to try again. Swallowing the failure
// leaves the thread pinned, snoozed, or settled while they believe the
// Undo worked. `onFailure` receives the error and a retry that runs the
// same write again (and reports again if that fails too).
export function runUndo(
  run: () => Promise<unknown>,
  onFailure: (error: unknown, retry: () => void) => void,
): void {
  const attempt = () => {
    void run().catch((error) => onFailure(error, attempt));
  };
  attempt();
}

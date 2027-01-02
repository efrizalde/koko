// A permission or interaction mode change from the composer footer. A
// failure is reported with a retry, and the retry is the same attempt
// again: if it fails too, that failure is reported the same way instead
// of vanishing, so the picker never reads as changed when it was not.
export function runModeChange(
  change: () => Promise<void>,
  report: (error: unknown, retry: () => void) => void,
): void {
  const attempt = () => {
    void change().catch((error) => report(error, attempt))
  }
  attempt()
}

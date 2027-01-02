// The live view's emergency stop. A failed interrupt must say so: the
// agent is still driving the computer, and the label flipping back to
// Stop is the only other sign. The report carries a retry, and a retry
// that fails reports again the same way instead of vanishing.
export function runLiveStop(
  interrupt: () => Promise<void>,
  setStopping: (stopping: boolean) => void,
  report: (error: unknown, retry: () => void) => void,
): void {
  const attempt = () => {
    setStopping(true)
    void interrupt().catch((error) => {
      setStopping(false)
      report(error, attempt)
    })
  }
  attempt()
}

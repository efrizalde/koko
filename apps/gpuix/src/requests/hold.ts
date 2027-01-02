// The question card's "Wait for me" pill. A failed hold must say so: the
// countdown keeps running, so a silent failure can let the default answer
// go out while the reader thinks the question is waiting for them. The
// report carries a retry, and a retry that fails reports again the same
// way instead of vanishing.
export function runQuestionHold(
  hold: () => Promise<void>,
  report: (error: unknown, retry: () => void) => void,
): void {
  const attempt = () => {
    void hold().catch((error) => report(error, attempt))
  }
  attempt()
}

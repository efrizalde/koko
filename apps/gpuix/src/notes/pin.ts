// The note title bar's Pin and Unpin. A failed pin must say so: the icon
// staying as it was is the only other sign, and the same pin from the
// note menu already reports. The report carries a retry, and a retry
// that fails reports again the same way instead of vanishing.
export function runNotePin(
  pin: () => Promise<void>,
  report: (error: unknown, retry: () => void) => void,
): void {
  const attempt = () => {
    void pin().catch((error) => report(error, attempt))
  }
  attempt()
}

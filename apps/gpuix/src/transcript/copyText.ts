// Copying text to the clipboard, with the outcome kept. A write can fail
// (no clipboard tool on Linux, a busy clipboard, a timeout), and the caller
// must not say "Copied" when it did. `report` surfaces the failure once;
// the boolean says whether a success label may show. Pure: the store wires
// the real clipboard write and the problem toast in.

export async function attemptCopy(
  write: (text: string) => Promise<void>,
  text: string,
  report: (error: unknown) => void,
): Promise<boolean> {
  try {
    await write(text)
    return true
  } catch (error) {
    report(error)
    return false
  }
}

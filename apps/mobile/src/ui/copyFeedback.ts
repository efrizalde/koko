/**
 * Copy, then say so. A failed write says that instead, with a retry that
 * runs the same copy again, so a tap never looks like it worked when the
 * clipboard kept the old contents.
 */
export async function copyWithFeedback(
  write: () => Promise<unknown>,
  notify: (message: string) => void,
  fail: (error: unknown, retry: () => void) => void,
): Promise<void> {
  try {
    await write();
    notify("Copied");
  } catch (error) {
    fail(error, () => void copyWithFeedback(write, notify, fail));
  }
}

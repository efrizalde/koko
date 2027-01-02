/**
 * Open a link tapped inside a live visual. A failed open says so, with a
 * retry that tries the same link again, instead of leaving the tap silent
 * while the page stays put.
 */
export async function openVisualLink(
  url: string,
  open: (url: string) => Promise<unknown>,
  fail: (error: unknown, retry: () => void) => void,
): Promise<void> {
  try {
    await open(url);
  } catch (error) {
    fail(error, () => void openVisualLink(url, open, fail));
  }
}

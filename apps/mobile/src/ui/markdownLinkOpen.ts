/**
 * Open an external link tapped in markdown prose. Only web and mail links
 * leave the app. A failed open says so, with a retry that tries the same
 * link again, instead of leaving the tap silent.
 */
export async function openMarkdownLink(
  url: string,
  open: (url: string) => Promise<unknown>,
  fail: (error: unknown, retry: () => void) => void,
): Promise<void> {
  if (!/^(https?:|mailto:)/i.test(url)) return;
  try {
    await open(url);
  } catch (error) {
    fail(error, () => void openMarkdownLink(url, open, fail));
  }
}

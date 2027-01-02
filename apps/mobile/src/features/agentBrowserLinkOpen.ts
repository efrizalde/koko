/**
 * Open the agent browser page in the person's own browser. A failed open
 * says so, with a retry that tries the same address again, instead of
 * leaving the menu tap silent while nothing opens.
 */
export async function openAgentBrowserLink(
  url: string,
  open: (url: string) => Promise<unknown>,
  fail: (error: unknown, retry: () => void) => void,
): Promise<void> {
  try {
    await open(url);
  } catch (error) {
    fail(error, () => void openAgentBrowserLink(url, open, fail));
  }
}

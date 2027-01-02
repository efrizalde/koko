/**
 * Open a pull request link from Changes. A failed open says so instead of
 * leaving the tap silent, so the row never reads as broken or ignored.
 */
export async function openChangesPullLink(
  url: string,
  open: (url: string) => Promise<unknown>,
  toast: (text: string) => void,
): Promise<void> {
  try {
    await open(url);
  } catch {
    toast("Could not open the pull request");
  }
}

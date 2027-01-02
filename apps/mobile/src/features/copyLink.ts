/**
 * Copy a pull request link and say how it went. The success toast waits
 * for the clipboard write to resolve, and a failed write says so instead
 * of leaving the tap silent or claiming the link was copied.
 */
export async function copyLinkWithToast(
  url: string,
  write: (text: string) => Promise<unknown>,
  toast: (text: string) => void,
): Promise<void> {
  try {
    await write(url);
    toast("Link copied");
  } catch {
    toast("Could not copy link");
  }
}

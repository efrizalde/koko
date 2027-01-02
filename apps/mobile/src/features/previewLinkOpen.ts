/**
 * Open a link that leaves the preview for the device browser. A failed
 * open says so instead of leaving the tap silent, so the preview never
 * reads as broken or ignored.
 */
export async function openPreviewLinkWithToast(
  url: string,
  open: (url: string) => Promise<unknown>,
  toast: (text: string) => void,
): Promise<void> {
  try {
    await open(url);
  } catch {
    toast("Could not open the link");
  }
}

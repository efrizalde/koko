/**
 * Copy a reply that is still streaming (#1154). The text is read exactly
 * once, synchronously at tap time, before the clipboard write starts: text
 * that streams in while the write resolves must not join what was copied,
 * and text that arrived after the menu opened but before the tap is in.
 */
export async function copyStreamingReply(
  getText: () => string,
  write: (text: string) => Promise<void>,
  confirm: () => void,
): Promise<void> {
  const snapshot = getText();
  await write(snapshot);
  confirm();
}

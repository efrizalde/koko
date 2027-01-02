// Saving a model price from Settings: the editor closes only once the
// computer confirms the save. A refused save keeps the editor open with its
// values intact and says so, instead of closing as if the price had saved.

/**
 * Run `save`; on success call `onDone` and return "". On failure, including
 * a save that throws, leave the editor open and return the line to show.
 */
export async function saveUsagePrice(
  save: () => Promise<boolean>,
  onDone: () => void,
): Promise<string> {
  let saved = false;
  try {
    saved = await save();
  } catch {
    saved = false;
  }
  if (!saved) return "Could not save the price. Try again.";
  onDone();
  return "";
}

// A new chat whose agent failed to start (#558): what the composer holds around it. Kept free of React Native so the
// rules are testable in Node.

/**
 * Text typed into a failed chat's composer, carried to the chat it becomes. An older daemon makes the chat under its
 * own id, and the page follows that id by remounting, which would otherwise drop the typed text with the old id.
 */
export function createDraftCarry() {
  const held = new Map<string, string>();
  return {
    /** Hold `text` for the chat that `to` names, if anything was typed. */
    carry(to: string, text: string) {
      if (text.trim()) held.set(to, text);
    },
    /** What was carried to `id`, once. */
    take(id: string): string | undefined {
      const text = held.get(id);
      held.delete(id);
      return text;
    },
  };
}

/**
 * Whether the composer's next send replaces the failed chat's first message. Edit on the failure banner puts the first
 * message in the composer; the user clearing the composer afterwards drops the edit, so what they type next is a
 * follow-up that keeps the first prompt ahead of it.
 */
export function createFirstMessageEdit() {
  let editing = false;
  return {
    /** Edit was chosen on the failure banner. */
    begin() {
      editing = true;
    },
    /** The user changed the composer's text by hand. */
    typed(text: string) {
      if (editing && !text.trim()) editing = false;
    },
    /** Read at send: true once, for the send that replaces the first message. */
    take(): boolean {
      const was = editing;
      editing = false;
      return was;
    },
    get active() {
      return editing;
    },
  };
}

export const draftCarry = createDraftCarry();

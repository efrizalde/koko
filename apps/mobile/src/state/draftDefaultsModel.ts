// Which new-chat draft fields the person has already chosen, so the saved
// defaults that arrive asynchronously on connection fill only the fields
// nobody touched. A choice made while the defaults were still loading (or
// before the connection even started) wins over the loaded value, field by
// field; with no choices made, the defaults apply exactly as loaded. The
// tracker resets when the draft is sent, so the next fresh draft receives
// defaults again on a later connection.
export class DraftChoiceTracker<T extends object> {
  private touched = new Set<keyof T>();

  /** Record the fields a patch chose, whatever values it set them to. */
  mark(patch: Partial<T>) {
    for (const key of Object.keys(patch) as (keyof T)[]) this.touched.add(key);
  }

  /** The draft with `defaults` filling only the fields nobody chose. */
  applyDefaults(draft: T, defaults: Partial<T>): T {
    let next = draft;
    for (const key of Object.keys(defaults) as (keyof T)[]) {
      if (this.touched.has(key)) continue;
      if (next === draft) next = { ...draft };
      next[key] = defaults[key] as T[keyof T];
    }
    return next;
  }

  /** The draft was sent or abandoned: a fresh draft takes defaults whole. */
  reset() {
    this.touched.clear();
  }
}

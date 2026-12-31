// The spoken summary of the in-thread pull request card: number, title, state,
// checks while open, and the review word while open and not a draft, in one line.
// The trailing glyph, the label's last words, and the hint all name where a tap
// lands: the pull request page here once a checkout has read it, the browser
// before that. One glyph, one destination. The session read cache below holds
// each card's last read; merging or marking ready on the pull request page
// invalidates it, so the card re-reads and settles to the new state.
export const PR_REVIEW_WORDS = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  REVIEW_REQUIRED: "Needs review",
} as const;

export function prReviewWord(decision: string | undefined): string | undefined {
  return PR_REVIEW_WORDS[(decision ?? "").toUpperCase() as keyof typeof PR_REVIEW_WORDS];
}

export function prCardDestination(opensHere: boolean) {
  return opensHere
    ? {
        icon: "chevron.right" as const,
        label: "Open pull request",
        hint: "Opens the pull request page here. Long-press for Copy link and Open in browser",
      }
    : {
        icon: "arrow.up.right" as const,
        label: "Open on GitHub",
        hint: "Opens on GitHub in your browser. Long-press for Copy link and Open in browser",
      };
}

export function prCardLabel(card: {
  number: number;
  title: string;
  stateWord?: string;
  checksLabel?: string;
  open: boolean;
  isDraft?: boolean;
  reviewDecision?: string;
  opensHere?: boolean;
}): string {
  return [
    `#${card.number}`,
    card.title,
    card.stateWord ?? "",
    card.open ? (card.checksLabel ?? "") : "",
    card.open && !card.isDraft ? (prReviewWord(card.reviewDecision) ?? "") : "",
    prCardDestination(card.opensHere ?? false).label,
  ]
    .filter(Boolean)
    .join(", ");
}

/** One pull request's cache key: repository slug and number, case folded. */
export function prCardKey(slug: string, number: number): string {
  return `${slug.toLowerCase()}#${number}`;
}

const reads = new Map<string, unknown>();
const generations = new Map<string, number>();
const listeners = new Set<() => void>();

export function subscribePrCardReads(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function getPrCardRead<T>(key: string): T | undefined {
  return reads.get(key) as T | undefined;
}

/** Bumped by every invalidation, so a read started before it can tell it is stale. */
export function prCardReadGeneration(key: string): number {
  return generations.get(key) ?? 0;
}

/** Keep a read only if nothing invalidated the card while it was in flight. */
export function setPrCardRead(key: string, value: unknown, generation: number): boolean {
  if (prCardReadGeneration(key) !== generation) return false;
  reads.set(key, value);
  listeners.forEach((fn) => fn());
  return true;
}

/** Drop the kept read and wake the cards, which re-read and settle to the new state. */
export function invalidatePrCardRead(key: string): void {
  reads.delete(key);
  generations.set(key, prCardReadGeneration(key) + 1);
  listeners.forEach((fn) => fn());
}

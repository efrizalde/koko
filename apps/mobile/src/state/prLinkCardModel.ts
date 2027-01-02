// The spoken summary of the in-thread pull request card: number, title, state,
// checks while open, and the review word while open and not a draft, in one line.
export const PR_REVIEW_WORDS = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  REVIEW_REQUIRED: "Needs review",
} as const;

export function prReviewWord(decision: string | undefined): string | undefined {
  return PR_REVIEW_WORDS[(decision ?? "").trim().toUpperCase() as keyof typeof PR_REVIEW_WORDS];
}

export function prCardLabel(card: {
  number: number;
  title: string;
  stateWord?: string;
  checksLabel?: string;
  open: boolean;
  isDraft?: boolean;
  reviewDecision?: string;
}): string {
  return [
    `#${card.number}`,
    card.title,
    card.stateWord ?? "",
    card.open ? (card.checksLabel ?? "") : "",
    card.open && !card.isDraft ? (prReviewWord(card.reviewDecision) ?? "") : "",
    "Open on GitHub",
  ]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(", ");
}

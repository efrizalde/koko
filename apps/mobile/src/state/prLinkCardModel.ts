// The spoken summary of the in-thread pull request card: number, title, state,
// checks while open, and the review word while open and not a draft, in one line.
// The trailing glyph, the label's last words, and the hint all name where a tap
// lands: the pull request page here once a checkout has read it, the browser
// before that. One glyph, one destination.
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
        hint: "Opens on GitHub in your browser. Long-press for Copy link",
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

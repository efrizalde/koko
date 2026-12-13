// A quoted message as composer text (#290), shared by the clients that seed
// a composer with a whole message (mobile's long-press Quote and New chat).
// The desktop's citation chips serialize the same way (`composer/quotes.ts`):
// attributed, blockquoted, capped, so quoted material cannot pass as a fresh
// instruction.

export type QuoteRole = "user" | "assistant";

/** The same cap the desktop citation chip applies. */
export const MAX_QUOTE_CHARS = 4000;

/** The quote as it lands in the composer: attributed, blockquoted, capped. */
export function serializeQuoteText(selected: string, role: QuoteRole): string {
  const trimmed = selected.trim();
  const truncated = trimmed.length > MAX_QUOTE_CHARS;
  const text = truncated ? trimmed.slice(0, MAX_QUOTE_CHARS).trimEnd() : trimmed;
  const whose = role === "user" ? "my own earlier message" : "the assistant's earlier reply";
  const head = truncated ? `Quoting part of ${whose} (selection truncated):` : `Quoting ${whose}:`;
  const body = text.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
  return `${head}\n${body}`;
}

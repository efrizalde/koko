// A short jitter buffer adapts to provider chunk size. The display is bounded
// behind ingress; completion, replacement, visibility and reduced motion flush
// in the hook rather than making users wait for an artificial typewriter.
export const REVEAL_INTERVAL_MS = 32;
export const MAX_BACKLOG = 2000;
export function advanceReveal(shown: number, target: number, elapsed: number) {
  if (target <= shown) return target;
  const dt = Math.max(0, Math.min(elapsed, 64));
  if (!dt) return shown;
  const start = Math.max(shown, target - MAX_BACKLOG);
  const step = Math.max(
    dt * 0.04,
    (target - start) * (1 - Math.exp(-dt / 180)),
  );
  return Math.min(target, start + step);
}

// Never publish half a UTF-16 surrogate pair. Include adjoining marks/ZWJ
// sequences and flags together when already received, so a reveal does not
// tear emoji: a flag is a regional indicator pair (a lone half renders as a
// letter box), and subdivision flags add tag characters after the base.
const isRegionalIndicator = (codePoint: number) =>
  codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff;

export function revealBoundary(text: string, requested: number) {
  let end = Math.max(0, Math.min(text.length, Math.floor(requested)));
  if (
    end > 0 &&
    /[\uD800-\uDBFF]/.test(text[end - 1]!) &&
    /[\uDC00-\uDFFF]/.test(text[end] ?? "")
  )
    end--;
  if (!end) return end;
  while (end < text.length) {
    const codePoint = text.codePointAt(end)!;
    const next = String.fromCodePoint(codePoint);
    // The next regional indicator completes a flag only when an odd number
    // of them already sit before the boundary; a complete pair must not
    // swallow the flag after it.
    let regionalBefore = 0;
    if (isRegionalIndicator(codePoint))
      for (
        let i = end - 2;
        i >= 0 && isRegionalIndicator(text.codePointAt(i)!);
        i -= 2
      )
        regionalBefore++;
    if (
      /^[\p{M}\uFE0F\u200D\u{1F3FB}-\u{1F3FF}]$/u.test(next) ||
      text[end - 1] === "\u200D" ||
      (codePoint >= 0xe0020 && codePoint <= 0xe007f) ||
      regionalBefore % 2 === 1
    )
      end += next.length;
    else break;
  }
  return end;
}

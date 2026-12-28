import { stripAnsi } from "./terminalText.ts";

/** A link as written in a sentence: trailing punctuation and closing brackets
 * that wrap the link are not part of it, brackets inside it are. */
function sentenceLink(match: string): string {
  let end = match.length;
  while (end > 0) {
    const last = match[end - 1];
    if (".,;:!?".includes(last)) {
      end -= 1;
      continue;
    }
    const open = last === ")" ? "(" : last === "]" ? "[" : last === "}" ? "{" : null;
    if (!open) break;
    const head = match.slice(0, end);
    const opens = head.split(open).length - 1;
    const closes = head.split(last).length - 1;
    if (closes <= opens) break;
    end -= 1;
  }
  return match.slice(0, end);
}

/** Read only complete HTTPS links from a sign-in terminal's bounded output.
 * The caller opens a link only after an explicit user action. */
export function connectorLoginOutput() {
  let text = "";
  const decoder = new TextDecoder();
  return (base64: string): string | null => {
    try {
      text = (
        text +
        decoder.decode(
          Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
          { stream: true },
        )
      ).slice(-16_384);
    } catch {
      return null;
    }
    // Remove terminal escape sequences before extracting URLs. A link at the
    // very end of the output may still be arriving, so only a link followed
    // by something (a space, a quote, a closing bracket) counts as complete.
    const plain = stripAnsi(text);
    const matches = [...plain.matchAll(/https:\/\/[^\s<>"']+/g)]
      .filter((match) => (match.index ?? 0) + match[0].length < plain.length)
      .map((match) => sentenceLink(match[0]));
    for (const match of matches.reverse()) {
      try {
        const url = new URL(match);
        if (
          url.protocol === "https:" &&
          url.hostname &&
          !url.username &&
          !url.password
        )
          return url.href;
      } catch {
        /* Wait for a complete provider URL. */
      }
    }
    return null;
  };
}

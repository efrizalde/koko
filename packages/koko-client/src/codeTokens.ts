// A bounded lexical highlighter for code the clients draw themselves (the mobile source viewer,
// the share-card renderer). Every byte remains selectable where the surface allows it; the card
// only borrows the token kinds for color. Shared so both clients color code the same way.

export type CodeToken = {
  text: string;
  kind: "plain" | "string" | "comment" | "keyword" | "number";
};
const keywords = new Set(
  "as async await break case catch class const continue def default delete do else enum export extends false final fn for from function if impl import in interface let match mod move mut new nil None null private pub public raise return self static struct super switch this throw trait true try type typeof undefined use var void while with yield".split(
    " ",
  ),
);
export function codeTokens(text: string, language: string): CodeToken[] {
  const lang = language.trim().toLowerCase();
  const hashComments = /^(py|python|rb|ruby|sh|bash|zsh|yaml|yml|toml)$/.test(lang);
  // Rust lifetimes (`'a`, `'static`) carry no closing quote, so a plain
  // single-quote string rule paints everything up to the next quote as a
  // string. Only a char literal (one character or one escape, quoted) is a
  // string there; a lifetime stays plain.
  const rust = lang === "rs" || lang === "rust";
  const expression = hashComments
    ? /(#.*$|"""[\s\S]*?(?:"""|(?![\s\S]))|'''[\s\S]*?(?:'''|(?![\s\S]))|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/gm
    : rust
      ? /(\/\/.*$|\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|"(?:\\.|[^"\\])*"|'(?:\\u\{[0-9a-fA-F_]+\}|\\.|[^'\\\n])'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/gmu
      : /(\/\/.*$|\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/gm;
  const result: CodeToken[] = [];
  let end = 0;
  for (const match of text.matchAll(expression)) {
    if (match.index > end)
      result.push({ text: text.slice(end, match.index), kind: "plain" });
    const value = match[0];
    const kind =
      value.startsWith("//") ||
      value.startsWith("/*") ||
      (hashComments && value.startsWith("#"))
        ? "comment"
        : /^["'`]/.test(value)
          ? "string"
          : /^\d/.test(value)
            ? "number"
            : keywords.has(value)
              ? "keyword"
              : "plain";
    const previous = result.at(-1);
    if (previous?.kind === kind) previous.text += value;
    else result.push({ text: value, kind });
    end = match.index + value.length;
  }
  if (end < text.length) result.push({ text: text.slice(end), kind: "plain" });
  return result;
}

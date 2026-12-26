import assert from "node:assert/strict";
import test from "node:test";
import {
  hasMath,
  rewriteInlineMath,
  splitMath,
  texToUnicode,
} from "../../../packages/koko-client/src/mathText.ts";
import { MATHJAX_SCRIPT, MATH_SOURCE_LIMIT, mathPage } from "../src/ui/mathPage.ts";

// The mobile Markdown view draws these pieces (#75): display formulas split
// out before paragraphs, inline formulas rewritten in place, copy reading the
// segment source. The rendering itself is exercised on device; the pieces
// and their rules are pinned here.
test("display formulas split out, blank lines inside included, source kept for copy", () => {
  const segments = splitMath("Before\n\n\\[\na+b\n\nc+d\n\\]\n\nAfter $x^2$ and \\(\\alpha\\)");
  assert.deepEqual(segments.map((s) => s.kind), ["markdown", "math", "markdown"]);
  assert.equal(segments[1].source, "\\[\na+b\n\nc+d\n\\]");
  assert.equal(texToUnicode(segments[1].tex.split("\n")[1]), "a+b");
});

test("a bare TeX environment splits out whole, source kept for copy", () => {
  const env = "\\begin{aligned}\nx &= y \\\\\n&= z\n\\end{aligned}";
  assert.deepEqual(splitMath(`Before\n\n${env}\n\nAfter`), [
    { kind: "markdown", text: "Before\n" },
    { kind: "math", tex: env, source: env, fence: false },
    { kind: "markdown", text: "\nAfter" },
  ]);
  assert.equal(hasMath(env), true);
  assert.equal(hasMath("\\begin{itemize}\\item x\\end{itemize}"), false);
});

test("math fences typeset; other fences and prices stay literal", () => {
  assert.deepEqual(splitMath("```math\nx^2\n```"), [
    { kind: "math", tex: "x^2", source: "x^2", fence: true },
  ]);
  assert.equal(hasMath("costs $5 and $10"), true);
  assert.equal(rewriteInlineMath("costs $5 and $10"), "costs $5 and $10");
  assert.equal(rewriteInlineMath("paid $5, see @src/a.ts and ($x^2$)"), "paid $5, see @src/a.ts and (`x²`)");
});

test("an unclosed display formula stays prose while it streams", () => {
  assert.deepEqual(splitMath("Result: \\[a +"), [{ kind: "markdown", text: "Result: \\[a +" }]);
});

test("display math nested in a blockquote or list item splits out; an alert keeps its formula", () => {
  assert.deepEqual(splitMath("> $$\n> x^2\n> $$\n> after").map((s) => s.kind), ["math", "markdown"]);
  assert.deepEqual(splitMath("- $$\n  x^2\n  $$\n- next").map((s) => s.kind), ["math", "markdown"]);
  assert.deepEqual(splitMath("> ```math\n> x^2\n> ```"), [
    { kind: "math", tex: "x^2", source: "x^2", fence: true },
  ]);
  const alert = "> [!NOTE]\n> $$\n> x\n> $$";
  assert.deepEqual(splitMath(alert), [{ kind: "markdown", text: alert }]);
  // Same-line alert math also stays with the alert; the callout splits its stripped body.
  const sameLineAlert = "> [!NOTE]\n> $$x$$";
  assert.deepEqual(splitMath(sameLineAlert), [{ kind: "markdown", text: sameLineAlert }]);
  assert.deepEqual(splitMath("$$x$$").map((s) => s.kind), ["math"]);
});

test("a bare TeX environment in a blockquote splits out whole; an alert keeps it", () => {
  const env = "\\begin{aligned}\nx &= y\n\\end{aligned}";
  const quoted = env.split("\n").map((line) => `> ${line}`).join("\n");
  assert.deepEqual(splitMath(`> intro\n${quoted}\n> after`), [
    { kind: "markdown", text: "> intro" },
    { kind: "math", tex: env, source: env, fence: false },
    { kind: "markdown", text: "> after" },
  ]);
  const alert = `> [!NOTE]\n${quoted}`;
  assert.deepEqual(splitMath(alert), [{ kind: "markdown", text: alert }]);
  const unclosed = "> \\begin{aligned}\n> x";
  assert.deepEqual(splitMath(unclosed), [{ kind: "markdown", text: unclosed }]);
});

test("a same-line nested formula leaves no empty quote or bullet row", () => {
  assert.deepEqual(splitMath("> $$x$$"), [{ kind: "math", tex: "x", source: "$$x$$", fence: false }]);
  assert.deepEqual(splitMath("- $$x$$"), [{ kind: "math", tex: "x", source: "$$x$$", fence: false }]);
  assert.deepEqual(
    splitMath("> - $$x$$ tail").map((s) => (s.kind === "math" ? `math:${s.tex}` : `md:${s.text}`)),
    ["math:x", "md:>   tail"],
  );
});

test("an environment inside an inline formula reads as its rows", () => {
  assert.equal(
    rewriteInlineMath("so $\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$ holds"),
    "so `(a, b; c, d)` holds",
  );
  assert.equal(texToUnicode("\\underbrace{a+b}_{s}"), "(a+b)ₛ");
});

test("accent and argument commands keep their argument in inline math", () => {
  assert.equal(rewriteInlineMath("so $\\hat{x} + \\binom{n}{k}$ holds"), "so `x̂ + (n choose k)` holds");
});

test("indented code is not a formula, as inline math already reads it", () => {
  const source = "text\n\n    $$x$$\n\nafter";
  assert.deepEqual(splitMath(source), [{ kind: "markdown", text: source }]);
  assert.deepEqual(splitMath("   $$x$$").map((s) => s.kind), ["math"]);
});

test("the typeset page carries the TeX as script data it cannot close", () => {
  const page = mathPage("x </script><script>alert(1)</script> \\frac{a}{b}", "#ededf0", 17);
  assert.equal(page.match(/<\/script>/g).length, 2);
  assert.ok(page.includes("\\u003c/script>\\u003cscript>alert(1)"));
  assert.ok(page.includes(JSON.stringify("\\frac{a}{b}").slice(1, -1)));
});

test("the typeset page uses the desktop's MathJax, the theme ink and the reader's size", () => {
  const page = mathPage("x^2", "rgb(30, 30, 30)", 19.6);
  assert.equal(MATHJAX_SCRIPT, "https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/tex-svg-full.js");
  assert.ok(page.includes(`<script src="${MATHJAX_SCRIPT}" onerror="kokoFail('offline')">`));
  assert.ok(page.includes("color:rgb(30, 30, 30);font-size:19.6px"));
  assert.ok(page.includes(`maxBuffer:${MATH_SOURCE_LIMIT}`));
  assert.ok(page.includes("MathJax.svgStylesheet()"), "hides the assistive copy of each formula");
});

test("inline font and labelled arrow commands read instead of gluing", () => {
  assert.equal(texToUnicode("\\mathfrak{g} \\oplus \\mathscr{L}"), "g ⊕ ℒ");
  assert.equal(texToUnicode("\\bigcup_{i=1}^n A_i"), "⋃ᵢ₌₁ⁿ Aᵢ");
  assert.equal(texToUnicode("x \\xrightarrow{f} y"), "x →ᶠ y");
  assert.equal(rewriteInlineMath("so $\\mathfrak{g}$ holds"), "so `g` holds");
  assert.equal(rewriteInlineMath("costs $5 and $10"), "costs $5 and $10");
});

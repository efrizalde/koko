import assert from "node:assert/strict";
import test from "node:test";
import {
  firstStrongDirection,
  firstStrongDirectionOf,
  isRightToLeftText,
  majorityDirection,
} from "../src/textDirection.ts";

test("Arabic and Hebrew names are right to left, Latin names are not", () => {
  assert.equal(firstStrongDirection("تقرير الربع الأول النهائي.pdf"), "rtl");
  assert.equal(firstStrongDirection("דוח רבעוני סופי.pdf"), "rtl");
  assert.equal(firstStrongDirection("Quarterly report final.pdf"), "ltr");
  assert.equal(isRightToLeftText("ملف مهم جدًا.docx"), true);
  assert.equal(isRightToLeftText("important file.docx"), false);
});

test("leading weak characters do not decide direction", () => {
  // Digits (Latin and Arabic-Indic), punctuation, emoji, and spaces are weak
  // or neutral: the first strong letter decides, as with dir="auto".
  assert.equal(firstStrongDirection("2026 تقرير.pdf"), "rtl");
  assert.equal(firstStrongDirection("٢٠٢٦ تقرير.pdf"), "rtl");
  assert.equal(firstStrongDirection("… (تقرير)"), "rtl");
  assert.equal(firstStrongDirection("📄 تقرير.pdf"), "rtl");
  assert.equal(firstStrongDirection("2026 report.pdf"), "ltr");
  assert.equal(firstStrongDirection("123 · …"), null);
  assert.equal(firstStrongDirection(""), null);
});

test("mixed names follow their first strong character", () => {
  // A Latin-led mixed name truncates exactly as today, extension visible.
  assert.equal(firstStrongDirection("report تقرير.pdf"), "ltr");
  assert.equal(firstStrongDirection("تقرير report.pdf"), "rtl");
  assert.equal(firstStrongDirection("résumé — تقرير.pdf"), "ltr");
  assert.equal(firstStrongDirection("日本語のレポート.pdf"), "ltr");
  assert.equal(firstStrongDirection("한국어 보고서.pdf"), "ltr");
});

test("explicit direction marks count as strong", () => {
  assert.equal(firstStrongDirection("\u200freport.pdf"), "rtl");
  assert.equal(firstStrongDirection("\u200eتقرير.pdf"), "ltr");
  assert.equal(firstStrongDirection("\u061cتقرير.pdf"), "rtl");
});

test("rendered children are judged by their first strong text", () => {
  assert.equal(firstStrongDirectionOf("تقرير.pdf"), "rtl");
  assert.equal(firstStrongDirectionOf(["تقرير", " · ", 3]), "rtl");
  assert.equal(firstStrongDirectionOf(["Report ", "تقرير"]), "ltr");
  assert.equal(firstStrongDirectionOf([123, " · ", "تقرير"]), "rtl");
  assert.equal(firstStrongDirectionOf({ props: { children: "דוח.pdf" } }), "rtl");
  assert.equal(firstStrongDirectionOf([{ props: {} }, "تقرير"]), "rtl");
  assert.equal(firstStrongDirectionOf(null), null);
  assert.equal(firstStrongDirectionOf(undefined), null);
  assert.equal(firstStrongDirectionOf(42), null);
});

test("prose follows most of its letters, code and URLs do not count", () => {
  // Opens with an English term, mostly Arabic: right to left.
  assert.equal(majorityDirection("Docker \u064a\u0639\u0645\u0644 \u0639\u0644\u0649 \u0627\u0644\u062e\u0627\u062f\u0645 \u0627\u0644\u062c\u062f\u064a\u062f"), "rtl");
  assert.equal(majorityDirection("\u05d4\u05e9\u05e8\u05ea Docker \u05e2\u05d5\u05d1\u05d3 \u05d8\u05d5\u05d1"), "rtl");
  assert.equal(majorityDirection("The server runs \u0627\u0644\u062e\u0627\u062f\u0645 today and tomorrow"), "ltr");
  // A long code span or URL must not flip an Arabic paragraph.
  assert.equal(majorityDirection("\u064a\u0639\u0645\u0644 `docker compose up --build --detach` \u0627\u0644\u0622\u0646"), "rtl");
  assert.equal(majorityDirection("\u0631\u0627\u062c\u0639 https://example.com/some/long/path \u0627\u0644\u0622\u0646"), "rtl");
  // No letters, or an even split: undecided, surrounding direction stands.
  assert.equal(majorityDirection("123 \u00b7 \u2026"), null);
  assert.equal(majorityDirection("ab \u0627\u0628"), null);
  assert.equal(majorityDirection(""), null);
});

test("fenced code and display math do not flip prose direction", () => {
  const code = "const message = buildTheWholeEnglishSentence();\nreturn message;";
  assert.equal(majorityDirection(`مرحبا بالعالم\n\n\`\`\`ts\n${code}\n\`\`\``), "rtl");
  assert.equal(majorityDirection(`שלום עולם\n\n~~~text some english words here\n${code}\n~~~`), "rtl");
  assert.equal(majorityDirection(`مرحبا بالعالم\n\n\`\`\`\n${code}`), "rtl");
  assert.equal(majorityDirection("مرحبا بالعالم $$\\frac{english}{words}$$ الآن"), "rtl");
  assert.equal(majorityDirection("Ship it on Friday\n\n```\nمرحبا بالعالم مرحبا بالعالم\n```"), "ltr");
});

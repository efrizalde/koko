import assert from "node:assert/strict";
import test from "node:test";
import {
  firstStrongDirection,
  firstStrongDirectionOf,
  isRightToLeftText,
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

import { expect, test } from "bun:test";
import { firstStrongDirection, majorityDirection } from "./textDirection.ts";

test("prose takes the direction of most of its letters, not its first word", () => {
  // Opens with an English term, mostly Arabic: right to left.
  expect(majorityDirection("React هو مكتبة لبناء واجهات المستخدم التفاعلية")).toBe("rtl");
  expect(majorityDirection("האם כדאי להשתמש ב React כאן")).toBe("rtl");
  // Mostly English with an Arabic term inside: left to right, as today.
  expect(majorityDirection("The word مرحبا means hello in Arabic")).toBe("ltr");
  expect(majorityDirection("Ship it on Friday")).toBe("ltr");
});

test("a draft keeps its direction on a fresh empty line", () => {
  expect(majorityDirection("مرحبا بالعالم\n\n")).toBe("rtl");
  expect(majorityDirection("שלום עולם\n")).toBe("rtl");
  expect(majorityDirection("hello world\n\n")).toBe("ltr");
});

test("code and URLs do not count toward the decision", () => {
  expect(majorityDirection("هل تريد تشغيل `npm run build --workspace=desktop` الآن")).toBe("rtl");
  expect(majorityDirection("ראה https://example.com/some/long/english/path בבקשה")).toBe("rtl");
  expect(majorityDirection("[הקישור](https://example.com/english) כאן")).toBe("rtl");
});

test("no letters, or an even split, decides nothing", () => {
  expect(majorityDirection("")).toBeNull();
  expect(majorityDirection("123 · 2026-12-21")).toBeNull();
  expect(majorityDirection("ab אב")).toBeNull();
});

test("names keep the first strong rule", () => {
  expect(firstStrongDirection("2026 تقرير.pdf")).toBe("rtl");
  expect(firstStrongDirection("report تقرير.pdf")).toBe("ltr");
});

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

test("fenced code and display math do not count toward the decision", () => {
  const code = "const message = buildTheWholeEnglishSentence();\nreturn message;";
  expect(majorityDirection(`مرحبا بالعالم\n\n\`\`\`ts\n${code}\n\`\`\``)).toBe("rtl");
  // A tilde fence with words after the marker is still a fence.
  expect(majorityDirection(`שלום עולם\n\n~~~text some english words here\n${code}\n~~~`)).toBe("rtl");
  // An unclosed fence runs to the end while a draft is being typed.
  expect(majorityDirection(`مرحبا بالعالم\n\n\`\`\`\n${code}`)).toBe("rtl");
  expect(majorityDirection("مرحبا بالعالم $$\\frac{english}{words}$$ الآن")).toBe("rtl");
  // The rule is symmetric: Arabic inside a fence does not flip English prose.
  expect(majorityDirection("Ship it on Friday\n\n```\nمرحبا بالعالم مرحبا بالعالم\n```")).toBe("ltr");
  expect(majorityDirection(`\`\`\`\n${code}\n\`\`\``)).toBeNull();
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

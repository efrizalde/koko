import { expect, test } from "bun:test";
import { formatSize } from "./provision.ts";

test("a size just under the next unit promotes instead of reading 1000 of it", () => {
  expect(formatSize(812)).toBe("812 B");
  expect(formatSize(4200)).toBe("4.2 KB");
  expect(formatSize(999_499)).toBe("999 KB");
  expect(formatSize(999_500)).toBe("1.0 MB");
  expect(formatSize(999_999_999)).toBe("1.00 GB");
});

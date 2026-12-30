import { expect, test } from "bun:test";
import { formatBytes } from "./machineUtilities.ts";

test("a size just under the next unit promotes instead of reading 1024 of it", () => {
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(812 * 1024)).toBe("812 KiB");
  expect(formatBytes(1023 * 1024)).toBe("1023 KiB");
  expect(formatBytes(1024 * 1024 - 1)).toBe("1.0 MiB");
  expect(formatBytes(1024 * 1024 * 1024 - 1)).toBe("1.0 GiB");
});

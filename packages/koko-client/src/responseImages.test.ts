import { expect, test } from "bun:test";
import { assetFetchPlan, assetPath } from "./responseImages.ts";

test("a tile fetches the thumbnail first and falls back to the original", () => {
  expect(assetFetchPlan("/assets/abc-123")).toEqual(["/assets/abc-123/thumb", "/assets/abc-123"]);
});

test("asset paths stay strict about the id", () => {
  expect(assetPath("koko://asset/abc-123")).toBe("/assets/abc-123");
  expect(assetPath("koko://asset/../etc")).toBeNull();
  expect(assetPath("https://example.com/a.png")).toBeNull();
});

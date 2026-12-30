// The browser address label reads the same on phone and computer.
import { describe, expect, test } from "bun:test";
import { shortAddress } from "./browserTools.ts";

describe("shortAddress", () => {
  test("scheme, www, query, fragment and a trailing slash drop", () => {
    expect(shortAddress("https://www.example.com/docs/?q=1")).toBe("example.com/docs");
    expect(shortAddress("HTTPS://WWW.EXAMPLE.COM/Docs#top")).toBe("EXAMPLE.COM/Docs");
    expect(shortAddress("example.com")).toBe("example.com");
  });

  test("sign-in details in the authority never reach the label", () => {
    expect(shortAddress("https://user:secret@www.example.com/docs")).toBe("example.com/docs");
    expect(shortAddress("https://user@example.com")).toBe("example.com");
    expect(shortAddress("user:secret@example.com/docs")).toBe("example.com/docs");
  });

  test("an @ in the path is part of the address and stays", () => {
    expect(shortAddress("https://example.com/@handle")).toBe("example.com/@handle");
    expect(shortAddress("https://user:secret@example.com/@handle")).toBe("example.com/@handle");
  });
});

import { describe, expect, test } from "bun:test";
import { canCompactThread, compactionSaving, harnessCompaction, harnessCompactionDetail, tokenSize } from "./compaction";

const command = (name: string) => ({ name, description: "" });

describe("canCompactThread", () => {
  test("a fixed harness offers compact once it has a session", () => {
    expect(canCompactThread("codex", true)).toBe(true);
    expect(canCompactThread("codex", false)).toBe(false);
  });

  test("an ACP agent offers compact only when it advertises the command", () => {
    expect(canCompactThread("acp", true, [command("review"), command("compact")])).toBe(true);
    expect(canCompactThread("acp", true, [command("review")])).toBe(false);
    expect(canCompactThread("acp", true, [])).toBe(false);
    expect(canCompactThread("acp", false, [command("compact")])).toBe(false);
  });

  test("a command list that changes mid-session updates the action", () => {
    expect(canCompactThread("acp", true, [command("review")])).toBe(false);
    expect(canCompactThread("acp", true, [command("review"), command("compact")])).toBe(true);
    expect(canCompactThread("acp", true, [command("review")])).toBe(false);
  });

  test("a differently named compaction command stays unsupported", () => {
    expect(canCompactThread("acp", true, [command("compress")])).toBe(false);
    expect(canCompactThread("antigravity", true, [command("compact")])).toBe(false);
  });
});

describe("harnessCompaction trigger", () => {
  test("automatic compaction reads differently from asked-for", () => {
    const auto = harnessCompaction("Context compacted automatically", { trigger: "auto" });
    expect(auto?.state).toBe("done");
    expect(auto?.trigger).toBe("auto");
    expect(harnessCompactionDetail(auto!, null)).toBe("Auto-compacted");
    const manual = harnessCompaction("context compacted", { trigger: "manual" });
    expect(harnessCompactionDetail(manual!, null)).toBe("Compacted on request");
    const plain = harnessCompaction("context compacted", null);
    expect(plain?.trigger).toBeNull();
    expect(harnessCompactionDetail(plain!, null)).toBe("Compacted");
  });
});

describe("compactionSaving", () => {
  test("a shrink that rounds to nothing shows no saving, never 0 percent", () => {
    expect(compactionSaving(100_000, 99_600)).toBeNull();
    expect(compactionSaving(100_000, 99_500)).toBe(1);
    expect(compactionSaving(312_000, 38_000)).toBe(88);
  });

  test("tokens left cap the saving at 99, never 100 percent", () => {
    expect(compactionSaving(100_000, 400)).toBe(99);
    expect(compactionSaving(100_000, 10)).toBe(99);
    expect(compactionSaving(100_000, 0)).toBe(100);
  });
});

describe("tokenSize", () => {
  test("a count that rounds up to a million reads as 1M, never 1000K", () => {
    expect(tokenSize(999_499)).toBe("999K");
    expect(tokenSize(999_500)).toBe("1M");
    expect(tokenSize(999_999)).toBe("1M");
    expect(tokenSize(1_000_000)).toBe("1M");
  });
});

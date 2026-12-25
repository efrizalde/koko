import { describe, expect, test } from "bun:test";
import { canCompactThread, harnessCompaction, harnessCompactionDetail } from "./compaction";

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

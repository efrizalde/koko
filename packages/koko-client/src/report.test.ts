import { describe, expect, test } from "bun:test"
import { MAX_STAGED_REPORT_IMAGES, reportClipboardText, reportWithStagedImages, reportWithUnrecognizedEvents, stagedImageName, stagedImageSize, unrecognizedEventsSection } from "./report.ts"

const report = { title: "It broke", body: "**What I was doing**\n\nClicking." }

describe("staged screenshots in a report", () => {
  test("nothing staged leaves the report untouched", () => {
    expect(reportWithStagedImages(report, [])).toBe(report)
  })

  test("the composed Markdown counts and lists each staged image under a neutral name", () => {
    const composed = reportWithStagedImages(report, [
      { mediaType: "image/png", bytes: 123 * 1024 },
      { mediaType: "image/jpeg", bytes: 812 },
    ])
    expect(composed.title).toBe("It broke")
    expect(composed.body).toContain("2 screenshots staged on this computer, not uploaded")
    expect(composed.body).toContain("- screenshot-1.png (image/png, 123 KB)")
    expect(composed.body).toContain("- screenshot-2.jpg (image/jpeg, 812 B)")
    // The clipboard text is the composed report, so copying carries the count too.
    expect(reportClipboardText(composed)).toContain("2 screenshots")
  })

  test("one screenshot reads as one", () => {
    const composed = reportWithStagedImages(report, [{ mediaType: "image/webp", bytes: 2 * 1024 * 1024 }])
    expect(composed.body).toContain("1 screenshot staged")
    expect(composed.body).toContain("- screenshot-1.webp (image/webp, 2.0 MB)")
  })

  test("names and sizes stay plain for unknown types and odd sizes", () => {
    expect(stagedImageName(0, "image/png")).toBe("screenshot-1.png")
    expect(stagedImageName(7, "image/avif")).toBe("screenshot-8.png")
    expect(stagedImageSize(0)).toBe("0 B")
    expect(stagedImageSize(1536)).toBe("2 KB")
    expect(stagedImageSize(1024 * 1024 - 513)).toBe("1023 KB")
    expect(stagedImageSize(1024 * 1024 - 512)).toBe("1.0 MB")
    expect(stagedImageSize(1024 * 1024 - 1)).toBe("1.0 MB")
    expect(MAX_STAGED_REPORT_IMAGES).toBeGreaterThan(0)
  })
})

describe("unrecognized provider events in a report", () => {
  const entry = {
    harness: "claude-code",
    native_type: "future_event",
    count: 7,
    first_seen: 1_700_000_000,
    last_seen: 1_700_003_600,
    samples: [{ type: "future_event", note: `Bearer ${"abcdefghijklmnop"}`, path: "/home/someone/project" }],
  }

  test("nothing captured leaves the report untouched", () => {
    expect(reportWithUnrecognizedEvents(report, [])).toBe(report)
    expect(unrecognizedEventsSection([])).toBe("")
  })

  test("the section lists harness, type and count, with samples redacted again", () => {
    const composed = reportWithUnrecognizedEvents(report, [entry])
    expect(composed.body).toContain("**Unrecognized provider events**")
    expect(composed.body).toContain("- claude-code `future_event`: 7 seen")
    expect(composed.body).not.toContain("abcdefghijklmnop")
    expect(composed.body).not.toContain("/home/someone")
  })

  test("the section is bounded however many types were captured", () => {
    const many = Array.from({ length: 25 }, (_, index) => ({ ...entry, native_type: `future_${index}` }))
    const section = unrecognizedEventsSection(many)
    expect(section).toContain("…and 15 more types not shown")
    expect(section).not.toContain("future_24")
  })
})

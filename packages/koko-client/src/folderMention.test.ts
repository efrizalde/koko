import { describe, expect, test } from "bun:test"
import { folderMentionPart, folderMentionPath, parseKokoMention } from "./userInput.ts"

describe("folder mentions", () => {
  test("the path survives encoding intact, spaces and parentheses included", () => {
    const part = folderMentionPart("docs/My Notes (draft)")
    expect(part).toEqual({
      type: "mention",
      name: "My Notes (draft)",
      path: "koko://folder/docs%2FMy%20Notes%20(draft)",
      display_name: "My Notes (draft)",
    })
    expect(parseKokoMention(part.path)).toEqual({ kind: "folder", path: "docs/My Notes (draft)" })
    expect(parseKokoMention(folderMentionPath("/Users/efri/My Folder (2)"))).toEqual({ kind: "folder", path: "/Users/efri/My Folder (2)" })
  })

  test("the project root keeps its label; a malformed path is not a folder", () => {
    expect(folderMentionPart(".", "koko").display_name).toBe("koko")
    expect(parseKokoMention("koko://folder/%zz")).toBeNull()
    expect(parseKokoMention("koko://folder/")).toBeNull()
  })
})

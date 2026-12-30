import assert from "node:assert/strict"
import test from "node:test"
import { splitSpecialBlocks } from "../src/specialFences.ts"

test("a details summary decodes entities once, so escaped entities stay text", () => {
  const blocks = splitSpecialBlocks(
    "<details><summary>Tom &amp; Jerry, write &amp;quot; and &amp;lt;tag&amp;gt;</summary>body</details>",
  )
  const details = blocks?.find((block) => block.kind === "details")
  assert.equal(details?.summary, "Tom & Jerry, write &quot; and &lt;tag&gt;")
})

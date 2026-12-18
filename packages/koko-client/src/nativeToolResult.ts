// Codex sends dynamic tools as inputText blocks, including JSON-encoded
// Koko content. Imported sessions can contain just the contentItems array.
type Fields = Record<string, unknown>
export const fields = (value: unknown): Fields =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {}

export function nativeName(name: string): string | undefined {
  return /^(?:mcp__koko__|mcp_koko_|koko[./])?koko_([a-z]+(?:_[a-z]+)*)$/.exec(name.toLowerCase())?.[1]
}

function decode(text: unknown): unknown {
  if (typeof text !== "string" || text.length > 4 * 1024 * 1024 || !/^\s*[\[{]/.test(text)) return text
  try { return JSON.parse(text) } catch { return text }
}

/** Decode only transport layers. Never parse file contents, terminal text or arguments. */
export function dynamicResult(output: unknown): unknown {
  const outer = fields(output)
  const items = Array.isArray(output) ? output : outer.contentItems
  if (!Array.isArray(items) || !items.length || !items.every(item => ["inputText", "inputImage"].includes(String(fields(item).type)))) return output
  if (items.length === 1 && typeof items[0].text === "string") {
    const data = decode(items[0].text)
    if (Array.isArray(fields(data)._koko_content)) return { content: fields(data)._koko_content }
    return data
  }
  return { content: items.map(item => {
    if (item.type === "inputText") return { type: "text", text: item.text }
    const match = typeof item.imageUrl === "string" && /^data:(image\/\w+);base64,(.+)$/.exec(item.imageUrl)
    return match ? { type: "image", mimeType: match[1], data: match[2] } : item
  }) }
}

export function nativeResult(output: unknown): unknown {
  let value = decode(dynamicResult(output))
  for (let depth = 0; depth < 5; depth++) {
    const obj = fields(value)
    const content = Array.isArray(value) ? value : obj._koko_content ?? obj.content
    if (Array.isArray(content) && content.some(item => fields(item).type === "text")) {
      const texts = content.filter(item => fields(item).type === "text").map(item => fields(item).text)
      value = decode(texts.length === 1 ? texts[0] : texts.join("\n"))
    } else if (obj.structuredContent != null) value = obj.structuredContent
    else if (obj.result != null && (obj.type === "mcpToolCall" || fields(obj.result).content || obj.previewImage || Object.keys(obj).length === 1)) {
      value = decode(dynamicResult(obj.result))
    }
    else break
  }
  return value
}

/**
 * The first object in a tool result that `read` accepts, looking through MCP and Codex content arrays,
 * a nested `result`, or the bare JSON text.
 */
export function findToolJson<T>(output: unknown, read: (value: Record<string, unknown>) => T | null): T | null {
  const seen = new Set<unknown>()
  const visit = (value: unknown, depth: number): T | null => {
    if (depth > 6 || value === null || value === undefined || seen.has(value)) return null
    if (typeof value === "string") {
      const text = value.trim()
      if (!text.startsWith("{") || text.length > 512 * 1024) return null
      try {
        return visit(JSON.parse(text), depth + 1)
      } catch {
        return null
      }
    }
    if (typeof value !== "object") return null
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, depth + 1)
        if (found) return found
      }
      return null
    }
    const object = value as Record<string, unknown>
    const direct = read(object)
    if (direct) return direct
    for (const key of ["structuredContent", "structured", "result", "content", "contentItems", "_koko_content", "output", "text"] as const) {
      const found = visit(object[key], depth + 1)
      if (found) return found
    }
    return null
  }
  return visit(output, 0)
}

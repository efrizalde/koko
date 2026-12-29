import { graphemeClusters } from "../../../../../packages/koko-client/src/text.ts"

/** Keep the start and end of a long identifier: `feat/ui-rew…ade-30-33`. A cut never lands inside a character, so a flag or joined emoji in a folder name stays whole. */
export function truncateMiddle(text: string, max: number): string {
  const chars = graphemeClusters(text)
  if (chars.length <= max || max < 3) return text
  const keep = max - 1
  const head = Math.ceil(keep / 2)
  const tail = keep - head
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`
}

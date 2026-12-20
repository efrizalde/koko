import { hasTable } from '../../../../packages/koko-client/src/tableCopy.ts'
import { splitSpecialBlocks } from '../../../../packages/koko-client/src/specialFences.ts'
import { hasMath, splitMath, rewriteInlineMath } from '../transcript/mathText.ts'

export function needsMarkdownPreview(body: string): boolean {
  if (body.includes('|') && hasTable(body)) return true
  if (splitSpecialBlocks(body)?.some(block => block.kind === 'mermaid')) return true
  return hasMath(body) && (splitMath(body).some(block => block.kind === 'math') || rewriteInlineMath(body) !== body)
}

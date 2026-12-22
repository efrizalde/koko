import type { ProviderKind, Usage } from '../../../../packages/koko-client/src/types.ts'

// Codex, Cursor, and Grok include cached input in the input total. The other adapters
// with separate cache counts report fresh input alongside reads and writes.
export function turnBreakdown(kind: ProviderKind, usage: Usage) {
  const { input_tokens, output_tokens: output, cache_read_tokens: read, cache_write_tokens: write } = usage
  const inclusive = kind === 'codex' || kind === 'cursor' || kind === 'grok-build'
  const input = inclusive ? Math.max(input_tokens, read + write) : input_tokens + read + write
  return { input, output, read, write, fresh: input - read - write, hit: input ? Math.round(100 * read / input) : null }
}

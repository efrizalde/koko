import { expect, test } from 'bun:test'
import { needsMarkdownPreview } from './noteMarkdown.ts'

test('opens aligned evidence tables, diagrams and formulas in preview', () => {
  for (const body of [
    '## Impact summary\n\n| Area | Before | After | Impact |\n|---|---:|---:|---:|\n| Fresh draft layout p95 | 5 | 3 | 2 |',
    '```mermaid\nflowchart LR\n A --> B\n```',
    '$x^2$', '$$\nx^2\n$$', '\\(x^2\\)', '```math\nx^2\n```',
  ]) expect(needsMarkdownPreview(body)).toBe(true)
})

test('ordinary notes keep the rich editor', () => {
  for (const body of ['', '# List\n- [ ] A | B', 'Costs $20', '```js\nlet a = 1\n```'])
    expect(needsMarkdownPreview(body)).toBe(false)
})

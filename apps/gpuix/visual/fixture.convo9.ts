/**
 * Markdown block-rhythm fixtures for the convo9 lane: one finished assistant
 * answer per thread, written straight into the scratch daemon's store like
 * fixture.conversation.ts. Only ever touches the scratch data dir.
 */
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { DATA_DIR } from './fixture.ts'
import type { KokoClient } from '../../../packages/koko-client/src/client.ts'

export const BLOCKS_A = `Here is a tour of block types. This paragraph runs straight into the code block below it, which is where the spacing was too tight.
\`\`\`sh
cd ~/projects/ade-gpuix/apps/gpuix
pnpm dev
\`\`\`
The paragraph after the code block starts here and should have the desktop's rhythm above it.

## A heading after prose

Text under the heading, with **bold**, *italic*, \`inline code\` and a [link](https://example.com/docs).

### A smaller heading

Text under the smaller heading.

\`\`\`ts
const alone = 'a code block between paragraphs'
\`\`\`

Closing paragraph.`

export const BLOCKS_B = `Paragraph before a bullet list.

- First bullet
- Second bullet with a longer line that wraps onto a second line so the list item gap and the indentation are visible in the comparison
  - Nested bullet
  - Another nested bullet
- Third bullet

1. Ordered one
2. Ordered two
3. Ordered three

Paragraph between lists.

> A quote follows the paragraph and has its own rhythm.

Paragraph after the quote.`

export const BLOCKS_C = `A table follows.

| Input | Zone | Output |
| --- | --- | --- |
| \`2026-10-15T23:30:00Z\` | UTC | Oct 15 |
| \`2026-10-15T23:30:00Z\` | Asia/Tokyo | Oct 16 |

\`\`\`ts
export function formatDate(input: Date | string, timeZone = 'UTC') {
  return new Intl.DateTimeFormat('en', { timeZone }).format(new Date(input))
}
\`\`\`

\`\`\`ts
const second = 'two code blocks in a row'
\`\`\`

---

#### Level four

Final paragraph after a rule.`

export const MERMAID = `A diagram of the flow:

\`\`\`mermaid
flowchart LR
  A[Composer] --> B{Send}
  B -->|Enter| C[Daemon]
  B -->|Queue| D[Queued]
  C --> E[Provider]
\`\`\`

And some text after it.`

export const SVG_PICTURE = `Here is the quarter at a glance:

\`\`\`svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180">
  <defs>
    <linearGradient id="bar" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#5b8cff"/>
      <stop offset="1" stop-color="#2b4fd8"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="320" height="180" fill="#f4f6fb"/>
  <rect x="40" y="90" width="40" height="60" rx="4" fill="url(#bar)"/>
  <rect x="110" y="60" width="40" height="90" rx="4" fill="url(#bar)"/>
  <rect x="180" y="35" width="40" height="115" rx="4" fill="url(#bar)"/>
  <rect x="250" y="70" width="40" height="80" rx="4" fill="#f2a03d"/>
  <line x1="30" y1="150" x2="300" y2="150" stroke="#8a93a6" stroke-width="2"/>
  <text x="60" y="168" font-size="11" fill="#39415a" text-anchor="middle">Q1</text>
  <text x="130" y="168" font-size="11" fill="#39415a" text-anchor="middle">Q2</text>
  <text x="200" y="168" font-size="11" fill="#39415a" text-anchor="middle">Q3</text>
  <text x="270" y="168" font-size="11" fill="#39415a" text-anchor="middle">Q4</text>
</svg>
\`\`\`

And an icon that follows the theme:

\`\`\`svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2">
  <circle cx="12" cy="12" r="9"/>
  <path d="M12 7v5l3 3"/>
</svg>
\`\`\`

Done.`

export const SVG_INVALID = `This artwork cannot be drawn safely:

\`\`\`svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><script>alert(1)</script></svg>
\`\`\`

So it stays readable as source.`

export const TOKEN_PARTS = [
  { type: 'text', text: 'Please read ' },
  { type: 'mention', name: 'Release checklist 0.9.2', path: 'koko://note/00000000-0000-4000-8000-000000000001', display_name: 'Release checklist 0.9.2' },
  { type: 'text', text: ' and use the ' },
  { type: 'skill', name: 'animate', path: '/skills/animate' },
  { type: 'text', text: ' skill on ' },
  { type: 'file_mention', path: 'src/date.ts' },
  { type: 'text', text: ' with ' },
  { type: 'mention', name: 'KYA-2 Ship notes image blocks', path: 'koko://task/00000000-0000-4000-8000-000000000002', display_name: 'KYA-2 Ship notes image blocks' },
  { type: 'text', text: '.' },
]

/** A rich answer for the share-as-image captures: prose, a diagram, a table, code and a task list. */
export const SHARE_IMAGE = `## Release train notes

The train merged **41 pull requests** and published 58 assets. The one failure was a runner change, not a code change: \`unzip\` vanished from the Windows image, so the install script now falls back to Python and then PowerShell.

\`\`\`mermaid
flowchart LR
  A[Merge train] --> B{CI green?}
  B -->|yes| C[Tag release]
  B -->|no| D[Fix forward]
  D --> A
  C --> E[Publish assets]
\`\`\`

| Stage | Result | Time |
| :--- | :--- | ---: |
| Merge | 41 PRs | 2h 10m |
| Verify | green | 7m 46s |
| Publish | 58 assets | 12m |

\`\`\`ts
const total = assets.reduce((sum, asset) => sum + asset.size, 0)
console.log(\`publishing \${assets.length} assets, \${total} bytes\`)
\`\`\`

- [x] Merge everything ready
- [x] Bump the version
- [ ] Announce in the channel

> [!NOTE]
> The Android build needed four attempts; the plugin registry flaked twice.

One more paragraph so the card has ordinary prose to wrap at its own width, with *emphasis*, a [link](https://example.com/release) and \`inline code\` mixed in.`

/** A long answer that shares as several pages. */
export const SHARE_IMAGE_LONG = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}. The quick brown fox jumps over the lazy dog while the release train rolls on, and every paragraph in this fixture exists to push the share card past one page so the pagination can be seen and checked.`).join('\n\n')

export const MERMAID_INVALID = `This diagram is invalid:

\`\`\`mermaid
flowchart LR
  A -->
\`\`\`

So it stays readable as source.`


/** One fence per grammar the native renderer ships, to compare token colours against Shiki (polish9). */
const CODE_LANGUAGES = [
  ['sh', 'cd apps/desktop && pnpm dev --port 4199 # start\nexport FOO="bar $BAZ"\nif [ -f x ]; then echo "$(ls -la)" | grep -v x; fi\nfor i in 1 2; do git commit -m "msg"; done'],
  ['ts', 'import { a } from "x"\nconst n: number = 42\nexport function f(x: string): void { return console.log(`hi ${x}`) } // c\nclass A extends B { private x = true }'],
  ['json', '{ "a": [1, true, null], "b": "s" }'],
  ['python', 'def f(x: int) -> str:\n    """doc"""\n    return f"{x}"  # c\nclass A(B): pass'],
  ['rust', 'fn main() -> Result<(), E> {\n    let x: u32 = 1;\n    println!("{}", x);\n}'],
  ['css', '.a > b:hover { color: #fff; margin: 0 4px; } /* c */\n@media (min-width: 1px) { :root { --x: 1 } }'],
  ['yaml', 'name: ci\non: [push]\njobs:\n  build:\n    runs-on: ubuntu-latest # c\n    steps: [{ run: "echo 1" }]'],
  ['diff', '--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-old line\n+new line\n context'],
  ['go', 'package main\nfunc main() {\n\tx := 1 // c\n\tfmt.Println("hi", x)\n}'],
]
const fences = (from: number, to: number) => CODE_LANGUAGES.slice(from, to).map(([lang, code]) => `\`\`\`${lang}\n${code}\n\`\`\``).join('\n\n')

let LINKS = 'placeholder'
export async function seed(client: KokoClient, ctx: { projects: { id: string }[] }) {
  const [note] = (await client.call('notes.list', {})).notes, [task] = (await client.call('tasks.items.list', {})).tasks
  LINKS = `I wrote [that note](koko://note/${note!.id}) and filed [this task](koko://task/${task!.id}) for it.\n\nA bare reference also reads as a chip: koko://task/${task!.id}.\n\n- The list keeps [${note!.title}](koko://note/${note!.id}) inline.`
  const db = new Database(path.join(DATA_DIR, 'state.sqlite'))
  db.exec('PRAGMA busy_timeout = 5000')
  const usage = { input_tokens: 4200, output_tokens: 880, cache_read_tokens: 12000, cache_write_tokens: 300 }
  for (const [title, text] of [['Markdown A', BLOCKS_A], ['Markdown B', BLOCKS_B], ['Markdown C', BLOCKS_C], ['Code languages', fences(0, 3)], ['Code languages 2', fences(3, 6)], ['Code languages 3', fences(6, 9)], ['Mermaid diagram', MERMAID], ['Mermaid invalid', MERMAID_INVALID], ['SVG picture', SVG_PICTURE], ['SVG invalid', SVG_INVALID], ['Share image', SHARE_IMAGE], ['Share image long', SHARE_IMAGE_LONG], ['Tokens in message', 'Done.'], ['Note links', LINKS]] as const) {
    const thread = await client.call('threads.create', { project_id: ctx.projects[0]!.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title })
    const turn = randomUUID(), answer = randomUUID()
    const events = [
      { turn, kind: 'turn_started', message_id: randomUUID(), message: { parts: title === 'Tokens in message' ? TOKEN_PARTS : [{ type: 'text', text: 'Show me every block type.' }] } },
      { turn, kind: 'assistant_message_completed', message_id: answer, origin: { kind: 'root' }, text, thinking: null },
      { turn, kind: 'turn_completed', stop_reason: 'completed', usage, cost_usd: 0.004, duration_ms: 6000, terminal_message_id: answer },
    ]
    const insert = db.prepare('INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)')
    const start = Date.now() - 3600_000
    events.forEach((ev, i) => { const { turn: t, ...payload } = ev; insert.run(thread.id, t, new Date(start + i * 1500).toISOString(), ev.kind, JSON.stringify(payload)) })
    const last = db.query('SELECT max(seq) AS s FROM events WHERE thread_id = ?1').get(thread.id) as { s: number }
    db.prepare('UPDATE threads SET last_seq = ?2, status = ?3 WHERE id = ?1').run(thread.id, last.s ?? 0, 'idle')
  }
  // A published visual reply: the daemon serves it in a sandboxed frame.
  const visual = await client.call('threads.create', { project_id: ctx.projects[0]!.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title: 'Visual reply' })
  {
    const turn = randomUUID(), answer = randomUUID()
    const events = [
      { turn, kind: 'turn_started', message_id: randomUUID(), message: { parts: [{ type: 'text', text: 'Chart the merged pull requests.' }] } },
      { turn, kind: 'assistant_message_completed', message_id: answer, origin: { kind: 'root' }, text: 'Here is the chart.', thinking: null },
      { turn, kind: 'turn_completed', stop_reason: 'completed', usage, cost_usd: 0.004, duration_ms: 6000, terminal_message_id: answer },
    ]
    const insert = db.prepare('INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)')
    const start = Date.now() - 3600_000
    events.forEach((ev, i) => { const { turn: t, ...payload } = ev; insert.run(visual.id, t, new Date(start + i * 1500).toISOString(), ev.kind, JSON.stringify(payload)) })
    const last = db.query('SELECT max(seq) AS s FROM events WHERE thread_id = ?1').get(visual.id) as { s: number }
    db.prepare('UPDATE threads SET last_seq = ?2, status = ?3 WHERE id = ?1').run(visual.id, last.s ?? 0, 'idle')
  }
  await client.call('threads.visuals.publish', { thread_id: visual.id, title: 'Weekly merges', height: 260, html: `<!doctype html><html><head><meta charset="utf-8"><style>
body{font:14px system-ui,sans-serif;margin:0;padding:16px;color:var(--foreground,#222)}
.bar{display:flex;align-items:center;gap:8px;margin:6px 0}.bar i{display:block;height:18px;border-radius:4px;background:#4a8bf5}
h2{font-size:15px;margin:0 0 8px}
</style></head><body><h2>Merged pull requests per week</h2>
${[['Week 1', 120], ['Week 2', 200], ['Week 3', 160], ['Week 4', 260]].map(([label, width]) => `<div class="bar"><span style="width:56px">${label}</span><i style="width:${width}px"></i></div>`).join('')}
</body></html>` })
  db.close()
}

export async function ids(client: KokoClient): Promise<Record<string, unknown>> {
  const { threads } = await client.call('threads.list', {})
  return Object.fromEntries(threads.map(t => [t.title, t.id]))
}

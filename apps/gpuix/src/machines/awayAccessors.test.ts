// Guard against uncaught offline errors: a throwing client accessor (`threadClient`, `projectClient`, `clientFor`…)
// must not run directly in a React render or effect body. Those throw `OfflineError` while a machine is away, and a
// throw there reaches the surface's error boundary. Use `threadClientOrNull` / `projectClientOrNull` (with
// `useThreadLive` in the effect's dependencies) or `callThread`, or wrap the call in `try`; keep the throwing ones
// for user actions and async work, where the error names the machine.
//
// The scan reads Bun's transpiled output, which prints one statement per line with two-space indents, so the function that holds a
// call is the nearest line above with less indentation that opens one. It sees direct calls only: a helper that calls an accessor and
// is itself called from render (`listClient()` in `Completion.tsx`) is not followed.
import { expect, test } from 'bun:test'
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const SRC = join(import.meta.dir, '..')
const NOT_SHIPPED = /(\.test\.|verify|\.shots\.|\.fixture\.|\.live\.|\.drive\.|\.perf\.|\.app\.ts$|-check\.ts$|-lab\.tsx?$|\.bench\.|\/gallery\/)/
/** A call that throws `OfflineError` while the machine is away. The `…OrNull` forms don't match. */
const THROWING = /(?:(?<![\w.$])(?:threadClient|projectClient|requireThreadClient|requireProjectClient|clientFor|clientForThread|clientForProject)|\.(?:clientFor|clientForThread|clientForProject))\(/g
/** Callbacks React runs during render or commit, where a throw reaches the boundary. */
const REACT_BODY = /\b(?:use(?:Layout|Insertion)?Effect|useMemo|useState|useReducer|useSyncExternalStore)\(\s*(?:async\s*)?\(?[\w\s,{}]*\)?\s*$/
/** A component or hook declaration (by React's naming rule). */
const COMPONENT = /^\s*(?:export\s+)?(?:default\s+)?(?:function\s+([A-Z]\w*|use[A-Z]\w*)\s*\(|(?:const|let)\s+([A-Z]\w*|use[A-Z]\w*)\s*=\s*(?:\w+\()?\(?[\w\s,{}:=]*\)?\s*$)/
/** Synchronous array callbacks: they run inside whatever holds them. */
const ARRAY_CALLBACK = /\.(?:map|flatMap|filter|find|findIndex|some|every|forEach|reduce)\(\s*\(?[\w\s,{}]*\)?\s*$/

type Verdict = 'safe' | 'unsafe' | 'through'
/** What a function header (the text before its `=>`, or its `function` line) means for a throw inside it. */
function judge(header: string): Verdict {
  if (/\basync\b[^=]*$/.test(header) || /\basync\s+function\b/.test(header)) return 'safe'
  if (REACT_BODY.test(header)) return 'unsafe'
  if (COMPONENT.test(header)) return 'unsafe'
  if (ARRAY_CALLBACK.test(header)) return 'through'
  return 'safe'
}

const indentOf = (line: string) => line.length - line.trimStart().length
/** The functions opened on `line` before `column`, innermost first, judged until one decides (`through` when none does). */
function judgeLine(line: string, column: number): Verdict {
  const before = line.slice(0, column)
  const opens = [...before.matchAll(/=>|\bfunction\b/g)].map(found => found[0] === '=>' ? before.slice(0, found.index) : before)
  for (const header of opens.reverse()) {
    const verdict = judge(header)
    if (verdict !== 'through') return verdict
  }
  return 'through'
}

/** `text` is the statement as Bun prints it (the scan reads transpiled code, so it has no source line). */
export interface AccessorHit { file: string; text: string }

/** Every throwing accessor call in `source` (TS or TSX) that runs directly in a render or effect body. */
export function unsafeAccessorsIn(file: string, source: string): AccessorHit[] {
  const code = new Bun.Transpiler({ loader: file.endsWith('.tsx') ? 'tsx' : 'ts', trimUnusedImports: false }).transformSync(source)
  const lines = code.split('\n'), hits: AccessorHit[] = []
  lines.forEach((text, index) => {
    if (/^\s*(?:import|export\s+\{)/.test(text)) return
    for (const match of text.matchAll(THROWING)) {
      // The functions on the call's own line, innermost first, then the enclosing blocks above it.
      let verdict = judgeLine(text, match.index!)
      let indent = indentOf(text)
      for (let i = index - 1; verdict === 'through' && i >= 0; i--) {
        const above = lines[i]!
        if (!above.trim() || indentOf(above) >= indent) continue
        indent = indentOf(above)
        if (/^\s*try\s*\{\s*$/.test(above)) { verdict = 'safe'; break }
        if (!/\{\s*$/.test(above)) continue
        if (/=>\s*\{\s*$|\bfunction\b/.test(above)) verdict = judgeLine(above, above.length)
      }
      if (verdict === 'unsafe') hits.push({ file, text: text.trim() })
    }
  })
  return hits
}

test('the scan finds direct render and effect calls on throwing client accessors', () => {
  const before = `
    export function AttachmentImage({ threadId }: { threadId: string }) {
      useEffect(() => {
        const owner = threadClient(threadId)
        if (!owner) return
      }, [threadId])
      const canClear = !!threadClient(threadId)?.info
      const memo = useMemo(() => machineHub().clientFor(threadId), [threadId])
      const later = async () => { await threadClient(threadId)!.call('x', {}) }
      const click = () => { void threadClient(threadId)!.call('x', {}) }
      const [kept] = useState(() => { try { return threadClient(threadId) } catch { return null } })
      useEffect(() => { void threadClient(threadId)?.call('x', {}).then(() => threadClient(threadId)) }, [])
      return null
    }
    export function useCommands(id: string) {
      return [id].map((x) => projectClient(x))
    }
    function plain(id: string) { return threadClient(id) }`
  expect(unsafeAccessorsIn('x.tsx', before).map(hit => hit.text)).toEqual([
    'const owner = threadClient(threadId);',
    'const canClear = !!threadClient(threadId)?.info;',
    'const memo = useMemo(() => machineHub().clientFor(threadId), [threadId]);',
    'threadClient(threadId)?.call("x", {}).then(() => threadClient(threadId));',
    'return [id].map((x) => projectClient(x));',
  ])
  expect(unsafeAccessorsIn('x.tsx', `export function A({ id }: { id: string }) {\n  useEffect(() => { const c = threadClientOrNull(id) }, [id])\n  return null\n}`)).toEqual([])
})

test('no throwing client accessor runs in a React render or effect body', () => {
  const hits: AccessorHit[] = []
  for (const path of new Glob('**/*.{ts,tsx}').scanSync({ cwd: SRC, absolute: true })) {
    const file = relative(SRC, path).split(sep).join('/')
    if (NOT_SHIPPED.test(file) || file.startsWith('native/')) continue
    const source = readFileSync(path, 'utf8')
    if (!THROWING.test(source)) continue
    THROWING.lastIndex = 0
    hits.push(...unsafeAccessorsIn(file, source))
  }
  expect(hits.map(hit => `${hit.file}: ${hit.text}`)).toEqual([])
})

// Seeds a scratch daemon for `find.verify.ts` (#297): "Find QA" (160 turns, "quasar" planted in a folded code block, an old
// answer, a prompt, line 300 of a large result and folded reasoning) and "Find perf" (3,000 turns, ~37 MB of tool output,
// for timing `threads.find`). Events go straight into the store; a large result gets its `event_output_stubs` row, as
// the daemon writes it.
//
//   mkdir -p <dir>/gpuix-scratch/data
//   echo '{"providers":{"claude-code":{"binary":"<repo>/apps/gpuix/src/find/fake-stream-claude.ts"}}}' > <dir>/gpuix-scratch/data/settings.json
//   kokod --data-dir <dir>/gpuix-scratch/data --port <free port> &
//   KOKO_DATA_DIR=<dir>/gpuix-scratch/data bun src/find/find.seed.ts
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
const data = process.env.KOKO_DATA_DIR ?? ''
if (!data.includes('gpuix-scratch')) throw Error('Scratch daemon required')
const port = Number(readFileSync(path.join(data, 'daemon.port'), 'utf8').trim()), token = readFileSync(path.join(data, 'daemon.token'), 'utf8').trim()
const call = async (method: string, params: unknown) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Authorization: `Bearer ${token}` } } as never)
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no })
  return await new Promise<any>((ok, no) => { ws.onmessage = (m) => { const r = JSON.parse(String(m.data)); if (r.id !== 1) return; ws.close(); r.error ? no(Error(JSON.stringify(r.error))) : ok(r.result) }; ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })) })
}
const workspace = path.join(path.dirname(data), 'workspace'); mkdirSync(workspace, { recursive: true })
Bun.spawnSync(['git', 'init', '-q', workspace]); Bun.spawnSync(['git', '-C', workspace, '-c', 'user.name=f', '-c', 'user.email=f@x.io', 'commit', '-q', '--allow-empty', '-m', 'init'])
const project = await call('projects.add', { path: workspace, name: 'find-qa' })
const db = new Database(path.join(data, 'state.sqlite')); db.exec('PRAGMA busy_timeout = 5000')
const insert = db.prepare('INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5) RETURNING seq')
const stub = db.prepare('INSERT INTO event_output_stubs(seq, tool_call_id, is_error, output_bytes) VALUES (?1, ?2, 0, ?3)')
const usage = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 }
const filler = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} line ${i + 1}: compiling crate ${i % 17} and linking target ${i % 5}`).join('\n')

async function seed(title: string, turns: number, turn: (i: number) => { prompt: string; thinking: string; interim: string; tools: string[]; answer: string }) {
  const thread = await call('threads.create', { project_id: project.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title })
  const start = Date.now() - turns * 60_000
  let clock = 0
  const put = (turnId: string, kind: string, payload: object) => (insert.get(thread.id, turnId, new Date(start + 1000 * clock++).toISOString(), kind, JSON.stringify({ kind, ...payload })) as { seq: number }).seq
  db.transaction(() => {
    for (let i = 0; i < turns; i++) {
      const t = turn(i), id = randomUUID(), answer = randomUUID()
      put(id, 'turn_started', { message_id: randomUUID(), message: { parts: [{ type: 'text', text: t.prompt }] } })
      put(id, 'assistant_message_completed', { message_id: randomUUID(), origin: { kind: 'root' }, text: t.interim, thinking: t.thinking })
      t.tools.forEach((output, k) => {
        const call = { id: `toolu_${i}_${k}`, name: 'Bash', input: { command: `cargo test step${i}_${k}` } }
        put(id, 'tool_call_started', { call, origin: { kind: 'root' } })
        const payload = { tool_call_id: call.id, output: { stdout: output }, is_error: false }
        const seq = put(id, 'tool_call_completed', payload)
        const bytes = JSON.stringify(payload.output).length
        if (bytes > 2048) stub.run(seq, call.id, bytes)
      })
      put(id, 'assistant_message_completed', { message_id: answer, origin: { kind: 'root' }, text: t.answer, thinking: null })
      put(id, 'turn_completed', { stop_reason: 'completed', usage, cost_usd: 0, duration_ms: 42000, terminal_message_id: answer })
    }
  })()
  const last = db.query('SELECT max(seq) AS s FROM events WHERE thread_id = ?1').get(thread.id) as { s: number }
  db.prepare('UPDATE threads SET last_seq = ?2, status = ?3 WHERE id = ?1').run(thread.id, last.s, 'idle')
  return thread.id
}

const code = Array.from({ length: 120 }, (_, i) => i === 80 ? '    let quasar_gate = open(); // line 81' : `    let value_${i} = compute(${i});`).join('\n')
const qa = await seed('Find QA', 160, (i) => ({
  prompt: `Step ${i}: check the build${i === 4 ? ' and the quasar flag' : ''}`,
  thinking: i === 8 ? 'The failure points at the quasar drift in the scheduler, so read the log first.' : `Considering step ${i}.`,
  interim: `Running the checks for step ${i}.`,
  tools: [i === 5 ? `${filler(299, 'deep')}\nerror: quasar overflow at frame 300\n${filler(100, 'tail')}` : filler(i % 3 ? 8 : 70, `s${i}`)],
  answer: i === 3 ? 'The quasar module is fixed now.\n\nThe build is green.'
    : i === 2 ? `Here is the patch:\n\n\`\`\`rust\nfn main() {\n${code}\n}\n\`\`\`\n\nThat is all.`
    : i === 158 ? 'Recent note: quasar checks pass.' : `Step ${i} is done. The build is green and the tests pass on every target we ship.`,
}))
const perf = await seed('Find perf', 3000, (i) => ({
  prompt: `Perf step ${i}`, thinking: `Thinking about perf step ${i}.`, interim: `Working on ${i}.`,
  tools: [0, 1, 2].map((k) => filler(70, `p${i}.${k}`) + (i % 997 === 0 && k === 2 ? '\nnebula marker found' : '')),
  answer: `Perf step ${i} done.${i % 500 === 0 ? ' The nebula is near.' : ''}`,
}))
db.close()
console.log(JSON.stringify({ qa, perf }))
process.exit(0)

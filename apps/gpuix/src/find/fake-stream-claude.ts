#!/usr/bin/env bun
// A stand-in `claude` CLI for `find.verify.ts` (the stream-json shape of `perf/send/fake-claude.ts`): each prompt gets a
// long run of interim messages and tool calls, one every 250 ms for ~40 s, so the check can type while output streams.
// Never contacts a model.
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.99 (Claude Code)'); process.exit(0) }
if (args.includes('-p')) process.exit(0)
const sessionArg = args.find(a => a.startsWith('--session-id=') || a.startsWith('--resume='))
const session = sessionArg?.split('=')[1] ?? crypto.randomUUID()
const write = (v: unknown) => process.stdout.write(JSON.stringify(v) + '\n')
let bound = false, timer: ReturnType<typeof setInterval> | undefined
const reply = () => {
  if (!bound) { bound = true; write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-fake' }) }
  let n = 0
  clearInterval(timer)
  timer = setInterval(() => {
    n++
    const id = `msg_${crypto.randomUUID()}`
    if (n % 2) write({ type: 'assistant', session_id: session, parent_tool_use_id: null, message: { id, role: 'assistant', model: 'claude-fake', content: [{ type: 'text', text: `Live progress ${n}: still working through the quasar checks and more words to wrap the line.` }], usage: { input_tokens: 1, output_tokens: 1 } } })
    else {
      const tool = `toolu_${n}`
      write({ type: 'assistant', session_id: session, parent_tool_use_id: null, message: { id, role: 'assistant', model: 'claude-fake', content: [{ type: 'tool_use', id: tool, name: 'Bash', input: { command: `echo live ${n}` } }], usage: { input_tokens: 1, output_tokens: 1 } } })
      write({ type: 'user', session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: `live ${n}` }] } })
    }
    if (n >= 160) { clearInterval(timer); write({ type: 'assistant', session_id: session, parent_tool_use_id: null, message: { id: `msg_${crypto.randomUUID()}`, role: 'assistant', model: 'claude-fake', content: [{ type: 'text', text: 'Live run finished.' }], usage: { input_tokens: 1, output_tokens: 1 } } }); write({ type: 'result', subtype: 'success', session_id: session, duration_ms: 40000, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, is_error: false }) }
  }, 250)
}
let buffer = ''
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk)
  for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1)
    if (!line.trim()) continue
    const frame = JSON.parse(line)
    if (frame.type === 'control_request') {
      if (frame.request?.subtype === 'interrupt') clearInterval(timer)
      write({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { commands: [], models: [] } } })
    } else if (frame.type === 'user') reply()
  }
}
export {}

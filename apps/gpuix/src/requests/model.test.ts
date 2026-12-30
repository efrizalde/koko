import { describe, expect, test } from 'bun:test'
import type { ApprovalRequest } from '../../../../packages/koko-client/src/types.ts'
import { agentName, answerFloorMs, approvalCard, commandOf, diffLines, editDiff, forwardsDeclineReason, grantLines, listParts, rowForDigit, sessionLabel, shellQuote, stepHighlight, type CardModel, type Part } from './model.ts'
import { basename } from '../shared/lib/format.ts'

const base = { id: 'a1', thread_id: 't', turn_id: 'u', tool_call_id: 'c', created_at: '2026-10-23T00:00:00Z', summary: '' }
const request = (tool_name: string, input: unknown, suggestions: unknown[] = [], summary = ''): ApprovalRequest => ({ ...base, tool_name, input: input as never, suggestions: suggestions as never, summary })
const rule = (destination: string, ...rules: string[]) => ({ type: 'addRules', behavior: 'allow', destination, rules: rules.map((ruleContent) => ({ toolName: 'Bash', ruleContent })) })
const plain = (parts: Part[] | null) => parts?.map((p) => (p.code ? `\`${p.text}\`` : p.text)).join('') ?? null
const rowLabels = (card: CardModel | null) => card?.rows.map((r) => plain(r.label))

describe('commandOf', () => {
  test('is the real command, not the summary', () => {
    expect(commandOf({ command: 'a && b' })).toBe('a && b')
    expect(commandOf({ metadata: { command: 'ls | wc' } })).toBe('ls | wc')
    expect(commandOf({ command: ['git', 'status'] })).toBe('git status')
    expect(commandOf({ rawInput: { command: 'x' } })).toBe('x')
    expect(commandOf({ title: 'Run', raw: { command: 'a && b' } })).toBe('a && b')
    expect(commandOf({})).toBe('')
  })
  test('an argv array is quoted word by word, so a script argument never reads as a chain', () => {
    expect(commandOf({ command: ['bash', '-lc', 'rm -rf x && echo ok'] })).toBe(`bash -lc 'rm -rf x && echo ok'`)
    expect(commandOf({ command: ['echo', "it's", ''] })).toBe(`echo 'it'\\''s' ''`)
    expect(shellQuote('src/a.ts')).toBe('src/a.ts')
  })
})

describe('session option', () => {
  test('Claude names the rules its suggestions add, and says so when they outlive the session', () => {
    const r = request('Bash', { command: 'pnpm run typecheck && bun test src' }, [rule('session', 'pnpm run typecheck:*', 'bun test:*')])
    expect(plain(sessionLabel(r, 'claude-code', 'command'))).toBe('Allow `pnpm run typecheck` and `bun test` commands for this session')
    const saved = request('Bash', { command: 'bun test' }, [rule('localSettings', 'bun test:*')])
    expect(plain(sessionLabel(saved, 'claude-code', 'command'))).toBe('Always allow `bun test` commands')
  })
  test('an exact Claude rule is not called a prefix, and a rule with no command allows every command', () => {
    expect(plain(sessionLabel(request('Bash', { command: 'ls -la' }, [rule('session', 'ls -la')]), 'claude-code', 'command'))).toBe('Allow `ls -la` for this session')
    expect(plain(sessionLabel(request('Bash', { command: 'ls' }, [rule('session', '')]), 'claude-code', 'command'))).toBe('Allow every command for this session')
  })
  test('a Claude suggestion the card cannot name is still sent, so the label says so', () => {
    const r = request('Bash', { command: 'x' }, [rule('session', 'x'), { type: 'setMode', mode: 'bypassPermissions', destination: 'session' }])
    expect(plain(sessionLabel(r, 'claude-code', 'command'))).toBe('Allow `x` and other permission changes for this session')
    expect(plain(sessionLabel(request('Bash', {}, [{ type: 'removeRules', destination: 'session' }]), 'claude-code', 'command'))).toBe('Allow the permission changes Claude suggests for this session')
  })
  test('long lists read "a, b and N more"', () => {
    expect(plain(listParts(['a', 'b', 'c', 'd', 'e', 'f']))).toBe('`a`, `b` and 4 more')
    expect(plain(listParts(['a', 'a', 'b']))).toBe('`a` and `b`')
  })
  test('Claude with no suggestion has nothing to allow beyond once, so no session row', () => {
    expect(sessionLabel(request('Bash', { command: 'x' }), 'claude-code', 'command')).toBeNull()
  })
  test('Claude acceptEdits suggests allowing edits', () => {
    const r = request('Edit', { file_path: '/a' }, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
    expect(plain(sessionLabel(r, 'claude-code', 'edit'))).toBe('Allow edits for this session')
  })
  test('Codex allows later commands and edits on the thread', () => {
    expect(plain(sessionLabel(request('shell', { command: 'x' }), 'codex', 'command'))).toBe('Allow commands for this session')
    expect(plain(sessionLabel(request('apply_patch', { changes: [{ path: '/a' }] }), 'codex', 'edit'))).toBe('Allow edits for this session')
    expect(plain(sessionLabel(request('apply_patch', { changes: [{ path: '/a' }, { path: '/b' }] }), 'codex', 'edit'))).toBe('Allow edits for this session')
  })
  test('Pi remembers the exact call through Koko\'s extension; its other prompts only approve once', () => {
    expect(plain(sessionLabel(request('bash', { command: 'x' }), 'pi', 'command'))).toBe('Allow this exact command for this session')
    expect(sessionLabel({ ...request('bash', { command: 'x' }), tool_call_id: null }, 'omp', 'command')).toBeNull()
  })
  test('Cursor offers its own always option, or nothing when it has none', () => {
    const options = (kinds: string[]) => ({ title: 'Run ls', options: kinds.map((kind, i) => ({ id: String(i), name: kind === 'AllowAlways' ? 'allow always' : kind, kind })) })
    expect(plain(sessionLabel(request('execute', options(['AllowOnce', 'AllowAlways', 'RejectOnce'])), 'cursor', 'command'))).toBe('Allow always')
    expect(sessionLabel(request('execute', options(['AllowOnce', 'RejectOnce'])), 'cursor', 'command')).toBeNull()
  })
  test('a Plan read is one-time only, with no session row whatever the harness suggests', () => {
    const r = request('Read', { file_path: '/tmp/fixture/src/date.ts', koko_plan_read_once: true }, [rule('session', 'src/**')])
    expect(sessionLabel(r, 'claude-code', 'read')).toBeNull()
    expect(sessionLabel(r, 'opencode', 'read')).toBeNull()
    expect(sessionLabel(r, 'pi', 'read')).toBeNull()
    const card = approvalCard(r, 'claude-code')
    expect(card?.kind).toBe('read')
    expect(rowLabels(card)).toEqual(['Allow once', 'Decline and tell Claude what to do instead'])
  })
  test('OpenCode names its always patterns', () => {
    expect(plain(sessionLabel(request('bash', {}, ['pnpm run *']), 'opencode', 'command'))).toBe('Allow `pnpm run` commands for this session')
    expect(plain(sessionLabel(request('bash', {}, ['*']), 'opencode', 'command'))).toBe('Allow every `bash` request for this session')
    expect(plain(sessionLabel(request('edit', {}, ['src/*']), 'opencode', 'edit'))).toBe('Allow `src/*` for this session')
  })
})

describe('the rows of each card, in key order', () => {
  const session = [rule('session', 'pnpm run typecheck:*', 'bun test:*')]
  test('a command: once, session, decline', () => {
    const card = approvalCard(request('Bash', { command: 'pnpm run typecheck && bun test src' }, session), 'claude-code', 'ade/apps/gpuix')
    expect(card?.kind).toBe('command')
    expect(card?.well).toEqual({ kind: 'command', command: 'pnpm run typecheck && bun test src' })
    expect(rowLabels(card)).toEqual(['Run once', 'Allow `pnpm run typecheck` and `bun test` commands for this session', 'Decline and tell Claude what to do instead'])
    expect(card?.rows.map((r) => r.action)).toEqual([
      { kind: 'decide', decision: { decision: 'allow_once' } },
      { kind: 'decide', decision: { decision: 'allow_always' } },
      { kind: 'decline' },
    ])
  })
  test('without a session option Decline moves up to 2 and stays last', () => {
    const card = approvalCard(request('Bash', { command: 'ls' }), 'claude-code')
    expect(rowLabels(card)).toEqual(['Run once', 'Decline and tell Claude what to do instead'])
    expect(rowForDigit(card!.rows, 2)?.id).toBe('decline')
    expect(rowForDigit(card!.rows, 3)).toBeNull()
  })
  test('a Pal chat names the Pal, not the harness under it', () => {
    const card = approvalCard(request('Edit', { file_path: 'C:\\data\\free-chat\\abc\\shopping.txt', old_string: 'a', new_string: 'a\nb\nc' }), 'claude-code', undefined, 'Vega')
    expect(card?.agent).toBe('Vega')
    expect(rowLabels(card)?.at(-1)).toBe('Decline and tell Vega what to do instead')
    expect(approvalCard(request('Read', { file_path: '/a' }), 'claude-code', undefined, 'Vega')?.title).toBe('Let Vega read this file?')
    expect(rowLabels(approvalCard(request('Bash', { command: 'ls' }), 'claude-code'))?.at(-1)).toBe('Decline and tell Claude what to do instead')
  })
  test('basename splits Windows paths, so the diff count keeps its room', () => {
    expect(basename('C:\\data\\free-chat\\abc\\shopping.txt')).toBe('shopping.txt')
    expect(basename('/p/src/date.ts')).toBe('date.ts')
  })
  test('Codex names Codex', () => {
    expect(rowLabels(approvalCard(request('shell', { command: 'ls' }), 'codex'))?.at(-1)).toBe('Decline and tell Codex what to do instead')
  })
  test('a Codex network request with no command is a grant, not "Run this command?", and always asks again', () => {
    const card = approvalCard(request('shell', { command: '', network: { host: 'registry.npmjs.org' } }, [], 'network access to registry.npmjs.org'), 'codex')
    expect(card?.kind).toBe('grant')
    expect(rowLabels(card)).toEqual(['Grant once', 'Decline and tell Codex what to do instead'])
  })
  test('a Codex permission request is granted for the turn, with no session option', () => {
    const card = approvalCard(request('request_permissions', { permissions: { network: { enabled: true } } }, [], 'Allow network access'), 'codex')
    expect(card?.kind).toBe('grant')
    expect(rowLabels(card)).toEqual(['Grant once', 'Decline and tell Codex what to do instead'])
  })
  test('a Codex edit that asks for a write root still offers edits for the session, like any Codex edit', () => {
    const card = approvalCard(request('apply_patch', { changes: [{ path: '/w/a.ts', diff: '+x' }], grant_root: '/w/out' }), 'codex')
    expect(card?.kind).toBe('edit')
    expect(card?.meta).toBe('Codex also asks to write in /w/out for the rest of the session.')
    expect(rowLabels(card)).toEqual(['Apply edit', 'Allow edits for this session', 'Decline and tell Codex what to do instead'])
  })
  test('Codex session rows say they last until the permission mode changes; other harnesses add nothing', () => {
    const note = (card: ReturnType<typeof approvalCard>) => card?.rows.find((row) => row.id === 'session')?.description
    expect(note(approvalCard(request('shell', { command: 'cargo test', reason: 'Needs the network' }), 'codex'))).toBe('Until the permission mode changes')
    expect(note(approvalCard(request('apply_patch', { changes: [{ path: '/w/a.ts', diff: '+x' }] }), 'codex'))).toBe('Until the permission mode changes')
    expect(note(approvalCard(request('Edit', { file_path: '/a' }, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]), 'claude-code'))).toBeUndefined()
  })
  test('an edit shows its diff', () => {
    const card = approvalCard(request('Edit', { file_path: '/p/src/date.ts', old_string: 'a\nb', new_string: 'a\nc\nd' }, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]), 'claude-code')
    expect(card?.title).toBe('Apply this edit?')
    expect(card?.well).toMatchObject({ kind: 'diff', diff: { added: 2, removed: 1 } })
    expect(rowLabels(card)![0]).toBe('Apply edit')
  })
  test('a write creates a file', () => {
    expect(approvalCard(request('Write', { file_path: '/p/new.ts', content: 'x' }), 'claude-code')?.title).toBe('Create this file?')
  })
  test('a plan: start implementing, or keep planning with a note', () => {
    const card = approvalCard(request('ExitPlanMode', { plan: '1. a' }), 'claude-code')
    expect(rowLabels(card)).toEqual(['Start implementing', 'Keep planning and tell Claude what to change'])
    expect(card?.rows[1]!.action).toEqual({ kind: 'decline' })
  })
  test('a connector: once, session only when allowed, decline; 1 is once now', () => {
    const input = (persist: string[]) => ({ serverName: 'Linear', message: 'Allow Linear to create an issue?', _meta: { codex_approval_kind: 'mcp_tool_call', connector_name: 'Linear', persist } })
    const both = approvalCard(request('mcp_elicitation', input(['session', 'always'])), 'codex')
    expect(rowLabels(both)).toEqual(['Allow once', 'Allow `Linear` for this session', 'Decline and tell Codex what to do instead'])
    expect(both?.rows[0]!.action).toEqual({ kind: 'decide', decision: { decision: 'submit', response: { action: 'accept', content: {} } } })
    expect(both?.rows[1]!.action).toEqual({ kind: 'decide', decision: { decision: 'submit', response: { action: 'accept', content: {}, _meta: { persist: 'session' } } } })
    expect(rowLabels(approvalCard(request('mcp_elicitation', input([])), 'codex'))).toEqual(['Allow once', 'Decline and tell Codex what to do instead'])
  })
  test('computer use: background offers Always allow as row 3 and decline is 4; foreground has no Always', () => {
    const background = approvalCard(request('koko_computer_use', { app: 'Safari', mode: 'background' }), 'claude-code')
    expect(rowLabels(background)).toEqual(['Allow for this turn', 'Allow for this session', 'Always allow Safari in the background', 'Decline and tell Claude what to do instead'])
    expect(background?.rows[2]!.action).toEqual({ kind: 'decide', decision: { decision: 'submit', response: { scope: 'always' } } })
    expect(rowLabels(approvalCard(request('koko_computer_use', { app: 'Safari', mode: 'foreground' }), 'claude-code'))).toHaveLength(3)
  })
  test('a clipboard paste: this paste only, no session or always row', () => {
    const card = approvalCard(request('koko_computer_use', { app: 'Notes', mode: 'background', clipboard: true }), 'claude-code')
    expect(card?.title).toBe('Let this chat paste from your clipboard into Notes?')
    expect(card?.meta).toContain('not shown')
    expect(rowLabels(card)).toEqual(['Allow this paste', 'Decline and tell Claude what to do instead'])
    expect(answerFloorMs(request('koko_computer_use', { app: 'Notes', clipboard: true }))).toBe(750)
  })
  test('browser use: a site can be always allowed, a step cannot, and declining a hand-over is a plain no', () => {
    const site = approvalCard(request('koko_browser_use', { ask: 'site', site: 'example.com' }), 'claude-code')
    expect(site?.title).toBe('Let this chat open example.com?')
    expect(rowLabels(site)).toEqual(['Allow for this turn', 'Allow in this chat', 'Always allow example.com', 'Decline and tell Claude what to do instead'])
    expect(site?.rows[2]!.action).toEqual({ kind: 'decide', decision: { decision: 'submit', response: { scope: 'always' } } })
    const step = approvalCard(request('koko_browser_use', { ask: 'act', site: 'example.com', action: 'Press “Delete”' }), 'claude-code')
    expect(rowLabels(step)).toEqual(['Allow once', 'Allow on this site in this chat', 'Decline and tell Claude what to do instead'])
    expect(rowLabels(approvalCard(request('koko_browser_use', { ask: 'hand_over', action: 'Sign in' }), 'codex'))).toEqual(['Take control', 'Not now'])
  })
  test('a note or task change: once, this thread, decline', () => {
    const card = approvalCard(request('koko_notes_tasks', { action: 'create_task', title: 'T', criteria: 2 }, [], 'Create the task “T”'), 'claude-code')
    expect(card?.title).toBe('Create the task “T”?')
    expect(rowLabels(card)).toEqual(['Allow once', 'Allow for this thread', 'Decline and tell Claude what to do instead'])
  })
  test('permissions list one line each', () => {
    const card = approvalCard(request('external_directory', { permission: 'external_directory', patterns: ['~/.cache/*', '/tmp/x'] }), 'opencode')
    expect(card?.kind).toBe('grant')
    expect(card?.well).toEqual({ kind: 'grants', lines: [{ name: 'Access outside the workspace', target: '~/.cache/*', glyph: 'folder' }, { name: 'Access outside the workspace', target: '/tmp/x', glyph: 'folder' }] })
    expect(rowLabels(card)![0]).toBe('Grant once')
  })
  test('questions and forms have no card here', () => {
    expect(approvalCard(request('AskUserQuestion', { questions: [] }), 'claude-code')).not.toBeNull
  })
})

describe('answer floor', () => {
  test('computer use cards ignore answers for 750 ms; other cards answer at once', () => {
    expect(answerFloorMs(request('koko_computer_use', { app: 'Safari', mode: 'foreground' }))).toBe(750)
    expect(answerFloorMs(request('koko_browser_use', { ask: 'site', site: 'example.com' }))).toBe(750)
    expect(answerFloorMs(request('Bash', {}))).toBe(0)
    expect(answerFloorMs(request('koko_notes_tasks', { action: 'create_note' }))).toBe(0)
  })
})

describe('key mapping', () => {
  test('digits are one-based positions; out of range is nothing', () => {
    const card = approvalCard(request('koko_computer_use', { app: 'Safari', mode: 'background' }), 'claude-code')!
    expect([1, 2, 3, 4, 5].map((n) => rowForDigit(card.rows, n)?.id ?? null)).toEqual(['once', 'session', 'always', 'decline', null])
  })
  test('the highlight wraps both ways', () => {
    expect(stepHighlight(0, -1, 3)).toBe(2)
    expect(stepHighlight(2, 1, 3)).toBe(0)
    expect(stepHighlight(1, 1, 3)).toBe(2)
    expect(stepHighlight(0, 1, 0)).toBe(0)
  })
})

describe('decline reason', () => {
  test('Claude and the daemon cards carry it; other drivers drop it', () => {
    expect(forwardsDeclineReason(request('Bash', {}), 'claude-code')).toBe(true)
    expect(forwardsDeclineReason(request('shell', {}), 'codex')).toBe(false)
    expect(forwardsDeclineReason(request('koko_computer_use', { app: 'x' }), 'codex')).toBe(true)
    expect(forwardsDeclineReason(request('koko_browser_use', { ask: 'site', site: 'x.com' }), 'codex')).toBe(true)
    expect(forwardsDeclineReason(request('koko_notes_tasks', { action: 'create_note' }), 'codex')).toBe(true)
  })
})

describe('diffs', () => {
  test('keeps shared lines as context, in order', () => {
    expect(diffLines('a\nb\nc', 'a\nx\nc')).toEqual([{ kind: 'ctx', text: 'a' }, { kind: 'del', text: 'b' }, { kind: 'add', text: 'x' }, { kind: 'ctx', text: 'c' }])
    expect(diffLines('', 'a')).toEqual([{ kind: 'add', text: 'a' }])
  })
  test('unified patches and Codex changes', () => {
    expect(editDiff({ path: 'p', patch: '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n ctx' })).toMatchObject({ added: 1, removed: 1 })
    expect(editDiff({ changes: [{ path: '/a/b.ts', diff: '+x\n+y' }, { path: '/c.ts' }] })).toMatchObject({ path: 'b.ts and 1 more', added: 2 })
  })
  test('grant lines read Codex network and write roots', () => {
    expect(grantLines({ network: { host: 'registry.npmjs.org' }, grant_root: '~/.cache/bun' })).toEqual([{ name: 'Network access', target: 'registry.npmjs.org', glyph: 'network' }, { name: 'Write outside the workspace', target: '~/.cache/bun', glyph: 'folder' }])
  })
})

test('cards name Grok Build as Grok, like the other harnesses', () => {
  expect(agentName('grok-build')).toBe('Grok')
  expect(agentName('claude-code')).toBe('Claude')
  expect(agentName(undefined)).toBe('the agent')
})

describe('ACP cards name their target', () => {
  const acp = (tool_name: string, input: unknown, summary = '') => request(tool_name, input, [], summary)
  test('an edit with only locations shows the file in its well', () => {
    const card = approvalCard(acp('edit', { title: 'Edit file', raw: { content: 'x' }, locations: [{ path: '/repo/src/main.rs' }] }, 'edit: src/main.rs'), 'grok')
    expect(card?.title).toBe('Apply this edit?')
    expect(card?.well).toMatchObject({ kind: 'diff', diff: { path: '/repo/src/main.rs' } })
  })
  test('a specific title still leaves the path in the body', () => {
    const card = approvalCard(acp('edit', { title: "Fix the parser's EOF handling", raw: { old_string: 'a', new_string: 'b' }, locations: [{ path: '/repo/src/parse.rs' }] }, "Fix the parser's EOF handling"), 'grok')
    expect(card?.well).toMatchObject({ kind: 'diff', diff: { path: '/repo/src/parse.rs', added: 1, removed: 1 } })
  })
  test('a delete asks to delete and names the file', () => {
    const card = approvalCard(acp('delete', { title: '', raw: null, locations: [{ path: '/repo/old.rs' }] }, 'delete: old.rs'), 'grok')
    expect(card?.title).toBe('Delete this file?')
    expect(card?.well).toEqual({ kind: 'file', path: 'repo/old.rs' })
    expect(rowLabels(card)?.[0]).toBe('Delete file')
  })
  test('a move names both ends', () => {
    const card = approvalCard(acp('move', { title: '', raw: { from: '/repo/a.rs', to: '/repo/b.rs' }, locations: [{ path: '/repo/a.rs' }] }, 'move: a.rs → b.rs'), 'grok')
    expect(card?.title).toBe('Move this file?')
    expect(card?.well).toEqual({ kind: 'file', path: 'repo/a.rs → repo/b.rs' })
  })
  test('an execute shows the command its raw input nests', () => {
    const card = approvalCard(acp('execute', { title: 'Run command', raw: { command: 'bun test src/date.test.ts' }, locations: [] }, 'run: bun test src/date.test.ts'), 'grok')
    expect(card?.title).toBe('Run this command?')
    expect(card?.well).toEqual({ kind: 'command', command: 'bun test src/date.test.ts' })
  })
  test('an unclassified request shows its locations, not raw JSON', () => {
    const card = approvalCard(acp('other', { title: '', raw: { mode: 'x' }, locations: [{ path: '/repo/a.rs' }, { path: '/repo/b.rs' }] }, 'other'), 'grok')
    expect(card?.well).toEqual({ kind: 'text', text: '/repo/a.rs\n/repo/b.rs' })
  })
  test('editDiff reads the raw input an ACP card nests', () => {
    expect(editDiff({ title: 'Edit', raw: { file_path: '/repo/x.rs', old_string: 'a\nb', new_string: 'a\nc' }, locations: [] })).toMatchObject({ path: '/repo/x.rs', added: 1, removed: 1 })
    expect(editDiff({ title: 'Edit', raw: null, locations: [{ path: '/repo/y.rs' }] })).toMatchObject({ path: '/repo/y.rs', lines: [] })
  })
})

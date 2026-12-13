import { expect, test } from 'bun:test'
import { readProjectScripts } from './projectScripts.ts'

test('repository scripts contribute only a name and command, never identity or run hooks', () => {
  const script = { id: 'existing', name: ' Dev ', command: 'bun run dev --port 3000', runOnWorktreeCreate: true }
  expect(readProjectScripts(JSON.stringify({ scripts: [script] }))).toEqual([{ name: 'Dev', command: script.command }])
})

test('a command cannot hide a second submission or terminal keystroke in t3.json', () => {
  for (const command of ['ls\rwhoami', 'ls\nwhoami', 'ls\u001b[A', 'ls\u202eabc']) {
    expect(() => readProjectScripts(JSON.stringify({ scripts: [{ name: 'Show files', command }] }))).toThrow('single-line')
  }
})

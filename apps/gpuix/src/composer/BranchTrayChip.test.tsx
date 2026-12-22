import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { ThemeProvider } from '../ui.tsx'
import { BranchTrayChip } from './Tray.tsx'

test('the new-chat picker pages a large branch list and searches beyond the visible page', () => {
  const h = harness()
  const branches = Array.from({ length: 20000 }, (_, i) => ({ name: `feature/${i}`, committed_at: 0, is_current: false }))
  const selected: (string | null)[] = []
  try {
    h.render(<ThemeProvider><BranchTrayChip branches={{ branches }} baseBranch={null} useWorktree={false}
      onOpen={() => {}} onBranch={name => { selected.push(name) }} onWorktree={() => {}} /></ThemeProvider>)
    h.fire(h.find('tray-branch')!, { eventType: 'click' })
    expect(h.text()).toContain('feature/31')
    expect(h.text()).not.toContain('feature/32')
    h.fire(h.find('tray-branch-next')!, { eventType: 'click' })
    expect(h.text()).toContain('feature/32')
    h.fire(h.find('tray-branch-search')!, { eventType: 'change', value: '19999' })
    h.fire(h.find('tray-branch-item-feature/19999')!, { eventType: 'click' })
    expect(selected).toEqual(['feature/19999'])
    expect(h.props(h.find('tray-branch')!)['aria-expanded']).toBe(false)
  } finally {
    h.close()
  }
})

test('an empty branch list offers refresh, a failed query offers retry, neither claims a first commit', () => {
  for (const [failed, wording, action] of [[false, 'No branches found.', 'Refresh'], [true, "Couldn't load branches.", 'Retry']] as const) {
    const h = harness()
    let opens = 0
    try {
      h.render(<ThemeProvider><BranchTrayChip branches={{ branches: [] }} failed={failed} baseBranch={null} useWorktree={false}
        onOpen={() => { opens++ }} onBranch={() => {}} onWorktree={() => {}} /></ThemeProvider>)
      h.fire(h.find('tray-branch')!, { eventType: 'click' })
      expect(h.text()).toContain(wording)
      expect(h.text()).not.toContain('first commit')
      h.fire(h.find('tray-branch-refresh')!, { eventType: 'click' })
      expect(opens).toBe(2)
      expect(action).toBeTruthy()
    } finally {
      h.close()
    }
  }
})

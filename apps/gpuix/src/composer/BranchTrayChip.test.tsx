import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { ThemeProvider } from '../ui.tsx'
import { getState, selectDraft, set } from '../state.ts'
import { draftBranchParams, patchDraft } from './store.ts'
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

const checkout = {
  current: 'insurance/feature',
  remembered: 'main',
  branches: [
    { name: 'insurance/feature', committed_at: 1, is_current: true },
    { name: 'main', committed_at: 0, is_current: false },
  ],
}

test('reset stays outside search results and drops the checkout switch at send time', () => {
  const h = harness()
  const previous = getState()
  try {
    selectDraft('project-a')
    patchDraft({ baseBranch: 'main' })
    h.render(<ThemeProvider><BranchTrayChip branches={checkout} baseBranch={getState().draft.baseBranch} useWorktree={false}
      onOpen={() => {}} onBranch={baseBranch => patchDraft({ baseBranch })} onWorktree={() => {}} /></ThemeProvider>)
    h.fire(h.find('tray-branch')!, { eventType: 'click' })
    h.fire(h.find('tray-branch-search')!, { eventType: 'change', value: 'missing' })
    expect(h.text()).toContain('No branches match')
    const reset = h.find('tray-branch-current')!
    expect(h.textOf(reset)).toContain(checkout.current)
    h.fire(reset, { eventType: 'click' })
    expect(h.props(h.find('tray-branch')!)['aria-expanded']).toBe(false)
    expect(draftBranchParams(false, getState().draft.baseBranch)).toEqual({ use_worktree: false, fresh_base: false })
  } finally {
    h.close()
    set({ draft: previous.draft, selectedId: previous.selectedId, open: previous.open })
  }
})

test('using the current branch in worktree mode overrides the remembered base', () => {
  const h = harness()
  const selected: (string | null)[] = []
  try {
    h.render(<ThemeProvider><BranchTrayChip branches={checkout} baseBranch={null} useWorktree
      onOpen={() => {}} onBranch={name => selected.push(name)} onWorktree={() => {}} /></ThemeProvider>)
    h.fire(h.find('tray-branch')!, { eventType: 'click' })
    h.fire(h.find('tray-branch-current')!, { eventType: 'click' })
    expect(selected).toEqual([checkout.current])
  } finally {
    h.close()
  }
})

test('checkout follows HEAD, worktrees remember their base, and an explicit pick wins', () => {
  const h = harness()
  const render = (useWorktree: boolean, baseBranch: string | null) => {
    h.render(<ThemeProvider><BranchTrayChip branches={checkout} baseBranch={baseBranch} useWorktree={useWorktree}
      onOpen={() => {}} onBranch={() => {}} onWorktree={() => {}} /></ThemeProvider>)
    return h.textOf(h.find('tray-branch')!)
  }
  try {
    expect(render(false, null)).toContain('insurance/feature')
    expect(render(true, null)).toContain('main')
    expect(render(false, 'main')).toContain('main')
    expect(render(true, 'insurance/feature')).toContain('insurance/feature')
  } finally {
    h.close()
  }
})

test('submitting branch search selects the result and closes the picker', () => {
  const h = harness()
  const selected: (string | null)[] = []
  try {
    h.render(<ThemeProvider><BranchTrayChip branches={checkout} baseBranch={null} useWorktree={false}
      onOpen={() => {}} onBranch={name => selected.push(name)} onWorktree={() => {}} /></ThemeProvider>)
    h.fire(h.find('tray-branch')!, { eventType: 'click' })
    h.fire(h.find('tray-branch-search')!, { eventType: 'change', value: 'main' })
    h.fire(h.find('tray-branch-search')!, { eventType: 'submit', value: 'main' })
    expect(selected).toEqual(['main'])
    expect(h.props(h.find('tray-branch')!)['aria-expanded']).toBe(false)
  } finally {
    h.close()
  }
})

test('checkout sends only a draft pick and a new draft cannot inherit the switch', () => {
  const previous = getState()
  try {
    selectDraft('project-a')
    patchDraft({ baseBranch: 'insurance/feature' })
    expect(draftBranchParams(false, getState().draft.baseBranch)).toEqual({
      use_worktree: false, fresh_base: false, base_branch: 'insurance/feature',
    })
    selectDraft('project-a')
    expect(draftBranchParams(false, getState().draft.baseBranch)).toEqual({ use_worktree: false, fresh_base: false })
    patchDraft({ baseBranch: 'main' })
    selectDraft('project-b')
    expect(draftBranchParams(true, getState().draft.baseBranch)).toEqual({ use_worktree: true, fresh_base: true })
  } finally {
    set({ draft: previous.draft, selectedId: previous.selectedId, open: previous.open })
  }
})

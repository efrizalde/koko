// Settings › Memory (#248 §2): every scope of saved memories the daemon lists (`memory.scopes`), About you first, then each
// Pal's own. Pick one to read, search, edit or delete its entries; edits apply to new conversations.
import { useState } from 'react'
import { memoryScopeKey } from '../../../../packages/koko-client/src/pals.ts'
import { useMemoryScopes } from '../pals/memory.ts'
import { SavedMemories } from '../pals/SavedMemories.tsx'
import { muted } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'
import { PageBlock, Row, Section, SectionHeading, Select } from './controls.tsx'

const counts = new Intl.NumberFormat()

export function Memory() {
  const t = useTheme()
  const { scopes, loaded, unsupported } = useMemoryScopes()
  const [chosen, setChosen] = useState('user')
  const current = scopes.find((info) => memoryScopeKey(info.scope) === chosen) ?? scopes[0]
  if (unsupported) {
    return <PageBlock><Label color={muted(t, 0.75)}>Saved memories need a newer Koko on this machine.</Label></PageBlock>
  }
  if (!loaded || !current) {
    return <PageBlock><Label color={muted(t, 0.75)}>{loaded ? 'Nothing saved yet.' : 'Reading memories…'}</Label></PageBlock>
  }
  const options = scopes.map((info) => ({ value: memoryScopeKey(info.scope), label: info.scope.kind === 'user' ? 'About you' : info.label }))
  const entries = current.entries === 1 ? '1 memory' : `${counts.format(current.entries)} memories`
  return (
    <>
      <Section id="memory-scope" title="Whose memories">
        <Row
          title={current.scope.kind === 'user' ? 'About you' : current.label}
          description={`${entries}. ${current.scope.kind === 'user' ? 'Shared by every Pal.' : 'Only this Pal reads them.'}${current.enabled ? '' : ' Memory is off for it.'}`}
          testId="memory-scope-row"
        >
          <Select value={memoryScopeKey(current.scope)} onChange={setChosen} options={options} label="Memories of" testId="memory-scope" />
        </Row>
      </Section>
      <SectionHeading id="memory-entries" title="Saved memories" />
      <PageBlock>
        <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: 30 }}>
          <SavedMemories key={memoryScopeKey(current.scope)} scope={current.scope} testId="settings-memories" />
        </div>
      </PageBlock>
    </>
  )
}

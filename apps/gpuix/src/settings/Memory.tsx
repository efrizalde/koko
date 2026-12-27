// Settings › Memory (#248 §2): every scope of saved memories the daemon lists (`memory.scopes`), About you first, then each
// Pal's own. Pick one to read, search, edit or delete its entries; edits apply to new conversations.
import { useState } from 'react'
import { memoryScopeKey } from '../../../../packages/koko-client/src/pals.ts'
import { useMemoryScopes } from '../pals/memory.ts'
import { SavedMemories } from '../pals/SavedMemories.tsx'
import { muted } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'
import { PageBlock, Row, Section, SectionHeading, Select } from './controls.tsx'
import { SkeletonSection } from './skeletons.tsx'
import { MEMORY_NOTHING_SAVED, MEMORY_UNSUPPORTED, memoryScopeSpoken } from './memoryScopeSpoken.ts'

const counts = new Intl.NumberFormat()

export function Memory() {
  const t = useTheme()
  const { scopes, loaded, unsupported } = useMemoryScopes()
  const [chosen, setChosen] = useState('user')
  const current = scopes.find((info) => memoryScopeKey(info.scope) === chosen) ?? scopes[0]
  const name = current ? (current.scope.kind === 'user' ? 'About you' : current.label) : null
  const entries = current ? (current.entries === 1 ? '1 memory' : `${counts.format(current.entries)} memories`) : null
  const description = current ? `${entries}. ${current.scope.kind === 'user' ? 'Shared by every Pal.' : 'Only this Pal reads them.'}${current.enabled ? '' : ' Memory is off for it.'}` : null
  const announcer = <div role="status" aria-live="polite" aria-label={memoryScopeSpoken({ loaded, unsupported, name, description })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  if (unsupported) {
    return <>{announcer}<PageBlock><Label color={muted(t, 0.75)}>{MEMORY_UNSUPPORTED}</Label></PageBlock></>
  }
  if (!loaded) {
    return (
      <>
        {announcer}
        <SkeletonSection
          blockKey="memory-loading-scope"
          testId="memory-loading"
          title="Whose memories"
          label="Loading memory scopes"
          rows={[{ titleWidth: 104, descWidth: 236, control: 'select' }]}
        />
        <SkeletonSection
          blockKey="memory-loading-entries"
          title="Saved memories"
          label="Loading saved memories"
          rows={[
            { titleWidth: 152, descWidth: 296 },
            { titleWidth: 124, descWidth: 260 },
            { titleWidth: 168, descWidth: 280 },
          ]}
        />
      </>
    )
  }
  if (!current) {
    return <>{announcer}<PageBlock><Label color={muted(t, 0.75)}>{MEMORY_NOTHING_SAVED}</Label></PageBlock></>
  }
  const options = scopes.map((info) => ({ value: memoryScopeKey(info.scope), label: info.scope.kind === 'user' ? 'About you' : info.label }))
  return (
    <>
      {announcer}
      <Section id="memory-scope" title="Whose memories">
        <Row
          title={name ?? ''}
          description={description ?? ''}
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

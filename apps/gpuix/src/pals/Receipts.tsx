// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Memory receipts under a Pal's reply (#248 §2, §6): each entry a turn saved reads "Remembered: <title>" and opens the entry in
// place; every read, search and list collapses into one "Read N memories" line that opens the Pal's Memory settings. They come
// from the turn's `koko_memory` calls; the raw calls stay folded under "Worked for". Skills the turn wrote under the Pal's
// `skills/` folder read "Learned skill: <name>".
import { memo, useEffect, useMemo } from 'react'
import type { TurnGroup } from '../../../../packages/koko-client/src/transcript.ts'
import { isPalMemoryTool, palMemoryReceipts, readMemoriesLabel } from '../../../../packages/koko-client/src/pals.ts'
import { learnedSkillLabel, palSkillReceipts } from '../../../../packages/koko-client/src/palLearning.ts'
import { glyph, Icon } from '../icons.tsx'
import { muted } from '../nav/overlay.tsx'
import { raisedFill, raisedRim, useGlass } from '../platform/glass.ts'
import { hydrateToolOutput } from '../transcript/store.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { openMemoryEntry, openPalSettings, usePalForThread } from './store.ts'

const REMEMBERED = glyph('ai-brain-01')
const READ = glyph('book-open-01')
const LEARNED = glyph('ai-magic')

export const PalMemoryReceipts = memo(function PalMemoryReceipts({ group, threadId }: { group: TurnGroup; threadId: string }) {
  const pal = usePalForThread(threadId)
  if (!pal || !group.end) return null
  return <ReceiptRows group={group} threadId={threadId} palId={pal.id} homeDir={pal.home_dir} />
})

function ReceiptRows({ group, threadId, palId, homeDir }: { group: TurnGroup; threadId: string; palId: string; homeDir: string }) {
  const t = useTheme()
  const g = useGlass()
  const receipts = useMemo(() => palMemoryReceipts(
    group.work.flatMap((block) => block.kind === 'tool' && isPalMemoryTool(block.call.name)
      ? [{ name: block.call.name, input: block.call.input, output: block.output, isError: block.isError, complete: block.complete }]
      : []),
    palId,
  ), [group.work, palId])
  // "Learned skill: <name>" for each skill the turn wrote under the Pal's skills folder (#248, the upstream learning tracker).
  const skills = useMemo(() => palSkillReceipts(
    group.work.flatMap((block) => block.kind === 'tool' ? [{ name: block.call.name, input: block.call.input, isError: block.isError, complete: block.complete }] : []),
    homeDir,
  ), [group.work, homeDir])
  // A large result may be left out of the page; read it back once so the receipt can name the entry.
  useEffect(() => {
    for (const block of group.work) if (block.kind === 'tool' && block.outputOmitted && isPalMemoryTool(block.call.name)) void hydrateToolOutput(threadId, block)
  }, [threadId, group.work])
  if (!receipts.remembered.length && !receipts.read && !skills.length) return null
  const pill = {
    display: 'flex',
    alignItems: 'center',
    gap: 5,
    height: 24,
    paddingLeft: 8,
    paddingRight: 10,
    borderRadius: 7,
    borderWidth: 1,
    borderColor: raisedRim(g, t.borderLight),
    backgroundColor: raisedFill(g, 'transparent'),
    maxWidth: '100%',
  } as const
  const interactivePill = {
    ...pill,
    cursor: 'pointer' as const,
    hover: { backgroundColor: raisedFill(g, ink(t, 0.07), true) },
    focusVisible: { outlineWidth: 2, outlineColor: t.link, outlineOffset: 0 },
  }
  return (
    <div
      testId="pal-memory-receipts"
      style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 6, marginBottom: 4 }}
    >
      {receipts.remembered.map((receipt) => {
        const label = `Remembered: ${receipt.title}`
        const scope = receipt.scope
        return scope ? (
          <div
            key={`${scope.kind}:${receipt.name}`}
            testId={`pal-receipt-${receipt.name}`}
            role="button"
            tabIndex={0}
            aria-label={label}
            onClick={() => openMemoryEntry({ scope, name: receipt.name, title: receipt.title })}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openMemoryEntry({ scope, name: receipt.name, title: receipt.title }) }}
            style={interactivePill}
          >
            <Icon source={REMEMBERED} size={12} color={muted(t, 0.72)} />
            <Label color={muted(t, 0.85)} size={11.5} weight={500} lineHeight={16} truncate>{label}</Label>
          </div>
        ) : (
          <div key={`?:${receipt.name || receipt.title}`} style={pill}>
            <Icon source={REMEMBERED} size={12} color={muted(t, 0.72)} />
            <Label color={muted(t, 0.85)} size={11.5} weight={500} lineHeight={16} truncate>{label}</Label>
          </div>
        )
      })}
      {skills.map((skill) => (
        <div key={`skill:${skill.name}`} testId={`pal-receipt-skill-${skill.name}`} style={pill}>
          <Icon source={LEARNED} size={12} color={muted(t, 0.72)} />
          <Label color={muted(t, 0.85)} size={11.5} weight={500} lineHeight={16} truncate>{learnedSkillLabel(skill)}</Label>
        </div>
      ))}
      {receipts.read > 0 && (
        <div
          testId="pal-receipt-read"
          role="button"
          tabIndex={0}
          aria-label={readMemoriesLabel(receipts.read)}
          onClick={() => openPalSettings(palId, 'memory')}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(palId, 'memory') }}
          style={interactivePill}
        >
          <Icon source={READ} size={12} color={muted(t, 0.65)} />
          <Label color={muted(t, 0.78)} size={11.5} weight={500} lineHeight={16}>{readMemoriesLabel(receipts.read)}</Label>
        </div>
      )}
    </div>
  )
}

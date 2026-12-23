// The front-matter properties panel in the Markdown preview (#172). It starts folded when the
// file has several properties (#1609): the header carries the count and a short summary, and one
// click or key press opens the table. Values edit in place and
// commit on Enter or blur through `frontMatter.ts`, which rewrites only the touched entry's
// lines. Drafts are anchored to their entry's raw text, so a buffer change elsewhere keeps the
// draft; a change to the entry itself drops it instead of clobbering. Read-only files render the
// same table as plain text, with no controls.
import { useState } from 'react'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { glyph } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
const REMOVE_ITEM = glyph('minus-sign'), ADD_ITEM = glyph('add-to-list'), ADD_PROPERTY = glyph('add-square')
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { frontMatterStartsOpen, frontMatterSummary, reconcileDrafts, validateKey, type FmDraft, type FmEdit, type FrontMatterDoc } from './frontMatter.ts'
import { Chevron } from '../motion/Chevron.tsx'
import { A } from '../motion/actionGlyphs.ts'

const draftId = (draft: FmDraft) => `${draft.entryRaw}\0${draft.field}\0${draft.itemIndex ?? ''}`

export function FrontMatterProperties({ doc, editable, onApply }: {
  doc: FrontMatterDoc
  editable: boolean
  /** Apply an edit against the fresh document; returns an inline error, or null on success. */
  onApply: (edit: FmEdit) => string | null
}) {
  const t = useTheme()
  // Folded state is local to this file's panel (keyed by file in the preview). Folding only
  // unmounts the rows: drafts, errors and the add row below keep their state while folded.
  const [open, setOpen] = useState(() => frontMatterStartsOpen(doc.entries.length))
  const [drafts, setDrafts] = useState<FmDraft[]>([])
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [newKey, setNewKey] = useState('')
  const [newValue, setNewValue] = useState('')
  const [newError, setNewError] = useState<string | null>(null)
  const [addingItem, setAddingItem] = useState<{ entryRaw: string; text: string } | null>(null)

  // Drafts whose entry changed under them are gone; the rest keep their text at their new index.
  const { kept } = reconcileDrafts(doc, drafts)
  const draftFor = (entryIndex: number, field: FmDraft['field'], itemIndex?: number) =>
    kept.find((d) => d.entryIndex === entryIndex && d.field === field && d.itemIndex === itemIndex)

  const setDraft = (draft: FmDraft) => setDrafts((prev) => [...prev.filter((d) => draftId(d) !== draftId(draft)), draft])
  const clearDraft = (draft: FmDraft) => {
    setDrafts((prev) => prev.filter((d) => draftId(d) !== draftId(draft)))
    setErrors((prev) => { const next = { ...prev }; delete next[draftId(draft)]; return next })
  }
  const commit = (draft: FmDraft & { entryIndex: number }, current: string) => {
    if (draft.text === current) { clearDraft(draft); return }
    const edit: FmEdit = draft.field === 'key'
      ? { type: 'rename-key', entryIndex: draft.entryIndex, key: draft.text }
      : draft.field === 'item'
        ? { type: 'set-list-item', entryIndex: draft.entryIndex, itemIndex: draft.itemIndex ?? -1, value: draft.text }
        : { type: 'set-scalar', entryIndex: draft.entryIndex, value: draft.text }
    const error = onApply(edit)
    if (error) setErrors((prev) => ({ ...prev, [draftId(draft)]: error }))
    else clearDraft(draft)
  }
  const fieldProps = (entryIndex: number, entryRaw: string, field: FmDraft['field'], current: string, itemIndex?: number) => {
    const live = () => draftFor(entryIndex, field, itemIndex)
    return {
      value: live()?.text ?? current,
      onChange: (text: string) => setDraft({ entryRaw, field, itemIndex, text }),
      onSubmit: () => { const d = live(); if (d) commit(d, current) },
      onBlur: () => { const d = live(); if (d) commit(d, current) },
      onKeyDown: (e: { key?: string }) => { if (e.key === 'escape') { const d = live(); if (d) clearDraft(d) } },
    }
  }

  const addKey = () => {
    const error = onApply({ type: 'add-key', key: newKey, value: newValue })
    if (error) { setNewError(error); return }
    setNewKey(''); setNewValue(''); setNewError(null)
  }
  const liveNewKeyError = newKey.trim() !== '' ? validateKey(doc, newKey) : null

  const count = doc.entries.length
  const summary = frontMatterSummary(doc)
  const toggle = () => setOpen((value) => !value)
  return <div testId="fm-properties" style={{ display: 'flex', flexDirection: 'column', borderWidth: 0.6, borderColor: t.borderLight, borderRadius: 10, overflow: 'hidden' }}>
    <div testId="fm-properties-header" role="button" tabIndex={0} aria-expanded={open}
      aria-label={`Properties, ${count} ${count === 1 ? 'property' : 'properties'}${!open && summary ? `, ${summary}` : ''}`}
      onClick={toggle} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggle() }}
      style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, cursor: 'pointer',
        borderBottomWidth: open ? 0.6 : 0, borderColor: t.borderLight,
        hover: { backgroundColor: t.buttonSecondaryHover },
        focusVisible: { outlineWidth: 2, outlineOffset: -2, outlineColor: t.v('--ring') } }}>
      <Chevron open={open} size={12} color={t.textTertiary} />
      <Label color={t.textTertiary} size={11} weight={600} style={{ flexShrink: 0 }}>Properties</Label>
      {!open && summary !== '' && <Label color={t.textSecondary} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>{summary}</Label>}
      {(open || summary === '') && <div style={{ flexGrow: 1 }} />}
      <Label color={t.textTertiary} size={11} style={{ flexShrink: 0 }}>{String(count)}</Label>
    </div>
    {open && doc.entries.map((entry, entryIndex) => {
      const keyDraft = draftFor(entryIndex, 'key')
      const keyError = keyDraft ? validateKey(doc, keyDraft.text, entryIndex) ?? errors[draftId(keyDraft)] ?? null : null
      const valueDraft = draftFor(entryIndex, 'value')
      const valueError = valueDraft ? errors[draftId(valueDraft)] ?? null : null
      return <div key={`${entryIndex}:${entry.raw}`} testId={`fm-row-${entryIndex}`} style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 12, paddingRight: 8, paddingTop: 8, paddingBottom: 8, borderBottomWidth: 0.6, borderColor: t.borderLight }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
          <div style={{ width: 160, flexShrink: 0, paddingTop: editable ? 0 : 2 }}>
            {editable
              ? <TextField size="sm" mono label={`Property name ${entry.key}`} testId={`fm-key-${entryIndex}`} invalid={!!keyError}
                  {...fieldProps(entryIndex, entry.raw, 'key', entry.key)} />
              : <Label color={t.text} size={13} font={FONT_MONO} truncate>{entry.key}</Label>}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexGrow: 1, minWidth: 0 }}>
            {entry.kind === 'scalar' && (editable
              ? <TextField size="sm" label={`Value of ${entry.key}`} testId={`fm-value-${entryIndex}`} invalid={!!valueError} placeholder={entry.scalar!.type === 'null' ? 'Empty' : undefined}
                  {...fieldProps(entryIndex, entry.raw, 'value', entry.scalar!.value)} />
              : <Label color={t.text} size={13}>{entry.scalar!.value || '—'}</Label>)}
            {entry.kind === 'list' && <>
              {entry.items!.map((item, itemIndex) => {
                const itemDraft = draftFor(entryIndex, 'item', itemIndex)
                const itemError = itemDraft ? errors[draftId(itemDraft)] ?? null : null
                return <div key={itemIndex} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                    {editable
                      ? <><div style={{ flexGrow: 1, minWidth: 0 }}><TextField size="sm" label={`Item ${itemIndex + 1} of ${entry.key}`} testId={`fm-item-${entryIndex}-${itemIndex}`} invalid={!!itemError}
                            {...fieldProps(entryIndex, entry.raw, 'item', item.scalar.value, itemIndex)} /></div>
                          <IconButton size="sm" icon={REMOVE_ITEM} motion="removeItem" label={`Remove item ${itemIndex + 1} of ${entry.key}`} testId={`fm-remove-item-${entryIndex}-${itemIndex}`}
                            onClick={() => { const error = onApply({ type: 'remove-list-item', entryIndex, itemIndex }); if (error) setErrors((prev) => ({ ...prev, [`row-${entryIndex}`]: error })) }} /></>
                      : <Label color={t.text} size={13}>{`• ${item.scalar.value}`}</Label>}
                  </div>
                  {itemError && <Label color={t.red} size={12}>{itemError}</Label>}
                </div>
              })}
              {editable && (addingItem?.entryRaw === entry.raw
                ? <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                    <div style={{ flexGrow: 1, minWidth: 0 }}><TextField size="sm" autoFocus label={`New item of ${entry.key}`} testId={`fm-new-item-${entryIndex}`} placeholder="New item"
                      value={addingItem.text} onChange={(text) => setAddingItem({ entryRaw: entry.raw, text })}
                      onSubmit={() => { const error = onApply({ type: 'add-list-item', entryIndex, value: addingItem.text }); if (!error) setAddingItem(null); else setErrors((prev) => ({ ...prev, [`row-${entryIndex}`]: error })) }}
                      onKeyDown={(e: { key?: string }) => { if (e.key === 'escape') setAddingItem(null) }} /></div>
                    <Button size="sm" testId={`fm-add-item-confirm-${entryIndex}`} onClick={() => { const error = onApply({ type: 'add-list-item', entryIndex, value: addingItem.text }); if (!error) setAddingItem(null); else setErrors((prev) => ({ ...prev, [`row-${entryIndex}`]: error })) }}>Add</Button>
                    <Button size="sm" variant="ghost" onClick={() => setAddingItem(null)}>Cancel</Button>
                  </div>
                : <div><Button size="sm" variant="ghost" icon={ADD_ITEM} motion="addItem" testId={`fm-add-item-${entryIndex}`} onClick={() => setAddingItem({ entryRaw: entry.raw, text: '' })}>Add item</Button></div>)}
            </>}
            {entry.kind === 'readonly' && <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
              {(entry.display || '—').split('\n').map((line, i) => <Label key={i} color={t.textSecondary} size={12} font={FONT_MONO}>{line || ' '}</Label>)}
              {editable && <Label color={t.textTertiary} size={11}>Edit this value in Source.</Label>}
            </div>}
          </div>
          {editable && <IconButton size="sm" icon={A.removeProperty} motion="removeProperty" label={`Remove property ${entry.key}`} testId={`fm-remove-key-${entryIndex}`}
            onClick={() => { const error = onApply({ type: 'remove-key', entryIndex }); if (error) setErrors((prev) => ({ ...prev, [`row-${entryIndex}`]: error })) }} />}
        </div>
        {keyError && <Label color={t.red} size={12}>{keyError}</Label>}
        {valueError && <Label color={t.red} size={12}>{valueError}</Label>}
        {errors[`row-${entryIndex}`] && <Label color={t.red} size={12}>{errors[`row-${entryIndex}`]}</Label>}
      </div>
    })}
    {open && editable && <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 10 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <div style={{ width: 160, flexShrink: 0 }}><TextField size="sm" mono label="New property name" testId="fm-add-key" placeholder="Property" invalid={!!(newError ?? liveNewKeyError)}
          value={newKey} onChange={(text) => { setNewKey(text); setNewError(null) }} onSubmit={addKey} /></div>
        <div style={{ flexGrow: 1, minWidth: 0 }}><TextField size="sm" label="New property value" testId="fm-add-value" placeholder="Value"
          value={newValue} onChange={setNewValue} onSubmit={addKey} /></div>
        <Button size="sm" icon={ADD_PROPERTY} motion="addProperty" testId="fm-add-button" onClick={addKey}>Add</Button>
      </div>
      {(newError ?? liveNewKeyError) && <Label color={t.red} size={12}>{newError ?? liveNewKeyError}</Label>}
    </div>}
  </div>
}

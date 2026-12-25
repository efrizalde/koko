// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Files on a Pal group message (#248): the chips under a message (what the user attached, or the files a plan step made)
// and the composer's strip of files waiting to be sent, each with a remove button.
import type { PalGroupAttachment } from '../../../../../packages/koko-client/src/types.ts'
import { fileSize } from '../../../../../packages/koko-client/src/palGroupConversations.ts'
import { G } from '../../composer/glyphs.ts'
import { Icon } from '../../icons.tsx'
import { IconButton } from '../../kit/IconButton.tsx'
import { muted } from '../../nav/overlay.tsx'
import { N } from '../../nav/glyphs.ts'
import { ink, Label, useTheme } from '../../ui.tsx'

function Chip({ label, detail, testId, onRemove }: { label: string; detail?: string; testId: string; onRemove?: () => void }) {
  const t = useTheme()
  return (
    <div testId={testId} style={{ display: 'flex', alignItems: 'center', gap: 6, height: 26, paddingLeft: 8, paddingRight: onRemove ? 2 : 10, borderRadius: 8, backgroundColor: ink(t, 0.06), maxWidth: 260 }}>
      <Icon source={onRemove || detail ? G.paperclip : N.file} size={13} color={muted(t, 0.7)} />
      <Label color={t.text} size={12} truncate style={{ flexShrink: 1 }}>{label}</Label>
      {detail && <Label color={muted(t, 0.6)} size={11}>{detail}</Label>}
      {onRemove && <IconButton icon={N.x} size="sm" label={`Remove ${label}`} testId={`${testId}-remove`} onClick={onRemove} />}
    </div>
  )
}

/** What the user attached to a message. */
export function MessageAttachments({ attachments, testId }: { attachments: readonly PalGroupAttachment[]; testId: string }) {
  if (attachments.length === 0) return null
  return (
    <div testId={testId} style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {attachments.map((attachment) => (
        <Chip key={attachment.asset_id} label={attachment.name} detail={fileSize(attachment.size)} testId={`${testId}-${attachment.asset_id}`} />
      ))}
    </div>
  )
}

/** The files a plan step made or changed, in the plan's folder. */
export function StepFiles({ files, testId }: { files: readonly string[]; testId: string }) {
  if (files.length === 0) return null
  return (
    <div testId={testId} style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {files.map((file) => <Chip key={file} label={file} testId={`${testId}-${file}`} />)}
    </div>
  )
}

/** The composer's files, waiting to be sent. */
export function ComposerAttachments({ attachments, onRemove }: { attachments: readonly PalGroupAttachment[]; onRemove: (assetId: string) => void }) {
  if (attachments.length === 0) return null
  return (
    <div testId="group-composer-attachments" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {attachments.map((attachment) => (
        <Chip
          key={attachment.asset_id}
          label={attachment.name}
          detail={fileSize(attachment.size)}
          testId={`group-composer-attachment-${attachment.asset_id}`}
          onRemove={() => onRemove(attachment.asset_id)}
        />
      ))}
    </div>
  )
}

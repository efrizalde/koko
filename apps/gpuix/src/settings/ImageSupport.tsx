// Settings › Agent providers › Image/Audio support. A model its harness
// calls incapable stops that modality's attachments before they are sent;
// declaring support here overrides that report for the next send. Models
// with no report never block, so they need no row.
import { audioSupportRows, imageSupportRows, withAudioSupport, withImageSupport } from '../../../../packages/koko-client/src/imageSupport.ts'
import { useNav } from '../nav/store.ts'
import { Switch } from '../kit/Switch.tsx'
import { Row, Section } from './controls.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'

function SupportSection({ modality }: { modality: 'image' | 'audio' }) {
  const { settings: s } = useSettings()
  const providers = useNav((state) => state.providers)
  if (!s) return null
  const rows = modality === 'image' ? imageSupportRows(providers, s.providers) : audioSupportRows(providers, s.providers)
  if (rows.length === 0) return null
  const declare = (kind: (typeof rows)[number]['kind'], modelId: string, resolvedId: string | null, reported: boolean | null, value: boolean) => {
    const settings = latestSettings()
    if (!settings) return
    const provider = settings.providers[kind] ?? { env: {} }
    const next =
      modality === 'image'
        ? { model_image_input: withImageSupport(provider.model_image_input, modelId, reported, value, resolvedId) }
        : { model_audio_input: withAudioSupport(provider.model_audio_input, modelId, reported, value, resolvedId) }
    void updateSettings({ providers: { ...settings.providers, [kind]: { ...provider, ...next } } })
  }
  const words =
    modality === 'image'
      ? { title: 'Image support', incapable: 'unable to see images', noun: 'image attachments', reported: 'Reported text-only', able: 'Declared able to see images', unable: 'Declared text-only', aria: 'can see images' }
      : { title: 'Audio support', incapable: 'unable to hear audio', noun: 'audio attachments', reported: 'Reported unable to hear audio', able: 'Declared able to hear audio', unable: 'Declared unable to hear audio', aria: 'can hear audio' }
  return (
    <Section id={modality === 'image' ? 'image-support' : 'audio-support'} title={words.title}>
      <Row title="" description={`These models are reported as ${words.incapable}, so ${words.noun} stop before sending. Declare support when the report is wrong; it applies to the next send.`} />
      {rows.map((row) => (
        <Row key={`${row.kind}:${row.modelId}`} title={row.modelName}
          description={`${row.providerName} · ${row.override === null ? words.reported : row.effective ? words.able : words.unable}`}>
          <Switch aria-label={`${row.modelName} ${words.aria}`} testId={`settings-${modality}-support-${row.kind}-${row.modelId}`}
            checked={row.effective} onCheckedChange={(value) => declare(row.kind, row.modelId, row.resolvedId, row.reported, value)} />
        </Row>
      ))}
    </Section>
  )
}

export function ImageSupportSection() {
  return <SupportSection modality="image" />
}

export function AudioSupportSection() {
  return <SupportSection modality="audio" />
}

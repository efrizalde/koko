// Settings › Agent providers › Image support. A model its harness calls
// text-only stops image attachments before they are sent; declaring support
// here overrides that report for the next send. Models with no report never
// block, so they need no row.
import { imageSupportRows, withImageSupport } from '../../../../packages/koko-client/src/imageSupport.ts'
import { useNav } from '../nav/store.ts'
import { Switch } from '../kit/Switch.tsx'
import { Row, Section } from './controls.tsx'
import { latestSettings, updateSettings, useSettings } from './store.ts'

export function ImageSupportSection() {
  const { settings: s } = useSettings()
  const providers = useNav((state) => state.providers)
  if (!s) return null
  const rows = imageSupportRows(providers, s.providers)
  if (rows.length === 0) return null
  const declare = (kind: (typeof rows)[number]['kind'], modelId: string, reported: boolean | null, value: boolean) => {
    const settings = latestSettings()
    if (!settings) return
    const provider = settings.providers[kind] ?? { env: {} }
    const model_image_input = withImageSupport(provider.model_image_input, modelId, reported, value)
    void updateSettings({ providers: { ...settings.providers, [kind]: { ...provider, model_image_input } } })
  }
  return (
    <Section id="image-support" title="Image support">
      <Row title="" description="These models are reported as unable to see images, so image attachments stop before sending. Declare support when the report is wrong; it applies to the next send." />
      {rows.map((row) => (
        <Row key={`${row.kind}:${row.modelId}`} title={row.modelName}
          description={`${row.providerName} · ${row.override === null ? 'Reported text-only' : row.effective ? 'Declared able to see images' : 'Declared text-only'}`}>
          <Switch aria-label={`${row.modelName} can see images`} testId={`settings-image-support-${row.kind}-${row.modelId}`}
            checked={row.effective} onCheckedChange={(value) => declare(row.kind, row.modelId, row.reported, value)} />
        </Row>
      ))}
    </Section>
  )
}

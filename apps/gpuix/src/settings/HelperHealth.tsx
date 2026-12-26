// The persistent helper-model health notice in Settings (#297). It reads
// `helper_models.health` (real requests only, in memory on the daemon) and
// follows `helper_models.health_changed`, so it appears within one real
// request of a configuration failure and clears on the next success. It
// names the affected features, each candidate's reason, and the substitute
// that generated instead; the actions open provider settings or change the
// title agent beside it.
import { useEffect, useState } from 'react'
import { HELPER_HEALTH_CHANGED_NOTIFICATION } from '../../../../packages/koko-client/src/types.ts'
import { getClient, useApp } from '../state.ts'
import { providerLabel } from '../sidebar/model.ts'
import { Label, useTheme } from '../ui.tsx'
import { Badge } from '../kit/Badge.tsx'
import { Button } from '../kit/Button.tsx'
import { Row } from './controls.tsx'
import { useResource } from './resource.ts'
import { openSettingsTab } from './SettingsScreen.tsx'
import { candidateLine, helperHealthSpoken, helperHealthTitle } from './helperHealthModel.ts'

export function HelperHealthNotice() {
  const t = useTheme()
  const open = useApp((s) => s.status === 'open')
  const health = useResource('helper_models.health', {})
  const refresh = health.refresh
  useEffect(() => {
    const client = getClient()
    if (!open || !client) return
    return client.onNotification(HELPER_HEALTH_CHANGED_NOTIFICATION, () => refresh())
  }, [open, refresh])
  const candidates = health.data?.candidates ?? []
  const [hadNotice, setHadNotice] = useState(false)
  if (candidates.length > 0 && !hadNotice) setHadNotice(true)
  const announcer = <div testId="settings-helper-health-announcer" role="status" aria-live="polite" aria-label={helperHealthSpoken(candidates, providerLabel, hadNotice)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  return (
    <>
      {announcer}
      {candidates.length > 0 && (
        <Row
          testId="settings-helper-health"
          title={helperHealthTitle(candidates)}
          description={
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {candidates.map((candidate) => (
                <Label key={candidate.kind} color={t.textSecondary} size={14} lineHeight={21.7}>
                  {candidateLine(candidate, providerLabel)}
                </Label>
              ))}
            </div>
          }
        >
          <Badge variant="warning">Helper</Badge>
          <Button testId="settings-helper-health-providers" size="sm" variant="ghost" label="Open agent provider settings" onClick={() => openSettingsTab('agents')}>
            Providers
          </Button>
        </Row>
      )}
    </>
  )
}

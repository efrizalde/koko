// Step 1 of 4 (Agents & Tools): fullscreen Gargantua Orbital Capture stage with a minimal
// anchored detail card beside the selected agent capsule and a quiet bottom-right tools strip.
import { useWindowSize } from '@gpuix/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { hasSignIn } from '../../../../packages/koko-client/src/machineAgents.ts'
import { plainSentence } from '../../../../packages/koko-client/src/problems.ts'
import type { AccountSummary, McpGatewayFoundServer, ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { showDialog } from '../dialogs/store.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { popTransform } from '../kit/Pop.tsx'
import { N } from '../nav/glyphs.ts'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { Menu, MenuItem, MenuSeparator, Tip } from '../nav/overlay.tsx'
import { toastProblem } from '../problems/toast.ts'
import { latestError, setProviderEnabled, updateSettings, useSettings, useSettingsConnection } from '../settings/store.ts'
import { toast } from '../shell/toasts.tsx'
import { getClient } from '../state.ts'
import { useAccounts, useAccountsFeed } from '../usage/accounts.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import {
  agents,
  assumeReady,
  cursorSetup,
  openSheet,
  recheck,
  saveDefaultAgent,
  setDefaultAgent,
  signInWithBrowser,
  startDetection,
  stopWatching,
  useAgents,
  watchLogins,
  type Agent,
} from './agentsStore.ts'
import { goFrom, useFlow } from './flow.ts'
import { continueLabel, STATE_WORD, type AgentState } from './model.ts'
import { createPress } from './once.ts'
import {
  computeAgentCardPosition,
  computeAgentsStageRect,
  computeOrbitalGeometry,
  computeOrbitalPlacements,
  OrbitalCapture,
} from './OrbitalCapture.tsx'
import { SceneHeading, useScenePrimary } from './sceneKit.tsx'
import { StepFooter } from './StepFooter.tsx'
import { TerminalSheet } from './TerminalSheet.tsx'
import { STEP_BAR_H } from './Welcome.tsx'

const CARD_W = 258
const CARD_EST_H = 152

function cleanVersion(version: string | null, name: string): string | null {
  if (!version) return null
  const semver = /v?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?)/.exec(version)
  if (semver) return `v${semver[1]}`
  const stripped = version.replace(new RegExp(`\\s*\\(${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)\\s*$`, 'i'), '').trim()
  return stripped || null
}

function statusPillTone(state: AgentState, isDefault: boolean, dark: boolean) {
  if (isDefault) return { dot: dark ? KOKO_COLORS.lime : '#526D28', text: dark ? KOKO_COLORS.lime : '#526D28', bg: dark ? 'rgba(216, 247, 149, 0.12)' : 'rgba(82, 109, 40, 0.10)' }
  if (state === 'ready') return { dot: dark ? '#40C977' : '#008A38', text: dark ? '#40C977' : '#008A38', bg: dark ? 'rgba(64, 201, 119, 0.12)' : 'rgba(0, 138, 56, 0.10)' }
  if (state === 'signin' || state === 'unknown' || state === 'models' || state === 'waiting' || state === 'installing') {
    return { dot: dark ? '#3B82F6' : '#0169CC', text: dark ? '#7EB4FF' : '#0169CC', bg: dark ? 'rgba(59, 130, 246, 0.14)' : 'rgba(1, 105, 204, 0.10)' }
  }
  if (state === 'update') return { dot: dark ? '#FA423E' : '#BA2623', text: dark ? '#FF7B78' : '#BA2623', bg: dark ? 'rgba(250, 66, 62, 0.14)' : 'rgba(186, 38, 35, 0.10)' }
  return { dot: dark ? '#6E6E77' : '#8A8A82', text: dark ? '#A1A1AA' : '#66665F', bg: dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(21, 21, 21, 0.06)' }
}

export function AgentsScene() {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const size = useWindowSize({ intervalMs: 300 })
  const width = size?.width ?? 1440
  const height = size?.height ?? 900
  const current = useFlow((s) => s.scene === 'agents')
  const view = useAgents()
  const allAccounts = useAccounts()
  const { settings } = useSettings()
  const sheet = agents.use((s) => s.sheet)

  useAccountsFeed()
  useSettingsConnection()
  useEffect(() => {
    startDetection()
    watchLogins()
    return () => { stopWatching() }
  }, [])

  // Selected agent whose anchored card is open beside its capsule (null dismisses the card).
  const [selectedKind, setSelectedKind] = useState<ProviderKind | null>('claude-code')
  const pickedOnce = useRef(false)
  useEffect(() => {
    if (!pickedOnce.current && view.default) {
      pickedOnce.current = true
      setSelectedKind(view.default)
    }
  }, [view.default])

  // Auto-discover MCP servers from existing Claude Code / Codex / OpenCode settings.
  const [mcpFound, setMcpFound] = useState<McpGatewayFoundServer[]>([])
  const [mcpAdded, setMcpAdded] = useState<Record<string, boolean>>({})
  const [mcpBusy, setMcpBusy] = useState<string | null>(null)
  useEffect(() => {
    const client = getClient()
    if (!client) return
    let live = true
    void client.call('mcp_gateway.found', {}).then((res) => {
      if (!live) return
      const byName = new Map<string, McpGatewayFoundServer>()
      for (const s of res.servers ?? []) {
        const prev = byName.get(s.name.toLowerCase())
        if (!prev || (!prev.added && s.added)) byName.set(s.name.toLowerCase(), s)
      }
      const list = [...byName.values()]
      setMcpFound(list)
      const initial: Record<string, boolean> = {}
      for (const s of list) if (s.added) initial[`${s.harness}:${s.name}`] = true
      setMcpAdded(initial)
    }).catch(() => { /* daemon without MCP gateway */ })
    return () => { live = false }
  }, [])

  const toggleFoundMcp = async (entry: McpGatewayFoundServer) => {
    const key = `${entry.harness}:${entry.name}`
    const client = getClient()
    if (!client || mcpBusy) return
    const already = !!mcpAdded[key]
    setMcpBusy(key)
    try {
      if (!already) {
        await client.call('mcp_gateway.set_enabled', { enabled: true })
        await client.call('mcp_gateway.save_server', {
          server: { ...entry.server, enabled: true },
          previous_name: null,
          found: { harness: entry.harness, name: entry.name },
        })
        setMcpAdded((prev) => ({ ...prev, [key]: true }))
      } else {
        await client.call('mcp_gateway.remove_server', { name: entry.server.name })
        setMcpAdded((prev) => ({ ...prev, [key]: false }))
      }
    } catch (error) {
      toastProblem(error, { action: `update MCP server ${entry.name}` })
    } finally {
      setMcpBusy(null)
    }
  }

  const accountCounts = useMemo(() => {
    const counts: Partial<Record<ProviderKind, number>> = {}
    for (const a of allAccounts) {
      if (a.status === 'signed_in') counts[a.provider.kind] = (counts[a.provider.kind] ?? 0) + 1
    }
    return counts
  }, [allAccounts])

  const selectedAgent = selectedKind ? (view.list.find((a) => a.kind === selectedKind) ?? null) : null
  const selectedAccounts = useMemo(
    () => (selectedAgent ? allAccounts.filter((a) => a.provider.kind === selectedAgent.kind) : []),
    [allAccounts, selectedAgent],
  )
  const isDefault = selectedAgent ? view.default === selectedAgent.kind : false

  // Keyboard shortcuts: D promotes selected ready agent to default; Escape dismisses the anchored card.
  useEffect(() => {
    if (!current || sheet) return
    return addWindowKeyHandler((event) => {
      if (event.key === 'escape' && selectedKind) {
        setSelectedKind(null)
        return true
      }
      if ((event.key === 'd' || event.key === 'D') && !event.modifiers?.cmd && !event.modifiers?.ctrl && selectedAgent) {
        if (selectedAgent.state === 'ready' && view.default !== selectedAgent.kind) {
          setDefaultAgent(selectedAgent.kind)
          return true
        }
      }
      return false
    })
  }, [current, sheet, selectedKind, selectedAgent, view.default])

  const press = useRef(createPress()).current
  const cont = () => press(() => {
    void saveDefaultAgent(view.default).then((saved) => {
      if (!saved) toast.error('Couldn’t save your default agent.', { id: 'settings-save', description: 'Choose it in Settings › General.' })
    })
    goFrom('agents', 'projects')
  })
  const ready = view.ready.length
  useScenePrimary('agents', ready > 0 && !sheet ? cont : null)

  const { width: stageW, height: stageH } = computeAgentsStageRect(width, height)
  const geo = useMemo(() => computeOrbitalGeometry(stageW, stageH), [stageW, stageH])
  const placements = useMemo(() => computeOrbitalPlacements(view.list, view.default, geo), [view.list, view.default, geo])
  const selectedPlacement = selectedAgent ? (placements.find((p) => p.kind === selectedAgent.kind) ?? null) : null
  const cardPos = selectedPlacement ? computeAgentCardPosition(selectedPlacement, geo, CARD_W, CARD_EST_H) : null

  const importedMcpCount = Object.values(mcpAdded).filter(Boolean).length
  const autoUpdate = settings?.auto_update_harnesses ?? false
  const tellKoko = settings?.tell_agents_about_koko ?? true
  const hudBg = dark ? 'rgba(20, 20, 23, 0.95)' : 'rgba(255, 255, 255, 0.96)'

  // The heading subline already carries the orbit count and default; the footer only adds the MCP count.
  const summaryParts = [
    importedMcpCount > 0 ? `${importedMcpCount} MCP` : null,
  ].filter(Boolean)

  return (
    <div
      testId="onboarding-agents"
      style={{
        position: 'absolute',
        left: 0,
        top: STEP_BAR_H,
        right: 0,
        bottom: 0,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <SceneHeading id="agents" label="Capture your agents">
        <div style={{ width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      </SceneHeading>

      <div style={{ position: 'relative', flexGrow: 1, minHeight: 0 }}>
        <OrbitalCapture
          agents={view.list}
          defaultKind={view.default}
          selectedKind={selectedKind}
          accountCounts={accountCounts}
          width={stageW}
          height={stageH}
          active={current && !sheet}
          onSelect={(kind) => setSelectedKind((prev) => (prev === kind ? null : kind))}
          onPromoteDefault={(kind) => setDefaultAgent(kind)}
          onBackgroundClick={() => setSelectedKind(null)}
        />

        {/* Anchored compact detail card right beside the selected capsule */}
        {selectedAgent && cardPos && (
          <div
            style={{
              position: 'absolute',
              left: cardPos.x,
              top: cardPos.y,
            }}
          >
            <AgentCard
              key={selectedAgent.kind}
              agent={selectedAgent}
              isDefault={isDefault}
              accounts={selectedAccounts}
              disabledProviders={settings?.disabled_providers}
              hudBg={hudBg}
            />
          </div>
        )}

        {/* Quiet bottom-right global tools strip */}
        <div
          testId="onboarding-tools-strip"
          style={{
            position: 'absolute',
            right: 24,
            bottom: 18,
            height: 32,
            paddingLeft: 6,
            paddingRight: 6,
            borderRadius: 10,
            backgroundColor: hudBg,
            borderWidth: 1,
            borderColor: t.cardEdge,
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'center',
            gap: 2,
          }}
        >
          <Menu
            side="top"
            align="end"
            width={240}
            testId="onboarding-mcp-menu"
            trigger={(open) => (
              <Tip label="MCP gateway servers" side="top" disabled={open}>
                <div
                  role="button"
                  tabIndex={0}
                  aria-label="MCP gateway servers"
                  style={{
                    height: 24,
                    paddingLeft: 7,
                    paddingRight: 7,
                    borderRadius: 6,
                    display: 'flex',
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 5,
                    cursor: 'pointer',
                    backgroundColor: open ? t.hover : 'transparent',
                    hover: { backgroundColor: t.hover },
                  }}
                >
                  <Icon source={N.server} size={13} color={importedMcpCount > 0 ? t.text : t.iconSecondary} style={{ pointerEvents: 'none' }} />
                  <Label color={importedMcpCount > 0 ? t.text : t.textSecondary} size={11.5} lineHeight={15} weight={500} style={{ whiteSpace: 'nowrap', pointerEvents: 'none' }}>
                    {mcpFound.length > 0 ? (importedMcpCount > 0 ? `${importedMcpCount}/${mcpFound.length}` : String(mcpFound.length)) : '0'}
                  </Label>
                </div>
              </Tip>
            )}
          >
            {mcpFound.length > 0 ? (
              mcpFound.map((entry) => {
                const key = `${entry.harness}:${entry.name}`
                return (
                  <MenuItem
                    key={key}
                    id={key}
                    testId={`onboarding-mcp-${entry.name}`}
                    label={entry.name}
                    checked={!!mcpAdded[key]}
                    keepOpen
                    disabled={mcpBusy === key}
                    onSelect={() => void toggleFoundMcp(entry)}
                  />
                )
              })
            ) : (
              <MenuItem id="none" label="No MCP servers found" disabled onSelect={() => {}} />
            )}
          </Menu>

          <div style={{ width: 1, height: 14, backgroundColor: t.borderLight, marginLeft: 3, marginRight: 3 }} />

          <Tip label={autoUpdate ? 'Auto-update CLIs: On' : 'Auto-update CLIs: Off'} side="top">
            <IconButton
              testId="onboarding-auto-update-harnesses"
              size="sm"
              icon={N.autoUpdateClis}
              label="Auto-update agent CLIs"
              active={autoUpdate}
              onClick={() => void updateSettings({ auto_update_harnesses: !autoUpdate })}
            />
          </Tip>

          <Tip label={tellKoko ? 'Koko context for agents: On' : 'Koko context for agents: Off'} side="top">
            <IconButton
              testId="onboarding-tell-agents"
              size="sm"
              icon={N.tellAgents}
              label="Tell agents about Koko"
              active={tellKoko}
              onClick={() => void updateSettings({ tell_agents_about_koko: !tellKoko })}
            />
          </Tip>

          <Tip label="Dock ACP agent (Goose, Gemini CLI…)" side="top">
            <IconButton
              testId="onboarding-acp-dock"
              size="sm"
              icon={N.plus}
              label="Dock ACP agent"
              onClick={() => toast('More agents via ACP', { description: 'Add Goose, Gemini CLI, and custom ACP agents anytime in Settings › Agent providers.' })}
            />
          </Tip>
        </div>
      </div>

      <StepFooter
        backLabel="Welcome"
        onBack={() => goFrom('agents', 'hero')}
        summary={summaryParts.join(' · ')}
        primaryLabel={continueLabel(ready)}
        primaryTestId="agents-continue"
        primaryDisabled={ready === 0}
        onPrimary={cont}
      />

      <TerminalSheet />
    </div>
  )
}

function AgentCard({
  agent,
  isDefault,
  accounts,
  disabledProviders,
  hudBg,
}: {
  agent: Agent
  isDefault: boolean
  accounts: readonly AccountSummary[]
  disabledProviders?: readonly ProviderKind[]
  hudBg: string
}) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const { kind, state, name } = agent
  const cli = kind !== 'cursor'
  const canMultiAccount = hasSignIn(kind) && kind !== 'cursor' && kind !== 'antigravity'
  const enabled = !disabledProviders?.includes(kind)
  const primaryAccount = accounts.find((a) => a.status === 'signed_in') ?? accounts[0]
  const ver = cleanVersion(agent.version, name)
  const pill = statusPillTone(state, isDefault, dark)
  const accentInk = dark ? KOKO_COLORS.lime : '#526D28'

  const statusNote = state === 'update'
    ? (agent.reason ? plainSentence(agent.reason.replace(/\s+/g, ' ')) : 'Update available for this CLI.')
    : state === 'waiting'
      ? (agent.progress ?? 'Finish signing in, then return here.')
      : state === 'missing'
        ? (kind === 'cursor' ? 'Cursor SDK is not installed yet.' : 'CLI not installed on this machine.')
        : state === 'signin'
          ? 'Sign in to bring into active orbit.'
          : state === 'unknown'
            ? 'CLI found. Verify sign-in or mark ready.'
            : state === 'models'
              ? 'Configure a provider inside this agent.'
              : null

  const showAccountRow = accounts.length > 0 || (canMultiAccount && state !== 'missing')
  const showFooter = state !== 'checking'

  return (
    <div
      testId="onboarding-agent-hud"
      paintTransform={popTransform()}
      style={{
        width: CARD_W,
        borderRadius: 12,
        backgroundColor: hudBg,
        borderWidth: 1,
        borderColor: t.cardEdge,
        padding: 12,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      {/* 1. Header: mark, name + clean version, compact status pill */}
      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 9 }}>
        <div
          style={{
            width: 32,
            height: 32,
            borderRadius: 8,
            backgroundColor: t.surface,
            borderWidth: 1,
            borderColor: t.borderLight,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}
        >
          <ProviderMark kind={kind} size={18} />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
          <Label color={t.text} size={13.5} lineHeight={17} weight={600} truncate>{name}</Label>
          {ver && <Label color={t.textTertiary} size={11} lineHeight={14} truncate>{ver}</Label>}
        </div>

        <div
          style={{
            height: 22,
            paddingLeft: 7,
            paddingRight: 8,
            borderRadius: 11,
            backgroundColor: pill.bg,
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'center',
            gap: 5,
            flexShrink: 0,
          }}
        >
          <div style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: pill.dot }} />
          <Label color={pill.text} size={10.5} lineHeight={14} weight={600} style={{ whiteSpace: 'nowrap' }}>
            {STATE_WORD[state]}
          </Label>
        </div>
      </div>

      {/* 2. Compact readable detail rows */}
      {(showAccountRow || state === 'ready' || statusNote) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
          {showAccountRow && (
            <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 7, minHeight: 24 }}>
              <Icon source={N.users} size={13} color={t.iconSecondary} style={{ flexShrink: 0 }} />
              <Label
                color={primaryAccount?.identity?.email || primaryAccount?.name ? t.text : t.textTertiary}
                size={12}
                lineHeight={16}
                truncate
                style={{ flexGrow: 1, minWidth: 0 }}
              >
                {primaryAccount?.identity?.email ?? primaryAccount?.name ?? 'No account connected'}
              </Label>
              <Menu
                side="bottom"
                align="end"
                width={236}
                trigger={(open) => (
                  <Tip label={accounts.length > 0 ? 'Manage accounts' : 'Add account'} side="top" disabled={open}>
                    <div
                      testId={`agent-accounts-${kind}`}
                      role="button"
                      tabIndex={0}
                      aria-label="Manage accounts"
                      style={{
                        height: 22,
                        paddingLeft: accounts.length > 1 ? 6 : 4,
                        paddingRight: accounts.length > 1 ? 6 : 4,
                        borderRadius: 6,
                        display: 'flex',
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 3,
                        cursor: 'pointer',
                        backgroundColor: open ? t.hover : 'transparent',
                        hover: { backgroundColor: t.hover },
                        flexShrink: 0,
                      }}
                    >
                      {accounts.length > 1 && (
                        <Label color={t.textSecondary} size={10.5} lineHeight={14} weight={600} style={{ pointerEvents: 'none' }}>
                          {`+${accounts.length - 1}`}
                        </Label>
                      )}
                      <Icon source={accounts.length > 0 ? N.ellipsis : N.plus} size={13} color={t.iconSecondary} style={{ pointerEvents: 'none' }} />
                    </div>
                  </Tip>
                )}
              >
                {accounts.map((acct) => (
                  <MenuItem
                    key={`${acct.provider.kind}:${acct.provider.instance}`}
                    id={`${acct.provider.kind}:${acct.provider.instance}`}
                    label={acct.identity?.email ?? acct.name}
                    detail={acct.is_default ? 'Primary' : undefined}
                    checked={acct.status === 'signed_in'}
                    disabled
                    onSelect={() => {}}
                  />
                ))}
                {accounts.length > 0 && canMultiAccount && <MenuSeparator />}
                {canMultiAccount && (
                  <MenuItem
                    id="add"
                    icon={N.plus}
                    label="Add account"
                    onSelect={() => showDialog({ kind: 'account', provider: kind })}
                  />
                )}
              </Menu>
            </div>
          )}

          {state === 'ready' && (
            isDefault ? (
              <div
                testId="agent-default-pinned"
                style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 7, minHeight: 22 }}
              >
                <Icon source={N.pinFilled} size={13} color={accentInk} style={{ flexShrink: 0 }} />
                <Label color={accentInk} size={12} lineHeight={16} weight={500} style={{ flexGrow: 1 }}>
                  Default for new chats
                </Label>
                <Label color={t.textTertiary} size={11} lineHeight={14}>Inner orbit</Label>
              </div>
            ) : (
              <div
                testId="agent-make-default"
                role="button"
                tabIndex={0}
                onClick={() => setDefaultAgent(kind)}
                onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setDefaultAgent(kind) }}
                style={{
                  display: 'flex',
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 7,
                  height: 26,
                  paddingLeft: 6,
                  paddingRight: 6,
                  marginLeft: -6,
                  marginRight: -6,
                  borderRadius: 6,
                  cursor: 'pointer',
                  hover: { backgroundColor: t.hover },
                }}
              >
                <Icon source={N.pin} size={13} color={t.iconSecondary} style={{ flexShrink: 0, pointerEvents: 'none' }} />
                <Label color={t.text} size={12} lineHeight={16} style={{ flexGrow: 1, pointerEvents: 'none' }}>
                  Set as default
                </Label>
                <div
                  style={{
                    height: 18,
                    paddingLeft: 5,
                    paddingRight: 5,
                    borderRadius: 4,
                    backgroundColor: t.surface,
                    borderWidth: 1,
                    borderColor: t.borderLight,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    pointerEvents: 'none',
                  }}
                >
                  <Label color={t.textTertiary} size={10} lineHeight={13} weight={600}>D</Label>
                </div>
              </div>
            )
          )}

          {statusNote && (
            <Label color={t.textSecondary} size={11.5} lineHeight={16} style={{ whiteSpace: 'normal' }}>
              {statusNote}
            </Label>
          )}
        </div>
      )}

      {/* 3. Footer action bar */}
      {showFooter && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            borderTopWidth: 1,
            borderColor: t.borderLight,
            paddingTop: 8,
            width: '100%',
          }}
        >
          <div style={{ flexGrow: 1, minWidth: 0, display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            {state === 'ready' && disabledProviders && (
              <Tip label="Include in new threads" side="top">
                <div
                  testId={`onboarding-agent-enabled-${kind}`}
                  role="button"
                  tabIndex={0}
                  aria-pressed={enabled}
                  onClick={() => {
                    void setProviderEnabled(kind, !enabled).then(() => {
                      const error = latestError()
                      if (error) toastProblem(error.error, { action: `save the choice for ${name}` })
                    })
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'enter' || e.key === 'space') {
                      void setProviderEnabled(kind, !enabled).then(() => {
                        const error = latestError()
                        if (error) toastProblem(error.error, { action: `save the choice for ${name}` })
                      })
                    }
                  }}
                  style={{
                    height: 24,
                    paddingLeft: 7,
                    paddingRight: 9,
                    borderRadius: 6,
                    backgroundColor: enabled ? (dark ? 'rgba(216, 247, 149, 0.10)' : 'rgba(82, 109, 40, 0.08)') : t.surface,
                    borderWidth: 1,
                    borderColor: enabled ? (dark ? 'rgba(216, 247, 149, 0.25)' : 'rgba(82, 109, 40, 0.22)') : t.borderLight,
                    display: 'flex',
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 5,
                    cursor: 'pointer',
                    hover: { backgroundColor: t.hover },
                  }}
                >
                  <Icon source={enabled ? N.circleCheck : N.neverSettle} size={13} color={enabled ? accentInk : t.iconSecondary} style={{ pointerEvents: 'none' }} />
                  <Label color={enabled ? accentInk : t.textSecondary} size={11.5} lineHeight={15} weight={500} style={{ whiteSpace: 'nowrap', pointerEvents: 'none' }}>
                    {enabled ? 'Enabled' : 'Disabled'}
                  </Label>
                </div>
              </Tip>
            )}

            {state === 'missing' && (
              cli
                ? <Button testId="agent-install" variant="primary" size="sm" style={{ flexGrow: 1, minWidth: 0 }} onClick={() => void openSheet(kind, 'install')}>Install</Button>
                : <Button testId="agent-install" variant="primary" size="sm" style={{ flexGrow: 1, minWidth: 0 }} onClick={() => void cursorSetup('install')}>Install SDK</Button>
            )}

            {(state === 'signin' || state === 'unknown') && (
              kind === 'antigravity'
                ? <Button testId="agent-signin-terminal" variant="primary" size="sm" style={{ flexGrow: 1, minWidth: 0 }} onClick={() => void openSheet(kind, 'login')}>Sign in</Button>
                : <Button testId="agent-signin-browser" variant="primary" size="sm" style={{ flexGrow: 1, minWidth: 0 }} onClick={() => signInWithBrowser(kind)}>Sign in</Button>
            )}

            {state === 'update' && (
              cli
                ? <Button testId="agent-update" variant="primary" size="sm" style={{ flexGrow: 1, minWidth: 0 }} onClick={() => void openSheet(kind, 'update')}>Update</Button>
                : <Button variant="primary" size="sm" style={{ flexGrow: 1, minWidth: 0 }} onClick={() => void recheck(kind)}>Recheck</Button>
            )}

            {state === 'models' && (
              <Button testId="agent-works" variant="secondary" size="sm" style={{ flexGrow: 1, minWidth: 0 }} onClick={() => assumeReady(kind)}>It already works</Button>
            )}

            {state === 'waiting' && (
              cli
                ? <Button variant="primary" size="sm" style={{ flexGrow: 1, minWidth: 0 }} onClick={() => signInWithBrowser(kind)}>Open sign-in</Button>
                : <Button variant="secondary" size="sm" style={{ flexGrow: 1, minWidth: 0 }} onClick={() => void cursorSetup('cancel_sign_in')}>Cancel</Button>
            )}

            {state === 'disabled' && (
              <Button
                testId={`onboarding-agent-enabled-${kind}`}
                variant="secondary"
                size="sm"
                style={{ flexGrow: 1, minWidth: 0 }}
                onClick={() => {
                  void setProviderEnabled(kind, true).then(() => {
                    const error = latestError()
                    if (error) toastProblem(error.error, { action: `save the choice for ${name}` })
                  })
                }}
              >
                Enable
              </Button>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}>
            {cli && hasSignIn(kind) && (state === 'ready' || state === 'signin' || state === 'unknown') && kind !== 'antigravity' && (
              <Tip label="Terminal login" side="top">
                <IconButton
                  testId={state === 'ready' ? undefined : 'agent-signin-terminal'}
                  size="sm"
                  icon={N.terminalLogin}
                  label="Terminal login"
                  onClick={() => void openSheet(kind, 'login')}
                />
              </Tip>
            )}

            {state === 'unknown' && (
              <Tip label="Mark as ready" side="top">
                <IconButton
                  testId="agent-works"
                  size="sm"
                  icon={N.check}
                  label="Mark as ready"
                  onClick={() => assumeReady(kind)}
                />
              </Tip>
            )}

            {state !== 'ready' && state !== 'disabled' && disabledProviders && (
              <Tip label={enabled ? 'Enabled for new work' : 'Disabled for new work'} side="top">
                <IconButton
                  testId={`onboarding-agent-enabled-${kind}`}
                  size="sm"
                  icon={enabled ? N.circleCheck : N.neverSettle}
                  active={enabled}
                  label={enabled ? `Disable ${name}` : `Enable ${name}`}
                  onClick={() => {
                    void setProviderEnabled(kind, !enabled).then(() => {
                      const error = latestError()
                      if (error) toastProblem(error.error, { action: `save the choice for ${name}` })
                    })
                  }}
                />
              </Tip>
            )}

            {state !== 'installing' && (
              <Tip label="Recheck agent" side="top">
                <IconButton
                  testId="agent-recheck"
                  size="sm"
                  icon={N.refresh}
                  label="Recheck agent"
                  onClick={() => void recheck(kind)}
                />
              </Tip>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

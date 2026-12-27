// Panels that sit above the composer for the whole thread, not one turn: the account hit its usage
// limit (switch to another account and continue), and a permission change waiting for the turn
// to end (stop and apply now). Both read `threads.target.get`, refreshed when the thread's status changes.
import { randomUUID } from "expo-crypto";
import { router } from "expo-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import type { AccountSummary, Thread, ThreadTargetState } from "../state/protocol";
import { hasSignIn } from "../../../../packages/koko-client/src/machineAgents";
import { armedHarnessSwitchLabel, harnessSwitchExecuting, harnessSwitchProgressLabel, pendingNextTurn, pendingNextTurnLabel } from "../../../../packages/koko-client/src/harnessSwitch";
import { findModel } from "../../../../packages/koko-client/src/models";
import { useMachineAccounts } from "../state/accounts";
import { useProviders } from "../state/machineProviders";
import { threadProviderMachine } from "../state/providerSource";
import { errorText, loadThread, rpc, threadMachine, useThreadConnection } from "../state/runtime";
import { modelLabel } from "../state/tasksModel";
import { effortName } from "./SessionMarkers";
import { MenuButton } from "../ui/ActionMenu";
import { Button, ErrorBanner, Icon, T } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";
import { limitPanelActive, recoveryTimeLabel, waitingUntil } from "../state/errorCardModel";
import { setLimitPanelActive } from "../state/limitPanel";
import { forgetArmedSwitch, rememberArmedSwitch, staleArmedSwitch, takeArmedSwitch } from "../state/armedSwitch";
import { usePendingSends } from "../state/pendingSends";
import { Busy } from "../ui/Busy";

const PERMISSION_NAMES: Record<string, string> = {
  supervised: "Ask before acting",
  "accept-edits": "Allow edits",
  auto: "Automatic",
  "full-access": "Full access",
};

function Panel({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        padding: space.md,
        gap: space.sm,
        borderRadius: radius.md,
        borderCurve: "continuous",
        backgroundColor: colors.card,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.line,
      }}
    >
      {children}
    </View>
  );
}

export function ThreadPanels({ thread }: { thread: Thread | null | undefined }) {
  const [target, setTarget] = useState<ThreadTargetState | null>(null);
  const id = thread?.id;
  const fetchedAt = useRef(0);
  // Arming a switch writes no event, so the thread object the picker reloads
  // is the signal; throttle so streaming updates do not spam the daemon.
  useEffect(() => {
    if (!id) return;
    const now = Date.now();
    if (now - fetchedAt.current < 1500 && fetchedAt.current !== 0) return;
    fetchedAt.current = now;
    let alive = true;
    rpc("threads.target.get", { thread_id: id })
      .then(async (result) => {
        // An arm this phone picked before the app was killed lapses on
        // reopen instead of reviving (#218); the lapse answers with the
        // settled target, so the row never flashes. A failed lapse keeps
        // the arm shown, and leaving the thread retries it.
        const stale = await staleArmedSwitch(id, result);
        if (stale) {
          try {
            const settled = await rpc("threads.target.lapse_armed", { thread_id: id, armed_switch_id: stale });
            forgetArmedSwitch(id, stale);
            rememberArmedSwitch(id, settled);
            if (alive) setTarget(settled);
            return;
          } catch {
            // Fall through: the arm stays shown with its Cancel.
          }
        }
        rememberArmedSwitch(id, result);
        if (alive) setTarget(result);
      })
      .catch(() => alive && setTarget(null));
    return () => {
      alive = false;
    };
  }, [id, thread]);
  // Leaving the thread without sending lapses its armed harness switch
  // (#218), like Cancel; the daemon checks the arm's identity, so a pick
  // made after reopening survives this signal. No new control: Cancel
  // stays the one action on the panel.
  useEffect(() => {
    if (!id) return;
    return () => {
      const armedId = takeArmedSwitch(id);
      if (armedId)
        void rpc("threads.target.lapse_armed", { thread_id: id, armed_switch_id: armedId })
          .then(() => forgetArmedSwitch(id, armedId))
          .catch(() => {});
    };
  }, [id]);
  const panelActive = limitPanelActive(target);
  useEffect(() => {
    if (!id) return;
    setLimitPanelActive(id, panelActive);
    return () => setLimitPanelActive(id, false);
  }, [id, panelActive]);
  if (!thread || !target) return null;
  return (
    <>
      {!!pendingNextTurn(thread, target) && <ArmedSwitch thread={thread} target={target} onApplied={(next) => { rememberArmedSwitch(thread.id, next); setTarget(next); }} />}
      {!!target.pending_permission_mode && <PermissionChange thread={thread} target={target} onApplied={(next) => { rememberArmedSwitch(thread.id, next); setTarget(next); }} />}
      {panelActive && <LimitRecovery thread={thread} target={target} />}
    </>
  );
}

/** The pending next-turn pick (#496, armed harness switch #218): nothing has changed yet; the next send uses it, Cancel leaves it untouched. Once that send is in flight the switch is executing inside it, so the same panel says the handoff is being written and Cancel goes away until the send settles. */
function ArmedSwitch({ thread, target, onApplied }: { thread: Thread; target: ThreadTargetState; onApplied: (next: ThreadTargetState | null) => void }) {
  const { colors } = useTheme();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const kind = target.target.provider.kind;
  const harnessSwitch = kind !== thread.provider.kind;
  const machine = threadProviderMachine(useThreadConnection(thread.id));
  const catalog = useProviders(machine).find((provider) => provider.kind === kind)?.models ?? [];
  const accounts = useMachineAccounts(machine);
  const executing = harnessSwitch && harnessSwitchExecuting(usePendingSends(thread.id));
  return (
    <Panel>
      <View style={{ flexDirection: "row", gap: space.sm, alignItems: "center" }}>
        <Icon name="arrow.triangle.swap" size={16} color={colors.secondary} />
        <T variant="footnote" tone="secondary" style={{ flex: 1 }}>
          {executing ? harnessSwitchProgressLabel(target.target) : harnessSwitch ? armedHarnessSwitchLabel(thread, target.target) : pendingNextTurnLabel(thread, target.target, {
            account: (provider) => accounts.find((account) => account.provider.kind === provider.kind && account.provider.instance === provider.instance)?.name ?? "Account unavailable",
            model: (model) => modelLabel(kind, findModel(catalog, model)?.display_name ?? model),
            effort: effortName,
          })}
        </T>
        {executing ? (
          <Busy size="small" color={colors.secondary} accessibilityLabel="Switching harness" />
        ) : (
        <Button
          size="medium"
          busy={busy}
          onPress={() => {
            setBusy(true);
            setError("");
            rpc("threads.target.set", {
              thread_id: thread.id,
              target: { provider: thread.provider, model: thread.model ?? undefined, effort: thread.effort ?? undefined },
              inherit_account: true,
            })
              .then(() => rpc("threads.target.get", { thread_id: thread.id }))
              .then(onApplied)
              .then(() => loadThread(thread.id))
              .catch((e) => setError(errorText(e, "cancel the switch")))
              .finally(() => setBusy(false));
          }}
        >
          Cancel
        </Button>
        )}
      </View>
      {!executing && <ErrorBanner error={error} />}
    </Panel>
  );
}

function PermissionChange({ thread, target, onApplied }: { thread: Thread; target: ThreadTargetState; onApplied: (next: ThreadTargetState | null) => void }) {
  const { colors } = useTheme();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const changed = target.target.provider.kind !== thread.provider.kind || target.target.provider.instance !== thread.provider.instance;
  const mode = PERMISSION_NAMES[target.pending_permission_mode!] ?? target.pending_permission_mode;
  return (
    <Panel>
      <View style={{ flexDirection: "row", gap: space.sm, alignItems: "center" }}>
        <Icon name="lock.shield" size={16} color={colors.secondary} />
        <T variant="footnote" tone="secondary" style={{ flex: 1 }}>
          {changed ? `The selected agent uses ${mode} with your next message.` : `Permissions change to ${mode} after this turn.`}
        </T>
        {!changed && (
          <Button
            size="medium"
            busy={busy}
            onPress={() => {
              setBusy(true);
              setError("");
              rpc("threads.permissions.apply", { thread_id: thread.id })
                .then(() => rpc("threads.target.get", { thread_id: thread.id }))
                .then(onApplied)
                .then(() => loadThread(thread.id))
                .catch((e) => setError(errorText(e, "change the target")))
                .finally(() => setBusy(false));
            }}
          >
            Stop and apply now
          </Button>
        )}
      </View>
      <ErrorBanner error={error} />
    </Panel>
  );
}

function LimitRecovery({ thread, target }: { thread: Thread; target: ThreadTargetState }) {
  const { colors } = useTheme();
  const [accounts, setAccounts] = useState<AccountSummary[] | null>(null);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<string | null>(null);
  useEffect(() => {
    let alive = true;
    // The thread's own machine signs its agent in (#245).
    rpc("providers.accounts.list", { kind: thread.provider.kind }, threadMachine(thread.id))
      .then((result) => alive && setAccounts(result.accounts))
      .catch(() => alive && setAccounts([]));
    return () => {
      alive = false;
    };
  }, [thread.provider.kind, thread.id]);
  const options = (accounts ?? []).filter(
    (account) =>
      account.provider.kind === thread.provider.kind &&
      account.provider.instance !== thread.provider.instance &&
      (!hasSignIn(account.provider.kind) || (account.status !== "needs_sign_in" && account.status !== "signed_out")),
  );
  const choice = options.find((account) => account.provider.instance === selected) ?? options[0];
  const until = waitingUntil(target);
  return (
    <Panel>
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Icon name="exclamationmark.triangle" size={16} color={colors.warning} />
        <View style={{ flex: 1, gap: space["2xs"] }}>
          <T variant="subhead" style={{ fontWeight: "500" }}>
            {until ? "Waiting for the usage limit to reset" : "Account usage limit reached"}
          </T>
          <T variant="footnote" tone="secondary">
            {until
              ? `This task continues on its own ${recoveryTimeLabel(until)}. Switch model or account to continue sooner, or cancel the wait.`
              : choice
                ? "Choose another account to continue the interrupted task in this conversation."
                : accounts === null
                  ? "Looking for another account…"
                  : "Add another account on your computer to continue, or wait for the limit to reset."}
          </T>
        </View>
      </View>
      {choice && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <MenuButton
            label="Account to continue with"
            items={options.map((account) => ({
              title: account.name || account.provider.instance,
              subtitle: account.identity?.email,
              checked: account.provider.instance === choice.provider.instance,
              onPress: () => {
                setSelected(account.provider.instance);
                attempt.current = null;
              },
            }))}
            style={{ flex: 1 }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 36, paddingHorizontal: space.sm }}>
              <T variant="subhead" numberOfLines={1} style={{ flexShrink: 1 }}>
                {choice.name || choice.provider.instance}
              </T>
              <Icon name="chevron.up.chevron.down" size={12} color={colors.muted} />
            </View>
          </MenuButton>
          <Button
            size="medium"
            role="prominent"
            busy={busy}
            onPress={() => {
              setBusy(true);
              setError("");
              attempt.current ??= randomUUID();
              rpc("threads.switch_continue", { thread_id: thread.id, provider: choice.provider, message_id: attempt.current })
                .then(() => loadThread(thread.id))
                .catch((e) => setError(errorText(e, "switch the agent")))
                .finally(() => setBusy(false));
            }}
          >
            Switch and continue
          </Button>
        </View>
      )}
      {until && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button
            size="medium"
            onPress={() => router.push({ pathname: "/composer-options", params: { section: "model", threadId: thread.id } })}
          >
            Switch model
          </Button>
          <Button
            size="medium"
            busy={busy}
            onPress={() => {
              setBusy(true);
              setError("");
              rpc("threads.interrupt", { thread_id: thread.id, seen_through: thread.last_seq })
                .then(() => loadThread(thread.id))
                .catch((e) => setError(errorText(e, "cancel the wait")))
                .finally(() => setBusy(false));
            }}
          >
            Cancel wait
          </Button>
        </View>
      )}
      <ErrorBanner error={error} />
    </Panel>
  );
}

import { MagicProgress } from "../../ui/MagicLoading";
import { UpdateDot } from "../../ui/UpdateDot";
import { useUpdateRun } from "../../machines/updateRun";
import { isUpdating, updateAllConfirmation, updateRunSummary } from "../../../../../packages/koko-client/src/updateRun";
import { retryMachineUpdate } from "../../state/machineActions";
// Settings → Machines (design §5.3): every machine this phone sees, with its
// status, Pause and Remove; the machines Koko found on your tailnet to add;
// and adding one with a code. The phone is a client of the network, never a
// member: it changes the network through the computer it is at.
import { setStringAsync } from "expo-clipboard";
import { router } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Platform, View } from "react-native";
import type { FoundMachine, MachineId, NetworkStatus } from "../../../../../packages/koko-client/src/types";
import { parityFooter } from "../../machines/gate";
import { machineStatusLine, sameNameAddresses } from "../../machines/labels";
import { cancelOutboxText, deviceSubtitle, groupDevices, machineUpdateIdleText, machineUpdateOffer, MACHINES_COPY, outboxEntries, type DeviceGroup, type OutboxEntry } from "../../machines/settingsModel";
import {
  addFoundMachine,
  canAdminMachine,
  canAdminNetwork,
  canManageNetwork,
  joinWithCode,
  listPairedDevices,
  memberMachine,
  memberParity,
  networkStatus,
  olderMembers,
  deleteDeviceTokens,
  restoreDeviceTokens,
  revokeDeviceTokens,
  setFollowUpdates,
  setNetworkEnabled,
  updateAllMachines,
} from "../../state/machineActions";
import { cancelOutboxItem, listOutboxes, onOutboxesChanged, retryOutboxItem } from "../../state/outbox";
import { errorText, machineHub, problemFor, useApp, useMachineView } from "../../state/runtime";
import { Alert, confirm } from "../../ui/Alert";
import { MenuButton } from "../../ui/ActionMenu";
import { ListRow } from "../../ui/List";
import { Button, ErrorBanner, Field, T, Icon } from "../../ui/primitives";
import { Busy } from "../../ui/Busy";
import { space, useTheme } from "../../ui/theme";
import { MachineGlyph, StatusDot } from "../MachineGlyph";
import { MACHINE_WEIGHT_LABELS, MACHINE_WEIGHTS } from "../../../../../packages/koko-client/src/machineBalance";
import { setBalancingEnabled, setMachineWeight, useBalancePrefs } from "../../state/balancePrefs";
import { Section, ToggleRow } from "./common";
import { machineMenu } from "./machineActions";

export function MachinesSettings() {
  const app = useApp();
  const view = useMachineView();
  const balance = useBalancePrefs();
  const [error, setError] = useState("");
  const [network, setNetwork] = useState<NetworkStatus | null>(null);
  const [adding, setAdding] = useState(false);
  const [updating, setUpdating] = useState(false);
  const updates = useUpdateRun();
  const { colors } = useTheme();
  const [now, setNow] = useState(Date.now);
  const active = Object.values(updates).some(isUpdating);
  const slowAt = Math.min(...Object.values(updates).filter(isUpdating).map(r => r.startedAt)) + 180_000;
  useEffect(() => { if (!active) return; const timer = setTimeout(() => setNow(Date.now()), Math.max(0, slowAt - Date.now())); return () => clearTimeout(timer); }, [active, slowAt]);
  const [outbox, setOutbox] = useState<OutboxEntry[]>([]);
  const [devices, setDevices] = useState<DeviceGroup[]>([]);
  const hub = machineHub();
  const manage = canManageNetwork();
  const admin = canAdminNetwork();
  const connections = hub.connections();
  const found: FoundMachine[] = network?.found ?? [];
  const gated = manage && memberParity();
  const adminGated = admin && memberParity();
  const older = manage ? olderMembers() : [];
  const memberName = memberMachine()?.name ?? "this machine";
  // Saved computers that share a name (old scratch daemons) are told apart by their address.
  const addresses = sameNameAddresses(connections.map((c) => ({ id: c.record.machineId, name: c.record.name, routes: c.record.routes })));
  const live = (status: string) => status === "online" || status === "relaying" || status === "needs-update";
  const hereConnection = connections.find((c) => c.record.machineId === app.activeId);
  // The computer the phone goes through stopped answering while another saved one is up: say how to switch.
  const hereDown =
    !!hereConnection && app.status !== "open" && !live(hereConnection.status) &&
    connections.some((c) => c.record.machineId !== app.activeId && live(c.status) && app.environments.some((e) => e.id === c.record.machineId));

  // What the network found on the tailnet, read from a member whenever the list of machines changes.
  const reloadFound = useCallback(async () => {
    if (!canManageNetwork()) return setNetwork(null);
    try {
      setNetwork(await networkStatus());
    } catch {
      setNetwork(null);
    }
  }, []);
  useEffect(() => {
    void reloadFound();
  }, [reloadFound, view.version]);

  // Outbox and paired devices span every live machine, so they read again when the machines change.
  const names = new Map(connections.map((c) => [c.record.machineId, c.record.name] as const));
  const reloadOutbox = useCallback(async () => {
    if (!gated) return setOutbox([]);
    const lists = await listOutboxes();
    setOutbox(outboxEntries(lists, new Map(machineHub().connections().map((c) => [c.record.machineId, c.record.name] as const))));
  }, [gated]);
  useEffect(() => {
    void reloadOutbox().catch(() => {});
    return gated ? onOutboxesChanged(() => void reloadOutbox().catch(() => {})) : undefined;
  }, [reloadOutbox, gated, view.version]);
  useEffect(() => {
    if (!gated) return setDevices([]);
    let live = true;
    listPairedDevices().then(
      (entries) => live && setDevices(groupDevices(entries)),
      () => live && setDevices([]),
    );
    return () => {
      live = false;
    };
  }, [gated, view.version]);

  const run = (work: () => Promise<unknown>) => {
    setError("");
    work().catch((e) => setError(errorText(e, "change that machine")));
  };

  const networkPaused = (id: MachineId) => network?.members.find((card) => card.machine_id === id)?.status === "paused";
  const updateAll = () => {
    const members = network?.members ?? [];
    // Name the version change, busy machines, and unverified offline ones before anything starts (#563).
    confirm({
      ...updateAllConfirmation(members),
      destructive: false,
      onConfirm: () => {
        setUpdating(true);
        updateAllMachines(members)
          .catch((e) => setError(errorText(e, "update your machines")))
          .finally(() => setUpdating(false));
      },
    });
  };
  const turnOff = () =>
    confirm({
      title: MACHINES_COPY.offTitle(memberName),
      message: MACHINES_COPY.offBody(memberName),
      confirm: MACHINES_COPY.offButton,
      onConfirm: () => run(async () => { await setNetworkEnabled(false); await reloadFound(); }),
    });
  const cancelItem = (entry: OutboxEntry) => {
    const text = cancelOutboxText(entry);
    Alert.alert(text.title, text.message, [
      { text: MACHINES_COPY.keep, style: "cancel" },
      { text: MACHINES_COPY.cancelSend, style: "destructive", onPress: () => run(async () => { await cancelOutboxItem(entry.holder, entry.id); await reloadOutbox(); }) },
    ]);
  };
  const markGroup = (group: DeviceGroup, revoked: boolean) =>
    setDevices((list) =>
      list.map((item) =>
        item === group
          ? { ...item, revoked, tokens: item.tokens.map((t) => ({ ...t, token: { ...t.token, revoked } })) }
          : item,
      ),
    );
  const revokeGroup = (group: DeviceGroup) =>
    confirm({
      title: `Revoke “${group.label}”?`,
      message: "This device loses access to these machines until it pairs again.",
      confirm: "Revoke access",
      onConfirm: () => run(async () => { await revokeDeviceTokens(group.tokens); markGroup(group, true); }),
    });
  const restoreGroup = (group: DeviceGroup) =>
    run(async () => { await restoreDeviceTokens(group.tokens); markGroup(group, false); });
  const deleteGroup = (group: DeviceGroup) =>
    confirm({
      title: `Delete “${group.label}”?`,
      message: "This revoked device is removed from the list for good.",
      confirm: "Delete device",
      onConfirm: () => run(async () => { await deleteDeviceTokens(group.tokens); setDevices((list) => list.filter((item) => item !== group)); }),
    });

  return (
    <>
      <ErrorBanner error={error || (app.error && !connections.length ? problemFor(Object.assign(new Error(app.error), { name: "ConnectionClosedError" }), "reach your computer") : "")} />
      <Section
        title="Your machines"
        first
        footer={
          hereDown && hereConnection
            ? MACHINES_COPY.hereDown(hereConnection.record.name)
            : connections.length
              ? "Pair this phone once and it reaches every machine on your network. Touch and hold a machine for more."
              : "Connect a computer to get started."
        }
      >
        {connections.map((connection) => {
          const id = connection.record.machineId;
          const summary = view.machines.find((m) => m.machineId === id);
          const here = id === app.activeId;
          const paused = connection.status === "paused";
          const relayName = connection.relayVia ? connections.find((c) => c.record.machineId === connection.relayVia)?.record.name : undefined;
          const subtitle = machineStatusLine({
            status: connection.status,
    phase: connection.phase,
            ...(connection.error ? { error: connection.error.message } : {}),
            ...(connection.lastSeenAt !== undefined ? { lastSeenAt: connection.lastSeenAt } : {}),
            ...(relayName ? { relayVia: relayName } : {}),
            ...(connection.info?.version ? { version: connection.info.version } : {}),
            connecting: connection.connecting,
          });
          const state = {
            id,
            name: connection.record.name,
            member: connection.record.member,
            here,
            disconnected: paused,
            networkPaused: networkPaused(id),
            open: app.status === "open",
            offline: connection.status === "offline",
            switchable: !here && live(connection.status) && app.environments.some((e) => e.id === id),
          };
          const address = addresses.get(id);
          const often = summary?.oftenOffline ? " · Often offline" : "";
          const line = address ? `${address} · ${subtitle}${often}` : `${subtitle}${often}`;
          return (
            <ListRow
              key={id}
              title={connection.record.name}
              subtitle={updates[id]?.phase === "restarting" ? "Restarting…" : here ? `${line} · Paired with this phone` : line}
              subtitleLines={2}
              leading={summary ? <MachineGlyph glyph={summary.glyph} size={24} /> : "laptopcomputer"}
              trailing={<StatusDot status={connection.status} connecting={connection.connecting} phase={connection.phase} />}
              dimmed={updates[id]?.phase !== "restarting" && ((connection.status === "offline" && connection.phase !== "settling" && connection.phase !== "reconnecting") || paused)}
              label={`${connection.record.name}, ${line}`}
              chevron
              onPress={() => router.push({ pathname: "/machine/[id]", params: { id } })}
              menu={machineMenu(state, run, { activeId: app.activeId })}
            />
          );
        })}
      </Section>
      {connections.length > 1 ? (
        <Section
          title="New threads"
          footer="Balancing picks the machine that can take a new thread best: online, with an account for the model, and least busy. A machine you pick in the composer always wins. Often offline means online less than about 22 hours on most recent days; it clears after sustained uptime."
        >
          <ToggleRow
            title="Balance across machines"
            subtitle="Start new threads in shared projects on the best machine"
            value={balance.enabled}
            leading="arrow.triangle.swap"
            onChange={setBalancingEnabled}
          />
          {balance.enabled
            ? connections.map((connection) => {
                const id = connection.record.machineId;
                const summary = view.machines.find((m) => m.machineId === id);
                const weight = balance.weights[id] ?? "normal";
                return (
                  <ListRow
                    key={id}
                    title={connection.record.name}
                    subtitle={summary?.oftenOffline ? "Often offline · picked only when nothing else can take the thread" : undefined}
                    subtitleLines={2}
                    leading={summary ? <MachineGlyph glyph={summary.glyph} size={24} /> : "laptopcomputer"}
                    trailing={
                      <MenuButton
                        label={`Balancing weight for ${connection.record.name}: ${MACHINE_WEIGHT_LABELS[weight]}`}
                        items={MACHINE_WEIGHTS.map((option) => ({
                          title: MACHINE_WEIGHT_LABELS[option],
                          checked: option === weight,
                          onPress: () => setMachineWeight(id, option),
                        }))}
                      >
                        <T variant="footnote" tone="secondary">{MACHINE_WEIGHT_LABELS[weight]}</T>
                      </MenuButton>
                    }
                  />
                );
              })
            : null}
        </Section>
      ) : null}
      {manage && (gated || older.length) ? (
        <Section title={MACHINES_COPY.yourNetwork} footer={older.length ? parityFooter(older) : undefined}>
          {adminGated ? (
            <ToggleRow
              title={MACHINES_COPY.useNetwork}
              subtitle={MACHINES_COPY.useNetworkFooter}
              value={network?.enabled ?? true}
              leading="globe"
              onChange={(value) => (value ? run(async () => { await setNetworkEnabled(true); await reloadFound(); }) : turnOff())}
            />
          ) : null}
          {adminGated ? (
            <ToggleRow
              title={MACHINES_COPY.follow}
              subtitle={MACHINES_COPY.followFooter}
              value={network?.follow_updates ?? false}
              leading="square.and.arrow.down"
              onChange={(value) => run(async () => { await setFollowUpdates(value); await reloadFound(); })}
            />
          ) : null}
          {gated ? <ListRow title={MACHINES_COPY.check} leading="wifi" chevron onPress={() => router.push("/network-check")} /> : null}
        </Section>
      ) : null}
      {adminGated ? <Section title="Updates">
        <ListRow title={MACHINES_COPY.updateAll} subtitle={Object.keys(updates).length ? updateRunSummary(updates, now) : "Check for updates on your machines."} leading="square.and.arrow.down" trailing={updating ? <Busy /> : undefined} disabled={updating || active} onPress={updateAll} />
        {(network?.members ?? []).map(machine => {
          const offer = machineUpdateOffer(machine);
          const row = updates[machine.machine_id] ?? { machineId: machine.machine_id, name: machine.name, phase: "skipped" as const, currentVersion: machine.version ?? "", startedAt: 0, text: machineUpdateIdleText(machine), targetVersion: undefined, progress: undefined };
          return <View key={row.machineId}>
            <ListRow title={row.name} subtitle={row.phase === "failed" ? `Failed: ${row.text}` : offer && row.phase === "skipped" ? offer.subtitle : row.text} subtitleLines={3}
              leading={row.phase === "updated" ? <Icon name="checkmark.circle.fill" size={18} /> : <UpdateDot busy={isUpdating(row)} failed={row.phase === "failed"} />}
              trailing={<View style={{ alignItems: "flex-end", gap: space.xs }}><T variant="footnote" tone="muted">{isUpdating(row) && row.targetVersion ? `${row.currentVersion} → ${row.targetVersion}` : row.currentVersion}</T>{row.phase === "failed" && canAdminMachine(machine.machine_id) ? <Button size="small" role="plain" onPress={() => run(() => retryMachineUpdate(machine))}>Retry</Button> : offer && !isUpdating(row) && canAdminMachine(machine.machine_id) ? <Button size="small" role="plain" label={`Update ${machine.name}`} onPress={() => confirm({ title: offer.title, message: offer.message, confirm: "Update", destructive: false, onConfirm: () => run(() => retryMachineUpdate(machine)) })}>Update</Button> : null}</View>} />
            {row.phase === "downloading" && row.progress !== undefined ? <View style={{ marginHorizontal: space.lg }}><MagicProgress fraction={row.progress / 100} /></View> : null}
          </View>;
        })}
      </Section> : null}
      {gated && outbox.length ? (
        <Section title={MACHINES_COPY.outbox}>
          {outbox.map((entry) => (
            <ListRow
              key={entry.id}
              title={entry.title}
              subtitle={entry.detail}
              subtitleLines={3}
              leading="paperplane"
              trailing={
                entry.canRetry || entry.canCancel ? (
                  <MenuButton
                    label={`${entry.title}. Actions`}
                    items={[
                      ...(entry.editText !== undefined ? [{ title: "Copy edit", icon: "doc.on.doc" as const, onPress: () => run(async () => { await setStringAsync(entry.editText!); }) }] : []),
                      ...(entry.canRetry ? [{ title: MACHINES_COPY.retry, icon: "arrow.counterclockwise" as const, onPress: () => run(async () => { await retryOutboxItem(entry.holder, entry.id); await reloadOutbox(); }) }] : []),
                      ...(entry.canCancel ? [{ title: MACHINES_COPY.cancel, icon: "xmark.circle" as const, destructive: true, onPress: () => cancelItem(entry) }] : []),
                    ]}
                  />
                ) : undefined
              }
              menu={[
                ...(entry.editText !== undefined ? [{ title: "Copy edit", icon: "doc.on.doc" as const, onPress: () => run(async () => { await setStringAsync(entry.editText!); }) }] : []),
                ...(entry.canRetry ? [{ title: MACHINES_COPY.retry, icon: "arrow.counterclockwise" as const, onPress: () => run(async () => { await retryOutboxItem(entry.holder, entry.id); await reloadOutbox(); }) }] : []),
                ...(entry.canCancel ? [{ title: MACHINES_COPY.cancel, icon: "xmark.circle" as const, destructive: true, onPress: () => cancelItem(entry) }] : []),
              ]}
            />
          ))}
        </Section>
      ) : null}
      {found.length ? (
        <Section title="Found on your tailnet" footer="Add a machine you own to use it from this phone too.">
          {found.map((machine) => (
            <ListRow
              key={machine.found_id}
              title={machine.name}
              subtitle={
                machine.action === "code"
                  ? "Needs a code · Add by code below"
                  : machine.action === "merge"
                    ? MACHINES_COPY.mergeDetail
                    : [machine.os, machine.version ? `Version ${machine.version}` : null].filter(Boolean).join(" · ") || "On your tailnet"
              }
              subtitleLines={2}
              leading="laptopcomputer"
              trailing={
                !admin || machine.action === "code" ? undefined : (
                  <Button
                    size="medium"
                    role="plain"
                    label={machine.action === "merge" ? `Merge ${machine.name}'s network with yours` : `Add ${machine.name}`}
                    onPress={() => {
                      const add = () =>
                        run(async () => {
                          const result = await addFoundMachine(machine);
                          if (result.needs_code) throw new Error(`Show a code on ${machine.name}, then add it by code.`);
                          await reloadFound();
                        });
                      // Merging changes both networks, so it asks first; adding one machine does not.
                      if (machine.action === "merge")
                        confirm({ title: MACHINES_COPY.mergeTitle(machine.name), message: MACHINES_COPY.mergeBody(machine.name), confirm: MACHINES_COPY.mergeButton, onConfirm: add });
                      else add();
                    }}
                  >
                    {machine.action === "merge" ? "Merge" : "Add"}
                  </Button>
                )
              }
            />
          ))}
        </Section>
      ) : null}
      <Section title="Add a machine">
        {admin ? (
          <ListRow title="Add by code" subtitle="Enter the code shown on the other machine" leading="qrcode.viewfinder" chevron onPress={() => setAdding((open) => !open)} />
        ) : null}
        {admin && adding ? <AddByCode onDone={() => { setAdding(false); void reloadFound(); }} onError={setError} /> : null}
        <ListRow title="Pair another computer" subtitle="With a pairing code, QR code or access token" leading="qrcode.viewfinder" chevron onPress={() => router.push("/connect")} />
      </Section>
      {gated && devices.length ? (
        <Section title={MACHINES_COPY.devices} footer={devices.some((group) => group.writes) ? "Swipe or touch and hold a device to revoke, restore or delete it on every machine it reaches." : null}>
          {devices.map((group) => (
            <ListRow
              key={group.label}
              title={group.label}
              subtitle={deviceSubtitle(group)}
              subtitleLines={2}
              leading="lock.shield"
              menu={
                !group.writes
                  ? undefined
                  : group.revoked
                    ? [
                        { title: "Restore access", icon: "arrow.uturn.left.circle", onPress: () => restoreGroup(group) },
                        { title: "Delete device", icon: "trash", destructive: true, onPress: () => deleteGroup(group) },
                      ]
                    : [{ title: "Revoke access", icon: "key.slash", destructive: true, onPress: () => revokeGroup(group) }]
              }
              swipe={
                !group.writes
                  ? undefined
                  : {
                      trailing: group.revoked
                        ? [
                            { title: "Restore", icon: "arrow.uturn.left.circle", tone: "accent" as const, onPress: () => restoreGroup(group) },
                            { title: "Delete", icon: "trash", tone: "negative" as const, onPress: () => deleteGroup(group) },
                          ]
                        : [{ title: "Revoke", icon: "key.slash", tone: "negative" as const, onPress: () => revokeGroup(group) }],
                    }
              }
            />
          ))}
        </Section>
      ) : null}
    </>
  );
}

/** The machine at `address` shows a six-digit code; a member joins it with that code. */
function AddByCode({ onDone, onError }: { onDone: () => void; onError: (message: string) => void }) {
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const ready = !!address.trim() && /^\d{6}$/.test(code.trim());
  return (
    <View style={{ gap: space.lg, padding: space.lg }}>
      <Field label="Machine address" placeholder={Platform.OS === "android" ? "my-pc.tailnet.ts.net" : "100.64.0.2:4173"} value={address} onChangeText={setAddress} autoCapitalize="none" autoCorrect={false} keyboardType="url" />
      <Field label="Code" variant="code" placeholder="000000" value={code} onChangeText={(text) => setCode(text.replace(/\D/g, ""))} maxLength={6} />
      <Button
        busy={busy}
        disabled={!ready}
        onPress={() => {
          setBusy(true);
          onError("");
          joinWithCode(code, address)
            .then(onDone)
            .catch((e) => onError(errorText(e, "join your network")))
            .finally(() => setBusy(false));
        }}
      >
        Add machine
      </Button>
    </View>
  );
}

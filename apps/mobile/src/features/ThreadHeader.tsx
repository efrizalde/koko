import { router } from "expo-router";
import { useMemo, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { isCoordinatorThread } from "../../../../packages/koko-client/src/coordinator";
import { threadPalParticipants } from "../../../../packages/koko-client/src/transcript";
import { palMentionPart } from "../../../../packages/koko-client/src/userInput";
import { providerDisplayName } from "../../../../packages/koko-client/src/types";
import { addContext } from "../state/draft";
import { machineParity } from "../state/machineActions";
import { useLayout } from "../state/layout";
import type { Thread } from "../state/protocol";
import { machineHub, useMachineView, useThreadValue } from "../state/runtime";
import { threadMachineLine } from "../state/threadMachineModel";
import type { ThreadState } from "../state/transcript";
import { useLists } from "../state/useLists";
import { InsetGroup, ListRow } from "../ui/List";
import { Icon, IconButton, T, Tap } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { radius, space, useTheme } from "../ui/theme";
import { MachineGlyph } from "./MachineGlyph";
import { ConsultationPalAvatar } from "./PalConsultationRow";
import { PalAvatar } from "./Pals";
import { usePalForThread, usePals } from "../state/pals";
import { compactHeaderText, headerSubtitle, mainConversation } from "./threadHeaderModel";
import { WorkspaceMenu } from "./WorkspaceMenu";

const selectBlocks = (state: ThreadState) => state.blocks;

/**
 * Title + subtitle (or, for a thread another thread started, a breadcrumb back
 * to the main conversation), with a chevron that says the title opens the
 * thread's details. The middle column owns the remaining width so long titles,
 * large text and scrolling content never push or print over the controls.
 */
export function ThreadHeader({
  thread,
  threadId,
  onFind,
}: {
  thread?: Thread | null;
  threadId: string;
  onFind: () => void;
}) {
  // Every machine's projects and threads: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const { regular, wide, sidebarOpen, toggleSidebar, inspectorOpen, inspectorTab, toggleInspector } = useLayout();
  const main = thread?.parent_thread_id ? mainConversation(thread, lists.threads) : null;
  const title = compactHeaderText(thread?.title, "New thread");
  const mainTitle = compactHeaderText(main?.title, "");
  const subtitle = headerSubtitle(thread ? lists.projectLabelOf(thread) : "Workspace", thread?.worktree?.branch);
  // With two or more machines the subtitle also says where the thread runs, the machine the phone is at included (ADE-99 §2.2).
  const view = useMachineView();
  const hostId = thread ? machineHub().machineOfThread(thread.id) : undefined;
  const host = hostId && machineParity(hostId) ? view.machines.find((m) => m.machineId === hostId) : undefined;
  const hostLine = threadMachineLine(view.machines.length, host);
  const openDetails = () => router.push({ pathname: "/workspace", params: { threadId, tab: "More" } });
  // A Pal's conversation (#248) wears the Pal's face and name; tapping them opens the Pal's panel.
  const pal = usePalForThread(threadId);
  const pals = usePals();
  const blocks = useThreadValue(threadId, selectBlocks);
  const participants = useMemo(
    () => (pal ? [] : threadPalParticipants(blocks)),
    [pal, blocks],
  );
  const [participantsOpen, setParticipantsOpen] = useState(false);
  const shownParticipants = participants.slice(0, 3);
  const extraParticipants = Math.max(0, participants.length - shownParticipants.length);
  const palWord = pal
    ? pal.status === "paused"
      ? "Paused"
      : pal.status === "error" || pal.attention
        ? "Needs attention"
        : "Pal"
    : "";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.sm, paddingVertical: 6 }}>
      {regular ? (
        !sidebarOpen ? <IconButton name="sidebar.left" label="Show sidebar" onPress={toggleSidebar} /> : null
      ) : (
        <IconButton
          name="chevron.left"
          label="Back"
          onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))}
        />
      )}
      {pal ? (
        <View style={{ flex: 1, minWidth: 0, paddingHorizontal: space.xs }}>
          <Tap
            label={`${pal.profile.name}, ${palWord}. Open Pal settings`}
            feedback="none"
            onPress={() => router.push({ pathname: "/pal", params: { palId: pal.id } })}
            style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.sm, alignSelf: "flex-start", maxWidth: "100%", minWidth: 0 }}
          >
            <PalAvatar pal={pal} size={30} />
            <View style={{ flexShrink: 1, minWidth: 0 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, maxWidth: "100%", minWidth: 0 }}>
                <T variant="headline" numberOfLines={1} ellipsizeMode="tail" style={{ flexShrink: 1, minWidth: 0 }}>
                  {pal.profile.name}
                </T>
                <Icon name="chevron.right" size={10} color={colors.muted} />
              </View>
              <T variant="footnote" tone="secondary" numberOfLines={1} ellipsizeMode="tail">
                {palWord}
              </T>
            </View>
          </Tap>
        </View>
      ) : (
      <View style={{ flex: 1, minWidth: 0, paddingHorizontal: space.xs }}>
        <Tap
          label={`${title}. Open thread details`}
          feedback="none"
          onPress={openDetails}
          style={{ alignSelf: "stretch", minWidth: 0, minHeight: main ? 24 : 44, alignItems: "flex-start" }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, maxWidth: "100%", minWidth: 0 }}>
            <T variant="headline" numberOfLines={1} ellipsizeMode="tail" style={{ flexShrink: 1, minWidth: 0 }}>
              {title}
            </T>
            <Icon name="chevron.down" size={10} color={colors.muted} />
          </View>
          {!main && (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", minWidth: 0 }}>
              <T variant="footnote" tone="secondary" numberOfLines={1} ellipsizeMode="tail" style={{ flexShrink: 1, minWidth: 0 }}>
                {subtitle}
              </T>
              {hostLine && host ? (
                <View
                  accessible
                  accessibilityLabel={`Runs ${hostLine}`}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 2, minWidth: 0 }}
                >
                  <MachineGlyph glyph={host.glyph} size={14} />
                  <T variant="footnote" tone="secondary" numberOfLines={1} ellipsizeMode="tail" style={{ flexShrink: 1, minWidth: 0 }}>
                    {hostLine}
                  </T>
                </View>
              ) : null}
            </View>
          )}
        </Tap>
        {main && (
          <Tap
            label={`Back to main conversation${mainTitle ? `, ${mainTitle}` : ""}`}
            feedback="none"
            hitSlop={{ top: 4, bottom: 8 }}
            onPress={() => router.dismissTo({ pathname: "/thread/[id]", params: { id: main.id } })}
            style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 20, alignSelf: "stretch", minWidth: 0 }}
          >
            <Icon name="arrow.turn.up.left" size={12} color={colors.accent} />
            <T variant="footnote" tone="accent" numberOfLines={1} ellipsizeMode="tail" style={{ flexShrink: 1, minWidth: 0 }}>
              {mainTitle || "Main conversation"}
            </T>
          </Tap>
        )}
      </View>
      )}
      {isCoordinatorThread(thread) && thread && (
        <IconButton
          name="book.pages"
          label="Project brief, setup and memory"
          onPress={() =>
            router.push({ pathname: "/project-space", params: { projectId: thread.coordinator_project_id! } })
          }
        />
      )}
      {!pal && participants.length > 0 && (
        <Tap
          label={
            participants.length === 1
              ? `1 Pal in this thread. Show participants`
              : `${participants.length} Pals in this thread. Show participants`
          }
          feedback="none"
          onPress={() => setParticipantsOpen(true)}
          style={{
            minHeight: 44,
            minWidth: 44,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            paddingHorizontal: space.xs,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            {shownParticipants.map((participant, index) => {
              const livePal = pals.pals.find((candidate) => candidate.id === participant.palId);
              return (
                <View
                  key={participant.palId}
                  style={{
                    marginStart: index === 0 ? 0 : -8,
                    borderRadius: 13,
                    borderWidth: 2,
                    borderColor: colors.background,
                  }}
                >
                  <ConsultationPalAvatar
                    pal={livePal}
                    palId={participant.palId}
                    name={livePal?.profile.name || participant.palName}
                    avatar={participant.palAvatar}
                    hue={participant.palHue}
                    size={22}
                  />
                </View>
              );
            })}
            {extraParticipants > 0 && (
              <View
                style={{
                  marginStart: -8,
                  minWidth: 22,
                  height: 22,
                  borderRadius: 11,
                  paddingHorizontal: 4,
                  borderWidth: 2,
                  borderColor: colors.background,
                  backgroundColor: colors.raised,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <T variant="caption" tone="secondary" style={{ fontSize: 10, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                  {`+${extraParticipants}`}
                </T>
              </View>
            )}
          </View>
        </Tap>
      )}
      {wide && !pal && (
        <IconButton
          name="sidebar.right"
          label={inspectorOpen ? "Hide inspector" : "Show inspector"}
          color={inspectorOpen ? colors.accent : undefined}
          onPress={() => toggleInspector(inspectorTab)}
        />
      )}
      <IconButton name="magnifyingglass" label="Find in thread" onPress={onFind} />
      {!pal && <WorkspaceMenu thread={thread} />}
      <Modal
        visible={participantsOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setParticipantsOpen(false)}
      >
        <Pressable
          accessibilityLabel="Close participants"
          onPress={() => setParticipantsOpen(false)}
          style={{
            flex: 1,
            backgroundColor: "#00000052",
            justifyContent: "flex-end",
          }}
        >
          <Pressable
            onPress={() => {}}
            style={{
              backgroundColor: colors.surface,
              borderTopStartRadius: radius.xl,
              borderTopEndRadius: radius.xl,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.line,
              padding: space.lg,
              paddingBottom: space["2xl"],
              gap: space.md,
              maxHeight: "70%",
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <T variant="headline" style={{ flex: 1 }}>
                Participants
              </T>
              <IconButton name="xmark.circle" label="Close participants" onPress={() => setParticipantsOpen(false)} />
            </View>
            <ScrollView keyboardShouldPersistTaps="handled">
              <InsetGroup>
                {thread ? (
                  <ListRow
                    title={providerDisplayName(thread.provider.kind)}
                    subtitle="Primary agent"
                    leading={<ProviderMark kind={thread.provider.kind} size={24} />}
                  />
                ) : null}
                {participants.map((participant) => {
                  const livePal = pals.pals.find((candidate) => candidate.id === participant.palId);
                  const displayName = livePal?.profile.name || participant.palName;
                  const countText = participant.count === 1 ? "1 reply" : `${participant.count} replies`;
                  const detail = participant.active ? `Working, ${countText}` : countText;
                  return (
                    <ListRow
                      key={participant.palId}
                      title={displayName}
                      subtitle={detail}
                      leading={
                        <ConsultationPalAvatar
                          pal={livePal}
                          palId={participant.palId}
                          name={displayName}
                          avatar={participant.palAvatar}
                          hue={participant.palHue}
                          size={28}
                        />
                      }
                      onPress={
                        livePal
                          ? () => {
                              setParticipantsOpen(false);
                              router.push({ pathname: "/pal", params: { palId: livePal.id } });
                            }
                          : undefined
                      }
                      trailingControl={
                        <Tap
                          label={`Mention ${displayName}`}
                          feedback="none"
                          onPress={() => {
                            addContext(threadId, palMentionPart({ id: participant.palId, name: displayName }));
                            setParticipantsOpen(false);
                          }}
                          style={{
                            minHeight: 44,
                            minWidth: 44,
                            justifyContent: "center",
                            alignItems: "center",
                            paddingHorizontal: space.sm,
                          }}
                        >
                          <T variant="footnote" tone="accent" style={{ fontWeight: "500" }}>
                            Mention
                          </T>
                        </Tap>
                      }
                    />
                  );
                })}
              </InsetGroup>
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

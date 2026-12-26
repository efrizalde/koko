import { router } from "expo-router";
import { View } from "react-native";
import { isCoordinatorThread } from "../../../../packages/koko-client/src/coordinator";
import { machineParity } from "../state/machineActions";
import { useLayout } from "../state/layout";
import type { Thread } from "../state/protocol";
import { machineHub, useMachineView } from "../state/runtime";
import { threadMachineLine } from "../state/threadMachineModel";
import { useLists } from "../state/useLists";
import { Icon, IconButton, T, Tap } from "../ui/primitives";
import { space, useTheme } from "../ui/theme";
import { MachineGlyph } from "./MachineGlyph";
import { PalAvatar } from "./Pals";
import { usePalForThread } from "../state/pals";
import { compactHeaderText, headerSubtitle, mainConversation } from "./threadHeaderModel";
import { WorkspaceMenu } from "./WorkspaceMenu";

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
    </View>
  );
}

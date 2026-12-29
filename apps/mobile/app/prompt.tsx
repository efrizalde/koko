import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { supportsProjectClone } from "../../../packages/koko-client/src/projectClone";
import { promptLinkFromParams, promptLinkRepoRemote } from "../../../packages/koko-client/src/promptLinks";
import { NATIVE_PROVIDER_KINDS, type ProviderKind } from "../../../packages/koko-client/src/types";
import { beginFreeChat, getDraft, seedComposerText, setDraft } from "../src/state/draft";
import { supportsWorktree } from "../src/state/groups";
import { machineClient } from "../src/state/machineRequests";
import { isFreeChatProject } from "../src/state/protocol";
import {
  findPromptProject,
  projectSwitchPatch,
  promptLinkCloneAddress,
  promptLinkToast,
  promptLinkWaits,
  providerSwitchPatch,
} from "../src/state/promptLinkModel";
import { useProjectsLoaded } from "../src/state/runtime";
import { currentSpaceId, useSpaceProjects, useSpaces } from "../src/state/spaces";
import { showToast } from "../src/ui/Toast";
import { useTheme } from "../src/ui/theme";

// How long a named repo waits for the first lists before resolving with
// what is here, so a failed load cannot hold the link on a blank page.
const LIST_WAIT_MS = 10_000;

// A shareable prompt link opened from outside the app (`koko://prompt?text=...`,
// #45). It lands on an editable new-thread draft and never sends. Permission
// mode and branch keep whatever the draft already had: the parser reads only
// text, repo, provider, model, and pr. This route is not in the offline
// allowlist, so the connection gate holds it until a machine is live.
export default function PromptLinkRoute() {
  const params = useLocalSearchParams<Record<string, string | string[]>>();
  // The same space-filtered list the new-thread screen lands on, so a
  // project in another space reads as not added here instead of seeding
  // a draft the landing screen then shows as free chat.
  const projects = useSpaceProjects();
  const projectsLoaded = useProjectsLoaded();
  const spaces = useSpaces();
  const { colors } = useTheme();
  const opened = useRef(false);
  const [waited, setWaited] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), LIST_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (opened.current) return;
    const link = promptLinkFromParams(params);
    if (!link) {
      opened.current = true;
      showToast("This prompt link is not valid.");
      router.replace("/");
      return;
    }
    // Cold start: the gate lets this route in when a machine answers,
    // before the first projects list lands. Wait for it (and for the
    // spaces list that filters it) so an added repo is not reported
    // missing; the effect re-runs when the lists first populate.
    const spacesSettled = spaces.supported !== null || currentSpaceId(spaces) === null;
    // A vendor pull request URL names its repository when no repo does.
    const namedRepo = link.repo ?? (promptLinkRepoRemote(link.pullRequest) ? link.pullRequest : undefined);
    if (!waited && promptLinkWaits(namedRepo, projectsLoaded, spacesSettled)) return;
    opened.current = true;
    const project = findPromptProject(projects, namedRepo);
    if (project) {
      const draft = getDraft();
      setDraft(projectSwitchPatch(
        { projectId: draft.projectId, worktree: draft.worktree, isFreeChat: isFreeChatProject(draft.projectId) },
        { id: project.id, supportsWorktree: supportsWorktree(project) },
      ));
    } else {
      beginFreeChat();
      setDraft({ quotedFrom: null });
    }
    const providerPatch = providerSwitchPatch(getDraft().provider, link, NATIVE_PROVIDER_KINDS);
    if (providerPatch)
      setDraft({ ...providerPatch, provider: providerPatch.provider as ProviderKind });
    // Seeding prepends, so words already drafted stay. Nothing sends.
    seedComposerText("new", link.pullRequest ? `${link.text}\n\nPull request: ${link.pullRequest}` : link.text);
    const toast = promptLinkToast(project ? undefined : namedRepo, link.removedInvisible);
    // A missing repo the link named by address gets one offer: open the
    // clone form prefilled for review. The draft above already opened
    // without it, so ignoring the offer continues as before, and
    // nothing clones until Clone is pressed there.
    const cloneAddress = project ? undefined : promptLinkCloneAddress(namedRepo);
    const offerClone = cloneAddress && supportsProjectClone(machineClient(undefined)?.info?.features);
    if (toast)
      showToast(
        toast,
        offerClone
          ? { title: "Clone", onPress: () => router.push({ pathname: "/add-project", params: { clone: cloneAddress } }) }
          : undefined,
        offerClone ? 8000 : 4000,
      );
    router.replace("/new-thread");
  }, [params, projects, projectsLoaded, spaces, waited]);

  return <View style={{ flex: 1, backgroundColor: colors.page }} />;
}

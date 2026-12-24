import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef } from "react";
import { View } from "react-native";
import { promptLinkFromParams } from "../../../packages/koko-client/src/promptLinks";
import { NATIVE_PROVIDER_KINDS, type ProviderKind } from "../../../packages/koko-client/src/types";
import { beginFreeChat, seedComposerText, setDraft } from "../src/state/draft";
import { useProjects } from "../src/state/runtime";
import { showToast } from "../src/ui/Toast";
import { useTheme } from "../src/ui/theme";

// A shareable prompt link opened from outside the app (`koko://prompt?text=...`,
// #45). It lands on an editable new-thread draft and never sends. Permission
// mode, branch, and worktree keep whatever the draft already had: the parser
// reads only text, repo, provider, model, and pr. This route is not in the
// offline allowlist, so the connection gate holds it until a machine is live.
export default function PromptLinkRoute() {
  const params = useLocalSearchParams<Record<string, string | string[]>>();
  const projects = useProjects();
  const { colors } = useTheme();
  const opened = useRef(false);

  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    const link = promptLinkFromParams(params);
    if (!link) {
      showToast("This prompt link is not valid.");
      router.replace("/");
      return;
    }
    const repo = link.repo?.toLowerCase();
    const project = repo
      ? projects.find((p) =>
          p.id.toLowerCase() === repo ||
          p.name.toLowerCase() === repo ||
          p.path.toLowerCase() === repo ||
          p.path.toLowerCase().endsWith(`/${repo}`))
      : undefined;
    if (project) setDraft({ projectId: project.id, baseBranch: "" });
    else {
      beginFreeChat();
      if (link.repo) showToast(`Project ${link.repo} is not added here. Draft opened without it.`);
    }
    if (link.provider && (NATIVE_PROVIDER_KINDS as readonly string[]).includes(link.provider))
      setDraft({ provider: link.provider as ProviderKind, ...(link.model ? { model: link.model } : {}) });
    // Seeding prepends, so words already drafted stay. Nothing sends.
    seedComposerText("new", link.pullRequest ? `${link.text}\n\nPull request: ${link.pullRequest}` : link.text);
    if (link.removedInvisible)
      showToast(`Removed ${link.removedInvisible} invisible character${link.removedInvisible === 1 ? "" : "s"} from the shared prompt.`);
    router.replace("/new-thread");
  }, [params, projects]);

  return <View style={{ flex: 1, backgroundColor: colors.page }} />;
}

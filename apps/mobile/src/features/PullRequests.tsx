// Pull request pieces shared by the list, the detail page and the thread's "…" menu
// (parity P1-2): the state glyph, a list row, and what counts as a setup problem.
import * as Clipboard from "expo-clipboard";
import { Linking, View } from "react-native";
import {
  PR_STATE_WORDS,
  checksDotLabel,
  checksOutcome,
  resolvePrStateKind,
  type CheckBucket,
  type PrStateKind,
} from "../../../../packages/koko-client/src/pullRequests";
import type { PullRequest } from "../state/protocol";
import type { ProblemModel } from "../state/problems";
import type { StatusPhase } from "../state/status";
import { relativeTime } from "../state/threadList";
import { ListRow } from "../ui/List";
import { Icon } from "../ui/primitives";
import { StatusGlyph } from "../ui/TaskGlyphs";
import { showToast } from "../ui/Toast";
import { useTheme, type Colors } from "../ui/theme";
import { copyLinkWithToast } from "./copyLink";
import { openPullLinkWithToast } from "./pullLinkOpen";

export function prStateColor(kind: PrStateKind, colors: Colors) {
  return kind === "open"
    ? colors.positive
    : kind === "merged"
      ? colors.prMerged
      : kind === "conflicts"
        ? colors.negative
        : colors.secondary;
}

export function PrStateGlyph({ kind, size = 20 }: { kind: PrStateKind; size?: number }) {
  const { colors } = useTheme();
  return <Icon name="arrow.triangle.pull" size={size} color={prStateColor(kind, colors)} />;
}

/** A check bucket drawn with the shared status glyphs. */
export const CHECK_PHASE: Record<CheckBucket, StatusPhase> = {
  passed: "done",
  failed: "failed",
  pending: "working",
  skipped: "stopped",
};

const signedDiff = (pr: PullRequest) =>
  pr.additions != null && pr.deletions != null ? `+${pr.additions} −${pr.deletions}` : undefined;

/** "#42 · octocat · 3h": number, author and last activity. */
export function prMeta(pr: PullRequest) {
  return [`#${pr.number}`, pr.author, relativeTime(pr.updated_at)].filter(Boolean).join(" · ");
}

/** `repoName`: the member repository's display name, for a pull request in a group project. */
export function PrRow({ pr, repoName, onPress, separator }: { pr: PullRequest; repoName?: string; onPress: () => void; separator?: boolean }) {
  const kind = resolvePrStateKind(pr);
  const outcome = checksOutcome(pr.checks_summary);
  const diff = signedDiff(pr);
  return (
    <ListRow
      compact
      title={pr.title}
      titleLines={2}
      subtitle={[repoName, prMeta(pr), diff].filter(Boolean).join(" · ")}
      leading={
        <View>
          <PrStateGlyph kind={kind} />
          {outcome ? (
            <View style={{ position: "absolute", end: -6, bottom: -4 }}>
              <StatusGlyph phase={CHECK_PHASE[outcome]} size={12} />
            </View>
          ) : null}
        </View>
      }
      label={[
        pr.title,
        repoName ?? "",
        PR_STATE_WORDS[kind],
        prMeta(pr),
        diff,
        pr.checks_summary?.total ? checksDotLabel(pr.checks_summary) : "",
      ]
        .filter(Boolean)
        .join(", ")}
      onPress={onPress}
      menu={[
        { title: "Open in browser", icon: "arrow.up.right", onPress: () => void openPullLinkWithToast(pr.url, (target) => Linking.openURL(target), showToast) },
        {
          title: "Copy link",
          icon: "doc.on.doc",
          onPress: () => void copyLinkWithToast(pr.url, Clipboard.setStringAsync, showToast),
        },
      ]}
      menuTitle={`#${pr.number} ${pr.title}`}
      separator={separator}
    />
  );
}

/** The GitHub CLI is missing or signed out on the computer, or the project has no GitHub remote: a fix to make there, then check again. */
export const isSetupProblem = (problem: ProblemModel) =>
  problem.kind === "tool_missing" || problem.kind === "signed_out" || problem.subject === "github_remote";

// A pull request the turn created or pushed to (`pull_request_linked`, #297 §6), read-only on the phone, in the desktop card's
// visual language: a state tile (the glyph on its state's tint), the title and number, then one line of facts (state, the checks
// as a short segmented bar, the review, the diff size). A tap opens it on GitHub. The pull request comes from `github.pr.detail`
// when the thread's project is that repository, read once per pull request for the app session; otherwise the card names the
// repository.
import { memo, useEffect, useState } from "react";
import { Linking, StyleSheet, View } from "react-native";
import {
  checksBrief,
  checksDotLabel,
  PR_STATE_WORDS,
  resolvePrStateKind,
  type PrStateKind,
} from "../../../../packages/koko-client/src/pullRequests";
import type { PrChecksSummary, PullRequest, PullRequestLink } from "../state/protocol";
import { getState, rpc, useApp } from "../state/runtime";
import { Icon, T, Tap } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";
import { prStateColor } from "./PullRequests";

const read = new Map<string, PullRequest | null>();

/** `github.com/acme/app`, `git@github.com:acme/app.git` → `acme/app`. */
function repoOf(remote: string | null | undefined): string | null {
  const match = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(remote?.trim() ?? "");
  return match ? match[1]!.toLowerCase() : null;
}

function usePull(link: PullRequestLink, threadId: string): PullRequest | null {
  const app = useApp();
  const key = `${app.activeId ?? ""}:${link.owner}/${link.repo}#${link.number}`.toLowerCase();
  const [pr, setPr] = useState(() => read.get(key) ?? null);
  useEffect(() => {
    if (app.status !== "open" || read.has(key)) return;
    const state = getState();
    const project = state.projects.find((p) => p.id === state.threads.find((t) => t.id === threadId)?.project_id);
    if (!project || project.kind === "group" || repoOf(project.repo?.remote) !== `${link.owner}/${link.repo}`.toLowerCase()) return;
    let live = true;
    void rpc("github.pr.detail", { project_id: project.id, number: link.number }).then(
      (detail) => {
        read.set(key, detail.pull_request);
        if (live) setPr(detail.pull_request);
      },
      () => read.set(key, null),
    );
    return () => {
      live = false;
    };
  }, [key, app.status, threadId]);
  return pr;
}

/** The state's glyph on its own tint, like the desktop card's tile. */
function StateTile({ kind }: { kind: PrStateKind | null }) {
  const { colors } = useTheme();
  const color = kind ? prStateColor(kind, colors) : colors.muted;
  return (
    <View
      style={{
        width: 32,
        height: 32,
        borderRadius: radius.xs + 2,
        borderCurve: "continuous",
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
      }}
    >
      <View style={[StyleSheet.absoluteFill, { backgroundColor: color, opacity: kind ? 0.14 : 0.08 }]} />
      <Icon name={kind === "merged" ? "arrow.triangle.merge" : "arrow.triangle.pull"} size={17} color={color} />
    </View>
  );
}

const BUCKETS = ["failed", "pending", "passed", "skipped"] as const;

/** The checks as a short segmented bar and two or three words; nothing when none ran. */
function Checks({ summary }: { summary: PrChecksSummary | undefined }) {
  const { colors } = useTheme();
  const brief = checksBrief(summary);
  if (!summary || !brief) return null;
  const fill = { failed: colors.negative, pending: colors.warning, passed: colors.positive, skipped: colors.line };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
      <View style={{ flexDirection: "row", width: 26, height: 4, gap: 1.5 }}>
        {BUCKETS.filter((b) => summary[b] > 0).map((b) => (
          <View key={b} style={{ flex: summary[b], height: 4, borderRadius: 2, backgroundColor: fill[b] }} />
        ))}
      </View>
      <T
        variant="footnote"
        style={{ color: brief.outcome === "failed" ? colors.negative : brief.outcome === "pending" ? colors.warning : colors.secondary }}
      >
        {brief.label}
      </T>
    </View>
  );
}

const REVIEWS = {
  APPROVED: { word: "Approved", icon: "checkmark.circle", tone: "positive" },
  CHANGES_REQUESTED: { word: "Changes requested", icon: "xmark.circle", tone: "negative" },
  REVIEW_REQUIRED: { word: "Needs review", icon: null, tone: "secondary" },
} as const;

function Review({ decision }: { decision: string | undefined }) {
  const { colors } = useTheme();
  const review = REVIEWS[(decision ?? "").toUpperCase() as keyof typeof REVIEWS];
  if (!review) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space["2xs"] + 1, flexShrink: 1 }}>
      {review.icon ? <Icon name={review.icon} size={12} color={colors[review.tone]} /> : null}
      <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
        {review.word}
      </T>
    </View>
  );
}

export const PrLinkCard = memo(function PrLinkCard({ link, threadId }: { link: PullRequestLink; threadId: string }) {
  const { colors } = useTheme();
  const pr = usePull(link, threadId);
  const kind = pr ? resolvePrStateKind(pr, pr.merge_state_status) : null;
  const open = pr?.state === "OPEN";
  const title = pr?.title ?? `${link.owner}/${link.repo}`;
  const label = [
    title,
    `#${link.number}`,
    kind ? PR_STATE_WORDS[kind] : "",
    open && pr?.checks_summary?.total ? checksDotLabel(pr.checks_summary) : "",
    "Open on GitHub",
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <Tap
      label={label}
      onPress={() => void Linking.openURL(link.url)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm + 2,
        minHeight: 56,
        paddingStart: space.sm + 2,
        paddingEnd: space.md,
        paddingVertical: space.sm + 2,
        borderRadius: radius.md,
        borderCurve: "continuous",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.line,
        backgroundColor: colors.card,
      }}
    >
      <StateTile kind={kind} />
      <View style={{ flex: 1, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.xs + 2 }}>
          <T variant="subhead" style={{ fontWeight: "600", flexShrink: 1 }} numberOfLines={2}>
            {title}
          </T>
          <T variant="footnote" tone="muted">{`#${link.number}`}</T>
        </View>
        {pr && kind ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm + 2, overflow: "hidden" }}>
            <T variant="footnote" style={{ color: prStateColor(kind, colors), fontWeight: "500" }}>
              {PR_STATE_WORDS[kind]}
            </T>
            {open ? <Checks summary={pr.checks_summary} /> : null}
            {open && !pr.is_draft ? <Review decision={pr.review_decision} /> : null}
            {pr.additions != null && pr.deletions != null ? (
              <View style={{ flexDirection: "row", gap: space.xs }}>
                <T variant="footnote" style={{ color: colors.positive }}>{`+${pr.additions.toLocaleString("en-US")}`}</T>
                <T variant="footnote" style={{ color: colors.negative }}>{`−${pr.deletions.toLocaleString("en-US")}`}</T>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
      <Icon name="arrow.up.right" size={14} color={colors.muted} />
    </Tap>
  );
});

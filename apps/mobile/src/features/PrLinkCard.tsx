// A pull request the turn created or pushed to (`pull_request_linked`, #297 §6), in the desktop card's visual language: a state
// tile (the glyph on its state's tint), the title and number, then one line of facts (state, the checks as a short segmented bar,
// the review, the diff size). A tap opens it on GitHub; a long-press offers Copy link and Open in browser, known from the thread
// before the pull request loads. The pull request is read with `github.pr.detail`
// from the best checkout of its repository (#241): the thread's own project first, then its machine, then reachable machines,
// then cached ones, each on its own machine until one answers. A read is kept per pull request for the app session; a failed
// read retries once when a machine reconnects, unless every checkout answered a permanent miss (deleted or denied, #479):
// that answer is remembered for the shared miss window, so reconnects and remounts do not re-probe it. Until a checkout
// answers, the card names the repository.
import * as Clipboard from "expo-clipboard";
import { memo, useEffect, useMemo, useState } from "react";
import { Linking, StyleSheet, View } from "react-native";
import { OfflineError } from "../../../../packages/koko-client/src/machines";
import {
  permanentMissKind,
  sharedNegativeCache,
  type PermanentMissKind,
} from "../../../../packages/koko-client/src/negativeCache";
import { problemOf } from "../../../../packages/koko-client/src/problem";
import {
  checksBrief,
  checksDotLabel,
  PR_STATE_WORDS,
  resolvePrStateKind,
  type PrStateKind,
} from "../../../../packages/koko-client/src/pullRequests";
import { connectivitySignature, prCandidates, readFromCandidates, repoSlug, type PrCheckout } from "../state/prCandidatesModel";
import { PR_REVIEW_WORDS, prCardLabel } from "../state/prLinkCardModel";
import type { PrChecksSummary, PullRequest, PullRequestLink } from "../state/protocol";
import { activeEnvironment, getState, rpc, useApp, useMachineView } from "../state/runtime";
import { useLists } from "../state/useLists";
import { ContextMenu } from "../ui/ActionMenu";
import { Icon, T, Tap } from "../ui/primitives";
import { showToast } from "../ui/Toast";
import { radius, space, useTheme } from "../ui/theme";
import { copyLinkWithToast } from "./copyLink";
import { openPullLinkWithToast } from "./pullLinkOpen";
import { prStateColor } from "./PullRequests";

const read = new Map<string, PullRequest>();
const failedAt = new Map<string, string>();
const offlineLike = (error: unknown) => error instanceof OfflineError || problemOf(error)?.kind === "offline";
// A GitHub rate limit reaches clients as a permission problem, but it is
// transient: it keeps the reconnect retry and is never remembered (#479).
const permanentMiss = (error: unknown): PermanentMissKind | null =>
  problemOf(error)?.subject === "gh_rate_limit" ? null : permanentMissKind(error);

function usePull(link: PullRequestLink, threadId: string): PullRequest | null {
  const app = useApp();
  const view = useMachineView();
  const lists = useLists(null);
  const slug = `${link.owner}/${link.repo}`.toLowerCase();
  const key = `${slug}#${link.number}`;
  const [pr, setPr] = useState(() => read.get(key) ?? null);
  const candidates = useMemo<PrCheckout[]>(() => {
    const owner = lists.ownerOf(threadId);
    const ranked = prCandidates({
      projects: view.projects,
      machines: view.machines,
      slug,
      ...(owner ? { thread: { machineId: owner.machineId, projectId: owner.thread.project_id } } : {}),
    });
    if (ranked.length) return ranked;
    // Before the merged view lists it, the paired computer's own project of this repository still answers.
    const state = getState();
    const project = state.projects.find((p) => p.id === state.threads.find((t) => t.id === threadId)?.project_id);
    return project && project.kind !== "group" && repoSlug(project.repo?.remote) === slug
      ? [{ projectId: project.id, offline: app.status !== "open" }]
      : [];
    // `lists` is rebuilt from the view; the owner only changes with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, slug, threadId, app.status]);
  const signature = connectivitySignature(view.version, app.status, candidates);
  useEffect(() => {
    if (read.has(key) || !candidates.length || failedAt.get(key) === signature) return;
    // A pull request every checkout answered as deleted or denied is
    // remembered for the shared miss window (#479), scoped to this account
    // and the machines that answered: reconnects and remounts serve the
    // miss instead of re-probing, hits never renew the window, and the
    // first read after it expires asks again. A new machine in the
    // candidate set is a new key, so it still gets its own probe.
    const account = activeEnvironment()?.id ?? "local";
    const missKey = `pr:${key}:${candidates.map((candidate) => candidate.machineId ?? "local").sort().join(",")}`;
    if (sharedNegativeCache.lookup(account, missKey)) return;
    const probe = sharedNegativeCache.begin(account);
    let live = true;
    const misses: (PermanentMissKind | null)[] = [];
    const attemptOne = async (candidate: PrCheckout) => {
      let classified = false;
      try {
        let repo = candidate.repo;
        if (candidate.group && !repo) {
          const members = await rpc("projects.members.status", { project_id: candidate.projectId }, candidate.machineId);
          repo = members.members.find((member) => member.status === "ok" && repoSlug(member.remote_url) === slug)?.path;
          if (!repo) throw new Error("This repository is not in that group project.");
        }
        try {
          const detail = await rpc("github.pr.detail", { project_id: candidate.projectId, number: link.number, ...(repo ? { repo } : {}) }, candidate.machineId);
          return detail.pull_request;
        } catch (error) {
          misses.push(permanentMiss(error));
          classified = true;
          throw error;
        }
      } catch (error) {
        // Only the detail read classifies a miss; a checkout that could not
        // be resolved or reached is transient and keeps its retry.
        if (!classified) misses.push(null);
        throw error;
      }
    };
    void readFromCandidates(candidates, attemptOne, offlineLike).then(
      ({ value }) => {
        read.set(key, value);
        failedAt.delete(key);
        // The pull request answered again: forget its miss at once, unless
        // the account changed while the read was in flight.
        if ((activeEnvironment()?.id ?? "local") === account) sharedNegativeCache.forget(account, missKey);
        if (live) setPr(value);
      },
      () => {
        const kind = misses.length && misses.every((miss) => miss !== null) ? misses[0] : null;
        if (kind) {
          // No failed-at entry: the window alone gates the next probe, so
          // expiry lets a restored pull request load without a reconnect.
          sharedNegativeCache.record(probe, missKey, kind);
          failedAt.delete(key);
        } else {
          failedAt.set(key, signature);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [key, slug, link.number, candidates, signature]);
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
  APPROVED: { icon: "checkmark.circle.fill", tone: "positive" },
  CHANGES_REQUESTED: { icon: "xmark.circle.fill", tone: "negative" },
  REVIEW_REQUIRED: { icon: null, tone: "secondary" },
} as const;

function Review({ decision }: { decision: string | undefined }) {
  const { colors } = useTheme();
  const key = (decision ?? "").toUpperCase() as keyof typeof REVIEWS;
  const review = REVIEWS[key];
  if (!review) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space["2xs"] + 1, flexShrink: 1 }}>
      {review.icon ? <Icon name={review.icon} size={12} color={colors[review.tone]} /> : null}
      <T variant="footnote" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
        {PR_REVIEW_WORDS[key]}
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
  const label = prCardLabel({
    number: link.number,
    title,
    stateWord: kind ? PR_STATE_WORDS[kind] : undefined,
    checksLabel: pr?.checks_summary?.total ? checksDotLabel(pr.checks_summary) : undefined,
    open,
    isDraft: pr?.is_draft,
    reviewDecision: pr?.review_decision,
  });
  const copyLink = () => void copyLinkWithToast(link.url, Clipboard.setStringAsync, showToast);
  const openInBrowser = () => void openPullLinkWithToast(link.url, (target) => Linking.openURL(target), showToast);
  return (
    <ContextMenu
      items={[
        { title: "Copy link", icon: "doc.on.doc", onPress: copyLink },
        { title: "Open in browser", icon: "arrow.up.right", onPress: openInBrowser },
      ]}
      title={`#${link.number} ${title}`}
      surface={colors.card}
      radius={radius.md}
    >
      {({ onLongPress }) => (
        <Tap
          label={label}
          hint="Long-press for Copy link and Open in browser"
          actions={[
            { name: "copyLink", label: "Copy link", onPress: copyLink },
            { name: "openInBrowser", label: "Open in browser", onPress: openInBrowser },
          ]}
          onPress={openInBrowser}
          onLongPress={onLongPress}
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
      )}
    </ContextMenu>
  );
});

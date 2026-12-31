import { PullRefresh, usePullOffset } from "../src/ui/PullRefresh";
// One pull request (parity P1-2): state, branches, checks, description and conversation.
// Review opens a sheet; Check out and Send to agent pick a worktree conversation in a sheet;
// comments can be selected and sent to an agent that repairs the branch.
import * as Clipboard from "expo-clipboard";
import { router, Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { Linking, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  approveHeader,
  PR_STATE_WORDS,
  checkBucket,
  checkWord,
  checksOutcome,
  checksPhrase,
  resolvePrStateKind,
  reviewDecisionWord,
  sortChecks,
  summarizeChecks,
} from "../../../packages/koko-client/src/pullRequests";
import { CHECK_PHASE, PrStateGlyph, prStateColor } from "../src/features/PullRequests";
import { ProblemRow } from "../src/ui/Problem";
import { count } from "../src/state/format";
import { prRepositoryLabel } from "../src/state/prCandidatesModel";
import type { PrReviewEntry } from "../src/state/protocol";
import { landAction, mergeConfirm } from "../src/state/pullLandModel";
import type { MergeMethod } from "../src/state/protocol";
import { usePrPage, usePullRequest } from "../src/state/pulls";
import { useApp } from "../src/state/runtime";
import { relativeTime } from "../src/state/threadList";
import { HeaderActions, type MenuItem } from "../src/ui/ActionMenu";
import { confirm } from "../src/ui/Alert";
import { Check } from "../src/ui/CheckRow";
import { ChromeBar } from "../src/ui/ChromeBar";
import { InsetGroup, ListRow, ListSeparator, SectionHeader } from "../src/ui/List";
import { Markdown } from "../src/ui/Markdown";
import { Button, Empty, ErrorBanner, Icon, T, Tap } from "../src/ui/primitives";
import { StatusGlyph } from "../src/ui/TaskGlyphs";
import { showToast } from "../src/ui/Toast";
import { CONTENT_MAX_WIDTH, gutter, radius, space, useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";
import { useWindowDimensions } from "react-native";
import { useLists } from "../src/state/useLists";
import { registerFocusedPullPage } from "../src/state/pullNavigation";

const CHECKS_SHOWN = 5;
const BUCKET_WORD = { passed: "Passed", failed: "Failing", pending: "Running", skipped: "Skipped" } as const;

export default function PullRequestScreen() {
  const { projectId = "", number: raw = "0", repo, threadId } = useLocalSearchParams<{ projectId: string; number: string; repo?: string; threadId?: string }>();
  const number = Number(raw);
  // While focused, this page is the one on top: tapping its badge or row
  // again updates it instead of stacking a duplicate (#776). A sheet over
  // it blurs it, so opening it from there still pushes.
  useFocusEffect(useCallback(() => registerFocusedPullPage({ projectId, repo, number }), [projectId, repo, number]));
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const project = lists.projects.find((p) => p.id === projectId);
  const pr = usePullRequest(projectId, number, repo, threadId);
  const detail = pr.detail;
  const head = detail?.head_sha;
  const comments = usePrPage(pr.target, number, "comments", pr.attempt, head);
  const reviews = usePrPage(pr.target, number, "reviews", pr.attempt, head);
  const inline = usePrPage(pr.target, number, "review_comments", pr.attempt, head);
  const [allChecks, setAllChecks] = useState(false);
  const [approveArmed, setApproveArmed] = useState<string | null>(null);
  const scroll = usePullOffset();
  const [refreshAttempt, setRefreshAttempt] = useState<number | null>(null);
  const refreshing = refreshAttempt === pr.attempt;

  const entries = useMemo(() => {
    const tagged = [
      ...(comments.data?.entries ?? []).map((entry) => ({ id: `comments:${entry.id}`, entry })),
      ...(reviews.data?.entries ?? []).filter((e) => e.body.trim()).map((entry) => ({ id: `reviews:${entry.id}`, entry })),
      ...(inline.data?.entries ?? []).map((entry) => ({ id: `review_comments:${entry.id}`, entry })),
    ];
    return tagged.sort((a, b) => a.entry.updated_at.localeCompare(b.entry.updated_at));
  }, [comments.data, reviews.data, inline.data]);
  const pageError = comments.error ?? reviews.error ?? inline.error;

  const p = detail?.pull_request;
  const kind = p ? resolvePrStateKind(p, detail?.merge_state_status) : "open";
  const open = p?.state.toUpperCase() === "OPEN";
  const checks = useMemo(() => sortChecks(detail?.checks ?? []), [detail?.checks]);
  const summary = summarizeChecks(checks);
  const outcome = checksOutcome(summary);
  const selected = pr.draft.selected.length;

  function copyLink() {
    if (!p) return;
    void Clipboard.setStringAsync(p.url);
    showToast("Link copied");
  }
  function close() {
    confirm({
      title: `Close pull request #${number}?`,
      message: "It stays on GitHub and can be reopened there.",
      confirm: "Close",
      onConfirm: () =>
        void pr.act("close").then(
          () => showToast("Pull request closed"),
          (e) => showToast(String((e as Error).message ?? e)),
        ),
    });
  }
  const openSheet = (mode: "review" | "checkout" | "repair") =>
    router.push({
      pathname: mode === "review" ? "/pull-review" : "/pull-send",
      params: { projectId, number: String(number), ...(repo ? { repo } : {}), ...(threadId ? { threadId } : {}), ...(mode === "review" ? {} : { mode }) },
    });
  const approve = approveHeader(detail, pr.draft);
  const updatedAgo = p ? relativeTime(p.updated_at) : "";
  const approveArmedNow = approve.kind === "approve" && approveArmed === detail?.head_sha;
  const clickApprove = () => {
    if (!detail || pr.busy) return;
    if (!approveArmedNow) { setApproveArmed(detail.head_sha); return; }
    setApproveArmed(null);
    void pr.act("approve").then(
      () => showToast("Pull request approved"),
      (e) => showToast(String((e as Error).message ?? e)),
    );
  };
  // Merge or Ready for review (#438): only what the shared assessment offers, nothing disabled.
  const land = useMemo(() => (detail && open ? landAction(detail) : null), [detail, open]);
  const merge = (method: MergeMethod) => {
    if (!detail || pr.busy) return;
    const words = mergeConfirm(number, detail.head_sha, p!.base, method);
    confirm({
      ...words,
      onConfirm: () =>
        void pr.act("merge", undefined, method).then(
          () => showToast("Pull request merged"),
          // A moved head or a newly failing check refuses here: read the page again so it shows why.
          (e) => {
            showToast(String((e as Error).message ?? e));
            pr.reload();
          },
        ),
    });
  };
  const markReady = () =>
    void pr.act("mark_ready").then(
      () => showToast("Ready for review"),
      // Already marked ready elsewhere, or no longer a draft: read the page again so it settles.
      (e) => {
        showToast(String((e as Error).message ?? e));
        pr.reload();
      },
    );
  const queue = detail?.pull_request.merge_queue;
  const removeFromQueue = () =>
    void pr.act("dequeue").then(
      () => showToast("Removed from queue"),
      (e) => showToast(String((e as Error).message ?? e)),
    );
  const menu: MenuItem[] = [
    ...(land?.kind === "merge" ? land.others.map((other) => ({ title: `${other.label}…`, icon: "arrow.triangle.merge" as const, disabled: !!pr.busy, onPress: () => merge(other.method) })) : []),
    ...(open && queue ? [{ title: "Remove from queue", icon: "minus.circle" as const, onPress: removeFromQueue }] : []),
    { title: "Send to agent…", icon: "paperplane", disabled: !open || !!repo, onPress: () => openSheet("repair") },
    { title: "Check out…", icon: "square.and.arrow.down.on.square", disabled: !open || !!repo, onPress: () => openSheet("checkout") },
    { title: "Open on GitHub", icon: "arrow.up.right", disabled: !p, onPress: () => p && void Linking.openURL(p.url) },
    { title: "Copy link", icon: "doc.on.doc", disabled: !p, onPress: copyLink },
    ...(open ? [{ title: "Close pull request…", icon: "octagon" as const, destructive: true, onPress: close }] : []),
  ];

  return (
    <View style={{ flex: 1, backgroundColor: colors.page }}>
      <Stack.Screen options={{ title: `#${number}`, headerStyle: { backgroundColor: colors.grouped } }} />
      <HeaderActions
        buttons={open ? [
          ...(approve.kind === "approve" ? [{ title: pr.busy === "approve" ? "Approving…" : approveArmedNow ? "Confirm approve?" : "Approve", onPress: clickApprove, disabled: !!pr.busy }] : []),
          ...(approve.kind === "finish" ? [{ title: "Finish review", onPress: () => openSheet("review") }] : [{ title: "Review", onPress: () => openSheet("review"), disabled: !detail }]),
        ] : []}
        menu={{ label: "Pull request actions", title: p ? `#${number} ${p.title}` : undefined, items: menu }}
      />
      <PullRefresh offset={scroll.offset} refreshing={refreshing} label="Refreshing pull request" enabled={!!projectId && !!number}
        onRefresh={() => {
          setRefreshAttempt(pr.attempt);
          pr.reload();
        }}
      >
        <ScrollView
          onScroll={scroll.onScroll}
          scrollEventThrottle={16}
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            paddingHorizontal: gutter(width),
            paddingTop: space.sm,
            paddingBottom: insets.bottom + (selected ? 96 : space["3xl"]),
            width: "100%",
            maxWidth: CONTENT_MAX_WIDTH,
            alignSelf: "center",
          }}
        >
          {!detail ? (
            <InsetGroup>
              <PrHeaderRow repository={prRepositoryLabel(project, repo)} number={number} loaded={false} />
              <ListSeparator />
              {pr.error ? (
                <View style={{ paddingHorizontal: space.lg }}>
                  <ProblemRow problem={pr.error} onRetry={pr.reload} retryLabel="Check again" />
                </View>
              ) : (
                <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md }}>
                  <Working label="Loading pull request" />
                </View>
              )}
            </InsetGroup>
          ) : (
            <>
              <ErrorBanner error={pr.error} onRetry={pr.reload} />
              <View style={{ gap: space.sm, paddingBottom: space.sm }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <PrStateGlyph kind={kind} size={17} />
                  <T variant="subhead" style={{ color: prStateColor(kind, colors), fontWeight: "600" }}>
                    {PR_STATE_WORDS[kind]}
                  </T>
                  {!!reviewDecisionWord(p!.review_decision) && open && (
                    <T variant="subhead" tone="secondary">
                      {`· ${reviewDecisionWord(p!.review_decision)}`}
                    </T>
                  )}
                  {approve.kind === "approved" && (
                    <T variant="subhead" style={{ color: colors.positive, fontWeight: "600" }}>· Approved</T>
                  )}
                  {approve.kind === "you-approved" && (
                    <T variant="subhead" tone="secondary">· You approved</T>
                  )}
                </View>
                {approve.kind === "you-approved" && (
                  <T variant="footnote" tone="secondary">{approve.note}</T>
                )}
                {approve.kind === "approve" && approve.note && (
                  <T variant="footnote" tone="secondary">{approve.note}</T>
                )}
                <T variant="title" selectable>
                  {p!.title}
                </T>
                <T variant="footnote" tone="secondary">
                  {`${p!.author} wants to merge `}
                  <T variant="code" tone="ink">
                    {p!.head}
                  </T>
                  {" into "}
                  <T variant="code" tone="ink">
                    {p!.base}
                  </T>
                </T>
                <T variant="footnote" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
                  {[
                    project?.name,
                    updatedAgo ? `Updated ${updatedAgo === "Now" ? "just now" : `${updatedAgo} ago`}` : "",
                    count(detail.changed_files, "file"),
                    p!.additions != null ? `+${p!.additions} −${p!.deletions ?? 0}` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </T>
                {land && (
                  <View style={{ paddingTop: space.xs }}>
                    {land.kind === "merge" ? (
                      <Button role="prominent" icon="arrow.triangle.merge" busy={pr.busy === "merge"} disabled={!!pr.busy} onPress={() => merge(land.method)}>
                        {land.label}
                      </Button>
                    ) : (
                      <Button role="tinted" busy={pr.busy === "mark_ready"} disabled={!!pr.busy} onPress={markReady}>
                        {land.label}
                      </Button>
                    )}
                  </View>
                )}
              </View>

              {(queue || detail.merge_queue_required) && (
                <>
                  <SectionHeader title="Queue" />
                  <InsetGroup>
                    <ListRow
                      title={queue ? `In queue · #${queue.position}` : "Merge queue"}
                      subtitle={
                        queue
                          ? `Position ${queue.position} for ${p!.base}${summary.pending ? ` · ${summary.pending} ${summary.pending === 1 ? "check" : "checks"} running` : ""}`
                          : `${p!.base} merges through a queue`
                      }
                      subtitleLines={1}
                      leading="list.bullet"
                    />
                  </InsetGroup>
                </>
              )}

              <SectionHeader title="Checks" count={checks.length || undefined} />
              <InsetGroup>
                <ListRow
                  title={checksPhrase(summary)}
                  leading={outcome ? <StatusGlyph phase={CHECK_PHASE[outcome]} size={18} animated={outcome === "pending"} /> : "checkmark.seal"}
                />
                {(allChecks ? checks : checks.slice(0, CHECKS_SHOWN)).map((check, i) => {
                  const bucket = checkBucket(check);
                  return (
                    <ListRow
                      key={`${check.name}:${i}`}
                      title={check.name}
                      subtitle={check.allow_failure ? checkWord(check) : BUCKET_WORD[bucket]}
                      subtitleLines={1}
                      leading={<StatusGlyph phase={CHECK_PHASE[bucket]} size={16} animated={bucket === "pending"} />}
                      chevron={!!check.url}
                      onPress={check.url ? () => void Linking.openURL(check.url) : undefined}
                    />
                  );
                })}
                {checks.length > CHECKS_SHOWN && (
                  <ListRow
                    title={allChecks ? "Show fewer" : `Show all ${checks.length}`}
                    onPress={() => setAllChecks((v) => !v)}
                  />
                )}
              </InsetGroup>

              <SectionHeader title="Description" />
              <View style={{ backgroundColor: colors.surface, borderRadius: radius.md, padding: space.lg }}>
                {detail.body.trim() ? (
                  <Markdown text={detail.body} />
                ) : (
                  <T variant="subhead" tone="muted">
                    No description provided.
                  </T>
                )}
              </View>

              <SectionHeader
                title="Conversation"
                count={entries.length || undefined}
                action={selected ? { title: "Clear", label: "Clear selected comments", onPress: () => pr.update({ selected: [], findings: {} }) } : undefined}
              />
              {pageError ? (
                <ErrorBanner error={pageError} onRetry={pr.reload} />
              ) : !comments.data && !reviews.data ? (
                <Working label="Loading conversation" />
              ) : entries.length ? (
                <View style={{ gap: space.sm }}>
                  {entries.map(({ id, entry }) => (
                    <Comment
                      key={id}
                      entry={entry}
                      selected={pr.draft.selected.includes(id)}
                      selectable={open && !repo}
                      onToggle={() => {
                        try {
                          pr.toggleFinding(id, entry);
                        } catch (e) {
                          showToast((e as Error).message);
                        }
                      }}
                    />
                  ))}
                  {open && !repo && (
                    <T variant="footnote" tone="muted" style={{ paddingHorizontal: space.lg }}>
                      Select comments to send them to an agent that repairs this branch.
                    </T>
                  )}
                </View>
              ) : (
                <Empty variant="inline" title="No comments yet." />
              )}
            </>
          )}
        </ScrollView>
      </PullRefresh>
      {selected > 0 && open && (
        <ChromeBar edge="bottom" tone="grouped">
          <View style={{ paddingHorizontal: gutter(width), paddingTop: space.md, paddingBottom: insets.bottom ? 0 : space.lg }}>
            <Button role="prominent" onPress={() => openSheet("repair")}>
              {`Send ${count(selected, "comment")} to agent`}
            </Button>
          </View>
        </ChromeBar>
      )}
    </View>
  );
}

/**
 * The sheet's first row before a read answers (#241): the PR chip, the repository and the number,
 * with the state slot neutral. The loaded header below takes over once a checkout answers, so the
 * sheet never swaps its whole page for a problem.
 */
function PrHeaderRow({ repository, number, loaded }: { repository: string; number: number; loaded: boolean }) {
  const { colors } = useTheme();
  return (
    <View
      accessible
      accessibilityLabel={`Pull request ${repository} number ${number}${loaded ? "" : ", not loaded"}`}
      style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44, paddingHorizontal: space.lg, paddingVertical: space.sm }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          height: 24,
          paddingHorizontal: space.sm,
          borderRadius: radius.full,
          borderCurve: "continuous",
          backgroundColor: colors.raised,
        }}
      >
        <Icon name="arrow.triangle.pull" size={13} color={colors.secondary} />
        <T variant="footnote" tone="secondary" style={{ fontWeight: "600" }}>
          PR
        </T>
      </View>
      <T variant="subhead" style={{ fontWeight: "600", flexShrink: 1 }} numberOfLines={1}>
        {repository}
      </T>
      <T variant="footnote" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
        {`#${number}`}
      </T>
      <View style={{ flex: 1 }} />
      {!loaded && (
        <T variant="footnote" tone="secondary">
          Not loaded
        </T>
      )}
    </View>
  );
}

function Comment({
  entry,
  selected,
  selectable,
  onToggle,
}: {
  entry: PrReviewEntry;
  selected: boolean;
  selectable: boolean;
  onToggle: () => void;
}) {
  const { colors } = useTheme();
  const where = entry.path ? `${entry.path}${entry.line ? `:${entry.line}` : ""}` : "";
  const review = reviewDecisionWord(entry.state);
  return (
    <View style={{ backgroundColor: colors.surface, borderRadius: radius.md, padding: space.lg, gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <View style={{ flex: 1, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
            <T variant="subhead" style={{ fontWeight: "600", flexShrink: 1 }} numberOfLines={1}>
              {entry.author}
            </T>
            <T variant="footnote" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {relativeTime(entry.updated_at)}
            </T>
            {entry.state === "APPROVED" || entry.state === "CHANGES_REQUESTED" ? (
              <T variant="footnote" tone={entry.state === "APPROVED" ? "positive" : "warning"}>
                {review}
              </T>
            ) : null}
          </View>
          {where ? (
            <T variant="code" tone="secondary" numberOfLines={1} ellipsizeMode="middle">
              {where}
            </T>
          ) : null}
        </View>
        {selectable && (
          <Tap
            label={selected ? "Deselect comment" : "Select comment for the agent"}
            selected={selected}
            feedback="none"
            onPress={onToggle}
            hitSlop={8}
            style={{ width: 44, alignItems: "flex-end" }}
          >
            <Check checked={selected} size={22} />
          </Tap>
        )}
      </View>
      <Markdown text={entry.body} />
    </View>
  );
}

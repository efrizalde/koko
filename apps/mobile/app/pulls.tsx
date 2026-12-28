import { PullRefresh, usePullOffset } from "../src/ui/PullRefresh";
// Pull requests across the computer's projects, or one project's (parity P1-2).
// Native large title and search; a state filter; one section per project.
import { Stack, router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { FlatList, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  PR_FILTERS,
  byUpdated,
  emptyPrTitle,
  matchesPrQuery,
  parsePrLink,
  repoSlugOfRemote,
  resolvePrLink,
  type PrFilter,
} from "../../../packages/koko-client/src/pullRequests";
import { PrRow, isSetupProblem } from "../src/features/PullRequests";
import { openPullPage } from "../src/features/openPull";
import type { ProblemModel } from "../src/state/problems";
import type { Project, PullRequest } from "../src/state/protocol";
import { problemFor, rpc, useApp } from "../src/state/runtime";
import { HeaderActions } from "../src/ui/ActionMenu";
import { DOCK_CLEARANCE } from "../src/ui/dockLayout";
import { useLayout } from "../src/state/layout";
import { SectionHeader } from "../src/ui/List";
import { ProblemState } from "../src/ui/Problem";
import { Button, Empty, ErrorBanner, T } from "../src/ui/primitives";
import { SearchField } from "../src/ui/Search";
import { Segmented } from "../src/ui/Segmented";
import { space, useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";
import { useLists } from "../src/state/useLists";

type Item = { project: Project; pr: PullRequest };
type ListRowItem =
  | { kind: "header"; key: string; title: string; count: number; first: boolean }
  | { kind: "pr"; key: string; item: Item; last: boolean };

const cache = new Map<string, { until: number; rows: PullRequest[]; errors: ProblemModel[] }>();
/** A group project has pull requests in its member repositories, whatever its own folder is. */
const hasPullRequests = (p: Project) => p.is_git || p.kind === "group";
const memberName = (project: Project, repo?: string) =>
  repo ? (project.members?.find((m) => m.path === repo)?.name ?? repo) : undefined;

/** A pull request list failure, worded for the project it came from. */
function prProblem(error: unknown, label: string, projectId: string) {
  return problemFor(error, { action: `load pull requests for ${label}`, goal: "load pull requests" }, { pr: true, params: { project_id: projectId } });
}

export default function PullRequestsScreen() {
  const { projectId: initialProject } = useLocalSearchParams<{ projectId?: string }>();
  const app = useApp();
  // Every machine's projects: the computer the phone is at may be away (#245).
  const lists = useLists(null);
  const { regular } = useLayout();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const [filter, setFilter] = useState<PrFilter>("open");
  const [projectId, setProjectId] = useState<string | null>(initialProject ?? null);
  const [query, setQuery] = useState("");
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState<{ scope: string; items: Item[]; errors: ProblemModel[] } | null>(null);
  const scroll = usePullOffset();
  const [refreshing, setRefreshing] = useState(false);
  const pullProjects = useMemo(() => lists.projects.filter(hasPullRequests), [lists.projects]);
  const targets = useMemo(
    () => pullProjects.filter((p) => !projectId || p.id === projectId),
    [pullProjects, projectId],
  );
  const scope = `${app.activeId}:${filter}:${targets.map((p) => p.id).join(",")}`;
  useEffect(() => {
    if (app.status !== "open") {
      setRefreshing(false);
      return;
    }
    let canceled = false;
    void Promise.all(
      targets.map(async (project) => {
        const key = `${app.activeId}:${project.id}:${filter}`;
        const hit = cache.get(key);
        try {
          let loaded: { rows: PullRequest[]; errors: ProblemModel[] };
          if (!refreshing && hit && hit.until > Date.now()) loaded = hit;
          else {
            const result = await rpc("github.pr.list", { project_id: project.id, state: filter, limit: 30 });
            // A group project's members that couldn't be listed don't hide the others.
            const errors = (result.repos ?? []).flatMap((m) => {
              if (!m.error || m.skipped) return [];
              const problem = prProblem(m.error, `${project.name} / ${m.name}`, project.id);
              return problem.subject === "github_remote" ? [] : [problem];
            });
            loaded = { rows: result.pull_requests, errors };
          }
          cache.set(key, { until: Date.now() + 30_000, ...loaded });
          return { items: loaded.rows.map((pr) => ({ project, pr })), errors: loaded.errors };
        } catch (e) {
          const problem = prProblem(e, project.name, project.id);
          // A project without a supported remote simply has no pull requests.
          return { items: [] as Item[], errors: problem.subject === "github_remote" ? [] : [problem] };
        }
      }),
    ).then((results) => {
      if (canceled) return;
      setLoaded({ scope, items: byUpdated(results.flatMap((r) => r.items)), errors: results.flatMap((r) => r.errors) });
      setRefreshing(false);
    });
    return () => {
      canceled = true;
    };
  }, [scope, revision, app.status]);
  const data = loaded?.scope === scope ? loaded : null;
  const rows = useMemo(() => {
    const matching = (data?.items ?? []).filter(({ pr }) => matchesPrQuery(pr, query));
    const groups = new Map<string, Item[]>();
    for (const item of matching) groups.set(item.project.id, [...(groups.get(item.project.id) ?? []), item]);
    const out: ListRowItem[] = [];
    let first = true;
    for (const [id, items] of groups) {
      if (groups.size > 1 || (!projectId && pullProjects.length > 1)) {
        out.push({ kind: "header", key: `h:${id}`, title: items[0]!.project.name, count: items.length, first });
        first = false;
      }
      items.forEach((item, i) =>
        out.push({ kind: "pr", key: `${id}${item.pr.repo ? `/${item.pr.repo}` : ""}:${item.pr.number}`, item, last: i === items.length - 1 }),
      );
    }
    return out;
  }, [data, query, projectId, pullProjects.length]);
  const failure = data?.errors.find(isSetupProblem);
  const otherErrors = data?.errors.filter((e) => !isSetupProblem(e)) ?? [];
  const project = targets.length === 1 && projectId ? targets[0] : undefined;

  // A pasted pull request link opens directly, even outside the loaded rows or the state
  // filter. Partial text keeps filtering; nothing navigates while typing.
  const [openingLink, setOpeningLink] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const link = parsePrLink(query);
  const linkTarget = link ? resolvePrLink(link, pullProjects, data?.items ?? []) : null;
  const changeQuery = (text: string) => {
    setQuery(text);
    setLinkError(null);
  };
  const openLink = async () => {
    if (!link || !linkTarget || openingLink) return;
    if (linkTarget.kind === "open") {
      router.push({
        pathname: "/pull",
        params: { projectId: linkTarget.projectId, number: String(linkTarget.number), ...(linkTarget.repo ? { repo: linkTarget.repo } : {}) },
      });
      return;
    }
    // A group project: the member holding this repository names the path to open with.
    setOpeningLink(true);
    try {
      const members = await rpc("projects.members.status", { project_id: linkTarget.projectId });
      const member = members.members.find((m) => m.status === "ok" && repoSlugOfRemote(m.remote_url) === link.slug);
      if (!member) {
        setLinkError(`${link.slug} is not in that group project any more.`);
        return;
      }
      router.push({ pathname: "/pull", params: { projectId: linkTarget.projectId, number: String(linkTarget.number), repo: member.path } });
    } catch {
      setLinkError(`Could not reach the computer to open #${link.number}. Try again when it is back.`);
    } finally {
      setOpeningLink(false);
    }
  };

  const header = (
    <View style={{ gap: space.md, paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.sm }}>
      <SearchField value={query} onChangeText={changeQuery} onSubmit={() => void openLink()} placeholder="Title, branch, number or link" />
      {link && linkTarget ? (
        <Button role="prominent" busy={openingLink} disabled={openingLink} onPress={() => void openLink()}>
          {`Open #${link.number} · ${link.slug}`}
        </Button>
      ) : null}
      {linkError ? (
        <T variant="footnote" style={{ color: colors.negative }}>
          {linkError}
        </T>
      ) : null}
      <Segmented compact label="Show pull requests" options={PR_FILTERS} value={filter} onChange={setFilter} />
      {otherErrors.slice(0, 3).map((problem, index) => (
        <ErrorBanner key={index} error={problem} onRetry={() => setRevision((n) => n + 1)} />
      ))}
    </View>
  );
  return (
    <View style={{ flex: 1, backgroundColor: colors.page }}>
      <Stack.Screen options={{ title: project ? `Pull requests · ${project.name}` : "Pull requests", headerLargeTitleEnabled: !project }} />
      {pullProjects.length > 1 && (
        <HeaderActions
          menu={{
            label: "Filter by project",
            title: "Show pull requests from",
            items: [
              { title: "All projects", checked: !projectId, onPress: () => setProjectId(null) },
              ...pullProjects.map((p) => ({
                title: p.name,
                checked: projectId === p.id,
                onPress: () => setProjectId(p.id),
              })),
            ],
          }}
        />
      )}
      <PullRefresh offset={scroll.offset} refreshing={refreshing} label="Refreshing pull requests" enabled={app.status === "open"}
        onRefresh={() => {
          setRefreshing(true);
          setRevision((n) => n + 1);
        }}
      >
        <FlatList
          onScroll={scroll.onScroll}
          scrollEventThrottle={16}
          contentInsetAdjustmentBehavior="automatic"
          style={{ flex: 1, backgroundColor: colors.page }}
          contentContainerStyle={{ flexGrow: 1, paddingBottom: regular ? space["3xl"] : insets.bottom + DOCK_CLEARANCE }}
          data={failure || !data ? [] : rows}
          keyExtractor={(row) => row.key}
          keyboardDismissMode="on-drag"
          ListHeaderComponent={header}
          ListEmptyComponent={
            failure ? (
              <ProblemState problem={failure} onRetry={() => setRevision((n) => n + 1)} />
            ) : !data ? (
              app.status === "open" ? (
                <View accessibilityLiveRegion="polite" style={{ alignItems: "center", padding: space.xl }}>
                  <Working label="Loading pull requests" />
                </View>
              ) : undefined
            ) : !targets.length ? (
              <Empty
                icon="arrow.triangle.pull"
                title="No projects with pull requests"
                detail="Add a project with a GitHub, GitLab or Bitbucket remote on your computer to review its pull requests here."
              />
            ) : link && linkTarget ? undefined : link ? (
              <Empty
                icon="arrow.triangle.pull"
                title="That repository is not here"
                detail={`${link.slug} is not in the projects on this phone. Add it on your computer, then paste the link again.`}
                action={
                  <Button role="plain" size="medium" onPress={() => changeQuery("")}>
                    Clear search
                  </Button>
                }
              />
            ) : query.trim() ? (
              <Empty
                icon="magnifyingglass"
                title={`No pull requests match “${query.trim()}”`}
                action={
                  <Button role="plain" size="medium" onPress={() => changeQuery("")}>
                    Clear search
                  </Button>
                }
              />
            ) : (
              <Empty
                icon="arrow.triangle.pull"
                title={emptyPrTitle(filter)}
                detail={`Pull requests from ${project?.name ?? "your projects"} appear here.`}
                action={
                  filter !== "all" ? (
                    <Button role="plain" size="medium" onPress={() => setFilter("all")}>
                      Show all pull requests
                    </Button>
                  ) : undefined
                }
              />
            )
          }
          renderItem={({ item: row }) =>
            row.kind === "header" ? (
              <View style={{ paddingHorizontal: space.lg }}>
                <SectionHeader title={row.title} count={row.count} first={row.first} />
              </View>
            ) : (
              <PrRow
                pr={row.item.pr}
                repoName={memberName(row.item.project, row.item.pr.repo)}
                separator={!row.last}
                onPress={() =>
                  openPullPage({
                    projectId: row.item.project.id,
                    number: row.item.pr.number,
                    repo: row.item.pr.repo ?? undefined,
                  })
                }
              />
            )
          }
        />
      </PullRefresh>
    </View>
  );
}

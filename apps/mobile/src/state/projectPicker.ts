import { foldSearchText, prepareSearchQuery } from "../../../../packages/koko-client/src/searchText.ts";
import { isFreeChatProject, type Project } from "../../../../packages/koko-client/src/types.ts";

// Keep the user's order except for the current choice. Never sort the shared space list.
export function pickerProjects(projects: readonly Project[], selectedId: string) {
  const rows = projects.filter(p => !isFreeChatProject(p.id));
  const current = rows.findIndex(p => p.id === selectedId);
  if (current > 0) rows.unshift(...rows.splice(current, 1));
  return rows;
}

// Build only on the first search. Highlight offsets are needed only for mounted titles.
export function projectSearch(projects: Project[]) {
  let index: { project: Project; exact: string; folded: string }[] | undefined;
  return (text: string) => {
    const query = prepareSearchQuery(text);
    if (!query.raw) return projects;
    if (!query.folded) return [];
    index ??= projects.map(project => {
      const source = project.name + " " + project.path;
      return { project, exact: source.normalize("NFC").toLowerCase(), folded: foldSearchText(source) };
    });
    const exact: Project[] = [];
    const folded: Project[] = [];
    for (const row of index) {
      if (row.folded.includes(query.folded)) {
        (row.exact.includes(query.exact) ? exact : folded).push(row.project);
      }
    }
    return exact.concat(folded);
  };
}

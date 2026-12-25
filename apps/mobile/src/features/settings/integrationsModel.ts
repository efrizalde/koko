// The integrations list filter. Pure, so the search rule is testable: case
// and accents fold the same way thread search folds them.
import { foldSearchText } from "../../../../../packages/koko-client/src/searchText.ts";
import type { Integration } from "../../state/protocol";

export function filterIntegrations(
  items: readonly Integration[],
  category: Integration["kind"],
  query: string,
): Integration[] {
  const needle = foldSearchText(query.trim());
  return items.filter(
    (item) =>
      item.kind === category &&
      foldSearchText(`${item.name} ${item.description ?? ""} ${item.id}`).includes(needle),
  );
}

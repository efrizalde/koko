// The find match wash inside a message. The thread screen wraps only the
// row a picked find result landed on, with the searched query; text drawn
// under it picks out every occurrence in that row, the way the results list
// picks out the match in each snippet. Everywhere else the query is empty
// and text renders exactly as before.
import { createContext, useContext, type ReactNode } from "react";
import { Text } from "react-native";
import {
  searchSegments,
  searchTextMatch,
} from "../../../../packages/koko-client/src/searchText";
import { useTheme } from "./theme";

const FindQuery = createContext("");

export function FindHighlightProvider({
  query,
  children,
}: {
  query: string;
  children: ReactNode;
}) {
  return <FindQuery.Provider value={query}>{children}</FindQuery.Provider>;
}

/** The active find query for this row, empty outside a landed result. */
export function useFindQuery(): string {
  return useContext(FindQuery);
}

/** Plain text with the active find query picked out, when there is one. */
export function FindText({ text }: { text: string }) {
  const query = useContext(FindQuery);
  const { colors } = useTheme();
  if (!query) return <>{text}</>;
  const match = searchTextMatch(text, query);
  if (!match) return <>{text}</>;
  return (
    <>
      {searchSegments(text, match.ranges).map((segment, index) =>
        segment.matched ? (
          <Text
            key={index}
            style={{
              color: colors.accent,
              fontWeight: "600",
              backgroundColor: colors.accentSoft,
            }}
          >
            {segment.text}
          </Text>
        ) : (
          segment.text
        ),
      )}
    </>
  );
}

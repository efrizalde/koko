import { router } from "expo-router";
import { useEffect } from "react";
import { Text, View } from "react-native";
import { ensureNoteRefFresh, useNote, useNoteRefFreshness } from "../state/notes";
import { Icon } from "./primitives";
import { writtenRefLabel } from "./TaskRef";
import { useTheme } from "./theme";

/**
 * A `koko://note/<id>` link in a message, drawn as a live reference: a note
 * icon and the note's title, which follows a rename and opens the note on tap.
 * Before the list arrives it shows the link's own label. A note missing from
 * the list may only be new on another machine, so the reference stays a link
 * while one fresh list read checks; it reads "Deleted note" and stops being
 * a link only once that read still lacks the note, or the note itself
 * carries `deleted_at`.
 */
export function NoteRef({ id, label }: { id: string; label: string }) {
  const note = useNote(id);
  const freshness = useNoteRefFreshness(id);
  const missing = !note || !!note.deleted_at;
  useEffect(() => {
    if (missing) ensureNoteRefFresh(id);
  }, [id, missing]);
  const { colors } = useTheme();
  const written = writtenRefLabel(label);
  if (freshness === "deleted")
    return <Text style={{ color: colors.muted }}>Deleted note</Text>;
  const title = note?.title.trim() || written || (note ? "Untitled note" : "Note");
  return (
    <Text
      accessibilityRole="link"
      accessibilityLabel={`${title}. Open note`}
      suppressHighlighting={false}
      onPress={() => router.push({ pathname: "/note", params: { id } })}
      style={{ color: colors.ink, fontWeight: "500", textDecorationLine: "none" }}
    >
      {/* The icon sits with the first word so a long title wraps after it. */}
      <View style={{ width: 18, height: 14, transform: [{ translateY: 2 }] }}>
        <Icon name="doc.text" size={14} color={colors.ink} />
      </View>
      {title}
    </Text>
  );
}

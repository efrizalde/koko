import { router } from "expo-router";
import { useEffect } from "react";
import { Text, View } from "react-native";
import { ensureTaskRefFresh, useTask, useTaskRefFreshness } from "../state/tasks";
import { STATUS_LABEL } from "../state/tasksModel";
import { StatusGlyph } from "./TaskGlyphs";
import { useTheme } from "./theme";

/** A link that is just its own `koko://` URI says nothing more than "a task" or "a note". */
export function writtenRefLabel(label: string) {
  const text = label.replace(/\s+/g, " ").trim();
  return /^(?:koko|koko):\/\//i.test(text) ? "" : text;
}

/**
 * A `koko://task/<id>` link drawn as a live reference: the task's status glyph
 * and key, plus its status word on checklist lines. It follows the task as it
 * runs and opens it on tap. Before the task list arrives it shows the link text.
 * In a chat message (`chat`) it also reads the task's title. A task missing
 * from the list may only be new on another machine, so the reference stays a
 * link while one fresh list read checks; it reads "Deleted task" and stops
 * being a link only once that read still lacks the task.
 */
export function TaskRef({
  id,
  label,
  checklist = false,
  chat = false,
}: {
  id: string;
  label: string;
  checklist?: boolean;
  chat?: boolean;
}) {
  const task = useTask(id);
  const freshness = useTaskRefFreshness(id);
  const missing = !task;
  useEffect(() => {
    if (missing) ensureTaskRefFresh(id);
  }, [id, missing]);
  const { colors } = useTheme();
  const written = writtenRefLabel(label);
  if (chat && freshness === "deleted")
    return (
      <Text style={{ color: colors.muted }}>Deleted task</Text>
    );
  const key = task?.key ?? (written || "Task");
  const title = chat ? task?.title.trim() : "";
  return (
    <Text
      accessibilityRole="link"
      accessibilityLabel={`${key}${title ? ` ${title}` : ""}${task ? `, ${STATUS_LABEL[task.status]}` : ""}. Open task`}
      suppressHighlighting={false}
      onPress={() => router.push({ pathname: "/todo-item", params: { id } })}
      style={{
        color: colors.ink,
        fontWeight: "500",
        textDecorationLine: "none",
        fontVariant: ["tabular-nums"],
      }}
    >
      {task ? (
        // Inline views sit on the baseline; nudge the glyph to the x-height center.
        <View style={{ width: 18, height: 14, transform: [{ translateY: 2 }] }}>
          <StatusGlyph status={task.status} size={14} />
        </View>
      ) : null}
      {key}
      {title ? ` ${title}` : null}
      {checklist && task ? (
        <Text style={{ color: colors.secondary, fontWeight: "400" }}>
          {`  ${STATUS_LABEL[task.status]}`}
        </Text>
      ) : null}
    </Text>
  );
}

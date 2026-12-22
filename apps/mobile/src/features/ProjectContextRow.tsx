import { StyleSheet, View, useWindowDimensions } from "react-native";
import { Icon, T, Tap } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";

type Props = { project: string; workspace?: string } & (
  | { onProject: () => void; onWorkspace: () => void }
  | { onDetails?: () => void }
);

export function ProjectContextRow(props: Props) {
  const { colors } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const editing = "onProject" in props;
  // Allow room for both icons, chevrons and padding before sharing a line.
  const available = Math.min(width - 32, 480);
  const stacked = editing && !!props.workspace &&
    (props.project.length + props.workspace.length) * 7 * fontScale + 148 > available;
  const label = (value: string, branch: boolean) => (
    <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0, flexShrink: 1, gap: 6 }}>
      <Icon name={branch ? "arrow.triangle.branch" : "folder"} size={15} color={colors.secondary} />
      <T variant="footnote" tone="secondary" numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1 }}>
        {value}
      </T>
    </View>
  );

  if (!editing) {
    const content = (
      <View style={{
        flexDirection: "row", alignItems: "center", gap: space.md, minWidth: 0, minHeight: 36,
        ...(props.onDetails && {
          paddingHorizontal: space.md, borderRadius: radius.full, backgroundColor: colors.surface,
          borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line,
        }),
      }}>
        {label(props.project, false)}
        {props.workspace && label(props.workspace, true)}
      </View>
    );
    return props.onDetails ? (
      <Tap label={[props.project, props.workspace, "Thread details"].filter(Boolean).join(", ")}
        onPress={props.onDetails} feedback="opacity" style={{ alignSelf: "flex-start", maxWidth: "100%", justifyContent: "center", minHeight: 44 }}>
        {content}
      </Tap>
    ) : <View style={{ flexShrink: 1 }}>{content}</View>;
  }

  const selector = (value: string, branch: boolean) => (
    <Tap
      label={(branch ? "Thread setup, " : "Change project, ") + value}
      onPress={branch ? props.onWorkspace : props.onProject}
      feedback="opacity"
      style={{
        flexDirection: "row", alignItems: "center", minHeight: 44, minWidth: 0, flexShrink: stacked ? 0 : 1,
        paddingHorizontal: space.md, borderRadius: radius.full, backgroundColor: colors.raised, gap: 6,
      }}
    >
      {label(value, branch)}
      <Icon name="chevron.down" size={10} color={colors.secondary} />
    </Tap>
  );
  return (
    <View style={{ flexDirection: stacked ? "column" : "row", alignItems: "center", justifyContent: "center",
      width: "100%", maxWidth: 480, marginTop: space.xs, gap: space.xs }}>
      {selector(props.project, false)}
      {props.workspace && selector(props.workspace, true)}
    </View>
  );
}

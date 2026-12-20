import { createContext, useContext, type RefObject, type PropsWithChildren } from "react";
import {
  Platform,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import { BlurView } from "expo-blur";
import { radius, useTheme } from "./theme";
import { useMaterial } from "./useMaterial";

export type ActivitySurfaceVariant = "card" | "glass";

export type ActivitySurfaceProps = PropsWithChildren<{
  /** `card` is an opaque list card; `glass` is a floating control material. */
  variant?: ActivitySurfaceVariant;
  style?: StyleProp<ViewStyle>;
}>;

export function ActivitySurface({
  children,
  style,
  variant = "card",
}: ActivitySurfaceProps) {
  if (variant === "glass")
    return (
      <GlassActivitySurface style={style}>{children}</GlassActivitySurface>
    );
  return <CardActivitySurface style={style}>{children}</CardActivitySurface>;
}

function CardActivitySurface({
  children,
  style,
}: PropsWithChildren<{ style?: StyleProp<ViewStyle> }>) {
  const { colors } = useTheme();
  return (
    <View
      style={[
        styles.surface,
        {
          borderRadius: radius.lg,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.line,
          backgroundColor: colors.surface,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

export const GlassTarget = createContext<RefObject<View | null> | undefined>(undefined);

function GlassActivitySurface({
  children, style,
}: PropsWithChildren<{ style?: StyleProp<ViewStyle> }>) {
  const { colors, dark } = useTheme();
  const { solid } = useMaterial();
  const target = useContext(GlassTarget);
  // Android needs the content behind the dock as an explicit native sampling target.
  const blur = !solid && (Platform.OS === "ios" || (Platform.OS === "android" && Number(Platform.Version) >= 31 && !!target));
  return (
    <View style={[styles.surface, {
      borderRadius: radius.full,
      borderWidth: 1,
      borderColor: solid ? colors.muted : dark ? "#DAF1FF66" : "#FFFFFFEE",
      borderTopColor: solid ? colors.muted : dark ? "#EDF9FFAD" : "#FFFFFF",
      backgroundColor: blur ? "transparent" : colors.surface,
    }, style]}>
      {!!blur && (
        <BlurView
          pointerEvents="none"
          blurTarget={target}
          blurMethod="dimezisBlurViewSdk31Plus"
          intensity={59}
          tint={dark ? "dark" : "light"}
          style={StyleSheet.absoluteFill}
        />
      )}
      {!solid && (
        <LinearGradient
          pointerEvents="none"
          colors={dark ? ["#E4F8FF54", "#49617755", "#16243770", "#ACDEF840"] : ["#FFFFFFEF", "#EDF6FF82", "#CCE1F678", "#FFFFFFDC"]}
          locations={[0, 0.12, 0.92, 1]}
          start={{ x: 0.5, y: 0 }}
          end={{ x: 0.5, y: 1 }}
          style={StyleSheet.absoluteFill}
        />
      )}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  surface: {
    overflow: "hidden",
    borderCurve: "continuous",
  },
});

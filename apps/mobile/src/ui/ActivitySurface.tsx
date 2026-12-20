import type { PropsWithChildren } from "react";
import {
  Platform,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { BlurView } from "expo-blur";
import { radius, useTheme } from "./theme";
import { useMaterial } from "./useMaterial";

export type ActivitySurfaceVariant = "card" | "glass";

export type ActivitySurfaceProps = PropsWithChildren<{
  /** `card` is an opaque list card; `glass` is a floating control material. */
  variant?: ActivitySurfaceVariant;
  style?: StyleProp<ViewStyle>;
}>;

/**
 * Surface for activity cards and floating controls. Cards stay opaque so long
 * lists never pay for a blur or material listener per row. Floating controls
 * use the native iOS chrome blur over a tinted readable backing; Android,
 * Reduce Transparency and Increase Contrast get the opaque surface with a
 * defined edge instead.
 */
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

function GlassActivitySurface({
  children,
  style,
}: PropsWithChildren<{ style?: StyleProp<ViewStyle> }>) {
  const { colors, dark } = useTheme();
  const material = useMaterial();
  const blurred = Platform.OS === "ios" && !material.solid;
  return (
    <View
      style={[
        styles.surface,
        {
          borderRadius: radius.full,
          borderWidth: material.edge ? 1 : StyleSheet.hairlineWidth,
          borderColor: material.edge ? colors.muted : colors.line,
          backgroundColor: blurred ? undefined : colors.surface,
        },
        style,
      ]}
    >
      {blurred && (
        <>
          <BlurView
            pointerEvents="none"
            intensity={80}
            tint={dark ? "systemChromeMaterialDark" : "systemChromeMaterialLight"}
            style={StyleSheet.absoluteFill}
          />
          <View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.chrome }]}
          />
        </>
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

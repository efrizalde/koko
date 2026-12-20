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
  /** Only native modals and siblings outside the sampled tree may blur it. */
  sampleBackdrop?: boolean;
}>;

export function ActivitySurface({
  children,
  style,
  variant = "card", sampleBackdrop = false,
}: ActivitySurfaceProps) {
  if (variant === "glass")
    return (
      <GlassActivitySurface style={style} sampleBackdrop={sampleBackdrop}>{children}</GlassActivitySurface>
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
  children, style, sampleBackdrop,
}: ActivitySurfaceProps) {
  const { colors, dark } = useTheme();
  const { solid } = useMaterial();
  const target = useContext(GlassTarget);
  // Android needs the content behind the dock as an explicit native sampling target.
  const blur = !solid && (Platform.OS === "ios" ||
    (sampleBackdrop && Platform.OS === "android" && Number(Platform.Version) >= 31 && !!target));
  return (
    <View style={[styles.surface, {
      borderRadius: radius.full,
      borderWidth: 1,
      borderColor: solid ? colors.muted : dark ? "#C9E5FF52" : "#FFFFFFEE",
      borderTopColor: solid ? colors.muted : dark ? "#C9E5FF88" : "#FFFFFF",
      backgroundColor: solid || (sampleBackdrop && !blur) ? colors.surface : "transparent",
    }, style]}>
      {!!blur && (
        <BlurView
          pointerEvents="none"
          blurTarget={target}
          blurMethod="dimezisBlurViewSdk31Plus"
          intensity={48}
          tint={dark ? "systemUltraThinMaterialDark" : "light"}
          style={StyleSheet.absoluteFill}
        />
      )}
      {!solid && (
        <LinearGradient
          pointerEvents="none"
          colors={dark ? ["#C9E5FF45", "#2937468A", "#192129A6", "#91B7DA40"] : ["#FFFFFFE6", "#F5FAFFAA", "#D7ECFEB0", "#FFFFFFDE"]}
          locations={[0, 0.024, 0.98, 1]}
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

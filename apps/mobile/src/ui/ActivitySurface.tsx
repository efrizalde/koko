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
  /** Floating controls outside the content they sample. */
  floating?: boolean;
}>;

export function ActivitySurface({
  children,
  style,
  variant = "card", sampleBackdrop = false, floating,
}: ActivitySurfaceProps) {
  if (variant === "glass")
    return (
      <GlassActivitySurface style={style} floating={floating} sampleBackdrop={sampleBackdrop}>{children}</GlassActivitySurface>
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
  children, style, sampleBackdrop, floating,
}: ActivitySurfaceProps) {
  const { colors, dark } = useTheme();
  const { solid, edge, level, mode, blur: allowBlur } = useMaterial();
  const target = useContext(GlassTarget);
  const live = floating && mode === "native";
  // Floating dark controls use a single rim without a second highlight inside it.
  const uniformRim = dark && !sampleBackdrop;
  const density = [0.18, 0.46, 0.73, 1][level];
  const blur = allowBlur && (Platform.OS === "ios" ||
    ((sampleBackdrop || live) && Platform.OS === "android" && Number(Platform.Version) >= 31 && !!target));
  return (
    <View pointerEvents="box-none" style={[styles.surface, {
      borderRadius: radius.full,
      borderWidth: 1,
      borderColor: edge ? colors.muted : solid ? colors.line : dark ? "#C9E5FF68" : "#7895B880",
      borderTopColor: dark && sampleBackdrop && !edge && !solid ? "#D9ECFFA1" : undefined,
      backgroundColor: solid ? colors.surface : blur ? "transparent"
        : sampleBackdrop
          ? (dark ? "#192129" : "#F9FAFC") + ["98", "B6", "D5", "F5"][level]
          : (dark ? "#202C38" : "#F5FAFF") + ["2E", "75", "BA", "FF"][level],
    }, style]}>
      {!!blur && (
        <BlurView
          pointerEvents="none"
          blurTarget={target}
          blurMethod="dimezisBlurViewSdk31Plus"
          intensity={live ? 35 + level * 12 : 24 + level * 8}
          tint={dark ? (live ? "dark" : "systemUltraThinMaterialDark") : "light"}
          style={StyleSheet.absoluteFill}
        />
      )}
      {allowBlur && (
        <LinearGradient
          pointerEvents="none"
          colors={uniformRim
            ? blur ? ["#2937468A", "#192129A6"] : ["#BEDFFF0C", "#12223821"]
            : blur
            ? dark ? ["#C9E5FF45", "#2937468A", "#192129A6", "#91B7DA40"] : ["#FFFFFFE6", "#F5FAFFAA", "#D7ECFEB0", "#FFFFFFDE"]
            : dark ? ["#DFEFFF59", "#BEDFFF0C", "#12223821", "#BCDAFF26"] : ["#DBEAFB80", "#FFFFFF55", "#B1D4F51F", "#FFFFFFBF"]}
          locations={uniformRim ? [0, 1] : [0, 0.024, 0.98, 1]}
          start={{ x: 0.5, y: 0 }}
          end={{ x: 0.5, y: 1 }}
          style={[StyleSheet.absoluteFill, { opacity: density }]}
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

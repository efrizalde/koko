import { useEffect, useRef, useState, type ReactNode } from "react";
import { Keyboard, Platform, Pressable, StyleSheet, View } from "react-native";
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  Keyframe,
  useReducedMotion,
} from "react-native-reanimated";
import { Stack, router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle, Line } from "react-native-svg";
import { autoCompactMark } from "../../../../packages/koko-client/src/compaction";
import { triggerTraits, findModel } from "../../../../packages/koko-client/src/models";
import { onlyFullAccess } from "../../../../packages/koko-client/src/permissionModes";
import { providerDisplayName } from "../state/protocol";
import type { Thread } from "../state/protocol";
import type { ThreadState } from "../state/transcript";
import { useDraft } from "../state/draft";
import { useComposerProviders } from "../state/machineProviders";
import { useSettings } from "../state/settings";
import { useThreadValue } from "../state/runtime";
import { useLayout } from "../state/layout";
import { Busy } from "../ui/Busy";
import type { IconName } from "../ui/icons";
import { Icon, T, Tap, styles } from "../ui/primitives";
import { ProviderMark } from "../ui/ProviderMark";
import { radius, space, useTheme } from "../ui/theme";
import { CSS_EASE_OUT, DURATION } from "../components/liquid/motion";
import { ModelPickerPanel, ModelPickerSheet, type PickerPanel } from "./ModelPickerSheet";
import { permissionShortLabelFor } from "./modelPickerModel";

const selectUsage = (state: ThreadState) => state.providerUsage;

export function ComposerControls({
  thread,
  disabled,
  leading,
  trailing,
  chatOnly,
}: {
  thread?: Thread | null;
  /** A Pal chat: only attach and send. Its model lives in the Pal's settings. */
  chatOnly?: boolean;
  disabled?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  const draft = useDraft();
  const usage = useThreadValue(thread?.id ?? "", selectUsage);
  const { colors } = useTheme();
  const kind = thread?.provider.kind ?? draft.provider;
  const providers = useComposerProviders(thread);
  const provider = providers.find((item) => item.kind === kind);
  const model = thread ? thread.model : draft.model;
  const effort = thread ? thread.effort : draft.effort;
  // Antigravity on `-p` only runs in Full access, whatever the draft or the last agent had.
  const locked = onlyFullAccess(provider ?? kind);
  const mode = locked ? "full-access" : (thread?.permission_mode ?? draft.permission);
  const selectedModel = findModel(provider?.models ?? [], model);
  const modelLabel =
    selectedModel?.display_name || model || providerDisplayName(kind);
  const context = usage?.context;
  const fraction =
    context && context.window_tokens > 0
      ? Math.max(0, Math.min(1, context.used_tokens / context.window_tokens))
      : 0;
  const { settings } = useSettings();
  const autoMark = autoCompactMark(settings?.compaction?.auto_compact_tokens?.[kind], context?.window_tokens);
  const effortLabel = effort
    ? effort.charAt(0).toUpperCase() + effort.slice(1)
    : "";
  const traits = triggerTraits(selectedModel, model);
  const traitLabel = [traits.fast ? "Fast" : null, ...traits.labels].filter(Boolean).join(" · ");
  const compactModel = modelLabel.replace(/^GPT[- ]?/i, "");
  const permissionLabel = permissionShortLabelFor(kind, thread?.provider_session_id, mode);
  const { wide } = useLayout();
  const [pickerPanel, setPickerPanel] = useState<PickerPanel | null>(null);

  function openOptions(panel: PickerPanel) {
    Keyboard.dismiss();
    setPickerPanel(panel);
  }

  if (chatOnly)
    return (
      <View style={[styles.line, { gap: 0 }]}>
        {leading}
        <View style={{ flex: 1 }} />
        {trailing}
      </View>
    );

  return (
    <>
      <View style={[styles.line, { gap: 0 }]}>
        {leading}
        <Tap
          label={`Permissions: ${permissionLabel}`}
          disabled={disabled}
          onPress={() => openOptions("permissions")}
          style={{ width: 44, alignItems: "center" }}
        >
          <Icon
            name={mode === "supervised" ? "lock" : mode === "full-access" ? "lock.open" : "lock.shield"}
            size={19}
            color={mode === "full-access" ? colors.warning : colors.secondary}
          />
        </Tap>
        {/* Context only when it matters (≥ 50 %), with its number: a bare ring at low
            usage read as an activity spinner (ux-thread H10). */}
        {thread && fraction >= 0.5 && (
          <Tap
            label={`Context ${Math.round(fraction * 100)} percent used. Open usage`}
            disabled={disabled}
            onPress={() => openOptions("usage")}
            style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.xs }}
          >
            <Svg width={18} height={18} viewBox="0 0 20 20">
              <Circle cx={10} cy={10} r={7.5} stroke={colors.line} strokeWidth={2.5} fill="none" />
              <Circle
                cx={10}
                cy={10}
                r={7.5}
                stroke={fraction >= 0.85 ? colors.warning : colors.secondary}
                strokeWidth={2.5}
                fill="none"
                strokeLinecap="round"
                strokeDasharray={`${fraction * 47.124} 47.124`}
                rotation={-90}
                origin="10, 10"
              />
              {autoMark ? (
                <Line x1={10} y1={1.2} x2={10} y2={3.4} stroke={colors.warning} strokeWidth={2} strokeLinecap="round" rotation={autoMark.fraction * 360} origin="10, 10" />
              ) : null}
            </Svg>
            <T variant="caption" tone={fraction >= 0.85 ? "warning" : "secondary"} style={{ fontVariant: ["tabular-nums"] }}>
              {Math.round(fraction * 100)}%
            </T>
          </Tap>
        )}
        {/* On tablet the model chip sits at the trailing edge next to Send; on the
            phone it fills the middle. */}
        {wide && <View style={{ flex: 1 }} />}
        <Tap
          label={`${modelLabel}${effort ? `, ${effort} effort` : ""}${traitLabel ? `, ${traitLabel}` : ""}. Change model and reasoning`}
          disabled={disabled}
          onPress={() => openOptions("main")}
          style={[
            styles.line,
            {
              minWidth: 0,
              paddingHorizontal: 8,
              gap: 6,
              ...(wide ? { flexShrink: 1 } : { flex: 1 }),
            },
          ]}
        >
          <ProviderMark kind={kind} size={16} />
          <T variant="footnote" numberOfLines={1} style={{ flexShrink: 1 }}>
            {compactModel}
            {effortLabel || traitLabel ? (
              <T variant="footnote" tone="secondary">
                {" "}
                {[effortLabel, traitLabel].filter(Boolean).join(" · ")}
              </T>
            ) : null}
          </T>
        </Tap>
        {trailing}
      </View>
      {pickerPanel !== null ? (
        <ModelPickerSheet
          visible
          thread={thread}
          initialPanel={pickerPanel}
          onClose={() => setPickerPanel(null)}
        />
      ) : null}
    </>
  );
}

/**
 * The `/composer-options` route body: the same compact picker, embedded in the
 * platform sheet (used by ThreadPanels' "Switch model" and deep links).
 */
export function ComposerOptions({
  thread,
  section: open,
}: {
  thread?: Thread | null;
  section: "permissions" | "model" | "usage";
  /** Accepted for the route screen's existing section control; the picker switches panels itself. */
  top?: ReactNode;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <>
      <Stack.Screen
        options={{
          headerShown: false,
          sheetGrabberVisible: false,
          sheetAllowedDetents: [0.49, 1],
          headerStyle: { backgroundColor: colors.page },
        }}
      />
      <View style={{ flex: 1, backgroundColor: colors.page }}>
        <ModelPickerPanel
          thread={thread}
          initialPanel={open === "permissions" ? "permissions" : open === "usage" ? "usage" : "main"}
          onClose={() => router.back()}
          fill
          showGrabber={Platform.OS === "ios"}
          bottomInset={Platform.OS === "ios" ? insets.bottom : 0}
        />
      </View>
    </>
  );
}

const sendGlyphIn = new Keyframe({
  0: { opacity: 0, transform: [{ scale: 0.65 }] },
  100: {
    opacity: 1,
    transform: [{ scale: 1 }],
    easing: Easing.bezier(0.23, 1, 0.32, 1),
  },
}).duration(DURATION.state);

const sendGlyphOut = new Keyframe({
  0: { opacity: 1, transform: [{ scale: 1 }] },
  100: {
    opacity: 0,
    transform: [{ scale: 0.65 }],
    easing: Easing.bezier(0.23, 1, 0.32, 1),
  },
}).duration(DURATION.exit);

/**
 * The composer's send control (ux-thread M4). Empty: a quiet `raised` disc with a
 * muted arrow (it is not a dimmed primary). Ready: `ink` with an `inverse` arrow.
 * Running with nothing typed: Stop; typing animates the stop glyph into Send in
 * place. A stop already pending: disabled "Stopping…" with the busy mark in the
 * same disc. The fill cross-fades in 120 ms.
 */
export function SendButton({
  state,
  icon,
  label,
  onPress,
  disabled,
}: {
  state: "empty" | "ready" | "stop" | "stopping";
  icon: IconName;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const on = state !== "empty";
  const glyphKey = state === "stopping" ? "stopping" : state === "stop" ? "stop" : icon;
  const seen = useRef(glyphKey);
  const swapped = seen.current !== glyphKey;
  useEffect(() => {
    seen.current = glyphKey;
  }, [glyphKey]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      {({ pressed }) => (
        <Animated.View
          style={{
            width: 34,
            height: 34,
            borderRadius: radius.full,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: on ? colors.ink : colors.raised,
            opacity: disabled && on ? 0.6 : 1,
            transform: [{ scale: pressed && !reduced ? 0.94 : 1 }],
            transitionProperty: ["backgroundColor", "transform", "opacity"],
            transitionDuration: DURATION.press,
            transitionTimingFunction: CSS_EASE_OUT,
          }}
        >
          <Animated.View
            key={glyphKey}
            entering={
              swapped
                ? reduced
                  ? FadeIn.duration(DURATION.exit)
                  : sendGlyphIn
                : undefined
            }
            exiting={reduced ? FadeOut.duration(DURATION.exit) : sendGlyphOut}
            style={[
              StyleSheet.absoluteFill,
              { alignItems: "center", justifyContent: "center" },
            ]}
          >
            {state === "stopping" ? (
              <Busy color={colors.inverse} accessibilityLabel="Stopping…" />
            ) : (
              <Icon
                name={state === "stop" ? "stop.fill" : icon}
                size={state === "stop" ? 14 : 18}
                color={on ? colors.inverse : colors.muted}
              />
            )}
          </Animated.View>
        </Animated.View>
      )}
    </Pressable>
  );
}

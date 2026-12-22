import { useState, type ReactNode } from "react";
import { Modal, Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { useLayout } from "../state/layout";
import { ActivitySurface } from "./ActivitySurface";
import { radius, useTheme } from "./theme";

export function PickerSheet({ visible, onClose, onBack = onClose, children }: {
  visible: boolean;
  onClose: () => void;
  onBack?: () => void;
  children: ReactNode;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const { wide } = useLayout();
  const keyboard = useKeyboardState(state => state.height);
  const [modalHeight, setModalHeight] = useState(height);
  // Android may resize the modal independently. Reserve only the part
  // still covered, and release it immediately when the IME closes.
  const overlap = Math.max(0, keyboard - Math.max(0, height - modalHeight));
  const maxHeight = Math.max(0, modalHeight - overlap - insets.top - 24);
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      hardwareAccelerated
      onRequestClose={onBack}
    >
      <SafeAreaProvider>
        <View
          onLayout={event => setModalHeight(event.nativeEvent.layout.height)}
          style={{ flex: 1, paddingBottom: overlap, justifyContent: "flex-end", paddingTop: insets.top + 8 }}
        >
          <Pressable
            accessible
            accessibilityRole="button"
            accessibilityLabel="Close model picker"
            onPress={onClose}
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]}
          />
          {/* The native modal owns the fade. An entering animation on the
              safe-area view can leave the whole panel invisible on Android. */}
          <SafeAreaView
            edges={["bottom"]}
            mode="margin"
            accessibilityViewIsModal
            onAccessibilityEscape={onBack}
            style={{
              width: "96%",
              marginBottom: 10,
              maxWidth: wide ? 560 : undefined,
              alignSelf: "center",
              maxHeight,
              flexShrink: 1,
              borderRadius: radius.xl,
              overflow: "hidden",
            }}
          >
            <View pointerEvents="none" style={StyleSheet.absoluteFill}>
              <ActivitySurface variant="glass" sampleBackdrop style={[StyleSheet.absoluteFill, { borderRadius: radius.xl }]} />
            </View>
            {children}
          </SafeAreaView>
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}

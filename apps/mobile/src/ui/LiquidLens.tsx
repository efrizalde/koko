import { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from "react-native-reanimated";

export const glide = { stiffness: 196, damping: 21, mass: 1 };
const press = { stiffness: 256, damping: 19.2, mass: 1 };

// A single transform on press and release. Dragging across a control must
// never start a new spring on each touch move.
export function useGlassTouch() {
  const reduced = useReducedMotion();
  const down = useSharedValue(0);
  const style = useAnimatedStyle(() => ({
    transform: [{ scale: 1 + down.value * 0.035 }],
  }));
  function release() {
    down.value = withSpring(0, press);
  }
  return { style, events: reduced ? {} : {
    onTouchStart() { down.value = withSpring(1, press); },
    onTouchEnd: release,
    onTouchCancel: release,
  } };
}

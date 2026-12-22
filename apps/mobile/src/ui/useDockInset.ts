import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLayout } from "../state/layout";
import { DOCK_CLEARANCE } from "./dockLayout";

/** For scroll views on routes that have the phone dock. */
export function useDockInset(includesSafeArea = false) {
  const { regular } = useLayout();
  const { bottom } = useSafeAreaInsets();
  return regular ? 0 : DOCK_CLEARANCE + (includesSafeArea ? 0 : bottom);
}

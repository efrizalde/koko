// See and use another computer's screen, from a machine's page or menu.
import { Stack, useLocalSearchParams } from "expo-router";
import { RemoteScreen } from "../src/features/RemoteScreen";
import { machineHub, useMachineView } from "../src/state/runtime";
import { Empty } from "../src/ui/primitives";

export default function RemoteControlScreen() {
  const { id = "" } = useLocalSearchParams<{ id: string }>();
  useMachineView();
  const connection = machineHub().connections().find((item) => item.record.machineId === id);
  if (!connection) {
    return (
      <>
        <Stack.Screen options={{ title: "Remote control" }} />
        <Empty icon="laptopcomputer" title="Machine not found" detail="It may have been removed from this phone." />
      </>
    );
  }
  return <RemoteScreen key={id} machineId={id} name={connection.record.name} />;
}

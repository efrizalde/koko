import { File, Paths } from "expo-file-system";
import { Platform } from "react-native";
import { drawHeading } from "./newThreadHeadings";

const file = () => new File(Paths.document, "koko-heading-history.json");
let history: number[] | undefined;

export function nextHeading() {
  if (!history && Platform.OS !== "web") {
    try {
      const saved = file();
      if (saved.exists) history = JSON.parse(saved.textSync());
    } catch {
      // Start a fresh cycle if local history is unreadable.
    }
  }
  history = drawHeading(history);
  if (Platform.OS !== "web") {
    const snapshot = history;
    setTimeout(() => {
      if (snapshot !== history) return;
      try {
        const saved = file();
        if (!saved.exists) saved.create();
        saved.writeSync(JSON.stringify(snapshot));
      } catch {
        // The in-memory cycle still works without storage.
      }
    }, 0);
  }
  return history.at(-1)!;
}

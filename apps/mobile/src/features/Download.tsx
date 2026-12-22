import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { useRef, useState } from "react";
import { View, type ImageSourcePropType } from "react-native";
import { assetSource, machineSource, type RequestOwner } from "../state/machineRequests";
import { downloadName, threadDownloadPath } from "../state/downloadModel";
import { Busy } from "../ui/Busy";
import { IconButton } from "../ui/primitives";
import { showToast } from "../ui/Toast";

type Download = { name: string } & (
  | { image: ImageSourcePropType | undefined }
  | { assetId: string; owner?: RequestOwner }
  | { threadId: string; path: string }
  | { text: string }
);

async function stage(item: Download, file: File) {
  if ("text" in item) {
    file.create();
    await file.write(item.text);
    return;
  }
  const source = "assetId" in item ? assetSource(item.assetId, item.owner)
    : "threadId" in item ? machineSource(threadDownloadPath(item.threadId, item.path), { threadId: item.threadId })
    : item.image && typeof item.image === "object" && !Array.isArray(item.image) ? item.image : undefined;
  if (!source?.uri) throw new Error("Unavailable");
  const { uri, headers } = source;
  if (/^data:image\/[\w.+-]+;base64,/i.test(uri)) {
    file.create();
    await file.write(uri.slice(uri.indexOf(",") + 1), { encoding: "base64" });
  } else if (/^(file|content):\/\//i.test(uri)) {
    await new File(uri).copy(file);
  } else if (/^https?:\/\//i.test(uri)) {
    await File.downloadFileAsync(uri, file, { headers });
  } else {
    throw new Error("Unsupported source");
  }
}

// Pick a user-visible destination before transferring anything. Only copy
// complete originals, never preview text, thumbnails or partial downloads.
async function save(item: Download) {
  const cache = new Directory(Paths.cache, "download-" + randomUUID());
  try {
    const folder = await Directory.pickDirectoryAsync();
    cache.create();
    const file = new File(cache, "original");
    await stage(item, file);
    let header: Uint8Array | undefined;
    if ("image" in item) {
      const handle = file.open();
      try {
        header = await handle.readBytes(16);
      } finally {
        handle.close();
      }
    }
    let name = downloadName(item.name, header);
    if (name !== file.name) file.rename(name);
    try {
      await file.copy(folder);
    } catch (error) {
      if (!/already exists|ALREADY_EXISTS/i.test(String(error))) throw error;
      name = name.replace(/(\.[a-z0-9]{1,12})?$/i, " (" + Date.now() + ")$1");
      file.rename(name);
      await file.copy(folder);
    }
    showToast("Saved " + name);
  } catch (error) {
    const code = String((error as { code?: string })?.code ?? "");
    if (/CANCEL/i.test(code)) return;
    showToast(/EXIST/i.test(code) ? "File already exists. Choose another folder." : "Could not save file. Check the connection and folder.");
  } finally {
    try {
      if (cache.exists) cache.delete();
    } catch {
      // The OS can reclaim temporary files if the cache is busy.
    }
  }
}

export function useDownload() {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  async function download(item: Download) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await save(item);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { busy, download };
}

export function DownloadButton(item: Download) {
  const { busy, download } = useDownload();
  return busy ? (
    <View style={{ width: 44, height: 44, justifyContent: "center", alignItems: "center" }}>
      <Busy accessibilityLabel="Saving file" />
    </View>
  ) : (
    <IconButton name="arrow.down.circle" label={"Download " + item.name} onPress={() => void download(item)} />
  );
}

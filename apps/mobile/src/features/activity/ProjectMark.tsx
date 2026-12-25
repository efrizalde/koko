import { useEffect, useState } from "react";
import { Image, View } from "react-native";
import { replyFavicon, type LinkMetadata } from "../../../../../packages/koko-client/src/linkIcons";
import { ownerClient } from "../../state/machineRequests";
import { isFreeChatProject } from "../../state/protocol";
import { Icon } from "../../ui/primitives";
import { useTheme } from "../../ui/theme";

type Client = NonNullable<ReturnType<typeof ownerClient>>;
type Entry = { until: number; data?: LinkMetadata; pending?: Promise<void> };
const caches = new WeakMap<Client, Map<string, Entry>>();

// Share a single authenticated request across visible cards for the same repository.
async function load(client: Client, id: string, entry: Entry) {
  try {
    const response = await client.fetch(`/projects/${encodeURIComponent(id)}/icon`);
    entry.data = response.ok ? await response.json() as LinkMetadata : undefined;
  } catch {
    entry.data = undefined;
  } finally {
    entry.until = Date.now() + (entry.data ? 600_000 : 60_000);
    entry.pending = undefined;
  }
}

export function ProjectMark({ threadId, projectId }: { threadId: string; projectId: string }) {
  const { colors } = useTheme();
  const free = isFreeChatProject(projectId);
  const client = free ? null : ownerClient({ threadId });
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!client) return;
    let cache = caches.get(client);
    if (!cache) caches.set(client, cache = new Map());
    let entry = cache.get(projectId);
    if (!entry) {
      if (cache.size >= 128) cache.delete(cache.keys().next().value!);
      cache.set(projectId, entry = { until: 0 });
    }
    if (entry.until > Date.now()) return;
    entry.pending ??= load(client, projectId, entry);
    let mounted = true;
    void entry.pending.then(() => { if (mounted) refresh(n => n + 1); });
    return () => { mounted = false; };
  }, [client, projectId]);

  const data = client && caches.get(client)?.get(projectId)?.data;
  const icon = data && replyFavicon(data, colors.surface, [colors.secondary, colors.ink]);
  if (!icon?.src?.startsWith("data:image/png;base64,")) {
    return <Icon name={free ? "text.bubble" : "folder"} size={15} color={colors.secondary} />;
  }
  const size = icon.plate ? 12 : 16;
  return (
    <View style={{ width: 16, height: 16, alignItems: "center", justifyContent: "center", borderRadius: 4, backgroundColor: icon.plate }}>
      <Image accessible={false} source={{ uri: icon.src }} style={{ width: size, height: size }} resizeMode="contain" />
    </View>
  );
}

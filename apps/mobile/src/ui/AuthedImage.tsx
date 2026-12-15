// An `Image` whose source needs the daemon's token. Android's image loader drops `source.headers`, so the daemon answered
// every chat image, attachment and space logo with 401 there. On Android such a source is downloaded with the header
// into the cache and shown from the file; iOS sends the header itself and loads it directly.
//
// Downloads are bounded and cancellable (#395): views of one image share a
// transfer, and when the last view goes away a still-queued read is
// intercepted before it is sent, an in-flight connection is closed exactly
// once, late replies are discarded, and the resume state is kept for the
// next view. See `state/imageDownloadsModel.ts`.
import { Directory, DownloadTask, File, Paths, type DownloadPauseState } from "expo-file-system";
import { useEffect, useState, type ComponentProps } from "react";
import { Image, Platform, type ImageSourcePropType } from "react-native";
import { ImageDownloadQueue } from "../state/imageDownloadsModel";

type Source = { uri: string; headers?: Record<string, string> };
type Props = Omit<ComponentProps<typeof Image>, "source"> & {
  source: ImageSourcePropType | Source | undefined;
  /** Shown when `source` fails to load (a tile's thumbnail falls back to the original); `onError` fires only when this fails too, or there is none. */
  fallbackSource?: ImageSourcePropType | Source | undefined;
};

const uriOf = (source: Props["source"]): string | undefined =>
  source && typeof source === "object" && !Array.isArray(source) && typeof (source as Source).uri === "string"
    ? (source as Source).uri
    : undefined;

function fileName(uri: string): string {
  // FNV-1a over the URL: stable, and the same image is fetched once.
  let hash = 0x811c9dc5;
  for (let i = 0; i < uri.length; i++) hash = Math.imul(hash ^ uri.charCodeAt(i), 0x01000193) >>> 0;
  return `${hash.toString(16)}-${uri.length}`;
}

/** The headers of the latest view of each URL; credentials are never kept with resume state. */
const headersByUri = new Map<string, Record<string, string>>();

const downloads = new ImageDownloadQueue<string, DownloadPauseState>({
  start: (uri, resume) => {
    const dir = new Directory(Paths.cache, "koko-images");
    dir.create({ idempotent: true, intermediates: true });
    const destination = new File(dir, fileName(uri));
    const headers = headersByUri.get(uri) ?? {};
    const task = resume
      ? DownloadTask.fromSavable(resume, { headers, sessionType: "background" })
      : File.createDownloadTask(uri, destination, { headers, sessionType: "background" });
    const promise = (resume ? task.resumeAsync() : task.downloadAsync()).then((file) => {
      if (!file) throw new Error("The image download was paused.");
      return file.uri;
    });
    return {
      promise,
      pause: async () => {
        await task.pauseAsync();
        try {
          const state = task.savable();
          return { ...state, headers: undefined };
        } finally {
          task.release();
        }
      },
      cancel: () => {
        task.cancel();
        task.release();
      },
    };
  },
});

const needsDownload = (source: Props["source"]): source is Source & { headers: Record<string, string> } =>
  Platform.OS === "android" && !!source && typeof source === "object" && !Array.isArray(source) &&
  typeof (source as Source).uri === "string" && !!(source as Source).headers && /^https?:/i.test((source as Source).uri);

export function AuthedImage({ source, fallbackSource, onError, ...props }: Props) {
  // The URI that failed: while it is still the asked-for source, the
  // fallback stands in; a new source starts over from itself.
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const sourceUri = uriOf(source);
  const fallbackUri = uriOf(fallbackSource);
  const fellBack = !!fallbackSource && !!sourceUri && failedUri === sourceUri && fallbackUri !== sourceUri;
  const active = fellBack ? fallbackSource : source;
  const canFallBack = !fellBack && !!fallbackSource && !!sourceUri && fallbackUri !== sourceUri;
  const download_ = needsDownload(active);
  const [file, setFile] = useState<{ from: string; uri: string } | null>(null);
  useEffect(() => {
    if (!needsDownload(active)) return;
    headersByUri.set(active.uri, active.headers);
    const hold = downloads.acquire(active.uri);
    let live = true;
    hold.promise.then(
      (uri) => live && setFile({ from: active.uri, uri }),
      (error: unknown) => {
        if (!live) return;
        if (canFallBack) setFailedUri(sourceUri!);
        else onError?.({ nativeEvent: { error: String((error as Error)?.message ?? error) } } as never);
      },
    );
    return () => {
      live = false;
      hold.release();
    };
  }, [download_ ? active.uri : null]);
  if (!download_)
    return (
      <Image
        {...props}
        source={active as ImageSourcePropType | undefined}
        onError={(event) => {
          if (canFallBack) setFailedUri(sourceUri!);
          else onError?.(event);
        }}
      />
    );
  const shown = file?.from === active.uri ? { uri: file.uri } : undefined;
  return (
    <Image
      {...props}
      source={shown}
      onError={(event) => {
        // The downloaded file itself failed to decode: forget it so a retry
        // fetches the original again instead of serving the same bytes.
        downloads.evict(active.uri);
        if (canFallBack) setFailedUri(sourceUri!);
        else onError?.(event);
      }}
    />
  );
}

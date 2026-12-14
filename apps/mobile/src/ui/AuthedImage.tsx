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
type Props = Omit<ComponentProps<typeof Image>, "source"> & { source: ImageSourcePropType | Source | undefined };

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

export function AuthedImage({ source, onError, ...props }: Props) {
  const download_ = needsDownload(source);
  const [file, setFile] = useState<{ from: string; uri: string } | null>(null);
  useEffect(() => {
    if (!needsDownload(source)) return;
    headersByUri.set(source.uri, source.headers);
    const hold = downloads.acquire(source.uri);
    let live = true;
    hold.promise.then(
      (uri) => live && setFile({ from: source.uri, uri }),
      (error: unknown) =>
        live && onError?.({ nativeEvent: { error: String((error as Error)?.message ?? error) } } as never),
    );
    return () => {
      live = false;
      hold.release();
    };
  }, [download_ ? source.uri : null]);
  if (!download_) return <Image {...props} source={source as ImageSourcePropType | undefined} onError={onError} />;
  const shown = file?.from === source.uri ? { uri: file.uri } : undefined;
  return (
    <Image
      {...props}
      source={shown}
      onError={(event) => {
        // The downloaded file itself failed to decode: forget it so a retry
        // fetches the original again instead of serving the same bytes.
        downloads.evict(source.uri);
        onError?.(event);
      }}
    />
  );
}

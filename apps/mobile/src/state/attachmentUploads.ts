// Attachment pre-uploads for one composer (#395): picked files are staged
// into the app's own folder and upload with bounded concurrency while the
// user is still composing, through the OS background-transfer session. The
// queue outlives the composer view (navigating away does not cancel it) and
// its manifest outlives the app being killed: on return, finished files are
// adopted as-is and interrupted ones resume from their staged copies, with
// the upload id keeping the daemon from registering a duplicate.
import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { AppState, Platform } from "react-native";
import { useSyncExternalStore } from "react";
import {
  AttachmentUploadQueue,
  parseUploads,
  serializeUploads,
  type UploadEntry,
} from "./attachmentUploadsModel";
import { uploadAsset, type RequestOwner } from "./machineRequests";
import { nextDraftAttachmentLabel, restoreUploadLabels } from "./attachmentMentions";
import type { ContentPart } from "./protocol";

export type AttachmentPart = Extract<ContentPart, { type: "attachment" }>;

export interface StagedAttachment {
  /** The staged local copy; deleted on success or cancel, kept on failure. */
  uri: string;
  name: string;
  mimeType?: string;
  size?: number;
  owner: RequestOwner;
  /** Stable inline label (`image1`) the draft can mention as `@image1` (#244); persisted with the manifest. */
  label: string;
}

export type AttachmentUpload = UploadEntry<StagedAttachment, AttachmentPart>;

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const queues = new Map<string, AttachmentUploadQueue<StagedAttachment, AttachmentPart>>();

const stagingDir = () => new Directory(Paths.document, "koko-uploads");
const manifestFile = (key: string) =>
  new File(Paths.document, `koko-uploads-${key.replace(/[^A-Za-z0-9-]/g, "")}.json`);

function validMeta(meta: unknown): meta is StagedAttachment {
  if (!meta || typeof meta !== "object") return false;
  const m = meta as Record<string, unknown>;
  return typeof m.uri === "string" && typeof m.name === "string" && !!m.owner && typeof m.owner === "object";
}

function validResult(result: unknown): result is AttachmentPart {
  if (!result || typeof result !== "object") return false;
  const r = result as Record<string, unknown>;
  return r.type === "attachment" && typeof r.asset_id === "string" && typeof r.name === "string";
}

function persist(key: string, entries: readonly AttachmentUpload[]): void {
  if (Platform.OS === "web") return;
  try {
    const file = manifestFile(key);
    if (!entries.length) {
      if (file.exists) file.delete();
      return;
    }
    if (!file.exists) file.create();
    file.writeSync(JSON.stringify(serializeUploads(entries)));
  } catch {
    // The manifest is a resume aid; the live queue still works without it.
  }
}

function deleteStaged(uri: string): void {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    // Best-effort; the staging sweep below removes leftovers.
  }
}

/** The queue for a composer (`thread:<id>` or `new`), restored on first use. */
export function attachmentQueue(
  key: string,
): AttachmentUploadQueue<StagedAttachment, AttachmentPart> {
  const known = queues.get(key);
  if (known) return known;
  let restoring = true;
  const queue = new AttachmentUploadQueue<StagedAttachment, AttachmentPart>({
    run: async (entry, signal, reportProgress) => {
      const result = await uploadAsset(
        new File(entry.meta.uri),
        {
          name: entry.meta.name,
          mimeType: entry.meta.mimeType,
          signal,
          uploadId: entry.id,
          onProgress: reportProgress,
        },
        entry.meta.owner,
      );
      return {
        type: "attachment",
        asset_id: result.id,
        name: result.name,
        media_type: result.media_type,
        size: result.size,
      };
    },
    cleanup: (entry) => deleteStaged(entry.meta.uri),
    onChange: (entries) => { if (!restoring) persist(key, entries); },
  });
  queues.set(key, queue);
  if (Platform.OS !== "web") {
    try {
      const file = manifestFile(key);
      if (file.exists) {
        const restored = parseUploads(JSON.parse(file.textSync()), validMeta, validResult).filter(
          // A staged copy that is gone cannot resume; a finished upload needs no copy.
          (item) => item.state === "done" || new File(item.meta.uri).exists,
        );
        // Labels ride the manifest, so they survive the composer and the app
        // remounting; a manifest from before labels gets them in order.
        const labels = restoreUploadLabels(
          restored.map((item) => ({
            name: item.meta.name,
            mediaType: item.result?.media_type ?? item.meta.mimeType,
            label: item.meta.label,
          })),
        );
        for (const [index, item] of restored.entries()) {
          queue.add(item.id, { ...item.meta, label: labels[index]! }, {
            ...(item.state === "done" ? { result: item.result } : {}),
            ...(item.state === "failed" ? { failed: true } : {}),
          });
        }
      }
    } catch {
      // A damaged manifest loses the resume, not the composer.
    }
  }
  restoring = false;
  persist(key, queue.entries());
  return queue;
}

export function useAttachmentUploads(key: string): readonly AttachmentUpload[] {
  const queue = attachmentQueue(key);
  return useSyncExternalStore(queue.subscribe, queue.entries, queue.entries);
}

/**
 * Stage a picked file and start its pre-upload. The size limit and its copy
 * are unchanged; staging means the upload survives the picker cache being
 * swept and the app being killed, and cancel can clean up exactly the copy
 * it made.
 */
export async function stageAttachment(
  key: string,
  asset: { uri: string; name: string; mimeType?: string; size?: number },
  owner: RequestOwner,
  /** Labels held outside the queue (the composer's own attachments), so a label is never handed out twice. */
  takenLabels: Iterable<string> = [],
): Promise<AttachmentUpload> {
  const source = new File(asset.uri);
  if ((asset.size ?? source.size ?? 0) > MAX_ATTACHMENT_BYTES)
    throw new Error("Choose a file smaller than 25 MB.");
  const id = randomUUID();
  const dir = stagingDir();
  dir.create({ idempotent: true, intermediates: true });
  const staged = new File(dir, id);
  await source.copy(staged);
  const queue = attachmentQueue(key);
  const label = nextDraftAttachmentLabel(asset.name, asset.mimeType, [
    ...takenLabels,
    ...queue.entries().map((entry) => entry.meta.label),
  ]);
  return queue.add(id, {
    uri: staged.uri,
    name: asset.name,
    label,
    ...(asset.mimeType ? { mimeType: asset.mimeType } : {}),
    ...(asset.size !== undefined ? { size: asset.size } : {}),
    owner,
  });
}

/**
 * Sweep staged copies no queue or manifest names (a kill between staging and
 * persisting, a cleanup that failed). Runs once, after queues restore.
 */
let swept = false;
export function sweepStagedAttachments(): void {
  if (swept || Platform.OS === "web") return;
  swept = true;
  try {
    const named = new Set<string>();
    for (const queue of queues.values())
      for (const entry of queue.entries()) named.add(entry.meta.uri);
    // Manifests for composers not opened yet still name their copies.
    for (const entry of new Directory(Paths.document).list()) {
      if (!(entry instanceof File) || !entry.name.startsWith("koko-uploads-") || !entry.name.endsWith(".json")) continue;
      try {
        for (const item of parseUploads(JSON.parse(entry.textSync()), validMeta, validResult))
          named.add(item.meta.uri);
      } catch {
        // A damaged manifest names nothing.
      }
    }
    const dir = stagingDir();
    if (!dir.exists) return;
    for (const entry of dir.list()) {
      if (entry instanceof File && !named.has(entry.uri)) entry.delete();
    }
  } catch {
    // Sweeping is housekeeping; never block composing on it.
  }
}

// Backgrounding keeps in-flight native transfers going; a failure that lands
// while suspended requeues and resumes on return (see the model).
AppState.addEventListener("change", (next) => {
  const backgrounded = next === "background" || next === "inactive";
  for (const queue of queues.values()) queue.setBackgrounded(backgrounded);
});

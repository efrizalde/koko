// FILE: fileIcons.ts
// Purpose: Map file paths and attachments to logical file-type icon names.
// Layer: Shared desktop UI utility. The registry lives in koko-client so
// mobile rows draw the same identity; this module keeps the desktop API.
export {
  basenameOfPath,
  getAttachmentIconName,
  getFileIconName,
  inferEntryKindFromPath,
  pathLooksLikeKnownFile,
} from "../../../../../../packages/koko-client/src/fileIcons.ts";

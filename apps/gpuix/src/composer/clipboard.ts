/** Native clipboard payloads stay in memory until uploaded to the current environment. */
export interface ClipboardImage { data: Uint8Array; mediaType: string; name?: string }
interface ClipboardRenderer {
  readClipboardImage?: () => ClipboardImage | null
  readClipboardPaths?: () => string[]
}

/** The one notice for an image that arrived with no bytes, wherever it was refused. */
export const EMPTY_IMAGE_NOTICE = 'That image came through empty, so nothing was attached. Copy it again and paste once more.'

/** The same refusal for a named file picked or dropped, where copying again is not the fix. */
export const emptyImageFileNotice = (name: string) => `${name} is empty, so it was not attached. Choose a copy with the picture in it.`

export interface ClipboardAttachments {
  paths: string[]
  image: ClipboardImage | null
  /** The clipboard held an image with no bytes, even after the one re-read: refuse it in place, attach nothing. */
  emptyImage: boolean
}

export function clipboardAttachments(renderer: object): ClipboardAttachments {
  const clipboard = renderer as ClipboardRenderer
  const paths = clipboard.readClipboardPaths?.() ?? []
  if (paths.length) return { paths, image: null, emptyImage: false }
  const image = clipboard.readClipboardImage?.() ?? null
  if (!image || image.data.byteLength) return { paths, image, emptyImage: false }
  // An image with no bytes: the platform clipboard can occasionally hand one
  // over for a screenshot that is really there. One bounded re-read, only
  // for this paste, and the caller shows the result as the attachment
  // preview so the picture can be checked before it is sent. A re-read that
  // is still empty (or fails) attaches nothing.
  let retry: ClipboardImage | null = null
  try { retry = clipboard.readClipboardImage?.() ?? null } catch { retry = null }
  if (retry?.data.byteLength) return { paths, image: retry, emptyImage: false }
  return { paths, image: null, emptyImage: true }
}

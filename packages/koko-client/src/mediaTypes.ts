// The media type an upload carries. Platforms name a file's type from its
// extension, and `.jfif` (a JPEG saved by a Windows browser) is missing from
// some of those tables: Bun calls it `application/octet-stream`, and a phone
// picker may report nothing at all. The bytes are plain JPEG, so the name
// decides, and the file previews and uploads as the JPEG it is.

/** The content type for uploading `name`: `image/jpeg` for a `.jfif` file, else the type the platform reported. */
export function uploadMediaType(name: string, reported?: string | null): string {
  if (/\.jfif$/i.test(name)) return "image/jpeg"
  return reported || "application/octet-stream"
}

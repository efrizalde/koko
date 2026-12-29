// The media type an upload carries. Some sources report an image with a
// generic binary type instead of an image type: `.jfif` (a JPEG saved by a
// Windows browser) is missing from some platform tables, so Bun calls it
// `application/octet-stream`, a phone picker may report nothing at all, and
// a screenshot can arrive as `binary/octet-stream`. When the reported type
// is generic and the name carries a known image extension, the name decides,
// and the file previews and uploads as the image it is.

/**
 * Extensions whose content is plain text even though platforms report a
 * non-text media type for them (subtitles as `application/x-subrip`,
 * line-delimited transcripts as `application/x-ndjson`, a `.rake` or `.tf`
 * file as a generic binary type). The name decides: these preview as text.
 * The daemon mirrors this list when it stores an upload and when it serves
 * a preview file, so both clients classify the same way. Keep it to
 * well-known text formats; never guess from content or widen it to
 * arbitrary names, which would misclassify binaries.
 */
export const TEXT_ATTACHMENT_EXTENSIONS: readonly string[] = [
  // Subtitles and line-delimited transcripts.
  "srt", "smi", "sami", "jsonl", "ndjson",
  // Ruby build and package files.
  "rake", "gemspec", "podspec", "rb",
  // Infrastructure, schema, build, and editor workspace files.
  "tf", "tfvars", "proto", "prisma", "nix", "astro", "erb", "code-workspace",
  "bazel", "bzl", "cmake", "jsonnet", "libsonnet", "cue", "nu",
  // Perl, Zig, Julia, Nim, Crystal, Gleam, and Solidity sources.
  "pl", "pm", "zig", "zon", "jl", "nim", "nims", "nimble", "cr", "gleam", "sol",
  // .NET projects and sources, Visual Basic, Xcode projects, Objective-C.
  "cs", "csx", "fs", "fsx", "fsi", "vb", "vbs",
  "csproj", "fsproj", "vbproj", "sln", "slnx", "props", "targets",
  "pbxproj", "xcconfig", "xcscheme", "xcworkspacedata", "entitlements",
  "storyboard", "xib", "strings", "m", "mm",
  // Lisp family and Vim script.
  "lisp", "lsp", "cl", "el", "scm", "ss", "rkt", "clj", "cljs", "cljc", "edn", "vim",
  // Verilog, assembly, and Fortran.
  "v", "sv", "svh", "vh", "asm", "s", "nasm",
  "f", "for", "ftn", "f90", "f95", "f03", "f08", "f18",
  // Templates.
  "hbs", "handlebars", "mustache", "liquid", "pug", "jade", "twig", "ejs",
  // Godot scripts, shaders, scenes, and project files.
  "gd", "gdshader", "tscn", "tres", "godot", "uid",
  // Shaders.
  "glsl", "vert", "frag", "geom", "tesc", "tese", "comp",
  "wgsl", "hlsl", "hlsli", "fx", "fxh", "cg", "cginc", "metal",
  // Shell, CommonJS, SQL, PHP, Tcl, and TeX.
  "sh", "bash", "zsh", "fish", "ksh", "mksh", "ps1", "psm1", "psd1", "bat", "cmd",
  "cjs", "mjs", "sql", "php", "phps", "phtml", "tcl", "tk",
  "tex", "ltx", "sty", "cls", "bib", "dtx", "ins",
];

/**
 * Whole file names (lowercased) whose content is plain text although the
 * name carries no usable extension: project notices and credits,
 * version-pin dotfiles, and the extensionless build files tools read by
 * name. Same rule as the extensions above: the name decides, the preview
 * is inert plain text, and the daemon mirrors the list.
 */
export const TEXT_ATTACHMENT_NAMES: readonly string[] = [
  "notice", "authors", "contributors", "changelog", "readme", "license", ".mailmap",
  ".python-version", ".node-version", ".ruby-version", ".tool-versions",
  ".java-version", ".go-version", ".terraform-version",
  "build", "build.bazel", "workspace", "workspace.bazel", "module.bazel",
  "meson.build", "cmakelists.txt", ".vimrc",
  "fastfile", "podfile", "gemfile", "pipfile", "tiltfile",
];

/** The last path segment of a file name, for names that arrive as paths. */
export function fileBaseName(name: string): string {
  const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  return slash >= 0 ? name.slice(slash + 1) : name;
}

/** The lowercased extension of a file name, or "" when it has none. */
export function fileExtension(name: string): string {
  const base = fileBaseName(name);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

/** Whether the name alone marks a file as plain text, whatever type was reported for it. */
export function isTextAttachmentName(name: string): boolean {
  return TEXT_ATTACHMENT_NAMES.includes(fileBaseName(name).toLowerCase())
    || TEXT_ATTACHMENT_EXTENSIONS.includes(fileExtension(name));
}

/** The media type without parameters (`text/plain; charset=utf-8` → `text/plain`), lowercased. */
export function baseMediaType(mediaType: string | null | undefined): string {
  return (mediaType ?? "").split(";")[0]!.trim().toLowerCase();
}

/**
 * Whether an attachment previews as text: its reported type is a text type,
 * or its name carries one of the text-like extensions platforms misreport.
 * Text treatment only ever means a read-only plain-text preview; it never
 * upgrades a file into rendered HTML or anything executable.
 */
export function isTextAttachment(name: string, mediaType?: string | null): boolean {
  if (baseMediaType(mediaType).startsWith("text/")) return true;
  return isTextAttachmentName(name);
}

/**
 * Extensions that are unambiguously audio. WebM is absent on purpose: it
 * is a video container until its tracks say otherwise, and the daemon
 * sniffs the content at upload, storing `audio/webm` for an audio-only
 * file. Mirrors the daemon's audio classification.
 */
export const AUDIO_ATTACHMENT_EXTENSIONS: readonly string[] = ["wav", "mp3", "m4a", "ogg", "opus", "flac"];

const AUDIO_MEDIA_TYPES: Record<string, string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
};

/** Whether a path or file name has a `.pdf` extension. */
export function isPdfFile(path: string): boolean {
  return fileExtension(path) === "pdf";
}

/** Whether an attachment is a PDF by reported media type or `.pdf` name. */
export function isPdfAttachment(name: string, mediaType?: string | null): boolean {
  return baseMediaType(mediaType) === "application/pdf" || isPdfFile(name);
}

/** Whether an attachment is audio: an `audio/*` type, or an unambiguously audio name. */
export function isAudioAttachment(name: string, mediaType?: string | null): boolean {
  if (baseMediaType(mediaType).startsWith("audio/")) return true;
  return AUDIO_ATTACHMENT_EXTENSIONS.includes(fileExtension(name));
}

/**
 * A recording's playing time as `1:05` (or `1:02:03` past an hour). A
 * duration that cannot be read (not a finite number, or below zero, as a
 * malformed attachment record can carry) reads as `0:00`, never as
 * `NaN:NaN` or `-1:-1` beside the file name.
 */
export function formatDurationMs(ms: number): string {
  const seconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const pad = (n: number) => String(n).padStart(2, "0");
  return seconds >= 3600
    ? `${Math.floor(seconds / 3600)}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`
    : `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`;
}

const IMAGE_MEDIA_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
};

/** Whether a reported type says nothing about the content, so the name may decide. */
export function isGenericMediaType(mediaType?: string | null): boolean {
  const base = baseMediaType(mediaType);
  return base === ""
    || base === "application/octet-stream"
    || base === "binary/octet-stream"
    || base === "application/unknown"
    || base === "application/x-unknown";
}

/**
 * The content type for uploading `name`: the image type for a known image
 * name reported with a generic binary type (a screenshot some app labelled
 * `binary/octet-stream` still attaches as the image it is), text for a
 * text-like name, the audio type for a recording platforms misreport, else
 * the type the platform reported. A specific reported type always wins over
 * the name, and a generic type on an unknown name stays a plain file.
 */
export function uploadMediaType(name: string, reported?: string | null): string {
  const image = IMAGE_MEDIA_TYPES[fileExtension(name)]
  if (image && isGenericMediaType(reported)) return image
  if (isTextAttachmentName(name)) return "text/plain; charset=utf-8"
  const audio = AUDIO_MEDIA_TYPES[fileExtension(name)]
  if (audio && !baseMediaType(reported).startsWith("audio/")) return audio
  return reported || "application/octet-stream"
}

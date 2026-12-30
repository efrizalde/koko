// Generated-file classification for diff presentation, shared by desktop and
// mobile. The daemon carries the same rule set for thread diffs
// (`crates/koko-git/src/generated.rs`); clients prefer the daemon's flag and
// fall back to this module for diffs the daemon did not classify (pull
// requests from older daemons, diff fences, tool output).
//
// The name list is exact on purpose: a hand-written file is never classified
// by name similarity (`locking.ts`, `sum.go`, `my-Cargo.lock.md` stay
// normal). The header-marker check is conservative: a marker phrase inside
// the file's first lines, never a match deep in the body.

/** Lockfiles and fixed generated outputs, matched by exact basename. */
export const GENERATED_FILE_NAMES: ReadonlySet<string> = new Set([
  "Cargo.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "deno.lock",
  "go.sum",
  "go.work.sum",
  "poetry.lock",
  "pdm.lock",
  "uv.lock",
  "Pipfile.lock",
  "composer.lock",
  "Gemfile.lock",
  "Package.resolved",
  ".terraform.lock.hcl",
  "flake.lock",
  "mix.lock",
  "pubspec.lock",
  "MODULE.bazel.lock",
  "pixi.lock",
  "verification-metadata.xml",
  "lint-baseline.xml",
  "Podfile.lock",
  "gradle.lockfile",
  "packages.lock.json",
  "Chart.lock",
  "conan.lock",
]);

/**
 * Generated outputs whose names follow a fixed pattern rather than one
 * exact name: the Python modules and stubs the protocol buffer compiler
 * emits (`<name>_pb2.py`, `<name>_pb2_grpc.py`, and their `.pyi` stubs),
 * the C files its C compiler emits (`<name>.pb-c.c`, `<name>.pb-c.h`), and
 * the C# files .NET tooling emits (WinForms designer files,
 * source-generator output, and WPF build output). The leading separator
 * keeps hand-written lookalikes (`pb2.py`, `notes_pb2.txt`, `pb-c.c`,
 * `Designer.cs`, `g.cs`) normal, and anchoring to the end of the name
 * keeps a plain source file that merely contains those letters
 * hand-written.
 */
export const GENERATED_FILE_SUFFIXES: readonly string[] = [
  "_pb2.py",
  "_pb2.pyi",
  "_pb2_grpc.py",
  "_pb2_grpc.pyi",
  ".pb-c.c",
  ".pb-c.h",
  ".Designer.cs",
  ".g.cs",
  ".g.i.cs",
];

/** How deep into a file a generated-code header may sit and still count. */
export const GENERATED_HEADER_LINES = 10;

const HEADER_MARKERS: readonly RegExp[] = [
  /@generated\b/,
  /\bcode generated\b/i,
  /\bauto[- ]generated\b/i,
  /\bfile (?:was|is) generated\b/i,
  /\bgenerated\b[^\n]*\bdo not edit\b/i,
  /\bdo not edit\b[^\n]*\bgenerated\b/i,
];

export function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

/** Path-only classification: an exact lockfile/generated-output name, a fixed generated-output suffix, a `.generated.` infix, Yarn or Android baseline profile output, or sqlx offline query metadata (`.sqlx/query-<hash>.json`, written by the sqlx CLI). */
export function isGeneratedPath(path: string | null | undefined): boolean {
  if (!path) return false;
  const name = basenameOf(path);
  if (GENERATED_FILE_NAMES.has(name) || GENERATED_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix)) || name.includes(".generated.")) {
    return true;
  }
  // Yarn ships its release, plugins and editor SDKs under `.yarn/`; the
  // patches beside them are hand-written. Android baseline profile rules
  // live under a `baselineProfiles` folder. Sqlx query metadata sits
  // directly under `.sqlx/`. All match whole path segments, so lookalike
  // folders stay normal.
  const segments = path.split(/[\\/]/);
  const yarnOutput = segments.some(
    (segment, at) => segment === ".yarn" && ["releases", "plugins", "sdks"].includes(segments[at + 1] ?? ""),
  );
  const baselineProfile = name.endsWith(".txt") && segments.slice(0, -1).includes("baselineProfiles");
  const sqlxMetadata = name.startsWith("query-") && name.endsWith(".json") && segments[segments.length - 2] === ".sqlx";
  return yarnOutput || baselineProfile || sqlxMetadata;
}

/** Whether one of the file's first lines carries a generated-code marker. */
export function isGeneratedHeaderLine(line: string): boolean {
  return HEADER_MARKERS.some((marker) => marker.test(line));
}

/**
 * Whether `text` — file content or a unified-diff patch for one file —
 * carries a generated-code header. For a patch, only lines the new side
 * places within the header window count (added or context lines whose new
 * line number is small), so a marker quoted deep in a change stays normal.
 */
export function hasGeneratedHeader(text: string | null | undefined): boolean {
  if (!text) return false;
  if (!text.includes("\n@@") && !text.startsWith("@@") && !text.startsWith("diff --git")) {
    return text
      .split("\n", GENERATED_HEADER_LINES)
      .some((line) => isGeneratedHeaderLine(line));
  }
  let newLine = Number.POSITIVE_INFINITY;
  for (const line of text.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      if (newLine <= GENERATED_HEADER_LINES && isGeneratedHeaderLine(line.slice(1))) return true;
      newLine++;
    } else if (line.startsWith(" ") || line === "") {
      if (newLine <= GENERATED_HEADER_LINES && isGeneratedHeaderLine(line.slice(1))) return true;
      newLine++;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      // A removed line does not advance the new side.
    }
  }
  return false;
}

export interface GeneratedClassifiable {
  path: string;
  old_path?: string | null;
  oldPath?: string | null;
  /** The daemon's classification, when it sent one. */
  generated?: boolean;
}

/**
 * Whether a changed file is generated: the daemon's flag when present,
 * otherwise the shared path rule, plus the header-marker check when a patch
 * or the file's content is in hand.
 */
export function isGeneratedFile(file: GeneratedClassifiable, patchOrContent?: string | null): boolean {
  if (file.generated === true) return true;
  if (isGeneratedPath(file.path) || isGeneratedPath(file.old_path ?? file.oldPath)) return true;
  return hasGeneratedHeader(patchOrContent);
}

/**
 * Hand-written files first, generated files last, each group keeping its
 * incoming order (a stable partition, so nothing jumps between renders of
 * the same diff).
 */
export function orderGeneratedLast<T>(files: readonly T[], isGenerated: (file: T) => boolean): T[] {
  const handWritten: T[] = [];
  const generated: T[] = [];
  for (const file of files) (isGenerated(file) ? generated : handWritten).push(file);
  return [...handWritten, ...generated];
}

/** Convenience ordering for `FileChange`-shaped rows. */
export function orderFilesGeneratedLast<T extends GeneratedClassifiable>(files: readonly T[]): T[] {
  return orderGeneratedLast(files, (file) => isGeneratedFile(file));
}

/** A generated file starts collapsed; a hand-written file follows the reader's default. */
export function initialDiffFileOpen(generated: boolean, defaultOpen: boolean): boolean {
  return generated ? false : defaultOpen;
}

/**
 * A file's open state in one diff view: the reader's explicit toggle for
 * this view wins, so a generated file they expanded stays expanded (and a
 * hand-written file they closed stays closed) whatever the defaults do.
 */
export function diffFileOpen(
  overrides: ReadonlyMap<string, boolean>,
  key: string,
  generated: boolean,
  defaultOpen: boolean,
): boolean {
  return overrides.get(key) ?? initialDiffFileOpen(generated, defaultOpen);
}

/** Flip one file's open state, recording the reader's choice for this view. */
export function toggleDiffFileOpen(
  overrides: ReadonlyMap<string, boolean>,
  key: string,
  generated: boolean,
  defaultOpen: boolean,
): Map<string, boolean> {
  return new Map(overrides).set(key, !diffFileOpen(overrides, key, generated, defaultOpen));
}

/**
 * Expand or collapse every listed file at once. Each file gets its own
 * explicit entry, so a later per-file toggle still wins for that file and
 * entries for files outside the list are left untouched.
 */
export function setAllDiffFilesOpen(
  overrides: ReadonlyMap<string, boolean>,
  keys: readonly string[],
  open: boolean,
): Map<string, boolean> {
  const next = new Map(overrides);
  for (const key of keys) next.set(key, open);
  return next;
}

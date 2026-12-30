//! Generated-file classification for diffs: lockfiles and files carrying a
//! generated-code header. Clients list these after hand-written files and
//! start them collapsed. The TypeScript mirror of this rule set lives in
//! `packages/koko-client/src/generatedFiles.ts`; keep the two in step.
//!
//! The name list is exact on purpose: a hand-written file is never
//! classified by name similarity (`locking.ts`, `sum.go` stay normal). The
//! header check is conservative: a marker phrase inside the file's first
//! lines, never a match deep in the body.

/// Lockfiles and fixed generated outputs, matched by exact basename.
const GENERATED_FILE_NAMES: &[&str] = &[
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
];

/// Generated outputs whose names follow a fixed pattern rather than one
/// exact name: the Python modules and stubs the protocol buffer compiler
/// emits (`<name>_pb2.py`, `<name>_pb2_grpc.py`, and their `.pyi` stubs),
/// the C files its C compiler emits (`<name>.pb-c.c`, `<name>.pb-c.h`), and
/// the C# files .NET tooling emits (WinForms designer files,
/// source-generator output, and WPF build output). The leading separator
/// keeps hand-written lookalikes (`pb2.py`, `notes_pb2.txt`, `pb-c.c`,
/// `Designer.cs`, `g.cs`) normal, and anchoring to the end of the name
/// keeps a plain source file that merely contains those letters
/// hand-written.
const GENERATED_FILE_SUFFIXES: &[&str] =
    &["_pb2.py", "_pb2.pyi", "_pb2_grpc.py", "_pb2_grpc.pyi", ".pb-c.c", ".pb-c.h", ".Designer.cs", ".g.cs", ".g.i.cs"];

/// How deep into a file a generated-code header may sit and still count.
pub const GENERATED_HEADER_LINES: u32 = 10;

/// Extended-regex patterns for `git grep`, mirroring [`is_generated_header_line`].
pub const GENERATED_HEADER_GREP_PATTERNS: &[&str] =
    &["@generated", "code generated", "auto[- ]generated", "file (was|is) generated", "generated.*do not edit", "do not edit.*generated"];

fn basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// Path-only classification: an exact lockfile/generated-output name, a
/// fixed generated-output suffix, a `.generated.` infix, Yarn or Android
/// baseline profile output, or sqlx offline query metadata
/// (`.sqlx/query-<hash>.json`, written by the sqlx CLI).
pub fn is_generated_path(path: &str) -> bool {
    let name = basename(path);
    if GENERATED_FILE_NAMES.contains(&name)
        || GENERATED_FILE_SUFFIXES.iter().any(|suffix| name.ends_with(suffix))
        || name.contains(".generated.")
    {
        return true;
    }
    // Yarn ships its release, plugins and editor SDKs under `.yarn/`; the
    // patches beside them are hand-written. Android baseline profile rules
    // live under a `baselineProfiles` folder. Sqlx query metadata sits
    // directly under `.sqlx/`. All match whole path segments, so lookalike
    // folders stay normal.
    let segments: Vec<&str> = path.split(['/', '\\']).collect();
    let yarn_output = segments.windows(2).any(|pair| pair[0] == ".yarn" && matches!(pair[1], "releases" | "plugins" | "sdks"));
    let baseline_profile = name.ends_with(".txt") && segments[..segments.len().saturating_sub(1)].contains(&"baselineProfiles");
    let sqlx_metadata =
        name.starts_with("query-") && name.ends_with(".json") && segments.len() >= 2 && segments[segments.len() - 2] == ".sqlx";
    yarn_output || baseline_profile || sqlx_metadata
}

/// Whether one line carries a generated-code marker.
pub fn is_generated_header_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    // `@generated` as a token, not a prefix of a longer word.
    let at_generated = lower
        .match_indices("@generated")
        .any(|(at, marker)| lower[at + marker.len()..].chars().next().is_none_or(|next| !next.is_ascii_alphanumeric() && next != '_'));
    if at_generated || lower.contains("code generated") {
        return true;
    }
    if lower.contains("auto-generated") || lower.contains("auto generated") {
        return true;
    }
    if lower.contains("file was generated") || lower.contains("file is generated") {
        return true;
    }
    lower.contains("generated") && lower.contains("do not edit")
}

/// Whether `text` — file content or a unified-diff patch for one file —
/// carries a generated-code header. For a patch, only lines the new side
/// places within the header window count (added or context lines whose new
/// line number is small), so a marker quoted deep in a change stays normal.
pub fn has_generated_header(text: &str) -> bool {
    if !text.contains("\n@@") && !text.starts_with("@@") && !text.starts_with("diff --git") {
        return text.lines().take(GENERATED_HEADER_LINES as usize).any(is_generated_header_line);
    }
    let mut new_line = u32::MAX;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("@@ ") {
            // `@@ -a,b +c,d @@`
            if let Some(plus) = rest.split_whitespace().nth(1).and_then(|part| part.strip_prefix('+')) {
                new_line = plus.split(',').next().and_then(|n| n.parse().ok()).unwrap_or(u32::MAX);
            }
            continue;
        }
        if let Some(added) = line.strip_prefix('+').filter(|_| !line.starts_with("+++")) {
            if new_line <= GENERATED_HEADER_LINES && is_generated_header_line(added) {
                return true;
            }
            new_line = new_line.saturating_add(1);
        } else if let Some(context) = line.strip_prefix(' ').or(if line.is_empty() { Some("") } else { None }) {
            if new_line <= GENERATED_HEADER_LINES && is_generated_header_line(context) {
                return true;
            }
            new_line = new_line.saturating_add(1);
        }
        // Removed lines and file headers do not advance the new side.
    }
    false
}

/// Whether a changed file is generated by name or, when a patch is in hand,
/// by its header marker.
pub fn is_generated(path: &str, old_path: Option<&str>, patch: Option<&str>) -> bool {
    is_generated_path(path) || old_path.is_some_and(is_generated_path) || patch.is_some_and(has_generated_header)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_lockfile_names_classify_in_any_folder() {
        for path in [
            "Cargo.lock",
            "crates/x/Cargo.lock",
            "package-lock.json",
            "web/pnpm-lock.yaml",
            "yarn.lock",
            "bun.lock",
            "go.sum",
            "poetry.lock",
            "pdm.lock",
            "uv.lock",
            "Pipfile.lock",
            "composer.lock",
            "Gemfile.lock",
            "ios/Package.resolved",
            "infra/.terraform.lock.hcl",
            "flake.lock",
            "mix.lock",
            "pubspec.lock",
            "MODULE.bazel.lock",
            "tools/MODULE.bazel.lock",
            "pixi.lock",
            "env/pixi.lock",
            "src/api.generated.ts",
            "proto/user_pb2.py",
            "proto/user_pb2.pyi",
            "proto/user_pb2_grpc.py",
            "proto/user_pb2_grpc.pyi",
        ] {
            assert!(is_generated_path(path), "{path}");
        }
    }

    #[test]
    fn ecosystem_lockfiles_classify_by_exact_name_only() {
        for path in ["ios/Podfile.lock", "android/gradle.lockfile", "src/App/packages.lock.json", "charts/app/Chart.lock", "conan.lock"] {
            assert!(is_generated_path(path), "{path}");
        }
        for path in [
            "ios/Podfile",
            "podfile.lock",
            "gradle.lockfile.md",
            "packages.json",
            "my-packages.lock.json",
            "charts/app/Chart.yaml",
            "chart.lock",
            "conanfile.py",
            "conan.lock.md",
        ] {
            assert!(!is_generated_path(path), "{path}");
        }
    }

    #[test]
    fn hand_written_names_that_resemble_generated_ones_stay_normal() {
        for path in [
            "src/locking.ts",
            "sum.go",
            "Cargo.toml",
            "package.json",
            "my-Cargo.lock.md",
            "lockfile.ts",
            "src/generated.ts",
            "src/generate_lock.rs",
            "yarn.lock.md",
            "go.sum.go",
            "src/main.rs",
            "pb2.py",
            "notes_pb2.txt",
            "pb2_grpc_notes.py",
            "proto/user_pb2.py.md",
            "MODULE.bazel",
            "my-MODULE.bazel.lock.md",
            "module.bazel.lock",
            "pixi.toml",
            "my-pixi.lock.md",
            "Pixi.lock",
        ] {
            assert!(!is_generated_path(path), "{path}");
        }
    }

    #[test]
    fn dotnet_generated_suffixes_classify_with_or_without_a_header() {
        for path in ["Forms/MainForm.Designer.cs", "obj/Debug/App.g.cs", "obj/Debug/MainWindow.g.i.cs"] {
            assert!(is_generated_path(path), "{path}");
            assert!(is_generated(path, None, None), "{path} without a header");
            let patch = "// <auto-generated> by the designer. Do not edit.\npartial class MainForm {}";
            assert!(is_generated(path, None, Some(patch)), "{path} with a header");
        }
        for path in [
            "Forms/MainForm.cs",
            "Designer.cs",
            "MyDesigner.cs",
            "g.cs",
            "ag.cs",
            "Forms/MainForm.Designer.cs.bak",
            "obj/App.g.csx",
            "obj/App.g.i.cs.md",
            "src/Designers.cs",
            "src/Generated.cs",
        ] {
            assert!(!is_generated_path(path), "{path}");
            assert!(!is_generated(path, None, Some("partial class MainForm {}")), "{path}");
        }
    }

    #[test]
    fn protobuf_c_suffixes_classify_with_or_without_a_header() {
        for path in ["proto/user.pb-c.c", "proto/user.pb-c.h"] {
            assert!(is_generated_path(path), "{path}");
            assert!(is_generated(path, None, None), "{path} without a header");
            let patch = "/* Generated by the protocol buffer compiler. Do not edit. */\nint user;";
            assert!(is_generated(path, None, Some(patch)), "{path} with a header");
        }
        for path in [
            "proto/user.c",
            "pb-c.c",
            "proto/userpb-c.c",
            "proto/user.pb-c.cpp",
            "proto/user.pb-c.h.bak",
            "proto/user.pb-cc",
            "proto/user.PB-C.C",
        ] {
            assert!(!is_generated_path(path), "{path}");
            assert!(!is_generated(path, None, Some("int user;")), "{path}");
        }
    }

    #[test]
    fn sqlx_query_metadata_classifies_but_hand_written_neighbours_stay_normal() {
        for path in [".sqlx/query-abc123.json", "crates/api/.sqlx/query-abc123.json"] {
            assert!(is_generated_path(path), "{path}");
        }
        for path in [
            ".sqlx/notes.md",
            ".sqlx/query-abc123.json.bak",
            ".sqlx/nested/query-abc123.json",
            "sqlx/query-abc123.json",
            "my.sqlx/query-abc123.json",
            "docs/specs/login.md",
            "specs/api.md",
            "t/basic.t",
            "xt/author.t",
            "meson_options.txt",
            "conanfile.txt",
            "conanfile.py",
            "app/src/main/baseline-prof.txt",
            "integration_test/login_test.dart",
            "e2e-tests/login.spec.ts",
        ] {
            assert!(!is_generated_path(path), "{path}");
        }
    }

    #[test]
    fn yarn_and_gradle_outputs_classify_but_hand_written_neighbours_stay_normal() {
        for path in [
            ".yarn/releases/yarn-4.5.0.cjs",
            "web/.yarn/plugins/@yarnpkg/plugin-typescript.cjs",
            ".yarn/sdks/typescript/lib/typescript.js",
            "gradle/verification-metadata.xml",
            "app/lint-baseline.xml",
            "app/src/main/baselineProfiles/startup-prof.txt",
        ] {
            assert!(is_generated_path(path), "{path}");
        }
        for path in [
            ".yarn/patches/lodash-npm-4.17.21.patch",
            "yarn/releases/notes.md",
            ".yarn/releases-notes.md",
            "gradle/verification-metadata.xml.bak",
            "docs/specs/login.md",
            "specs/api.md",
            "t/basic.t",
            "xt/author.t",
            "app/src/main/baseline-prof.txt",
            "baselineProfiles.md",
            "docs/baselineProfiles/notes.md",
        ] {
            assert!(!is_generated_path(path), "{path}");
        }
    }

    #[test]
    fn header_markers_classify_only_near_the_top() {
        assert!(has_generated_header("// Code generated by protoc. DO NOT EDIT.\npackage x"));
        assert!(has_generated_header("/* @generated */\nconst x = 1"));
        assert!(has_generated_header("# This file was generated by the build. Do not edit.\nx = 1"));
        assert!(has_generated_header("// AUTO-GENERATED FILE\n"));
        let deep = format!("{}// @generated\n", "// filler\n".repeat(12));
        assert!(!has_generated_header(&deep));
        assert!(!has_generated_header("export const locking = true"));
    }

    #[test]
    fn patch_headers_count_only_on_the_new_side_near_the_top() {
        let top = "diff --git a/api.ts b/api.ts\n--- a/api.ts\n+++ b/api.ts\n@@ -1,2 +1,3 @@\n+// Code generated by the schema tool. DO NOT EDIT.\n export const a = 1";
        assert!(has_generated_header(top));
        let deep = "diff --git a/api.ts b/api.ts\n--- a/api.ts\n+++ b/api.ts\n@@ -40,2 +40,3 @@\n+// Code generated by the schema tool. DO NOT EDIT.\n export const a = 1";
        assert!(!has_generated_header(deep));
        let removed = "diff --git a/api.ts b/api.ts\n--- a/api.ts\n+++ b/api.ts\n@@ -1,2 +1,2 @@\n-// Code generated by the schema tool. DO NOT EDIT.\n+// Hand-written now.\n export const a = 1";
        assert!(!has_generated_header(removed));
    }

    #[test]
    fn renames_classify_by_either_name() {
        assert!(is_generated("renamed.ts", Some("api.generated.ts"), None));
        assert!(!is_generated("src/main.rs", None, Some("fn main() {}")));
    }
}

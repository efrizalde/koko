//! Well-known plain-text file names platforms report without a text type.
//!
//! Mirrors `TEXT_ATTACHMENT_EXTENSIONS` and `TEXT_ATTACHMENT_NAMES` in the
//! shared client (`packages/koko-client/src/mediaTypes.ts`); keep in step.
//! The name decides: an upload under one of these names is stored as text
//! and a preview file under one is served as text, so desktop and mobile
//! classify the same way. Text treatment is inert plain text only, never
//! rendered HTML or anything executable, and the lists stay limited to
//! well-known text formats rather than guessing from content.

use std::path::Path;

/// Extensions whose content is plain text although platforms report a
/// non-text media type for them.
const TEXT_ATTACHMENT_EXTENSIONS: &[&str] = &[
    // Subtitles and line-delimited transcripts.
    "srt",
    "smi",
    "sami",
    "jsonl",
    "ndjson",
    // Ruby build and package files.
    "rake",
    "gemspec",
    "podspec",
    "rb",
    // Infrastructure, schema, build, and editor workspace files.
    "tf",
    "tfvars",
    "proto",
    "prisma",
    "nix",
    "astro",
    "erb",
    "code-workspace",
    "bazel",
    "bzl",
    "cmake",
    "jsonnet",
    "libsonnet",
    "cue",
    "nu",
    // Perl, Zig, Julia, Nim, Crystal, Gleam, and Solidity sources.
    "pl",
    "pm",
    "zig",
    "zon",
    "jl",
    "nim",
    "nims",
    "nimble",
    "cr",
    "gleam",
    "sol",
    // .NET projects and sources, Visual Basic, Xcode projects, Objective-C.
    "cs",
    "csx",
    "fs",
    "fsx",
    "fsi",
    "vb",
    "vbs",
    "csproj",
    "fsproj",
    "vbproj",
    "sln",
    "slnx",
    "props",
    "targets",
    "pbxproj",
    "xcconfig",
    "xcscheme",
    "xcworkspacedata",
    "entitlements",
    "storyboard",
    "xib",
    "strings",
    "m",
    "mm",
    // Lisp family and Vim script.
    "lisp",
    "lsp",
    "cl",
    "el",
    "scm",
    "ss",
    "rkt",
    "clj",
    "cljs",
    "cljc",
    "edn",
    "vim",
    // Verilog, assembly, and Fortran.
    "v",
    "sv",
    "svh",
    "vh",
    "asm",
    "s",
    "nasm",
    "f",
    "for",
    "ftn",
    "f90",
    "f95",
    "f03",
    "f08",
    "f18",
    // Templates.
    "hbs",
    "handlebars",
    "mustache",
    "liquid",
    "pug",
    "jade",
    "twig",
    "ejs",
    // Godot scripts, shaders, scenes, and project files.
    "gd",
    "gdshader",
    "tscn",
    "tres",
    "godot",
    "uid",
    // Shaders.
    "glsl",
    "vert",
    "frag",
    "geom",
    "tesc",
    "tese",
    "comp",
    "wgsl",
    "hlsl",
    "hlsli",
    "fx",
    "fxh",
    "cg",
    "cginc",
    "metal",
    // Shell, CommonJS, SQL, PHP, Tcl, and TeX.
    "sh",
    "bash",
    "zsh",
    "fish",
    "ksh",
    "mksh",
    "ps1",
    "psm1",
    "psd1",
    "bat",
    "cmd",
    "cjs",
    "mjs",
    "sql",
    "php",
    "phps",
    "phtml",
    "tcl",
    "tk",
    "tex",
    "ltx",
    "sty",
    "cls",
    "bib",
    "dtx",
    "ins",
];

/// Whole file names (lowercased) whose content is plain text although the
/// name carries no usable extension.
const TEXT_ATTACHMENT_NAMES: &[&str] = &[
    "notice",
    "authors",
    "contributors",
    "changelog",
    "readme",
    "license",
    ".mailmap",
    ".python-version",
    ".node-version",
    ".ruby-version",
    ".tool-versions",
    ".java-version",
    ".go-version",
    ".terraform-version",
    "build",
    "build.bazel",
    "workspace",
    "workspace.bazel",
    "module.bazel",
    "meson.build",
    "cmakelists.txt",
    ".vimrc",
    "fastfile",
    "podfile",
    "gemfile",
    "pipfile",
    "tiltfile",
];

/// Whether the name alone marks a file as plain text, whatever type was
/// reported for it. Accepts a bare name or a path; only the last segment
/// decides, and matching ignores case.
pub fn is_text_attachment_name(name: &str) -> bool {
    // Split on either separator: an upload name may carry a Windows path
    // even when the daemon runs elsewhere.
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    if TEXT_ATTACHMENT_NAMES.contains(&base.to_ascii_lowercase().as_str()) {
        return true;
    }
    let path = Path::new(base);
    path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| TEXT_ATTACHMENT_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

#[cfg(test)]
mod tests {
    use super::is_text_attachment_name;

    #[test]
    fn well_known_names_and_extensions_are_text() {
        for name in [
            // Notices, credits, and version pins carry no usable extension.
            "NOTICE",
            "AUTHORS",
            "CONTRIBUTORS",
            "CHANGELOG",
            ".mailmap",
            ".python-version",
            ".node-version",
            ".ruby-version",
            ".tool-versions",
            ".java-version",
            ".go-version",
            ".terraform-version",
            // Build files tools read by name.
            "BUILD.bazel",
            "BUILD",
            "WORKSPACE",
            "meson.build",
            "Fastfile",
            "Podfile",
            "Gemfile",
            "Pipfile",
            "Tiltfile",
            "dir/NOTICE",
            "dir/Fastfile",
            // Extensions platforms report as a generic binary type.
            "tasks.rake",
            "gem.gemspec",
            "pod.podspec",
            "main.tf",
            "api.proto",
            "schema.prisma",
            "default.nix",
            "page.astro",
            "view.erb",
            "app.code-workspace",
            "subs.srt",
            "chat.jsonl",
            "SUBS.SRT",
            "script.pl",
            "main.zig",
            "main.jl",
            "main.nim",
            "main.cr",
            "main.gleam",
            "token.sol",
            "app.csproj",
            "form.vb",
            "project.pbxproj",
            "view.m",
            "init.el",
            "init.vim",
            "core.cmake",
            "config.jsonnet",
            "chip.v",
            "boot.asm",
            "solver.f90",
            "card.hbs",
            "page.liquid",
            "page.pug",
            "page.twig",
            "page.ejs",
            "player.gd",
            "glow.gdshader",
            "project.godot",
            "config.nu",
            "policy.cue",
            "shader.glsl",
            "shader.wgsl",
            "shader.hlsl",
            "shader.metal",
            "run.sh",
            "index.cjs",
            "query.sql",
            "index.php",
            "script.tcl",
            "paper.tex",
        ] {
            assert!(is_text_attachment_name(name), "{name}");
        }
    }

    #[test]
    fn other_names_keep_todays_behavior() {
        for name in [
            "photo.png",
            "archive.zip",
            "movie.mp4",
            "data.json",
            "page.html",
            "subs.srt.bak",
            "NOTICE.bak",
            "srt",
            ".srt",
            "notes.txt",
            "attachment",
            "dir.with.dots/attachment",
        ] {
            assert!(!is_text_attachment_name(name), "{name}");
        }
    }
}

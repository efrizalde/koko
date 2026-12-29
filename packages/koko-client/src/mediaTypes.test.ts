import assert from "node:assert/strict";
import { test } from "node:test";
import { baseMediaType, fileExtension, isTextAttachment, uploadMediaType } from "./mediaTypes.ts";

test("subtitle and transcript names preview as text whatever type was reported", () => {
  for (const name of ["subs.srt", "subs.smi", "subs.sami", "chat.jsonl", "chat.ndjson", "SUBS.SRT", "a.b.Jsonl"]) {
    assert.equal(isTextAttachment(name, "application/x-subrip"), true, name);
    assert.equal(isTextAttachment(name, "application/octet-stream"), true, name);
    assert.equal(isTextAttachment(name, undefined), true, name);
  }
});

test("well-known extensionless names preview as text whatever type was reported", () => {
  for (const name of [
    "NOTICE", "AUTHORS", "CONTRIBUTORS", "CHANGELOG", ".mailmap",
    ".python-version", ".node-version", ".ruby-version", ".tool-versions",
    ".java-version", ".go-version", ".terraform-version",
    "BUILD.bazel", "BUILD", "WORKSPACE", "meson.build",
    "Fastfile", "Podfile", "Gemfile", "Pipfile", "Tiltfile",
    "dir/NOTICE", "dir\\Fastfile",
  ]) {
    assert.equal(isTextAttachment(name, "application/octet-stream"), true, name);
    assert.equal(isTextAttachment(name, undefined), true, name);
    assert.equal(uploadMediaType(name, "application/octet-stream"), "text/plain; charset=utf-8", name);
  }
});

test("well-known text extensions preview as text whatever type was reported", () => {
  for (const name of [
    "tasks.rake", "gem.gemspec", "pod.podspec",
    "main.tf", "api.proto", "schema.prisma", "default.nix", "page.astro",
    "view.erb", "app.code-workspace",
    "script.pl", "main.zig", "main.jl", "main.nim", "main.cr", "main.gleam",
    "token.sol", "app.csproj", "form.vb", "project.pbxproj", "view.m",
    "init.el", "init.vim", "core.cmake", "config.jsonnet", "chip.v",
    "boot.asm", "solver.f90", "card.hbs", "page.liquid", "page.pug",
    "page.twig", "page.ejs", "player.gd", "glow.gdshader", "project.godot",
    "config.nu", "policy.cue", "shader.glsl", "shader.wgsl", "shader.hlsl",
    "shader.metal", "run.sh", "index.cjs", "query.sql", "index.php",
    "script.tcl", "paper.tex",
  ]) {
    assert.equal(isTextAttachment(name, "application/octet-stream"), true, name);
    assert.equal(uploadMediaType(name, "application/octet-stream"), "text/plain; charset=utf-8", name);
  }
});

test("text media types preview as text; other types keep today's behavior", () => {
  assert.equal(isTextAttachment("notes.txt", "text/plain"), true);
  assert.equal(isTextAttachment("notes.md", "text/markdown; charset=utf-8"), true);
  assert.equal(isTextAttachment("data.csv", "text/csv"), true);
  assert.equal(isTextAttachment("photo.png", "image/png"), false);
  assert.equal(isTextAttachment("archive.zip", "application/zip"), false);
  assert.equal(isTextAttachment("movie.mp4", "video/mp4"), false);
  assert.equal(isTextAttachment("data.json", "application/json"), false);
  assert.equal(isTextAttachment("srt", "application/octet-stream"), false, "no extension, no text treatment");
  assert.equal(isTextAttachment(".srt", "application/octet-stream"), false, "a dotfile name is not an extension");
  assert.equal(isTextAttachment("subs.srt.bak", "application/octet-stream"), false);
  assert.equal(isTextAttachment("NOTICE.bak", "application/octet-stream"), false);
  assert.equal(isTextAttachment("attachment", "application/octet-stream"), false, "arbitrary extensionless names stay binary");
  assert.equal(isTextAttachment("dir.with.dots/attachment", "application/octet-stream"), false);
});

test("uploads of text-like names carry a text type; jfif and others are unchanged", () => {
  assert.equal(uploadMediaType("subs.srt", "application/x-subrip"), "text/plain; charset=utf-8");
  assert.equal(uploadMediaType("chat.ndjson", "application/x-ndjson"), "text/plain; charset=utf-8");
  assert.equal(uploadMediaType("photo.jfif", "application/octet-stream"), "image/jpeg");
  assert.equal(uploadMediaType("photo.png", "image/png"), "image/png");
  assert.equal(uploadMediaType("mystery.bin", null), "application/octet-stream");
});

test("a known image name reported with a generic type uploads as that image type", () => {
  for (const generic of ["binary/octet-stream", "application/octet-stream", "application/unknown", "", null, undefined]) {
    assert.equal(uploadMediaType("shot.png", generic), "image/png", String(generic));
    assert.equal(uploadMediaType("photo.jpg", generic), "image/jpeg", String(generic));
    assert.equal(uploadMediaType("photo.jpeg", generic), "image/jpeg", String(generic));
    assert.equal(uploadMediaType("anim.gif", generic), "image/gif", String(generic));
    assert.equal(uploadMediaType("pic.webp", generic), "image/webp", String(generic));
    assert.equal(uploadMediaType("pic.avif", generic), "image/avif", String(generic));
    assert.equal(uploadMediaType("photo.heic", generic), "image/heic", String(generic));
    assert.equal(uploadMediaType("photo.heif", generic), "image/heif", String(generic));
    assert.equal(uploadMediaType("scan.bmp", generic), "image/bmp", String(generic));
    assert.equal(uploadMediaType("scan.tif", generic), "image/tiff", String(generic));
    assert.equal(uploadMediaType("scan.tiff", generic), "image/tiff", String(generic));
  }
  // SVG stays a plain file upload: the daemon does not claim it as an image.
  assert.equal(uploadMediaType("diagram.svg", "application/octet-stream"), "application/octet-stream");
  assert.equal(uploadMediaType("SHOT.PNG", "Binary/Octet-Stream; charset=binary"), "image/png");
  assert.equal(uploadMediaType("dir/shot.png", "application/unknown"), "image/png");
});

test("a specific reported type wins over the name; a generic type on an unknown name stays a plain file", () => {
  assert.equal(uploadMediaType("shot.png", "image/jpeg"), "image/jpeg");
  assert.equal(uploadMediaType("photo.jpg", "image/png"), "image/png");
  assert.equal(uploadMediaType("shot.png", "text/plain"), "text/plain");
  assert.equal(uploadMediaType("photo.jfif", "image/png"), "image/png");
  assert.equal(uploadMediaType("mystery.bin", "binary/octet-stream"), "binary/octet-stream");
  assert.equal(uploadMediaType("mystery.xyz", "application/unknown"), "application/unknown");
  assert.equal(uploadMediaType("shot.png.bak", "application/octet-stream"), "application/octet-stream");
  assert.equal(uploadMediaType("archive", "binary/octet-stream"), "binary/octet-stream");
});

test("extension and media type helpers read names plainly", () => {
  assert.equal(fileExtension("a/b/c.SRT"), "srt");
  assert.equal(fileExtension("a.b/c"), "", "a dot in a directory is not an extension");
  assert.equal(fileExtension("noext"), "");
  assert.equal(fileExtension("trailing."), "");
  assert.equal(baseMediaType("Text/Plain; Charset=UTF-8"), "text/plain");
  assert.equal(baseMediaType(undefined), "");
});

test("audio names classify as audio; an ambiguous webm name does not", async () => {
  const { isAudioAttachment, formatDurationMs } = await import("./mediaTypes.ts");
  assert.equal(isAudioAttachment("note.m4a", "application/octet-stream"), true);
  assert.equal(isAudioAttachment("voice.webm", "audio/webm"), true);
  assert.equal(isAudioAttachment("clip.webm", "video/webm"), false);
  assert.equal(isAudioAttachment("clip.webm", undefined), false);
  assert.equal(uploadMediaType("note.m4a", "application/octet-stream"), "audio/mp4");
  assert.equal(uploadMediaType("note.wav", null), "audio/wav");
  assert.equal(isAudioAttachment("take.FLAC", "application/octet-stream"), true);
  assert.equal(uploadMediaType("take.flac", "application/octet-stream"), "audio/flac");
  assert.equal(uploadMediaType("voice.webm", "video/webm"), "video/webm", "the daemon sniffs webm content");
  assert.equal(formatDurationMs(65_000), "1:05");
  assert.equal(formatDurationMs(3_723_000), "1:02:03");
  assert.equal(formatDurationMs(0), "0:00");
  assert.equal(formatDurationMs(999), "0:00");
  // A malformed record's duration never renders as NaN or negative fields.
  assert.equal(formatDurationMs(-65_000), "0:00");
  assert.equal(formatDurationMs(Number.NaN), "0:00");
  assert.equal(formatDurationMs(Number.POSITIVE_INFINITY), "0:00");
  assert.equal(formatDurationMs(Number.NEGATIVE_INFINITY), "0:00");
});

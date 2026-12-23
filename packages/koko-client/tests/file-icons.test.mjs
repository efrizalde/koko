import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  fileIconColors,
  fileIconGenericColors,
  fileIconMarks,
  fileIconSvg,
  getAttachmentIconName,
  getFileIconName,
  inferEntryKindFromPath,
  pathLooksLikeKnownFile,
} from "../src/fileIcons.ts";

test("language and framework files map to their own mark", () => {
  const cases = {
    "lib/main.dart": "dart",
    "pubspec.yaml": "flutter",
    "cmd/server/main.go": "go",
    "src/engine.cpp": "cplusplus",
    "src/engine.hpp": "cplusplus",
    "Program.cs": "dotnet",
    "App.csproj": "dotnet",
    "lib.fs": "fsharp",
    "Sources/App.swift": "swift",
    "Main.kt": "kotlin",
    "build.gradle.kts": "gradle",
    "app.rb": "ruby",
    "Gemfile": "ruby",
    "index.html": "html5",
    "styles.css": "css",
    "styles.module.scss": "sass",
    "styles.less": "less",
    "angular.json": "angular",
    "app.component.html": "angular",
    "next.config.ts": "nextdotjs",
    "nuxt.config.ts": "nuxt",
    "src/pages/index.astro": "astro",
    "tailwind.config.js": "tailwindcss",
    "vite.config.ts": "vite",
    "webpack.config.js": "webpack",
    "babel.config.json": "babel",
    ".babelrc": "babel",
    "eslint.config.mjs": "eslint",
    ".eslintrc.json": "eslint",
    "prettier.config.js": "prettier",
    ".prettierrc": "prettier",
    "jest.config.ts": "jest",
    "vitest.config.ts": "vitest",
    "cypress.config.ts": "cypress",
    "Button.stories.tsx": "storybook",
    "schema.graphql": "graphql",
    "prisma/schema.prisma": "prisma",
    "Dockerfile": "docker",
    "docker-compose.yml": "docker",
    "kustomization.yaml": "kubernetes",
    "main.tf": "terraform",
    "app.sqlite3": "sqlite",
    "redis.conf": "redis",
    "firebase.json": "firebase",
    "AndroidManifest.xml": "android",
    "app.apk": "android",
    "app.ipa": "apple",
    "tool.AppImage": "linux",
    "install.sh": "gnubash",
    "init.lua": "lua",
    "analysis.R": "r",
    "Main.scala": "scala",
    "Main.hs": "haskell",
    "lib/app.ex": "elixir",
    "src/app.erl": "erlang",
    "src/core.clj": "clojure",
    "lib/App.pm": "perl",
    "build.zig": "zig",
    "solve.jl": "julia",
    "Token.sol": "solidity",
    "deno.json": "deno",
    ".nvmrc": "nodedotjs",
    "yarn.lock": "yarn",
    "pnpm-lock.yaml": "pnpm",
    "build.gradle": "gradle",
    "pom.xml": "apachemaven",
    "composer.json": "php",
    "script.groovy": "groovy",
    "module.wasm": "webassembly",
    "nginx.conf": "nginx",
    "init.vim": "vim",
    "notebook.ipynb": "jupyter",
    "flake.nix": "nixos",
    "flake.lock": "nixos",
    ".env.local": "dotenv",
    ".editorconfig": "editorconfig",
    "netlify.toml": "netlify",
    "wrangler.toml": "cloudflare",
    "fly.toml": "flydotio",
    "paper.tex": "latex",
    "diagram.mmd": "mermaid",
    "Chart.yaml": "helm",
    "BUILD.bazel": "bazel",
    "CMakeLists.txt": "cmake",
    "App.xcodeproj": "xcode",
    "Podfile": "cocoapods",
    "player.gd": "godotengine",
    "scene.unity": "unity",
    "logo.svg": "svg",
    ".gitlab-ci.yml": "gitlab",
    "Jenkinsfile": "jenkins",
    ".travis.yml": "travisci",
    "renovate.json": "renovate",
    "dependabot.yml": "dependabot",
    "uv.lock": "uv",
    "ruff.toml": "ruff",
    "pytest.ini": "pytest",
    "nx.json": "nx",
    "turbo.json": "turborepo",
    "eas.json": "expo",
    "tauri.conf.json": "tauri",
    "Caddyfile": "caddy",
    "Pulumi.yaml": "pulumi",
    "Vagrantfile": "vagrant",
    "config.toml": "toml",
    "config.yaml": "yaml",
    "src/App.tsx": "react",
    "src/App.jsx": "react",
    "src/index.ts": "typescript",
    "src/index.js": "javascript",
    "Cargo.toml": "rust",
    "main.py": "phyton",
    "Main.java": "java",
    "index.php": "php",
    "main.c": "c",
    "App.vue": "vue",
    "App.svelte": "svelte",
    "vercel.json": "vercel",
    ".gitignore": "git",
    "package.json": "npm",
    "bun.lock": "bun",
    "README.md": "markdown",
    "data.json": "json",
  };
  for (const [path, name] of Object.entries(cases)) {
    assert.equal(getFileIconName(path), name, path);
    assert.ok(fileIconMarks[name], `${name} has a brand mark`);
  }
});

test("common types without a brand mark map to distinct generic kinds", () => {
  const cases = {
    "query.sql": "database",
    "data.db": "database",
    "layout.xml": "markup",
    "Info.plist": "apple",
    "other.plist": "markup",
    "api.proto": "schema",
    "events.avsc": "schema",
    "server.pem": "key",
    "app.exe": "binary",
    "lib.so": "binary",
    "Makefile": "build",
    "Justfile": "build",
    "archive.lock": "lock",
    "notes.txt": "file-text",
    "report.pdf": "file-pdf",
    "bundle.zip": "file-zip",
    "photo.png": "file-png",
    "clip.mp4": "video",
    "song.mp3": "audio",
    "settings.ini": "settings-gear-1",
    "run.ps1": "cmd",
    "run.bat": "cmd",
    "unknown.zzz": "code-brackets",
  };
  for (const [path, name] of Object.entries(cases)) {
    assert.equal(getFileIconName(path), name, path);
  }
  // Each generic kind is its own name, so platforms can give it its own
  // contour. Image aliases share one kind family on purpose.
  const generic = Object.keys(fileIconGenericColors);
  assert.equal(new Set(generic).size, generic.length);
  for (const name of ["database", "markup", "schema", "key", "binary", "build"]) {
    assert.ok(generic.includes(name), name);
    assert.equal(fileIconSvg(name), null, `${name} is generic, not brand`);
  }
});

test("brand marks are distinct silhouettes, no duplicate paths", () => {
  const byHash = new Map();
  for (const [name, mark] of Object.entries(fileIconMarks)) {
    const hash = createHash("sha256").update(mark.path).digest("hex");
    assert.ok(!byHash.has(hash), `${name} duplicates ${byHash.get(hash)}`);
    byHash.set(hash, name);
    assert.ok(mark.path.length > 10, `${name} path looks empty`);
  }
  // Coverage floor: 15 marks before this registry, at least 45 new.
  assert.ok(
    Object.keys(fileIconMarks).length >= 60,
    `only ${Object.keys(fileIconMarks).length} brand marks`,
  );
});

test("ink marks carry no colour, coloured marks match the colour table", () => {
  for (const name of ["vercel", "nextdotjs", "apple", "deno", "unity", "expo", "angular", "netlify"]) {
    assert.equal(fileIconMarks[name].color, undefined, name);
    assert.equal(fileIconColors[name], undefined, name);
    assert.match(fileIconSvg(name, "#123456"), /fill="#123456"/);
  }
  for (const [name, mark] of Object.entries(fileIconMarks)) {
    if (mark.color) assert.equal(fileIconColors[name], mark.color, name);
  }
});

test("attachments and entry kinds keep the desktop behaviour", () => {
  assert.equal(getAttachmentIconName({ name: "main.dart" }), "dart");
  assert.equal(
    getAttachmentIconName({ name: "blob", mimeType: "text/html" }),
    "html5",
  );
  assert.equal(
    getAttachmentIconName({ name: "blob", mimeType: "image/svg+xml" }),
    "svg",
  );
  assert.equal(
    getAttachmentIconName({ name: "blob", mimeType: "image/png" }),
    "image-alt-text",
  );
  assert.equal(getAttachmentIconName({ name: "blob" }), "file-text");
  assert.equal(pathLooksLikeKnownFile("lib/main.dart"), true);
  assert.equal(pathLooksLikeKnownFile("src"), false);
  assert.equal(inferEntryKindFromPath("Dockerfile"), "file");
  assert.equal(inferEntryKindFromPath("src"), "directory");
  assert.equal(inferEntryKindFromPath(".config"), "directory");
});

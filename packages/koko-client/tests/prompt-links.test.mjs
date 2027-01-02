import assert from "node:assert/strict";
import test from "node:test";
import { findPromptLinkProject, parsePromptLink, promptLinkFromParams, promptLinkHref, promptLinkRepoLabel, promptLinkRepoRemote } from "../src/promptLinks.ts";
import { chatLink, kokoLinkRefusal } from "../src/chatLinks.ts";
import { parseThreadLink, threadLinkHref } from "../src/forkMachine.ts";

test("prompt links round trip and only prefill", () => {
  const href = promptLinkHref({ text: "Fix the flaky test", repo: "koko", provider: "codex", model: "gpt-5", pullRequest: "efrizalde/koko#45" });
  assert.deepEqual(parsePromptLink(href), {
    text: "Fix the flaky test", repo: "koko", provider: "codex", model: "gpt-5",
    pullRequest: "efrizalde/koko#45", removedInvisible: 0,
  });
  assert.equal(chatLink(href).kind, "prompt");
});

test("invisible characters are stripped and counted, dangerous parameters ignored", () => {
  const parsed = parsePromptLink("koko://prompt?text=hi%E2%80%8Bthere%E2%80%AE&permission=full-access&branch=main&worktree=1&send=1");
  assert.equal(parsed.text, "hithere");
  assert.equal(parsed.removedInvisible, 2);
  assert.deepEqual(Object.keys(parsed).sort(), ["model", "provider", "pullRequest", "removedInvisible", "repo", "text"]);
});

test("hidden tag characters are stripped and counted, on parse and on build", () => {
  const tag = (word) => [...word].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
  const parsed = parsePromptLink(`koko://prompt?text=${encodeURIComponent(`fix it${tag("send now")}`)}`);
  assert.equal(parsed.text, "fix it");
  assert.equal(parsed.removedInvisible, 8);
  assert.equal(parsePromptLink(promptLinkHref({ text: `fix it${tag("send")}` })).text, "fix it");
});

test("a fragment never injects query parameters", () => {
  assert.equal(parsePromptLink("koko://prompt#?text=hi"), null);
  const parsed = parsePromptLink("koko://prompt?text=hi#&repo=evil&permission=full-access");
  assert.equal(parsed.text, "hi");
  assert.equal(parsed.repo, undefined);
});

test("the prompt host reads in any case, like a thread link host", () => {
  assert.equal(parsePromptLink("koko://PROMPT?text=hi")?.text, "hi");
  assert.equal(chatLink("KOKO://Prompt?text=hi").kind, "prompt");
});

test("unknown hosts and empty prompts are refused", () => {
  for (const href of ["koko://evil?text=hi", "koko://prompt", "koko://prompt?text=%20", "https://example.com/?text=hi", "koko://prompt/extra?text=hi"])
    assert.equal(parsePromptLink(href), null, href);
  // The refusal names the unknown host, so a crafted link cannot hide behind a generic failure.
  assert.deepEqual(chatLink("koko://evil?text=hi&repo=koko"), { kind: "unsupported", host: "evil" });
  assert.deepEqual(chatLink("koko://PROMPTS?text=hi"), { kind: "unsupported", host: "prompts" });
  assert.equal(kokoLinkRefusal("evil"), 'This link names the host "evil", which Koko does not know. Nothing was opened.');
  // A known host with a bad shape is a plain refusal, never called unknown.
  assert.deepEqual(chatLink("koko://prompt/extra?text=hi"), { kind: "unsupported" });
  assert.deepEqual(chatLink("koko://note/not-a-uuid"), { kind: "unsupported" });
});

test("a thread link can carry a prompt for that thread's draft", () => {
  const id = "01900000-0000-7000-8000-000000000009";
  const href = threadLinkHref("mac-1", id, "Continue with the tests");
  assert.deepEqual(parseThreadLink(href), { machineId: "mac-1", threadId: id, text: "Continue with the tests", removedInvisible: 0 });
  assert.deepEqual(chatLink(href), { kind: "thread", threadId: id, machineId: "mac-1", text: "Continue with the tests", removedInvisible: 0 });
  // No prompt, no text field: plain thread links read as before.
  assert.deepEqual(parseThreadLink(`koko://thread/${id}`), { threadId: id });
  assert.equal(threadLinkHref("mac-1", id), `koko://thread/mac-1/${id}`);
});

test("thread prompt links strip invisible characters and ignore dangerous parameters", () => {
  const id = "01900000-0000-7000-8000-000000000009";
  const parsed = parseThreadLink(`koko://thread/${id}?text=hi%E2%80%8Bthere&send=1&permission=full-access&branch=main&worktree=1`);
  assert.deepEqual(parsed, { threadId: id, text: "hithere", removedInvisible: 1 });
  // A fragment never injects a prompt, and an empty prompt prefills nothing.
  assert.deepEqual(parseThreadLink(`koko://thread/${id}#?text=hi`), { threadId: id });
  assert.deepEqual(parseThreadLink(`koko://thread/${id}?text=%20#&send=1`), { threadId: id });
  assert.equal(parseThreadLink(`koko://thread/not-a-uuid?text=hi`), null);
});

test("router-decoded prompt link params follow the same rules as the raw link", () => {
  // How a mobile deep link arrives: query already decoded, repeats as arrays.
  const parsed = promptLinkFromParams({
    text: ["hi\u200bthere", "second value is not read"],
    repo: "koko", provider: "codex", model: "gpt-5", pr: "efrizalde/koko#45",
    permission: "full-access", branch: "main", worktree: "1", send: "1",
  });
  assert.deepEqual(parsed, {
    text: "hithere", repo: "koko", provider: "codex", model: "gpt-5",
    pullRequest: "efrizalde/koko#45", removedInvisible: 1,
  });
  assert.equal(promptLinkFromParams({}), null);
  assert.equal(promptLinkFromParams({ text: "  " }), null);
  assert.equal(promptLinkFromParams({ text: [] }), null);
});

test("vendor codebase URLs resolve to their origin repository", () => {
  for (const value of [
    "https://github.com/Efrizalde/Koko",
    "https://github.com/efrizalde/koko/pull/45",
    "https://www.github.com/efrizalde/koko/tree/main/apps",
    "git@github.com:efrizalde/koko.git",
    "ssh://git@ssh.github.com:443/efrizalde/koko.git",
    "github.com/efrizalde/koko",
    "https://bitbucket.org/team/api/pull-requests/7",
    "https://codeberg.org/team/api/src/branch/main",
  ]) assert.match(promptLinkRepoRemote(value), /^(github\.com\/efrizalde\/koko|bitbucket\.org\/team\/api|codeberg\.org\/team\/api)$/, value);
  // GitLab keeps subgroups and stops at the web marker.
  assert.equal(promptLinkRepoRemote("https://gitlab.com/team/sub/app/-/merge_requests/3"), "gitlab.com/team/sub/app");
  assert.equal(promptLinkRepoRemote("git@gitlab.com:team/sub/app.git"), "gitlab.com/team/sub/app");
  // A self-hosted clone URL keeps its whole path, as the daemon stores it.
  assert.equal(promptLinkRepoRemote("https://code.example.org:8443/team/sub/app.git"), "code.example.org/team/sub/app");
  // Plain names and paths are not origins.
  for (const value of ["koko", "efrizalde/koko", "/Users/efri/dev/koko", "dev/koko", "https://github.com/efrizalde", "ftp://github.com/efrizalde/koko", undefined])
    assert.equal(promptLinkRepoRemote(value), undefined, String(value));
  // A credential in the link is neither matched nor shown.
  assert.equal(promptLinkRepoRemote("https://user:secret@github.com/efrizalde/koko"), "github.com/efrizalde/koko");
  assert.equal(promptLinkRepoLabel("https://user:secret@github.com/efrizalde/koko/pull/45"), "github.com/efrizalde/koko");
  assert.ok(!promptLinkRepoLabel("https://user:secret@example.com/").includes("secret"));
  // A query or fragment on a bare or scp-like value is not part of the
  // origin: it still matches, and a credential there never shows.
  assert.equal(promptLinkRepoRemote("github.com/efrizalde/koko?token=secret"), "github.com/efrizalde/koko");
  assert.equal(promptLinkRepoRemote("git@github.com:efrizalde/koko.git#secret"), "github.com/efrizalde/koko");
  assert.equal(promptLinkRepoLabel("github.com/efrizalde?token=secret"), "github.com/efrizalde");
  assert.ok(!promptLinkRepoLabel("code.example.org/team?token=secret").includes("secret"));
});

test("a vendor URL matches only the project whose origin it is", () => {
  const projects = [
    { id: "p1", name: "koko", path: "/Users/efri/dev/koko", repo: { remote: "github.com/efrizalde/koko" } },
    { id: "p2", name: "group", path: "/Users/efri/dev/group", repos: [{ remote: "gitlab.com/team/sub/app" }] },
    { id: "p3", name: "plain", path: "/Users/efri/dev/plain" },
  ];
  assert.equal(findPromptLinkProject(projects, "https://github.com/efrizalde/koko/pull/45")?.id, "p1");
  assert.equal(findPromptLinkProject(projects, "https://gitlab.com/team/sub/app/-/issues/1")?.id, "p2");
  // Same repo name, another owner or host: no fallback to the local name.
  assert.equal(findPromptLinkProject(projects, "https://github.com/someone-else/koko"), undefined);
  assert.equal(findPromptLinkProject(projects, "https://evil.example/efrizalde/koko"), undefined);
  // Plain names still resolve as before.
  assert.equal(findPromptLinkProject(projects, "Koko")?.id, "p1");
  assert.equal(findPromptLinkProject(projects, "dev/plain")?.id, "p3");
});

test("the length cap never splits a character in half", () => {
  // An emoji straddling the 8000 cap: keeping its first half would leave a
  // lone surrogate in the draft, which cannot even be percent-encoded.
  const text = `${"a".repeat(7999)}\u{1F600}tail`;
  assert.equal(parsePromptLink(`koko://prompt?text=${encodeURIComponent(text)}`).text, "a".repeat(7999));
  assert.equal(parsePromptLink(promptLinkHref({ text })).text, "a".repeat(7999));
  const id = "01900000-0000-7000-8000-000000000009";
  assert.equal(parseThreadLink(threadLinkHref("mac-1", id, text)).text, "a".repeat(7999));
  // The named fields cap the same way, and a character ending exactly at
  // the cap is kept whole.
  const model = `${"m".repeat(127)}\u{1F600}`;
  assert.equal(parsePromptLink(`koko://prompt?text=hi&model=${encodeURIComponent(model)}`).model, "m".repeat(127));
  assert.equal(parsePromptLink(promptLinkHref({ text: `${"a".repeat(7998)}\u{1F600}` })).text, `${"a".repeat(7998)}\u{1F600}`);
});

import assert from "node:assert/strict";
import test from "node:test";
import { RpcCallError } from "../src/client.ts";
import { OfflineError } from "../src/machineClient.ts";
import { describeProblem, plainSentence } from "../src/problems.ts";

const rpc = (code, message, data) => new RpcCallError({ code, message, ...(data ? { data } : {}) });

/** Words that never belong in a headline (the spec's copy rules). */
const JARGON = /RpcCallError|invalid params|not found:|os error|exit code|EPERM|EACCES|[A-Za-z]:\\|\/Users\/|\/home\/|program not found|Error:/i;

// Real error texts, from the daemon (old ones without `data.problem` and current ones with it) and from the client.
// [what, error, context, expected kind, expected subject, expected primary action id]
const CASES = [
  ["gh missing, daemon 0.21.1", rpc(-32602, "run gh"), "load pull requests", "tool_missing", "gh", "install_tool"],
  ["gh missing, cause kept", rpc(-32602, "run gh: program not found"), "load pull requests", "tool_missing", "gh", "install_tool"],
  ["gh missing, current daemon", rpc(-32010, "The GitHub CLI (gh) isn't installed. Install it from cli.github.com, run gh auth login, and try again. (run gh: program not found)", {
    problem: { kind: "tool_missing", subject: "gh", action: { id: "install_tool", label: "Install GitHub CLI", params: { tool: "gh" } }, detail: "github.pr.list: run gh: program not found", retryable: true },
  }), "load pull requests", "tool_missing", "gh", "install_tool"],
  ["gh signed out", rpc(-32602, "gh pr list: To get started with GitHub CLI, please run:  gh auth login"), "load workflow runs", "signed_out", "gh", "sign_in"],
  ["git missing, old daemon", rpc(-32602, "run git"), "commit your changes", "tool_missing", "git", "install_tool"],
  ["git missing, Unix cause", rpc(-32602, "checkpoint: run git: No such file or directory (os error 2)"), "commit your changes", "tool_missing", "git", "install_tool"],
  ["git missing, current daemon", rpc(-32010, "Git isn't installed on this computer, or Koko can't find it. Install it, then try again. (run git: program not found)", {
    problem: { kind: "tool_missing", subject: "git", detail: "run git: program not found", retryable: true },
  }), "commit your changes", "tool_missing", "git", "install_tool"],
  ["harness missing", rpc(-32602, "claude isn’t installed or isn’t on PATH"), "send your message", "tool_missing", "claude", "install_tool"],
  ["tailscale missing", rpc(-32603, "Tailscale is not installed on this machine"), "turn on the machine network", "tool_missing", "tailscale", "install_tool"],
  ["cursor needs node", rpc(-32602, "Cursor’s SDK installs with npm, which comes with Node.js. Install Node.js, then try again."), "set up Cursor", "tool_missing", "node", "install_tool"],
  ["npm ci failed", rpc(-32603, "npm ci failed: npm ERR! code ERESOLVE\nnpm ERR! ERESOLVE could not resolve"), "set up Cursor", "internal", undefined, "retry"],
  ["invalid params", rpc(-32602, "invalid params: missing field `thread_id` at line 1 column 2"), "rename the thread", "invalid_input", undefined, undefined],
  ["terminal gone", rpc(-32003, "not found: terminal"), "type in the terminal", "not_found", "terminal", "retry"],
  ["machine offline, daemon", rpc(-32013, "SatyaMas is offline."), "read notes", "offline", "SatyaMas", "retry"],
  ["machine offline, client", new OfflineError("m-1", false), "open the thread", "offline", undefined, "retry"],
  ["machine offline, named client", new OfflineError("m-1", false, "SatyaMas is offline. Try again when it reconnects."), "open the thread", "offline", "SatyaMas", "retry"],
  ["machine error code", { code: "unreachable", message: "Unable to connect to SatyaMas: Network request failed" }, "connect", "offline", undefined, "retry"],
  ["EPERM on Windows", new Error("EPERM: operation not permitted, symlink 'C:\\Program Files\\Koko\\koko.exe' -> 'C:\\Users\\Bagus\\bin\\koko.exe'"), "add koko to PATH", "permission", undefined, "retry"],
  ["Windows access denied", rpc(-32602, "write C:\\work\\a.txt: Access is denied. (os error 5)"), "save the file", "permission", undefined, "retry"],
  ["method missing", rpc(-32601, "method not found: notes.history"), "show note history", "update_needed", undefined, "update"],
  ["anything else", rpc(-32603, "threads.rename: save thread: database is locked"), "rename the thread", "internal", undefined, "retry"],
  ["a plain Error", new Error("boom"), "rename the thread", "internal", undefined, "retry"],
  ["a string", "RpcCallError: something odd", "rename the thread", "internal", undefined, "retry"],
];

for (const [what, error, action, kind, subject, actionId] of CASES) {
  test(`describeProblem: ${what}`, () => {
    const view = describeProblem(error, { action });
    assert.equal(view.kind, kind);
    assert.equal(view.subject, subject);
    assert.equal(view.action?.id, actionId);
    assert.ok(view.title.length > 0 && !/[.]$/.test(view.title), `a headline without a final period: ${view.title}`);
    assert.doesNotMatch(view.title, JARGON);
    assert.doesNotMatch(view.body, JARGON);
    assert.ok(view.body.length > 0);
    // The technical text is kept, verbatim, for Details.
    assert.ok(view.detail.length > 0);
  });
}

test("headlines name the fix and what it unlocks", () => {
  assert.equal(describeProblem(rpc(-32602, "run gh"), { action: "load pull requests", goal: "see pull requests" }).title, "Install GitHub CLI to see pull requests");
  assert.equal(describeProblem(rpc(-32602, "run git: program not found"), { action: "commit your changes" }).title, "Install Git to commit your changes");
  assert.equal(describeProblem(rpc(-32603, "database is locked"), { action: "rename the thread" }).title, "Couldn't rename the thread");
  assert.equal(describeProblem(rpc(-32013, "SatyaMas is offline."), { action: "read notes" }).title, "SatyaMas is offline");
  const remote = describeProblem(rpc(-32602, "run gh: program not found"), { action: "load pull requests", machine: "SatyaMas" });
  assert.match(remote.body, /isn't installed on SatyaMas/);
});

test("the detail is the daemon's full chain, else the message", () => {
  const sent = rpc(-32010, "Git isn't installed.", { problem: { kind: "tool_missing", subject: "git", detail: "checkpoint: run git: program not found" } });
  assert.equal(describeProblem(sent, { action: "save" }).detail, "checkpoint: run git: program not found");
  assert.equal(describeProblem(rpc(-32602, "invalid params: bad"), { action: "save" }).detail, "invalid params: bad");
});

test("the daemon's title and hint are the fallback only where the client has no words", () => {
  const unknownTool = rpc(-32010, "x", { problem: { kind: "tool_missing", title: "Install the helper", hint: "Koko needs a helper program. Install it, then try again." } });
  const view = describeProblem(unknownTool, { action: "start" });
  assert.equal(view.title, "Install the helper");
  assert.equal(view.body, "Koko needs a helper program. Install it, then try again.");
  // Client copy wins for a subject it knows.
  const gh = rpc(-32010, "x", { problem: { kind: "tool_missing", subject: "gh", title: "Daemon words" } });
  assert.equal(describeProblem(gh, { action: "load pull requests" }).title, "Install GitHub CLI to load pull requests");
});

test("a write to a record thread explains it only records calls from another machine", () => {
  const refused = rpc(-32010, "This thread only records tool calls another machine made here.", {
    problem: {
      kind: "invalid_input",
      subject: "record_thread",
      title: "This thread only records calls from another machine",
      hint: "\"From fedora · Parent\" has no agent to message or change. Open the thread that called to send or change anything.",
    },
  });
  const view = describeProblem(refused, { action: "rename the thread" });
  assert.equal(view.title, "This thread only records calls from another machine");
  assert.equal(view.body, "\"From fedora · Parent\" has no agent to message or change. Open the thread that called to send or change anything.");
  assert.equal(view.retryable, false);
});

test("a write to a subagent thread explains it is read-only and names the parent to send to", () => {
  const refused = rpc(-32602, "\"Explore the parser\" only records a provider subagent's work and is read-only.", {
    problem: {
      kind: "invalid_input",
      subject: "subagent_thread",
      title: "This thread is read-only",
      hint: "\"Explore the parser\" only records a provider subagent's work and cannot receive messages. Send to its parent thread \"Fix the build\" instead.",
    },
  });
  const view = describeProblem(refused, { action: "send your message" });
  assert.equal(view.title, "This thread is read-only");
  assert.equal(view.body, "\"Explore the parser\" only records a provider subagent's work and cannot receive messages. Send to its parent thread \"Fix the build\" instead.");
  assert.equal(view.retryable, false);
});

test("a send naming an upload the chat's machine lacks names the file, and the machine when it is another one", () => {
  const missing = rpc(-32003, "clipboard.png didn't upload to this machine. Attach it again.", { problem: { kind: "not_found", subject: "attachment", title: "clipboard.png didn't upload", hint: "Attach it again." } });
  const here = describeProblem(missing, { action: "send your message" });
  assert.deepEqual([here.title, here.body], ["clipboard.png didn't upload", "Attach it again."]);
  assert.equal(describeProblem(missing, { action: "send your message", machine: "fedora" }).title, "clipboard.png didn't upload to fedora");
});

test("a plain daemon sentence becomes the body; technical text never does", () => {
  assert.equal(describeProblem(rpc(-32004, "This note changed on another device. Choose which version to keep."), { action: "save the note" }).body, "This note changed on another device. Choose which version to keep.");
  assert.equal(plainSentence("The file changed on disk since you opened it"), "The file changed on disk since you opened it.");
  for (const technical of ["invalid params: x", "RpcCallError: x", "not found: terminal", "run git: program not found", "C:\\Users\\a is not a directory", "read /Users/me/x: denied", "git worktree add failed: fatal: x", "line one\nline two"])
    assert.equal(plainSentence(technical), null, technical);
});

test("String(error) never prints the class name", () => {
  const error = rpc(-32602, "run gh");
  assert.equal(String(error), "run gh");
  assert.equal(`${error}`, "run gh");
  const sent = rpc(-32010, "x", { problem: { kind: "tool_missing", subject: "gh" } });
  assert.deepEqual(sent.problem, { kind: "tool_missing", subject: "gh" });
  assert.equal(rpc(-32602, "x").problem, undefined);
});

test("plainSentence keeps sentences and drops method-prefixed and one-word messages", () => {
  assert.equal(plainSentence("No agent is signed in"), "No agent is signed in.");
  assert.equal(plainSentence("threads.rename: save thread: database is locked"), null);
  assert.equal(plainSentence("boom"), null);
});

test("a repository another machine added to a group keeps the daemon's wording and offers Try again", () => {
  const problem = {
    kind: "signed_out",
    subject: "group_member",
    title: "Couldn't add docs to this group here",
    hint: "Sign in to github.com with git on this machine, then try again.",
    action: { id: "retry", label: "Try again", params: { project_id: "p" } },
    detail: "git@github.com: Permission denied (publickey).",
    retryable: true,
  };
  const view = describeProblem({ message: "", data: { problem } }, { action: "add the repository" });
  assert.equal(view.title, "Couldn't add docs to this group here");
  assert.equal(view.body, "Sign in to github.com with git on this machine, then try again.");
  assert.equal(view.action?.id, "retry");
  assert.equal(view.detail, "git@github.com: Permission denied (publickey).");
  assert.doesNotMatch(view.title, JARGON);
});

test("a large group repository offers its own copy button", () => {
  const problem = {
    kind: "conflict",
    subject: "group_member",
    title: "Couldn't add assets to this group here",
    hint: "It's 850 MB, so Koko didn't copy it from another machine by itself.",
    action: { id: "retry", label: "Copy it (850 MB)", params: { project_id: "p", copy_large: true } },
    retryable: true,
  };
  const view = describeProblem({ message: "", data: { problem } }, { action: "add the repository" });
  assert.equal(view.action?.label, "Copy it (850 MB)");
  assert.equal(view.action?.params?.copy_large, true);
});

test("a named Antigravity sign-in keeps agy's words in the detail and never says the code was wrong", () => {
  const agy = 'couldn\'t log in: token exchange failed: Post "https://oauth2.googleapis.com/token": dial tcp: no such host';
  const failed = describeProblem({ message: "x", data: { problem: { kind: "internal", subject: "antigravity_login", detail: agy } } }, { action: "sign in" });
  assert.equal(failed.title, "Antigravity couldn't finish signing in");
  assert.match(failed.body, /newest link/);
  assert.equal(failed.detail, agy);
  const replaced = describeProblem({ message: "x", data: { problem: { kind: "conflict", subject: "antigravity_shared_login", detail: "changed" } } }, { action: "sign in", machine: "MacBook" });
  assert.equal(replaced.title, "Antigravity may have replaced MacBook's own sign-in");
  assert.doesNotMatch(replaced.body, /code/);
});

test("a refused branch switch keeps the daemon's sentence", () => {
  const sentence = "toco-app-v2 has uncommitted changes, so Koko couldn't switch it to insurance/TOCOLARK-XXX/egp-harbolnas-1212-ui. Choose New worktree, or commit or stash them first.";
  const problem = { kind: "conflict", subject: "branch_switch", detail: `${sentence}: git switch failed: error:\n\tlib/app.dart`, retryable: true };
  const view = describeProblem(Object.assign(new Error(sentence), { data: { problem } }), { action: "send your message" });
  assert.equal(view.title, "Couldn't send your message");
  assert.equal(view.body, sentence);
  assert.match(view.detail, /lib\/app\.dart/);
});

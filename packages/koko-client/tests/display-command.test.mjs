import assert from "node:assert/strict";
import test from "node:test";
import { COMMAND_TITLE_LIMIT, displayCommand } from "../src/displayCommand.ts";

const show = (command, options) => displayCommand(command, options).text;

test("a plain command is left alone", () => {
  assert.deepEqual(displayCommand("bun test src/transcript"), { text: "bun test src/transcript", truncated: false });
});

test("the rtk proxy prefix is dropped", () => {
  assert.equal(show("rtk git status"), "git status");
  assert.equal(show("rtk proxy git diff --stat"), "proxy git diff --stat");
  assert.equal(show("rtkit-helper run"), "rtkit-helper run");
});

test("a leading cd hop is dropped, however it is quoted", () => {
  assert.equal(show("cd /Users/mymac/projects/ade && cargo test -p koko-store"), "cargo test -p koko-store");
  assert.equal(show(`cd "/Users/my mac/ade" && pnpm typecheck`), "pnpm typecheck");
  assert.equal(show("cd '/tmp/kyb'; ls -la"), "ls -la");
  assert.equal(show("cd apps/mobile && cd src && rtk pnpm test"), "pnpm test");
});

test("a command that is only a cd keeps itself", () => {
  assert.equal(show("cd /Users/mymac/projects/ade"), "cd /Users/mymac/projects/ade");
});

test("trailing output trimming is dropped", () => {
  assert.equal(show("cargo build -p koko 2>&1 | tail -n 40"), "cargo build -p koko");
  assert.equal(show("pnpm lint 2>&1 | tail -20"), "pnpm lint");
  assert.equal(show("git log --oneline | head -5"), "git log --oneline");
  assert.equal(show("cargo test 2>&1 | tail"), "cargo test");
  assert.equal(show("pnpm test | grep -c ok"), "pnpm test | grep -c ok");
});

test("wrappers, cd, rtk and the trim come off together", () => {
  assert.equal(
    show(`/bin/zsh -lc "cd /Users/mymac/projects/ade && rtk cargo test -p koko-daemon 2>&1 | tail -n 60"`),
    "cargo test -p koko-daemon",
  );
});

test("value-taking shell options before -c still unwrap", () => {
  assert.equal(show("zsh -o extendedglob -c 'git status'"), "git status");
  assert.equal(show("bash --rcfile /tmp/rc -lc 'cargo test'"), "cargo test");
  assert.equal(show("fish --init-command='set x 1' -c 'make test'"), "make test");
  assert.equal(show("fish -C 'set x 1' -c 'make test'"), "make test");
  assert.equal(show("bash -c 'git status' extra"), "git status");
});

test("an option value that looks like -c is not the payload flag", () => {
  assert.equal(show("bash --rcfile -c 'git status'"), "bash --rcfile -c 'git status'");
  assert.equal(show("zsh -o -c 'x'"), "zsh -o -c 'x'");
});

test("zsh -O takes no separate value, so the word after it is not skipped", () => {
  // Real zsh reads the letters after -O one by one; a separate word is a script file.
  assert.equal(show("zsh -O extendedglob -c 'git status'"), "zsh -O extendedglob -c 'git status'");
  assert.equal(show("zsh -O -c 'git status'"), "git status");
});

test("options after -c still belong to the shell, not the payload", () => {
  assert.equal(show("zsh -c -l 'git status'"), "git status");
  assert.equal(show("zsh -c -o extendedglob 'git status'"), "git status");
  assert.equal(show("bash -c -l 'git status'"), "git status");
  assert.equal(show("bash -cl 'git status'"), "git status");
  assert.equal(show("bash -c -- 'git status'"), "git status");
  assert.equal(show("zsh -c -- 'git status'"), "git status");
});

test("zsh + clusters and the b terminator read the payload boundary correctly", () => {
  assert.equal(show("zsh +c 'git status'"), "git status");
  assert.equal(show("zsh +lc 'git status'"), "git status");
  assert.equal(show("zsh -l +c 'git status'"), "git status");
  assert.equal(show("zsh +o extendedglob -c 'git status'"), "git status");
  assert.equal(show("zsh -bc 'git status'"), "git status");
  assert.equal(show("zsh -cb 'git status'"), "git status");
  assert.equal(show("zsh -c -b 'git status'"), "git status");
  // -b before any -c ends option processing: the -c that follows is a file name to zsh.
  assert.equal(show("zsh -b -c 'git status'"), "zsh -b -c 'git status'");
  assert.equal(show("zsh -lb -c 'git status'"), "zsh -lb -c 'git status'");
  assert.equal(show("zsh -- -c 'git status'"), "zsh -- -c 'git status'");
  // +c and -b inside the payload are data, not terminators.
  assert.equal(show("zsh -c 'echo +c -b'"), "echo +c -b");
});

test("script wrappers label the command they run", () => {
  assert.equal(show("script -qec 'cargo test' /dev/null"), "cargo test");
  assert.equal(show("script --command='make build' -q /dev/null"), "make build");
  assert.equal(show("script -c'make build' /dev/null"), "make build");
  assert.equal(show("script -q /dev/null make build"), "script -q /dev/null make build");
});

test("PowerShell shapes label the command they run", () => {
  assert.equal(show("pwsh -NoProfile -Command 'git status'"), "git status");
  assert.equal(show("powershell -ExecutionPolicy Bypass -Command \"cargo test\""), "cargo test");
  assert.equal(show("pwsh -EncodedCommand Z2l0IHN0YXR1cw=="), "pwsh -EncodedCommand Z2l0IHN0YXR1cw==");
  assert.equal(show(`&"C:\\tools\\app.exe" run`), "C:\\tools\\app.exe run");
  assert.equal(show("& 'C:\\my tools\\app.exe' run"), "C:\\my tools\\app.exe run");
  assert.equal(show("& 'C:\\it''s\\app.exe' run"), "C:\\it's\\app.exe run");
});

test("unambiguous PowerShell -Command abbreviations label the inner script", () => {
  assert.equal(show("pwsh -comm 'git status'"), "git status");
  assert.equal(show("pwsh -com 'git status'"), "git status");
  assert.equal(show("pwsh -comma 'git status'"), "git status");
  assert.equal(show("pwsh -c 'git status'"), "git status");
  assert.equal(show("pwsh -comm:'git status'"), "git status");
  assert.equal(show("pwsh -c:'git status'"), "git status");
  assert.equal(show("pwsh -comm'git status'"), "git status");
  assert.equal(show("pwsh -NoProfile -comm \"git status\""), "git status");
  assert.equal(show("pwsh -comm 'git ''quoted'' status'"), "git 'quoted' status");
});

test("abbreviated PowerShell options before -Command still walk to the script", () => {
  assert.equal(show("pwsh -nopro -comm 'git status'"), "git status");
  assert.equal(show("pwsh -exec Bypass -comm 'git status'"), "git status");
  assert.equal(show("pwsh -ep Bypass -comm 'git status'"), "git status");
  assert.equal(show("pwsh -exec:Bypass -comm 'git status'"), "git status");
  assert.equal(show("pwsh -w Hidden -comm 'git status'"), "git status");
  assert.equal(show("pwsh -InputFormat Text -comm 'git status'"), "git status");
  assert.equal(show("pwsh -i Text -comm 'git status'"), "git status");
  assert.equal(show("pwsh -wo C:\\repo -comm 'git status'"), "git status");
});

test("ambiguous or script-source PowerShell flags bail to the original command", () => {
  // -co could be -Command or -ConfigurationName; PowerShell rejects it, so the labeler must too.
  assert.equal(show("pwsh -co 'git status'"), "pwsh -co 'git status'");
  assert.equal(show("pwsh -no 'git status'"), "pwsh -no 'git status'");
  assert.equal(show("pwsh -in Text -comm 'git status'"), "pwsh -in Text -comm 'git status'");
  assert.equal(show("pwsh -con 'git status'"), "pwsh -con 'git status'");
  assert.equal(show("pwsh -enc Z2l0IHN0YXR1cw=="), "pwsh -enc Z2l0IHN0YXR1cw==");
  assert.equal(show("pwsh -e Z2l0IHN0YXR1cw=="), "pwsh -e Z2l0IHN0YXR1cw==");
  assert.equal(show("pwsh -f build.ps1"), "pwsh -f build.ps1");
  assert.equal(show("pwsh -Version -comm 'git status'"), "pwsh -Version -comm 'git status'");
  assert.equal(show("pwsh -comm -"), "pwsh -comm -");
  assert.equal(show("pwsh -comm"), "pwsh -comm");
});

test("a lookup guard labels the command after it", () => {
  assert.equal(show("command -v foo && foo --flag"), "foo --flag");
  assert.equal(show("command -V foo && foo --flag"), "foo --flag");
  assert.equal(show("command -v foo >/dev/null 2>&1 && foo --flag"), "foo --flag");
  assert.equal(show("command -v foo 2>/dev/null && foo --flag"), "foo --flag");
  assert.equal(show("command -pv foo && foo"), "foo");
  assert.equal(show("command -v foo && command -v bar && bar -x"), "bar -x");
  assert.equal(show("cd /repo && command -v foo && foo -y"), "foo -y");
  assert.equal(show("command -v foo && foo || echo missing"), "foo || echo missing");
  assert.equal(show(`/bin/zsh -lc "command -v cargo && cargo test"`), "cargo test");
});

test("a lookup with nothing after it, or no && join, keeps its own label", () => {
  assert.equal(show("command -v foo"), "command -v foo");
  assert.equal(show("command -v foo || foo --flag"), "command -v foo || foo --flag");
  assert.equal(show("command -v foo; foo --flag"), "command -v foo; foo --flag");
  assert.equal(show("command -v foo bar && foo"), "command -v foo bar && foo");
  assert.equal(show("command -v"), "command -v");
  // The following command inside quotes is data, not a guarded command.
  assert.equal(show(`echo "command -v foo && foo"`), `echo "command -v foo && foo"`);
  assert.equal(show("command -v foo && echo 'a && b'"), "echo 'a && b'");
});

test("unknown wrapper shapes fall back to the original command", () => {
  assert.equal(show("zsh --login -c 'git status'"), "zsh --login -c 'git status'");
  assert.equal(show("pwsh -File build.ps1"), "pwsh -File build.ps1");
  assert.equal(show("bash -c"), "bash -c");
});

test("whitespace and line breaks collapse to one line", () => {
  assert.equal(show("npx   eas-cli@latest\n  update   --branch preview"), "npx eas-cli@latest update --branch preview");
});

test("a title cut by the driver is marked", () => {
  const source = `cd /Users/mymac/projects/ade && rtk npx eas-cli@latest update --branch preview --environment preview --message "Mobile parity batch" --platform all --non-intera`.slice(0, COMMAND_TITLE_LIMIT);
  assert.equal(source.length, COMMAND_TITLE_LIMIT);
  const shown = displayCommand(source);
  assert.equal(shown.truncated, true);
  assert.ok(shown.text.endsWith("…"));
  assert.ok(shown.text.startsWith("npx eas-cli@latest update --branch preview"));
  assert.ok(!shown.text.includes("rtk") && !shown.text.includes("cd /Users"));
});

test("a cut trim tail is not left dangling", () => {
  const body = "cargo test --workspace --no-fail-fast -- --nocapture some::very::long::module::path::that::runs::on";
  const source = `${body} 2>&1 | ta`.padEnd(COMMAND_TITLE_LIMIT, " ").slice(0, COMMAND_TITLE_LIMIT);
  assert.equal(show(`${body} 2>&1 | ta`, { sourceLimit: `${body} 2>&1 | ta`.length }), `${body}…`);
  assert.ok(displayCommand(source).truncated);
});

test("a source under the driver limit is not marked", () => {
  assert.equal(displayCommand("x".repeat(COMMAND_TITLE_LIMIT - 1)).truncated, false);
});

test("the driver limit counts characters, not UTF-16 units", () => {
  // 65 characters but 125 UTF-16 units: whole, so no truncation mark.
  const whole = `echo ${"🚀".repeat(60)}`;
  assert.ok(whole.length > COMMAND_TITLE_LIMIT);
  assert.deepEqual(displayCommand(whole), { text: whole, truncated: false });
  // Exactly at the character limit still counts as cut by the driver.
  const atLimit = `${"x".repeat(COMMAND_TITLE_LIMIT - 1)}🚀`;
  assert.equal(displayCommand(atLimit).truncated, true);
});

test("max cuts the text and marks it", () => {
  const shown = displayCommand("bun test src/very/long/path/to/a/test/file.test.ts", { max: 20 });
  assert.deepEqual(shown, { text: "bun test src/very/l…", truncated: true });
  assert.equal(shown.text.length, 20);
  assert.equal(displayCommand("bun test", { max: 20 }).truncated, false);
});

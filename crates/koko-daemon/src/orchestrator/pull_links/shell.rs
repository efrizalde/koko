//! Reading what a shell command runs, for pull request cards: the simple
//! commands of a script (quoted text, comments and heredoc bodies are text, not
//! commands), then what each `gh` and `git push` among them does.

/// A shell command's words, quotes removed.
type Words = Vec<String>;

/// How deep `bash -c '…'` and `"$(…)"` nest before the rest is read as text.
const NESTING_MAX: usize = 4;

/// What one tool call's shell command does, as far as pull requests go.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Command {
    /// `gh pr create` runs (not `--dry-run`, `--help` or `--web`).
    pub creates: usize,
    /// It also runs a command that prints other pull requests' URLs (`gh pr list`, `gh api`, …).
    pub lists_pulls: bool,
    /// The text of every command that is not a create, to tell a printed URL it names from a new one.
    pub other_text: String,
    /// Each `git push` that can update a branch.
    pub pushes: Vec<Push>,
}

/// One `git push`, as typed. Which branch it updates is decided in the checkout (`pushed_branches`).
#[derive(Debug, Default, PartialEq, Eq, Clone)]
pub(super) struct Push {
    /// `git -C <dir>`.
    pub dir: Option<String>,
    /// The remote (a name or a URL), when named.
    pub remote: Option<String>,
    /// The refspecs named; empty pushes the current branch (or every branch with `--all`).
    pub refspecs: Vec<String>,
}

impl Command {
    pub(super) fn read(script: &str) -> Self {
        let mut out = Self::default();
        for words in commands(script, 0) {
            let Some((program, args)) = words.split_first() else { continue };
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            let mut is_create = false;
            match program.rsplit('/').next().unwrap_or(program) {
                "gh" => match subcommands(&args, &["-R", "--repo"]).as_slice() {
                    // `gh [-R owner/repo] pr create|new`; a dry run, help or the browser form opens nothing.
                    ["pr", "create" | "new", ..] => {
                        is_create = !args.iter().any(|a| matches!(*a, "--dry-run" | "--help" | "-h" | "--web" | "-w"));
                        out.creates += usize::from(is_create);
                    }
                    ["pr", "list" | "status", ..] | ["search", "prs", ..] | ["api", ..] => out.lists_pulls = true,
                    _ => {}
                },
                "git" => out.pushes.extend(git_push(&args)),
                _ => {}
            }
            if !is_create {
                out.other_text.push_str(&words.join(" "));
                out.other_text.push('\n');
            }
        }
        out
    }
}

/// `git [-C dir] [-c k=v] push …` when it can update a branch: not `--delete`, a
/// dry run, or `--tags` alone. Pushes into another checkout (`--git-dir`) are not this thread's.
fn git_push(args: &[&str]) -> Option<Push> {
    let mut push = Push::default();
    let mut rest = args;
    loop {
        let (first, tail) = rest.split_first()?;
        match *first {
            "-C" => {
                let (dir, tail) = tail.split_first()?;
                push.dir = Some((*dir).to_owned());
                rest = tail;
            }
            "-c" => rest = tail.get(1..)?,
            "--git-dir" | "--work-tree" => return None,
            word if word.starts_with("--git-dir=") || word.starts_with("--work-tree=") => return None,
            word if word.starts_with('-') => rest = tail,
            "push" => {
                rest = tail;
                break;
            }
            _ => return None,
        }
    }
    let (mut tags, mut all, mut options_done) = (false, false, false);
    let mut positional = Vec::new();
    let mut words = rest.iter();
    while let Some(word) = words.next() {
        let word = *word;
        if options_done || !word.starts_with('-') || word == "-" {
            positional.push(word);
            continue;
        }
        match word {
            "--" => options_done = true,
            "--delete" | "--dry-run" => return None,
            "--tags" => tags = true,
            "--all" | "--branches" | "--mirror" => all = true,
            "-o" | "--push-option" | "--receive-pack" | "--exec" => {
                words.next();
            }
            "--repo" => push.remote = words.next().map(|r| (*r).to_owned()),
            _ if word.starts_with("--repo=") => push.remote = Some(word["--repo=".len()..].to_owned()),
            _ if word.starts_with("--") => {}
            // A cluster of short flags: `-d` deletes, `-n` is a dry run.
            _ if word[1..].contains(['d', 'n']) => return None,
            _ => {}
        }
    }
    let mut positional = positional.into_iter();
    if let Some(remote) = positional.next() {
        push.remote = Some(remote.to_owned());
    }
    push.refspecs = positional.map(str::to_owned).collect();
    // `git push --tags` with no refspec pushes tags only.
    if tags && push.refspecs.is_empty() && !all {
        return None;
    }
    Some(push)
}

/// A refspec's source and destination, or None when it deletes (`:branch`) or is a pattern.
pub(super) fn refspec_sides(refspec: &str) -> Option<(&str, Option<&str>)> {
    let refspec = refspec.strip_prefix('+').unwrap_or(refspec);
    if refspec.contains('*') {
        return None;
    }
    match refspec.split_once(':') {
        Some(("", _)) => None,
        Some((src, dst)) => Some((src, Some(dst).filter(|d| !d.is_empty()))),
        None => Some((refspec, None)),
    }
}

/// The words that are not options, skipping the value of each option in `with_value`.
fn subcommands<'a>(args: &[&'a str], with_value: &[&str]) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut skip = false;
    for word in args {
        if std::mem::take(&mut skip) {
            continue;
        }
        if with_value.contains(word) {
            skip = true;
        } else if !word.starts_with('-') {
            out.push(*word);
        }
    }
    out
}

/// The simple commands `script` runs, each starting at its program: past
/// `VAR=x`, `sudo`, `env`, `timeout 60` and the like, with `bash -lc '<script>'`
/// read as the script it runs (Codex runs every command through one).
pub(super) fn commands(script: &str, depth: usize) -> Vec<Words> {
    let mut out = Vec::new();
    for words in lex(script, depth) {
        let mut words = words.as_slice();
        while let Some((first, rest)) = words.split_first() {
            let name = first.rsplit('/').next().unwrap_or(first);
            let assignment = first
                .split_once('=')
                .is_some_and(|(name, _)| !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
            if assignment || matches!(name, "sudo" | "env" | "exec" | "command" | "time" | "nohup" | "builtin") {
                words = rest;
            } else if name == "timeout" {
                words = rest.get(1..).unwrap_or_default();
            } else if matches!(name, "bash" | "sh" | "zsh" | "dash" | "ksh")
                && let Some((flag, rest)) = rest.split_first()
                && flag.starts_with('-')
                && !flag.starts_with("--")
                && flag.contains('c')
            {
                if let Some(inner) = rest.first()
                    && depth < NESTING_MAX
                {
                    out.extend(commands(inner, depth + 1));
                }
                words = &[];
            } else {
                out.push(words.to_vec());
                break;
            }
        }
    }
    out
}

/// The script's simple commands as words, split at unquoted `;`, `&`, `|`,
/// newlines, parentheses and backticks. Quoted text stays inside its word;
/// comments and heredoc bodies are dropped; a `"$(…)"` inside double quotes is
/// read as commands too.
fn lex(script: &str, depth: usize) -> Vec<Words> {
    let chars: Vec<char> = script.chars().collect();
    let mut lexer = Lexer {
        chars: &chars,
        at: 0,
        depth,
        out: Vec::new(),
        words: Vec::new(),
        word: String::new(),
        in_word: false,
        drop_word: false,
        heredocs: Vec::new(),
    };
    lexer.run(false);
    lexer.out
}

struct Lexer<'a> {
    chars: &'a [char],
    at: usize,
    depth: usize,
    out: Vec<Words>,
    words: Words,
    word: String,
    in_word: bool,
    /// The next word is a redirection's target (`> file`, `2>&1`), not an argument.
    drop_word: bool,
    /// Heredoc terminators whose bodies start after the current line.
    heredocs: Vec<String>,
}

impl Lexer<'_> {
    fn peek(&self, offset: usize) -> Option<char> {
        self.chars.get(self.at + offset).copied()
    }

    fn end_word(&mut self) {
        if std::mem::take(&mut self.in_word) {
            let word = std::mem::take(&mut self.word);
            if !std::mem::take(&mut self.drop_word) {
                self.words.push(word);
            }
        }
    }

    fn end_command(&mut self) {
        self.end_word();
        self.drop_word = false;
        if !self.words.is_empty() {
            self.out.push(std::mem::take(&mut self.words));
        }
    }

    /// Read until the end, or (`in_substitution`) the `)` that closes a `$(`.
    fn run(&mut self, in_substitution: bool) {
        let mut parens = 0usize;
        while let Some(c) = self.peek(0) {
            match c {
                '\\' => {
                    if let Some(next) = self.peek(1).filter(|n| *n != '\n') {
                        self.word.push(next);
                        self.in_word = true;
                    }
                    self.at += 2;
                }
                '\'' => {
                    let close = self.chars[self.at + 1..].iter().position(|c| *c == '\'').map_or(self.chars.len(), |p| self.at + 1 + p);
                    self.word.extend(&self.chars[self.at + 1..close]);
                    self.in_word = true;
                    self.at = close + 1;
                }
                '"' => {
                    self.at += 1;
                    self.double_quoted();
                    self.in_word = true;
                }
                '#' if !self.in_word => {
                    while self.peek(0).is_some_and(|c| c != '\n') {
                        self.at += 1;
                    }
                }
                '<' if self.peek(1) == Some('<') && self.peek(2) != Some('<') => {
                    self.end_word();
                    self.at += 2;
                    self.heredoc_opener();
                }
                '<' | '>' => {
                    // A redirection: a file descriptor before it (`2>`) and its target are not arguments.
                    if self.in_word && self.word.chars().all(|c| c.is_ascii_digit()) {
                        self.word.clear();
                        self.in_word = false;
                    }
                    self.end_word();
                    self.at += 1;
                    while matches!(self.peek(0), Some('<' | '>' | '&' | '|')) {
                        self.at += 1;
                    }
                    self.drop_word = true;
                }
                ' ' | '\t' => {
                    self.end_word();
                    self.at += 1;
                }
                '\n' => {
                    self.end_command();
                    self.at += 1;
                    self.skip_heredoc_bodies();
                }
                '(' => {
                    self.end_command();
                    parens += 1;
                    self.at += 1;
                }
                ')' => {
                    self.end_command();
                    self.at += 1;
                    if in_substitution && parens == 0 {
                        return;
                    }
                    parens = parens.saturating_sub(1);
                }
                ';' | '&' | '|' | '`' => {
                    self.end_command();
                    self.at += 1;
                }
                _ => {
                    self.word.push(c);
                    self.in_word = true;
                    self.at += 1;
                }
            }
        }
        self.end_command();
    }

    /// Inside `"…"`, from after the opening quote to after the closing one.
    fn double_quoted(&mut self) {
        while let Some(c) = self.peek(0) {
            match c {
                '"' => {
                    self.at += 1;
                    return;
                }
                '\\' => {
                    match self.peek(1) {
                        Some(next @ ('"' | '\\' | '$' | '`')) => self.word.push(next),
                        Some('\n') => {}
                        Some(next) => {
                            self.word.push('\\');
                            self.word.push(next);
                        }
                        None => {}
                    }
                    self.at += 2;
                }
                '$' if self.peek(1) == Some('(') && self.depth < NESTING_MAX => {
                    // A command substitution: its commands run, and its text can hold quotes and heredocs.
                    let mut inner = Lexer {
                        chars: self.chars,
                        at: self.at + 2,
                        depth: self.depth + 1,
                        out: Vec::new(),
                        words: Vec::new(),
                        word: String::new(),
                        in_word: false,
                        drop_word: false,
                        heredocs: Vec::new(),
                    };
                    inner.run(true);
                    self.at = inner.at;
                    self.out.extend(inner.out);
                }
                _ => {
                    self.word.push(c);
                    self.at += 1;
                }
            }
        }
    }

    /// After `<<`: an optional `-`, then the terminator, quoted or not.
    fn heredoc_opener(&mut self) {
        if self.peek(0) == Some('-') {
            self.at += 1;
        }
        while matches!(self.peek(0), Some(' ' | '\t')) {
            self.at += 1;
        }
        let mut tag = String::new();
        while let Some(c) = self.peek(0) {
            if c.is_whitespace() || matches!(c, ';' | '&' | '|' | '(' | ')' | '<' | '>') {
                break;
            }
            if !matches!(c, '\'' | '"' | '\\') {
                tag.push(c);
            }
            self.at += 1;
        }
        if !tag.is_empty() {
            self.heredocs.push(tag);
        }
    }

    /// At the start of a line after a heredoc's opener: skip each pending body through its terminator line.
    fn skip_heredoc_bodies(&mut self) {
        for tag in std::mem::take(&mut self.heredocs) {
            loop {
                let start = self.at;
                if start >= self.chars.len() {
                    return;
                }
                let end = self.chars[start..].iter().position(|c| *c == '\n').map_or(self.chars.len(), |p| start + p);
                self.at = (end + 1).min(self.chars.len());
                if self.chars[start..end].iter().collect::<String>().trim() == tag {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pushes(script: &str) -> Vec<Push> {
        Command::read(script).pushes
    }

    #[test]
    fn quoted_text_comments_and_heredocs_run_nothing() {
        let script = "git commit -m \"fix: gh pr create; git push\" && echo 'git push' # git push\n\
                      gh pr create --title Fix --body \"$(cat <<'EOF'\n## Summary\nRun `git push` then \"gh pr create\" (later)\nEOF\n)\"\n\
                      echo done";
        let read = Command::read(script);
        assert_eq!((read.creates, read.pushes.len()), (1, 0));
        assert_eq!(commands(script, 0).iter().map(|w| w[0].as_str()).collect::<Vec<_>>(), ["git", "echo", "cat", "gh", "echo"]);
    }

    #[test]
    fn shell_wrappers_are_read_as_their_scripts() {
        assert_eq!(Command::read("bash -lc 'git add -A && git push -u origin feat'").pushes.len(), 1);
        assert_eq!(Command::read("/bin/zsh -lc \"cd web; GH_PAGER= gh pr create --fill\"").creates, 1);
        assert_eq!(Command::read("timeout 60 env FOO=1 git -C ../web push").pushes[0].dir.as_deref(), Some("../web"));
    }

    #[test]
    fn only_pushes_that_can_update_a_branch_count() {
        for script in [
            "git push origin --delete koko/old",
            "git push -q origin -d old",
            "git push --tags",
            "git push origin --tags",
            "git push --dry-run origin feat",
            "git --git-dir=/elsewhere/.git push",
            "gh pr merge 12 --delete-branch",
        ] {
            assert_eq!(pushes(script), [], "{script}");
        }
        // These name refs; which of them is a branch is decided in the checkout (a tag `v0.28.1` is not, `:old` deletes).
        assert_eq!(pushes("git push origin v0.28.1")[0].refspecs, ["v0.28.1"]);
        assert_eq!(refspec_sides(":old"), None);
        assert_eq!(refspec_sides("+HEAD:refs/heads/feat"), Some(("HEAD", Some("refs/heads/feat"))));
        assert_eq!(pushes("git push -u origin feat"), [Push { dir: None, remote: Some("origin".into()), refspecs: vec!["feat".into()] }]);
        assert_eq!(pushes("git push 2>&1 | tail -3"), [Push::default()]);
    }

    #[test]
    fn creates_are_counted_and_listing_commands_noted() {
        let read = Command::read("gh pr create --fill && gh pr list --state open");
        assert_eq!((read.creates, read.lists_pulls), (1, true));
        assert_eq!(Command::read("gh pr create --dry-run --fill").creates, 0);
        assert_eq!(Command::read("echo 'gh pr create is how' > notes.md").creates, 0);
        assert!(Command::read("gh pr view 12 && gh pr create").other_text.contains("12"));
    }
}

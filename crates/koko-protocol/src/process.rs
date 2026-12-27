//! Child processes on Windows.
//!
//! The daemon runs without a console (the desktop shell starts it detached), and a console program
//! it starts (git, gh, an agent CLI, a shell) would then open a console window of its own for the
//! life of the process. `no_window` starts such a child without one. It is for background children
//! whose output the daemon reads; the terminal tab's PTY children are not started through it.
//! On other platforms it does nothing.
//!
//! `write_executable` writes a program this process is about to start, such as a test fixture,
//! so that Linux cannot refuse to run it as busy.
//!
//! `SpawnError` is a program that could not be started at all (not installed, not on PATH, not
//! allowed), so callers can tell "git is missing" from "git ran and failed" by type, not by text.

/// Start a child process without a console window (Windows `CREATE_NO_WINDOW`).
pub trait NoWindow: Sized {
    fn no_window(self) -> Self;
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

impl NoWindow for std::process::Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    fn no_window(mut self) -> Self {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            self.creation_flags(CREATE_NO_WINDOW);
        }
        self
    }
}

impl NoWindow for tokio::process::Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    fn no_window(mut self) -> Self {
        #[cfg(windows)]
        self.creation_flags(CREATE_NO_WINDOW);
        self
    }
}

/// Scoped variables the daemon deliberately hands one provider child: its thread marker, the
/// per-session tool bridge, askpass and browser handoff, the sign-in URL file, and the Cursor
/// host's own settings. Only the exact spelling passes; a differently cased duplicate is stripped
/// like any other control-plane key.
const SPAWN_ENV_ALLOWED: &[&str] = &[
    "KOKO_THREAD_ID",
    "KOKO_MCP_URL",
    "KOKO_MCP_AUTHORIZATION",
    "KOKO_ASKPASS_URL",
    "KOKO_ASKPASS_TOKEN",
    "KOKO_BROWSER_URL",
    "KOKO_BROWSER_TOKEN",
    "KOKO_BROWSER_OPENERS",
    "KOKO_LOGIN_URL_FILE",
    "KOKO_CURSOR_CATALOG",
    "KOKO_CURSOR_AUTH_FILE",
    "KOKO_CURSOR_STATE_DIR",
    "KOKO_CURSOR_SDK_DIR",
    "KOKO_CURSOR_NODE",
    "KOKO_CURSOR_LOGIN_EVENTS",
    "KOKO_CURSOR_LINGER_MS",
    "KOKO_CURSOR_AUTO_UPDATE",
];

/// Injection hooks outside the `KOKO_` family: a preload or audit library, a dyld override, and
/// Node's startup options all run code inside the child before the provider itself starts.
const SPAWN_ENV_STRIPPED: &[&str] = &["NODE_OPTIONS", "LD_PRELOAD", "LD_AUDIT"];

/// Whether a provider child must not receive `key`: Koko's control-plane variables (its token,
/// address, data folders, launch keys) and the injection hooks above. Matching is
/// case-insensitive because on Windows a differently cased duplicate is the same variable, so
/// exact-case removal can leave a live token or preload hook in the child.
pub fn is_stripped_spawn_env(key: &str) -> bool {
    if SPAWN_ENV_ALLOWED.contains(&key) {
        return false;
    }
    let upper = key.to_ascii_uppercase();
    upper.starts_with("KOKO_") || upper.starts_with("DYLD_") || SPAWN_ENV_STRIPPED.contains(&upper.as_str())
}

/// Remove the stripped keys this process itself carries from a child about to start, under
/// whatever spelling each one has here. Call before setting any deliberate per-child variables:
/// those are set after the strip and still apply.
pub fn strip_spawn_env_std(command: &mut std::process::Command) {
    for (key, _) in std::env::vars_os() {
        if is_stripped_spawn_env(&key.to_string_lossy()) {
            command.env_remove(key);
        }
    }
    // Keys already set on the command too, under whatever spelling they were set with: a
    // differently cased duplicate set before the strip is the same variable on Windows, and
    // the canonical removals below cannot name every control-plane key.
    let preset: Vec<std::ffi::OsString> = command
        .get_envs()
        .filter(|(key, value)| value.is_some() && is_stripped_spawn_env(&key.to_string_lossy()))
        .map(|(key, _)| key.to_os_string())
        .collect();
    for key in preset {
        command.env_remove(key);
    }
    // The canonical spellings too, so an inherited value is cleared even when this process
    // does not carry it.
    for key in SPAWN_ENV_STRIPPED {
        command.env_remove(key);
    }
}

/// [`strip_spawn_env_std`] for an async command.
pub fn strip_spawn_env(command: &mut tokio::process::Command) {
    strip_spawn_env_std(command.as_std_mut());
}

/// Whether a blank `key` is left out of a child's environment instead of set. Muse reads an empty
/// key as a key, so an account that must not use one can only go without the variable.
pub fn is_unset_when_blank(key: &str) -> bool {
    key == "META_API_KEY"
}

/// Apply an account or session environment to a provider child: the inherited stripped keys are
/// removed first, then every entry is set except stripped ones, which never reach the child in
/// any casing. Unrelated variables pass through unchanged, empty values included, apart from
/// [`is_unset_when_blank`].
pub fn apply_spawn_env<'a>(command: &mut tokio::process::Command, env: impl IntoIterator<Item = (&'a String, &'a String)>) {
    apply_spawn_env_std(command.as_std_mut(), env);
}

/// [`apply_spawn_env`] for a blocking command.
pub fn apply_spawn_env_std<'a>(command: &mut std::process::Command, env: impl IntoIterator<Item = (&'a String, &'a String)>) {
    strip_spawn_env_std(command);
    for (key, value) in env {
        if value.is_empty() && is_unset_when_blank(key) {
            command.env_remove(key);
        } else if !is_stripped_spawn_env(key) {
            command.env(key, value);
        }
    }
}

/// A program could not be started: `source` says why (`NotFound` when it isn't installed or isn't
/// on PATH, `PermissionDenied` when it may not run). Its text keeps the cause, e.g.
/// "run gh: program not found".
#[derive(Debug)]
pub struct SpawnError {
    pub program: String,
    pub source: std::io::Error,
}

impl SpawnError {
    pub fn new(program: impl Into<String>, source: std::io::Error) -> Self {
        Self { program: program.into(), source }
    }

    /// The program's short name, the same for `gh`, `/usr/bin/gh` and `C:\…\gh.exe`: `gh`.
    pub fn tool(&self) -> String {
        tool_name(&self.program)
    }

    pub fn kind(&self) -> std::io::ErrorKind {
        self.source.kind()
    }
}

/// A program's short name: its file name without a Windows executable extension, in lower case.
pub fn tool_name(program: &str) -> String {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program);
    let lower = name.to_ascii_lowercase();
    [".exe", ".cmd", ".bat", ".ps1"].iter().find_map(|ext| lower.strip_suffix(ext).map(str::to_string)).unwrap_or(lower)
}

impl std::fmt::Display for SpawnError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "run {}: {}", self.program, self.source)
    }
}

// The cause is part of the text above, so it is not repeated as a `source`.
impl std::error::Error for SpawnError {}

/// Write `contents` to `path` as an executable file (mode 0755 on Unix), replacing any file there.
///
/// Linux refuses to run a file while any process holds it open for writing (`ETXTBSY`, "Text file
/// busy"). A file this process writes itself can stay busy after the write returns: a child that
/// another thread forks during the write inherits the writable descriptor and keeps it until that
/// child execs. So on Unix a short-lived `/bin/sh` writes a new file, which is renamed into place
/// once the shell has exited; this process never opens the file for writing, and nothing still
/// can when this returns. On Windows it is a plain write.
pub fn write_executable(path: &std::path::Path, contents: impl AsRef<[u8]>) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::{Error, Write};
        use std::process::{Command, Stdio};
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let name = path.file_name().ok_or_else(|| Error::other(format!("{} has no file name", path.display())))?;
        let staging =
            path.with_file_name(format!(".{}.{}-{}.tmp", name.to_string_lossy(), std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let mut child = Command::new("/bin/sh")
            .args(["-c", r#"cat > "$1" && chmod 755 "$1""#, "sh"])
            .arg(&staging)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()?;
        // Dropping stdin at the end of the statement ends the shell's input.
        let written = child.stdin.take().expect("stdin is piped").write_all(contents.as_ref());
        let output = child.wait_with_output()?;
        let result = if !output.status.success() {
            Err(Error::other(format!("writing {} failed: {}", staging.display(), String::from_utf8_lossy(&output.stderr).trim())))
        } else {
            written.and_then(|()| std::fs::rename(&staging, path))
        };
        if result.is_err() {
            let _ = std::fs::remove_file(&staging);
        }
        result
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, contents)
    }
}

#[cfg(test)]
mod tests {
    use super::NoWindow;

    #[test]
    fn spawn_errors_name_the_tool_and_keep_the_cause() {
        let error = super::SpawnError::new("gh", std::io::Error::new(std::io::ErrorKind::NotFound, "program not found"));
        assert_eq!(error.to_string(), "run gh: program not found");
        assert_eq!((error.tool(), error.kind()), ("gh".to_string(), std::io::ErrorKind::NotFound));
        assert_eq!(super::tool_name(r"C:\Program Files\GitHub CLI\gh.EXE"), "gh");
        assert_eq!(super::tool_name("/usr/local/bin/git"), "git");
        assert_eq!(super::tool_name("npm.cmd"), "npm");
    }

    #[test]
    fn spawn_env_strips_control_plane_and_hooks_in_any_casing() {
        for key in [
            "KOKO_TOKEN",
            "Koko_Token",
            "koko_url",
            "KOKO_ADVERTISE_URL",
            "KOKO_ACP_LAUNCH",
            "KOKO_DATA_DIR",
            "NODE_OPTIONS",
            "Node_Options",
            "LD_PRELOAD",
            "ld_audit",
            "DYLD_INSERT_LIBRARIES",
            "Dyld_Fallback_Library_Path",
            // A differently cased duplicate of a scoped variable is not the scoped variable.
            "koko_thread_id",
            "Koko_Mcp_Authorization",
        ] {
            assert!(super::is_stripped_spawn_env(key), "{key} must be stripped");
        }
        for key in [
            "KOKO_THREAD_ID",
            "KOKO_MCP_URL",
            "KOKO_MCP_AUTHORIZATION",
            "KOKO_ASKPASS_TOKEN",
            "KOKO_BROWSER_TOKEN",
            "KOKO_LOGIN_URL_FILE",
            "KOKO_CURSOR_SDK_DIR",
            "PATH",
            "HOME",
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "LD_LIBRARY_PATH",
            "KOKO",
        ] {
            assert!(!super::is_stripped_spawn_env(key), "{key} must survive");
        }
    }

    #[test]
    fn applying_a_spawn_env_drops_differently_cased_duplicates_and_keeps_the_rest() {
        // Both spellings at once: on Windows they name one variable, so dropping only the
        // canonical spelling would leave the other live in the child.
        let env: std::collections::BTreeMap<String, String> = [
            ("KOKO_TOKEN", "canonical"),
            ("Koko_Token", "duplicate"),
            ("koko_token", "lowercase"),
            ("Node_Options", "--require hook"),
            ("DYLD_INSERT_LIBRARIES", "hook.dylib"),
            ("KOKO_THREAD_ID", "thread-1"),
            ("ANTHROPIC_API_KEY", "mine"),
            ("EMPTY_OK", ""),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect();
        let mut command = tokio::process::Command::new("provider");
        super::apply_spawn_env(&mut command, &env);
        let set: std::collections::BTreeMap<String, Option<String>> = command
            .as_std()
            .get_envs()
            .filter_map(|(key, value)| value.map(|value| (key.to_string_lossy().into_owned(), Some(value.to_string_lossy().into_owned()))))
            .collect();
        assert_eq!(set.get("KOKO_THREAD_ID").and_then(|value| value.as_deref()), Some("thread-1"));
        assert_eq!(set.get("ANTHROPIC_API_KEY").and_then(|value| value.as_deref()), Some("mine"));
        assert_eq!(set.get("EMPTY_OK").and_then(|value| value.as_deref()), Some(""));
        for key in ["KOKO_TOKEN", "Koko_Token", "koko_token", "Node_Options", "DYLD_INSERT_LIBRARIES"] {
            assert!(!set.contains_key(key), "{key} must not be set on the child");
        }
        // The canonical hook spellings are removed outright, inherited or not.
        let removed: Vec<String> =
            command.as_std().get_envs().filter(|(_, value)| value.is_none()).map(|(key, _)| key.to_string_lossy().into_owned()).collect();
        for key in ["NODE_OPTIONS", "LD_PRELOAD", "LD_AUDIT"] {
            assert!(removed.iter().any(|name| name == key), "{key} must be removed from the child");
        }
    }

    #[test]
    fn stripping_clears_differently_cased_keys_already_set_on_the_command() {
        // Set before the strip, in spellings this process does not carry: canonical removals
        // alone would leave every one of these live in the child on Windows.
        let mut command = std::process::Command::new("provider");
        command
            .env("Koko_Token", "fake")
            .env("koko_data_dir", "/fake")
            .env("Dyld_Insert_Libraries", "hook.dylib")
            .env("Node_Options", "--require hook")
            .env("KOKO_THREAD_ID", "thread-1")
            .env("ANTHROPIC_API_KEY", "fake");
        super::strip_spawn_env_std(&mut command);
        let set: Vec<String> =
            command.get_envs().filter(|(_, value)| value.is_some()).map(|(key, _)| key.to_string_lossy().into_owned()).collect();
        for key in ["Koko_Token", "koko_data_dir", "Dyld_Insert_Libraries", "Node_Options"] {
            assert!(!set.iter().any(|name| name == key), "{key} must not stay set on the child");
        }
        assert!(set.iter().any(|name| name == "KOKO_THREAD_ID"), "the scoped thread marker stays");
        assert!(set.iter().any(|name| name == "ANTHROPIC_API_KEY"), "unrelated keys stay");
    }

    #[test]
    fn leaves_the_command_usable() {
        let output = std::process::Command::new("rustc").no_window().arg("--version").output();
        // Whether or not rustc is on PATH, the builder chain must compile and run unchanged.
        if let Ok(output) = output {
            assert!(output.status.success());
        }
    }

    #[cfg(unix)]
    #[test]
    fn written_executables_run_at_once_and_replace_what_was_there() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("koko-write-executable-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("fixture with spaces");
        std::fs::write(&path, "old").unwrap();
        for round in 0..20 {
            super::write_executable(&path, format!("#!/bin/sh\necho {round}\n")).unwrap();
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o755);
            let output = std::process::Command::new(&path).output().unwrap();
            assert_eq!(String::from_utf8_lossy(&output.stdout), format!("{round}\n"));
        }
        // Binary contents pass through unchanged, and no staging file is left behind.
        super::write_executable(&path, [0u8, 255, 10, 13]).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), [0u8, 255, 10, 13]);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        assert!(super::write_executable(&dir.join("missing").join("x"), "x").is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

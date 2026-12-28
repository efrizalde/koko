//! Browser handoff: a page a command in an agent session tries to open in a browser waits in Koko
//! for the user instead, on every client of the thread, and opens on the computer where they press
//! **Open** (often not the machine the agent runs on).
//!
//! Every session gets a folder of openers first on its `PATH` (`xdg-open`, `open`, `x-www-browser`,
//! `sensible-browser`, `gnome-open`, `www-browser`) and `BROWSER` pointing at the same helper. Each is
//! a one-line script that runs the bundled `koko open-url`. With exactly one `http(s)` address (and
//! nothing but flags beside it) the helper sends it to the daemon over loopback with the session's
//! capability (`KOKO_BROWSER_TOKEN`, like askpass) and exits 0 at once. Anything else (`open -a
//! Xcode`, `xdg-open file.pdf`, a call outside a Koko session) runs the real program found later on
//! `PATH`, so the folder never changes what those do.
//!
//! The daemon raises a [`BrowserOpenRequest`](koko_protocol::BrowserOpenRequest) row; nothing opens
//! it by itself. The row and its handoff of a loopback redirect live in `orchestrator/browser_open.rs`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// The programs browser helpers call to open a page on macOS and Linux, plus the `BROWSER` helper.
pub const OPENERS: [&str; 6] = ["xdg-open", "open", "x-www-browser", "sensible-browser", "gnome-open", "www-browser"];
/// The script `BROWSER` names: it has no real program behind it.
pub const BROWSER_HELPER: &str = "koko-browser";
/// The longest address a row takes.
pub const MAX_URL_CHARS: usize = 4096;

#[cfg(unix)]
fn quote(path: &Path) -> String {
    path.display().to_string().replace('\'', "'\\''")
}

/// Write the opener folder under `<data>/run/browser`. Rewritten when the CLI moves (an update).
pub fn install_openers(data_dir: &Path, cli: &Path) -> std::io::Result<PathBuf> {
    let dir = data_dir.join("run/browser");
    std::fs::create_dir_all(&dir)?;
    for name in OPENERS.into_iter().chain([BROWSER_HELPER]) {
        #[cfg(unix)]
        let (file, script) = (
            dir.join(name),
            format!(
                "#!/bin/sh\n# Written by Koko: pages a command opens wait in Koko for you.\nexec '{}' open-url --as {name} -- \"$@\"\n",
                quote(cli)
            ),
        );
        #[cfg(windows)]
        let (file, script) = (dir.join(format!("{name}.cmd")), format!("@\"{}\" open-url --as {name} -- %*\r\n", cli.display()));
        if std::fs::read_to_string(&file).ok().as_deref() != Some(script.as_str()) {
            koko_protocol::process::write_executable(&file, &script)?;
        }
    }
    Ok(dir)
}

/// The variables a session needs so the pages its commands open reach Koko. `path` is the `PATH` the
/// session would have had; the opener folder goes first.
pub fn session_env(dir: &Path, endpoint: &str, token: &str, path: Option<&str>) -> BTreeMap<String, String> {
    let helper = if cfg!(windows) { dir.join(format!("{BROWSER_HELPER}.cmd")) } else { dir.join(BROWSER_HELPER) };
    let rest = path.map(std::ffi::OsString::from).or_else(|| std::env::var_os("PATH")).unwrap_or_default();
    let parts = std::iter::once(dir.to_path_buf()).chain(std::env::split_paths(&rest).filter(|part| part != dir));
    let mut env = BTreeMap::from([
        ("BROWSER".to_string(), helper.display().to_string()),
        ("KOKO_BROWSER_URL".to_string(), endpoint.to_string()),
        ("KOKO_BROWSER_TOKEN".to_string(), token.to_string()),
        ("KOKO_BROWSER_OPENERS".to_string(), dir.display().to_string()),
    ]);
    if let Ok(joined) = std::env::join_paths(parts) {
        env.insert("PATH".into(), joined.to_string_lossy().into_owned());
    }
    env
}

/// The page and its host, when `url` is one a row may show: `http` or `https`, with a host on a real port, bounded,
/// and no credentials in the address. A row is a stored event shown on every client, so a password
/// written into the address would outlive the turn in the thread history.
pub fn page(url: &str) -> Option<(String, String)> {
    let url = url.trim();
    if url.is_empty() || url.chars().count() > MAX_URL_CHARS || url.chars().any(char::is_control) {
        return None;
    }
    let parsed = reqwest::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.port() == Some(0)
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    let host = parsed.host_str().filter(|host| !host.is_empty())?.to_string();
    Some((url.to_string(), host))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_bounded_http_pages_with_a_host_are_taken() {
        assert_eq!(
            page(" https://dash.cloudflare.com/x?y=1 "),
            Some(("https://dash.cloudflare.com/x?y=1".into(), "dash.cloudflare.com".into()))
        );
        assert_eq!(page("http://localhost:3000").map(|(_, host)| host), Some("localhost".into()));
        for refused in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ftp://x.test",
            "https://",
            "notaurl",
            "https://a.test/\nx",
            "",
            "https://user:secret@a.test/",
            "https://user@a.test/",
            "http://localhost:0/",
            "https://a.test:0/",
        ] {
            assert!(page(refused).is_none(), "{refused}");
        }
        assert!(page(&format!("https://a.test/{}", "a".repeat(MAX_URL_CHARS))).is_none());
    }

    #[test]
    fn the_openers_go_first_on_path_once() {
        let dir = Path::new("/d/run/browser");
        let joined = std::env::join_paths(["/usr/bin", "/d/run/browser", "/bin"]).unwrap();
        let env = session_env(dir, "http://127.0.0.1:1/native-tools/browser", "t", Some(&joined.to_string_lossy()));
        let parts: Vec<PathBuf> = std::env::split_paths(&env["PATH"]).collect();
        assert_eq!(parts, [PathBuf::from("/d/run/browser"), PathBuf::from("/usr/bin"), PathBuf::from("/bin")]);
        for key in koko_drivers::no_browser::HANDOFF_KEYS {
            assert!(env.contains_key(key), "{key}");
        }
    }
}

//! `koko open-url`: the program behind `BROWSER` and the `xdg-open`, `open`, … openers in agent
//! sessions (the daemon's `browser_open.rs`). A lone web address goes to Koko, which shows it as
//! a row in the thread for the user to open on their own computer; every other call runs the real
//! program further down `PATH`, so `open -a Xcode` or `xdg-open notes.pdf` behave as before.

use std::path::{Path, PathBuf};
use std::time::Duration;

#[cfg(not(unix))]
use koko_protocol::process::NoWindow;

use anyhow::Result;
use serde_json::{Value, json};

/// How long the helper waits for the daemon before it gives up and prints the address.
const ANSWER_WITHIN: Duration = Duration::from_secs(5);

/// The address to hand to Koko: exactly one `http(s)` argument, with nothing but flags beside it.
pub fn web_address(args: &[String]) -> Option<&str> {
    let mut found = None;
    for arg in args {
        let lower = arg.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            if found.is_some() {
                return None;
            }
            found = Some(arg.as_str());
        } else if !arg.starts_with('-') {
            return None;
        }
    }
    found
}

/// The real `name` on `PATH`, skipping Koko's own opener folder.
fn real_program(name: &str) -> Option<PathBuf> {
    let ours = std::env::var_os("KOKO_BROWSER_OPENERS").map(PathBuf::from);
    let same = |dir: &Path| ours.as_deref().is_some_and(|ours| dir == ours || dir.canonicalize().ok() == ours.canonicalize().ok());
    let path = std::env::var_os("PATH")?;
    let names: Vec<String> =
        if cfg!(windows) { vec![format!("{name}.exe"), format!("{name}.cmd"), format!("{name}.bat")] } else { vec![name.into()] };
    std::env::split_paths(&path)
        .filter(|dir| !dir.as_os_str().is_empty() && !same(dir))
        .flat_map(|dir| names.iter().map(move |file| dir.join(file)).collect::<Vec<_>>())
        .find(|candidate| candidate.is_file())
}

/// Run the real opener with the same arguments, or say there is none.
fn pass_through(name: &str, args: &[String]) -> ! {
    let Some(program) = (name != "koko-browser").then(|| real_program(name)).flatten() else {
        match web_address(args) {
            Some(url) => {
                eprintln!("Open this page in a browser: {url}");
                std::process::exit(0)
            }
            None => {
                eprintln!("{name}: there is no {name} on this machine.");
                std::process::exit(1)
            }
        }
    };
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let error = std::process::Command::new(&program).arg0(name).args(args).exec();
        eprintln!("{name}: {error}");
        std::process::exit(1)
    }
    #[cfg(not(unix))]
    {
        let code = std::process::Command::new(&program).no_window().args(args).status().ok().and_then(|status| status.code()).unwrap_or(1);
        std::process::exit(code)
    }
}

pub async fn run(name: &str, args: &[String]) -> Result<()> {
    let session = match (std::env::var("KOKO_BROWSER_URL"), std::env::var("KOKO_BROWSER_TOKEN")) {
        (Ok(url), Ok(token)) if !token.is_empty() => Some((url, token)),
        _ => None,
    };
    let (Some((endpoint, token)), Some(url)) = (session, web_address(args)) else { pass_through(name, args) };
    let body = json!({ "url": url, "pid": std::process::id(), "opener": name });
    let reply: Option<Value> =
        tokio::time::timeout(ANSWER_WITHIN, crate::requests::post(&endpoint, &token, &body)).await.ok().and_then(Result::ok);
    match reply.as_ref().and_then(|reply| reply.get("status")).and_then(Value::as_str) {
        Some("shown") => eprintln!("Koko: the page is waiting in Koko for the user to open: {url}"),
        Some("duplicate") => eprintln!("Koko: this page is already waiting in Koko for the user: {url}"),
        Some("limited") => eprintln!("Koko: five pages are already waiting for the user, so this one wasn't shown: {url}"),
        _ => {
            let message = reply.as_ref().and_then(|reply| reply.get("message")).and_then(Value::as_str);
            eprintln!("Koko couldn't show the page{}. Open it yourself: {url}", message.map(|m| format!(" ({m})")).unwrap_or_default());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|arg| arg.to_string()).collect()
    }

    #[test]
    fn only_a_lone_web_address_goes_to_koko() {
        assert_eq!(web_address(&args(&["https://dash.cloudflare.com/"])), Some("https://dash.cloudflare.com/"));
        assert_eq!(web_address(&args(&["-W", "HTTP://x.test"])), Some("HTTP://x.test"));
        // `open -a Xcode`, a file, two pages or nothing at all run the real program.
        for other in [&["-a", "Xcode"][..], &["notes.pdf"], &["https://a.test", "https://b.test"], &[], &["-a", "Safari", "https://a.test"]]
        {
            assert_eq!(web_address(&args(other)), None, "{other:?}");
        }
    }
}

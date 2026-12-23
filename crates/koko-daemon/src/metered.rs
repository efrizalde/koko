//! Whether the system marks the current connection as metered, so a silent
//! background download does not spend data the user asked the system to save.
//!
//! The probe runs only when a background update download is about to start,
//! never on a request path. `None` means the state cannot be read on this
//! platform or the probe failed; callers keep today's behavior then, so an
//! unreadable state never blocks an update. A download the user asked for
//! never consults this module.

/// Whether the current connection is metered. `None` when unreadable.
pub fn connection_metered() -> Option<bool> {
    #[cfg(target_os = "linux")]
    {
        // NetworkManager's own metered verdict for the active connection,
        // the same flag its clients show. No NetworkManager, no answer.
        let output = std::process::Command::new("busctl")
            .args([
                "get-property",
                "org.freedesktop.NetworkManager",
                "/org/freedesktop/NetworkManager",
                "org.freedesktop.NetworkManager",
                "Metered",
            ])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        parse_network_manager(&String::from_utf8_lossy(&output.stdout))
    }
    #[cfg(windows)]
    {
        use koko_protocol::process::NoWindow;
        // The cost type of the profile Windows routes internet traffic over:
        // the metered setting shows up there as a fixed or variable cost.
        let script = "[Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]::GetInternetConnectionProfile().GetConnectionCost().NetworkCostType";
        let output = std::process::Command::new("powershell.exe")
            .no_window()
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        parse_windows_cost(&String::from_utf8_lossy(&output.stdout))
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        // macOS exposes no metered flag a daemon can read without the
        // Network framework's path monitor, so the state stays unknown.
        None
    }
}

/// Whether a background download may start now. The probe is a child process
/// on some platforms, so it gets a short deadline: a hung probe reads as
/// unknown and the download proceeds as today, rather than holding the
/// pre-download mark a manual install waits on.
pub async fn background_download_allowed() -> bool {
    let probe = tokio::task::spawn_blocking(connection_metered);
    let metered = tokio::time::timeout(std::time::Duration::from_secs(5), probe).await.ok().and_then(Result::ok).flatten();
    download_allowed(metered, Download::Background)
}

/// Who asked for an update archive download.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Download {
    /// A check fetching the archive ahead of any install request.
    Background,
    /// The user asked to install now.
    Manual,
}

/// Whether a download may start on a connection in this state. Only a
/// background download on a connection the system calls metered waits;
/// unmetered and unknown keep today's behavior, and a manual install always
/// downloads, metered or not.
pub fn download_allowed(metered: Option<bool>, download: Download) -> bool {
    download == Download::Manual || metered != Some(true)
}

/// `busctl get-property` prints the NetworkManager `Metered` value as
/// `u <n>`: 0 unknown, 1 yes, 2 no, 3 guess yes, 4 guess no. A guessed yes
/// is the system reporting a likely metered link, so it counts.
#[cfg_attr(not(target_os = "linux"), allow(dead_code, reason = "only the linux probe parses this; tests cover it everywhere"))]
pub fn parse_network_manager(output: &str) -> Option<bool> {
    match output.split_whitespace().last()? {
        "1" | "3" => Some(true),
        "2" | "4" => Some(false),
        _ => None,
    }
}

/// The Windows connection cost type by name. A metered connection reports a
/// fixed or variable cost; unrestricted is unmetered, unknown is unreadable.
#[cfg_attr(not(windows), allow(dead_code, reason = "only the windows probe parses this; tests cover it everywhere"))]
pub fn parse_windows_cost(output: &str) -> Option<bool> {
    match output.trim() {
        "Fixed" | "Variable" => Some(true),
        "Unrestricted" => Some(false),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_metered_connection_holds_a_background_download() {
        assert!(!download_allowed(Some(true), Download::Background), "metered waits for the user or an unmetered link");
        assert!(download_allowed(Some(false), Download::Background), "unmetered downloads as today");
        assert!(download_allowed(None, Download::Background), "unknown downloads as today");
        assert!(download_allowed(Some(true), Download::Manual), "a manual install on a metered link downloads");
    }

    #[test]
    fn network_manager_metered_values() {
        assert_eq!(parse_network_manager("u 1\n"), Some(true));
        assert_eq!(parse_network_manager("u 3\n"), Some(true), "guess yes counts");
        assert_eq!(parse_network_manager("u 2\n"), Some(false));
        assert_eq!(parse_network_manager("u 4\n"), Some(false), "guess no");
        assert_eq!(parse_network_manager("u 0\n"), None, "unknown");
        assert_eq!(parse_network_manager(""), None);
        assert_eq!(parse_network_manager("Call failed: not found"), None);
    }

    #[test]
    fn windows_cost_types() {
        assert_eq!(parse_windows_cost("Fixed\r\n"), Some(true));
        assert_eq!(parse_windows_cost("Variable\r\n"), Some(true));
        assert_eq!(parse_windows_cost("Unrestricted\r\n"), Some(false));
        assert_eq!(parse_windows_cost("Unknown\r\n"), None);
        assert_eq!(parse_windows_cost(""), None);
    }
}
